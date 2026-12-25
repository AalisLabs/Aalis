import type { PluginManagerService } from '@aalis/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type App,
  type ConfigDocument,
  ConfigSaveRefusedError,
  definePlugin,
  type HostConfig,
  hostConfig,
  type PluginSourceService,
  pluginsService,
} from '../../packages/core/src/index.js';
import { registerPluginRoutes } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 插件列表交出配置文档里留下的段与密钥存储里没人引用的键，两样都可以删。留下的段是没有装载的插件的段：实例与它的模块都没登记，
// 插件来源也没说这个包装着却加载失败（那样的段等包修好还用得上）。删段连同停用标记，落盘之后只有没人再引用的密钥随之删掉；
// 删密钥只收没人引用的键。落盘失败的回执与改动类路由同一口径
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const DOC: Partial<ConfigDocument> = {
  plugins: {
    here: { apiKey: { $secret: 'shared' } },
    off: {},
    'here:extra': {},
    broken: { token: { $secret: 'broken.token' } },
    gone: { apiKey: { $secret: 'gone.apiKey' }, backup: { $secret: 'shared' } },
    'gone:2': { url: 'ws://127.0.0.1:0' },
  },
  disabledPlugins: ['off', 'gone'],
};

const SECRETS = {
  shared: 's-PLACEHOLDER',
  'gone.apiKey': 'g-PLACEHOLDER',
  'broken.token': 'b-PLACEHOLDER',
  orphan: 'o',
};

const keyed = { apiKey: { type: 'string', label: 'K', secret: true } } as const;

/**
 * 装着的 here、停用的 off，broken 装着却加载失败；gone 与 gone:2 没有装载，扫描时装上 gone。保存失败按 failSave 抛出，给了
 * failSave.held 时下一次保存等它落定（拒绝即这次保存失败），密钥文件按 failSecrets 写不成
 */
async function world() {
  const failSave: { error?: Error; held?: Promise<void> } = {};
  const failSecrets = { on: false };
  const savedSecrets: Record<string, unknown>[] = [];
  // 宿主的文档沿用传入的 disabledPlugins 数组：每次给一份新的，前一条用例的启停改不到这里
  const { app, store } = hostedApp(structuredClone(DOC), {
    provider: {
      save: () => {
        const held = failSave.held;
        failSave.held = undefined;
        if (held) return held;
        if (failSave.error) throw failSave.error;
      },
    },
    secrets: {
      values: structuredClone(SECRETS),
      provider: {
        save: values => {
          if (failSecrets.on) throw new Error('密钥文件写不成');
          savedSecrets.push(values);
        },
      },
    },
  });
  apps.push(app);
  await registerFromDoc(app, store, definePlugin({ name: 'here', configSchema: keyed, apply() {} }));
  await registerFromDoc(app, store, definePlugin({ name: 'off', apply() {} }));
  const bound = app.bind({ plugins: pluginsService, hostConfig });
  const doc = bound.hostConfig.use;
  const source = {
    loadFailure: (name: string) => (name === 'broken' ? '入口没有默认导出插件定义' : undefined),
    declaredProvides: () => undefined,
    rescan: async () => {
      await registerFromDoc(
        app,
        store,
        definePlugin({ name: 'gone', configSchema: { url: { type: 'string', label: 'U' } }, apply() {} }),
      );
      return ['gone'];
    },
  } as unknown as PluginSourceService;
  const { expressApp, invoke } = captureRoutes();
  registerPluginRoutes(expressApp, {
    restart: { use: { restart() {} } },
    source: fixedRef(source),
    plugins: fixedRef<PluginManagerService>(bound.plugins.use),
    hostConfig: fixedRef<HostConfig>(doc),
    tools: ref(),
    commands: ref(),
    services: { names: () => [], preferred: () => undefined, inspect: () => [], get: () => undefined },
    self: 'zz-webui',
    versions: () => () => undefined,
    logger: silentLogger(),
  });
  return {
    doc,
    pm: bound.plugins.use,
    failSave,
    failSecrets,
    savedSecrets,
    list: async () => (await invoke('GET /api/plugins', {})).body as Record<string, unknown>,
    removeLeftover: (instanceId: string) =>
      invoke('DELETE /api/plugins/:instanceId/leftover', { params: { instanceId } }),
    scan: () => invoke('POST /api/plugins/scan', {}),
    disable: (name: string) => invoke('POST /api/plugins/:name/disable', { params: { name } }),
    configure: (name: string, config: Record<string, unknown>) =>
      invoke('PUT /api/plugins/:name/config', { params: { name }, body: { config } }),
    removeSecret: (key: string) => invoke('DELETE /api/secrets/:key', { params: { key } }),
  };
}

