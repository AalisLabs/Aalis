import { afterEach, describe, expect, it } from 'vitest';
import { config, definePlugin, Kernel } from '../../packages/kernel/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 内核只持各实例的运行配置：登记与 reload 时把入参拷进注册表，每次激活与 getPlugin 再各交一份拷贝，键名不挑。
// 配置文档（默认值合并、危险键检查、落盘、外部变更）在 runtime，
// 见 test/runtime/config-store.test.ts 与 test/runtime/config-sync.test.ts。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function makeApp(): Kernel {
  const app = new Kernel({ logger: silentLogger() });
  apps.push(app);
  return app;
}

describe('登记入参：拷贝，键名不挑', () => {
  const nestedPlugin = (seen: { config?: Record<string, unknown> }) =>
    definePlugin({
      name: 'np',
      uses: { config },
      apply({ config }) {
        seen.config = config.use;
      },
    });

  it('插件就地改嵌套对象、数组与数组里的纯对象，都改不到调用方传入的对象（接口约定「基础服务」、接口约定「管理面」）', async () => {
    const payload = { server: { host: 'h', port: 9000 }, hosts: ['file'], jobs: [{ name: 'once', enabled: true }] };
    const app = makeApp();
    await app.plugins.register(
      definePlugin({
        name: 'mut',
        uses: { config },
        apply({ config: pluginConfig }) {
          const c = pluginConfig.use as typeof payload;
          c.server.port = 1;
          c.hosts.push('mutated-by-plugin');
          c.jobs[0].enabled = false;
        },
      }),
      payload,
    );
    expect(app.plugins.getPlugin('mut')?.state).toBe('active');
    expect(payload).toEqual({
      server: { host: 'h', port: 9000 },
      hosts: ['file'],
      jobs: [{ name: 'once', enabled: true }],
    });
  });

  it('Date 等非纯对象是原子值：按引用透传，原型保持', async () => {
    const seen: { config?: Record<string, unknown> } = {};
    const stamp = new Date('2021-01-01');
    const app = makeApp();
    await app.plugins.register(nestedPlugin(seen), { stamp });
    expect(seen.config?.stamp).toBe(stamp);
    expect(seen.config?.stamp).toBeInstanceOf(Date);
  });

  it('名叫 __proto__ / constructor / prototype 的自有键照样逐层拷成自有键，不动原型', async () => {
    const seen: { config?: Record<string, unknown> } = {};
    const app = makeApp();
    // 对象字面量里的 __proto__ 是原型语法糖，只有 JSON.parse（配置文件）这类路径产出自有键
    const input = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"c":1},"prototype":{"x":1},"ok":true}');
    await app.plugins.register(nestedPlugin(seen), input);
    expect(app.plugins.getPlugin('np')?.state).toBe('active');
    const mine = seen.config as Record<string, unknown>;
    expect(Object.keys(mine).sort()).toEqual(['__proto__', 'constructor', 'ok', 'prototype']);
    expect(Object.getPrototypeOf(mine)).toBe(Object.prototype);
    expect(mine.polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // 这个键底下同样各拷各的：入参、这次激活、getPlugin 三份互不相同
    const own = (from: object) => Object.getOwnPropertyDescriptor(from, '__proto__')?.value as object;
    expect(own(mine)).toEqual({ polluted: 'yes' });
    expect(new Set([own(input), own(mine), own(app.plugins.getPlugin('np')?.config as object)]).size).toBe(3);
  });
});

describe('reload 入参拷贝', () => {
  it('await reload 之后改 payload，entry.config 不得跟着变（接口约定「管理面」）', async () => {
    const app = makeApp();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { config },
        apply() {},
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    const payload = { v: 2, nested: { k: 1 } };
    await app.plugins.reload('p', { config: payload });
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    payload.v = 4;
    payload.nested.k = 99;
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 2, nested: { k: 1 } });
  });
});

describe('每次激活一份配置', () => {
  it('插件就地改 config.use：只影响这一次激活，下次激活与管理面看到的仍是当前配置（接口约定「基础服务」、接口约定「管理面」）', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'writer',
        uses: { config },
        apply({ config }) {
          const own = config.use as { keywords: string[]; top?: boolean };
          seen.push(structuredClone(own));
          own.keywords.push('z');
          own.top = true;
        },
      }),
      { keywords: ['x', 'y'] },
    );
    expect(app.plugins.getPlugin('writer')?.config).toEqual({ keywords: ['x', 'y'] });
    await app.plugins.reload('writer');
    expect(seen).toEqual([{ keywords: ['x', 'y'] }, { keywords: ['x', 'y'] }]);
  });

  it('管理面改 getPlugin().config 的顶层键、嵌套对象与数组：进不了注册表，下次激活照旧（接口约定「管理面」）', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    const registered = { mode: 'a', nested: { k: 1 }, list: ['x'] };
    await app.plugins.register(
      definePlugin({
        name: 'reader',
        uses: { config },
        apply: ({ config }) => void seen.push(structuredClone(config.use)),
      }),
      structuredClone(registered),
    );
    const view = app.plugins.getPlugin('reader')!.config as typeof registered;
    view.mode = 'b';
    view.nested.k = 2;
    view.list.push('y');
    expect(app.plugins.getPlugin('reader')?.config).toEqual(registered);
    await app.plugins.reload('reader');
    expect(seen).toEqual([registered, registered]);
  });
  it('数组子类与别的类实例一样按引用透传：config.use 拿到的是同一个实例，字段保留', async () => {
    const app = makeApp();
    class Tagged extends Array<number> {
      tag = 't';
    }
    const tagged = Tagged.from([1, 2]) as Tagged;
    const got: unknown[] = [];
    await app.plugins.register(
      definePlugin({ name: 'arr', uses: { config }, apply: ({ config }) => void got.push(config.use.list) }),
      { list: tagged },
    );
    expect(got[0]).toBe(tagged);
    expect((got[0] as Tagged).tag).toBe('t');
  });

  it('数组自己带 constructor（指向数组子类）：照普通数组逐项拷，每次激活各一份，插件改它进不了注册表（接口约定「管理面」）', async () => {
    const app = makeApp();
    class Weird extends Array<number> {}
    const list = Object.assign([1, 2], { constructor: Weird });
    const got: number[][] = [];
    await app.plugins.register(
      definePlugin({
        name: 'arr-own-constructor',
        uses: { config },
        apply: ({ config }) => {
          const mine = config.use.list as number[];
          got.push(mine);
          mine.push(99);
        },
      }),
      { list },
    );
    await app.plugins.reload('arr-own-constructor');
    expect(got.map(mine => Object.getPrototypeOf(mine) === Array.prototype)).toEqual([true, true]);
    expect(got[0]).not.toBe(got[1]);
    expect(app.plugins.getPlugin('arr-own-constructor')?.config).toEqual({ list: [1, 2] });
  });

  it('按引用透传的叶子在激活时读不了（登记后被撤销的 Proxy）：这次激活转 error 并记下原因，管理动作照常回布尔（规则 7、15、17）', async () => {
    const app = makeApp();
    class Handle {}
    const { proxy, revoke } = Proxy.revocable(new Handle(), {});
    await app.plugins.register(definePlugin({ name: 'zz-revoked', apply() {} }), { handle: proxy });
    revoke();
    await expect(app.plugins.reload('zz-revoked')).resolves.toBe(true);
    const [status] = app.plugins.getStatus();
    expect(status.state).toBe('error');
    expect(String(status.failure)).toContain('revoked');
  });

  it('宿主根（app.bind）取到的配置是空对象', () => {
    expect(makeApp().bind({ config }).config.use).toEqual({});
  });
});
