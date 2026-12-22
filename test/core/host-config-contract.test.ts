import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type App,
  ConfigSaveRefusedError,
  definePlugin,
  hostConfig,
  isConfigSaveRefused,
  type OwnHostConfig,
  ownHostConfig,
  saveFailureText,
} from '../../packages/core/src/index.js';
import { resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';

// ════════════════════════════════════════════════════════════
// host-config 契约的只读窄面、拒写的判据与落盘失败的说法
//
// ownHostConfig 与 hostConfig 同一个服务名、业务层不同：插件在 uses 里声明它，只读得到本实例在配置文档里那一段的复制品，
// 文档变了收得到通知，没有写方法，也够不到完整的提供者。saveFailureText 是落盘失败的那一句，拒写与其余失败各一句。
// isConfigSaveRefused 认得出的（本包的类与另一份副本的同名类）在 config-store.test.ts 的 save 契约里，这里是不算拒写的。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

/** 读本实例那一段的插件：apply 时读一次，交出读到的值与业务句柄 */
async function reader(app: App, name: string) {
  const out: { value?: Record<string, unknown>; handle?: Record<string, unknown> } = {};
  await app.plugins.register(
    definePlugin({
      name,
      uses: { own: ownHostConfig },
      apply({ own }) {
        out.value = own.use.get();
        out.handle = own.use as unknown as Record<string, unknown>;
      },
    }),
  );
  return out;
}

describe('ownHostConfig', () => {
  it('同一个服务名、不同的描述符对象', () => {
    expect(ownHostConfig.name).toBe(hostConfig.name);
    expect(ownHostConfig).not.toBe(hostConfig);
  });

  it('只拿得到本实例那一段；没有这一段时为空对象', async () => {
    const { app } = hostedApp({ plugins: { p: { known: 1, nested: { k: 1 } }, q: { other: true } } });
    apps.push(app);
    expect((await reader(app, 'p')).value).toEqual({ known: 1, nested: { k: 1 } });
    expect((await reader(app, 'r')).value).toEqual({});
  });

  it('没有写方法，原型链上够不到完整的提供者', async () => {
    const { app } = hostedApp({ plugins: { p: { known: 1 } } });
    apps.push(app);
    const { handle } = await reader(app, 'p');
    expect(Object.keys(handle!)).toEqual(['get', 'watch']);
    expect(Object.getPrototypeOf(handle)).toBe(Object.prototype);
  });

  it('watch：整份文档里哪里变了都通知（不只是本实例那一段），退订之后不再通知', async () => {
    const { app } = hostedApp({ plugins: { p: { known: 1 }, q: {} } });
    apps.push(app);
    const { handle } = await reader(app, 'p');
    let calls = 0;
    const off = (handle as unknown as OwnHostConfig).watch(() => void calls++);
    const host = app.bind({ hostConfig }).hostConfig.use;
    host.setPluginConfig('q', { other: true });
    await Promise.resolve();
    expect(calls).toBe(1);
    off();
    host.setPluginConfig('p', { known: 2 });
    await Promise.resolve();
    expect(calls).toBe(1);
  });

  it('watch：通知途中才登记的，这一轮不调', async () => {
    const { app } = hostedApp({ plugins: { p: {} } });
    apps.push(app);
    const host = app.bind({ hostConfig }).hostConfig.use;
    const calls: string[] = [];
    let added = false;
    host.watch(() => {
      calls.push('先登记的');
      if (added) return;
      added = true;
      host.watch(() => void calls.push('途中登记的'));
    });
    host.setPluginConfig('p', { a: 1 });
    await Promise.resolve();
    expect(calls).toEqual(['先登记的']);
    host.setPluginConfig('p', { a: 2 });
    await Promise.resolve();
    expect(calls).toEqual(['先登记的', '先登记的', '途中登记的']);
  });

  it('watch：改动的调用离栈上限很近、排通知时爆栈的，之后的改动照样通知', async () => {
    const { app } = hostedApp({ plugins: { p: { known: 1 } } });
    apps.push(app);
    const { handle } = await reader(app, 'p');
    let calls = 0;
    (handle as unknown as OwnHostConfig).watch(() => void calls++);
    const host = app.bind({ hostConfig }).hostConfig.use;
    vi.spyOn(globalThis, 'queueMicrotask').mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    expect(() => host.setPluginConfig('p', { known: 2 })).toThrow(RangeError);
    host.setPluginConfig('p', { known: 3 });
    await Promise.resolve();
    expect(calls).toBe(1);
  });
});

describe('isConfigSaveRefused', () => {
  it('写入失败等其它拒绝不算拒写，文案里带类名也不算', () => {
    expect(isConfigSaveRefused(new Error('ConfigSaveRefusedError'))).toBe(false);
    expect(isConfigSaveRefused(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))).toBe(false);
    expect(isConfigSaveRefused('ConfigSaveRefusedError')).toBe(false);
    expect(isConfigSaveRefused(null)).toBe(false);
    expect(isConfigSaveRefused(undefined)).toBe(false);
  });
});

describe('saveFailureText', () => {
  const refused = new ConfigSaveRefusedError('配置文件有尚未生效的外部修改');

  it('拒写说未写入，并按 reconcile 说之后怎样与文件对齐', () => {
    expect(toSource(saveFailureText(refused, 'reload'))).toBe(
      '已在运行态生效，但未写入配置文件（配置文件有尚未生效的外部修改）；修好该文件后会按文件内容重载',
    );
    expect(toSource(saveFailureText(refused, 'restart'))).toBe(
      '已在运行态生效，但未写入配置文件（配置文件有尚未生效的外部修改）；修好该文件后，重启时以文件内容为准',
    );
  });

  it('其余失败说写入失败、改动保留在文档里，在那之前文件被外部修改的以文件内容为准', () => {
    expect(toSource(saveFailureText(new Error('zz-disk-full'), 'reload'))).toBe(
      '已在运行态生效，但写入配置文件失败（zz-disk-full）；改动保留在文档里，下次保存成功时一并写入；在那之前该文件被外部修改的，以文件内容为准，这次改动不再写入（已经写进密钥存储的密钥值除外）',
    );
  });

  it('英文', () => {
    expect(resolveText(saveFailureText(refused, 'restart'), ['en'])).toBe(
      'Applied at runtime, but not written to the config file (配置文件有尚未生效的外部修改); once the file is fixed, its contents take effect at the next restart',
    );
    expect(resolveText(saveFailureText(new Error('zz-disk-full'), 'reload'), ['en'])).toBe(
      'Applied at runtime, but writing the config file failed (zz-disk-full); the change stays in the document and is written with the next successful save; if the file is changed externally before then, its contents take effect and this change is not written (secret values already written to the secret store stay)',
    );
  });
});