describe('GET /api/plugins 的 leftovers 与 unreferencedSecrets', () => {
  it('列出没有装载的插件留下的段（含后缀实例），段是文档形态；装着的、停用的、装着却加载失败的、模块装着的后缀实例都不列', async () => {
    const w = await world();
    const body = await w.list();
    expect(body.leftovers).toEqual([
      { instanceId: 'gone', config: { apiKey: { $secret: 'gone.apiKey' }, backup: { $secret: 'shared' } } },
      { instanceId: 'gone:2', config: { url: 'ws://127.0.0.1:0' } },
    ]);
  });

  it('列出密钥存储里没人引用的键，只有键名；留下的段引用的照算被引用', async () => {
    const w = await world();
    expect((await w.list()).unreferencedSecrets).toEqual(['orphan']);
  });
});

describe('DELETE /api/plugins/:instanceId/leftover', () => {
  it('删掉段与停用标记并落盘；只有它引用的密钥随之删掉，还被别的段引用的留着', async () => {
    const w = await world();
    const reply = await w.removeLeftover('gone');
    expect(reply).toEqual({ status: 200, body: { ok: true, message: '已删除 gone 的配置' } });
    expect(Object.keys(w.doc.getAll().plugins)).not.toContain('gone');
    expect(w.doc.isPluginDisabled('gone')).toBe(false);
    expect(w.savedSecrets.at(-1)).toEqual({ shared: 's-PLACEHOLDER', 'broken.token': 'b-PLACEHOLDER', orphan: 'o' });
    expect((await w.list()).leftovers).toEqual([{ instanceId: 'gone:2', config: { url: 'ws://127.0.0.1:0' } }]);
  });

  it('不是留下的段一律拒收，文档不动：装着的、停用的、装着却加载失败的、模块装着的后缀实例、文档里没有的', async () => {
    const w = await world();
    const before = structuredClone(w.doc.getAll());
    for (const id of ['here', 'off', 'broken', 'here:extra', 'nope']) {
      expect(await w.removeLeftover(id), id).toEqual({
        status: 400,
        body: { error: `${id} 不是没有装载的插件留下的配置段` },
      });
    }
    expect(w.doc.getAll()).toEqual(before);
    expect(w.savedSecrets).toEqual([]);
  });

  it('落盘被拒回 409、写盘失败回 500：段与停用标记放回文档，密钥一个不删', async () => {
    const w = await world();
    w.failSave.error = new ConfigSaveRefusedError('配置文件有尚未生效的外部修改');
    const refused = await w.removeLeftover('gone');
    expect(refused).toEqual({
      status: 409,
      body: { error: '未删除 gone 的配置：未写入配置文件（配置文件有尚未生效的外部修改）' },
    });
    w.failSave.error = new Error('磁盘满了');
    expect((await w.removeLeftover('gone')).status).toBe(500);
    expect(w.doc.getPluginConfig('gone')).toEqual(DOC.plugins?.gone);
    expect(w.doc.isPluginDisabled('gone')).toBe(true);

    w.failSave.error = undefined;
    await w.doc.save();
    expect(w.savedSecrets).toEqual([]);
  });

  it('等落盘期间扫描装上了这个插件、改配置写进了它的段，随后落盘失败：别人写进来的段与启停标记留着，不拿删之前的盖回去', async () => {
    const w = await world();
    let fail!: (error: Error) => void;
    w.failSave.held = new Promise((_, reject) => {
      fail = reject;
    });
    const removing = w.removeLeftover('gone');
    expect((await w.scan()).status).toBe(200);
    const configuring = w.configure('gone', { url: 'ws://new' });
    await vi.waitFor(() => expect(w.doc.getPluginConfig('gone')).toEqual({ url: 'ws://new' }));
    fail(new Error('磁盘满了'));
    expect((await removing).status).toBe(500);
    expect((await configuring).status).toBe(200);
    expect(w.doc.getPluginConfig('gone')).toEqual({ url: 'ws://new' });
    expect(w.doc.isPluginDisabled('gone')).toBe(false);
  });

  /** 删 gone 留下的段，落盘挂住；during 做完之后落盘失败，交回删段的回执 */
  async function failedWhile(w: Awaited<ReturnType<typeof world>>, during: () => Promise<void>) {
    let fail!: (error: Error) => void;
    w.failSave.held = new Promise((_, reject) => {
      fail = reject;
    });
    const removing = w.removeLeftover('gone');
    await during();
    fail(new Error('磁盘满了'));
    return removing;
  }

  it('等落盘期间扫描装上了这个插件、没人写它的段，随后落盘失败：段与停用标记都不写回，文档与按缺省配置在跑的插件一致', async () => {
    const w = await world();
    const removed = await failedWhile(w, async () => {
      expect((await w.scan()).status).toBe(200);
    });
    expect(removed.status).toBe(500);
    expect(Object.hasOwn(w.doc.get('plugins'), 'gone')).toBe(false);
    expect(w.doc.isPluginDisabled('gone')).toBe(false);
    expect(w.pm.getPlugin('gone')?.state).toBe('active');
  });

  it('原来没停用、等落盘期间扫描装上并停用了它，随后落盘失败：保持停用，不被盖成启用', async () => {
    const w = await world();
    w.doc.setPluginEnabled('gone', true);
    let disabling!: ReturnType<typeof w.disable>;
    const removed = await failedWhile(w, async () => {
      expect((await w.scan()).status).toBe(200);
      disabling = w.disable('gone');
      await vi.waitFor(() => expect(w.doc.isPluginDisabled('gone')).toBe(true));
    });
    expect(removed.status).toBe(500);
    expect((await disabling).status).toBe(200);
    expect(w.doc.isPluginDisabled('gone')).toBe(true);
    expect(Object.hasOwn(w.doc.get('plugins'), 'gone')).toBe(false);
    expect(w.pm.getPlugin('gone')?.state).toBe('disabled');
  });
});

describe('DELETE /api/secrets/:key', () => {
  it('没人引用的键：落盘之后从密钥存储删掉', async () => {
    const w = await world();
    expect(await w.removeSecret('orphan')).toEqual({ status: 200, body: { ok: true, message: '已删除密钥 orphan' } });
    expect(w.savedSecrets.at(-1)).toEqual({
      shared: 's-PLACEHOLDER',
      'gone.apiKey': 'g-PLACEHOLDER',
      'broken.token': 'b-PLACEHOLDER',
    });
    expect((await w.list()).unreferencedSecrets).toEqual([]);
  });

  it('主配置写成、密钥文件没写成：键还在，回 500 写明还没删；下次保存成功时删掉', async () => {
    const w = await world();
    w.failSecrets.on = true;
    expect(await w.removeSecret('orphan')).toEqual({
      status: 500,
      body: { error: '密钥 orphan 还没删：配置已保存，密钥存储没写成；可以再删一次' },
    });
    expect((await w.list()).unreferencedSecrets).toEqual(['orphan']);
    w.failSecrets.on = false;
    await w.doc.save();
    expect((await w.list()).unreferencedSecrets).toEqual([]);
  });

  it('还被引用的（包括留下的段引用的）、不在存储里的拒收，什么都不删', async () => {
    const w = await world();
    for (const key of ['shared', 'gone.apiKey', 'nope']) {
      expect(await w.removeSecret(key), key).toEqual({
        status: 400,
        body: { error: `密钥 ${key} 不在 密钥存储 里，或还被配置引用着，不能删` },
      });
    }
    await w.doc.save();
    expect(w.savedSecrets).toEqual([]);
  });

  it('落盘被拒回 409、写盘失败回 500，写明还没删', async () => {
    const w = await world();
    w.failSave.error = new ConfigSaveRefusedError('配置文件有尚未生效的外部修改');
    expect(await w.removeSecret('orphan')).toEqual({
      status: 409,
      body: {
        error: '密钥 orphan 还没删：没保存成（配置文件有尚未生效的外部修改）；可以再删一次',
      },
    });
    w.failSave.error = new Error('磁盘满了');
    expect((await w.removeSecret('orphan')).status).toBe(500);
    expect(w.savedSecrets).toEqual([]);
  });
});
