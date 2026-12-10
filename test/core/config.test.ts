import { afterEach, describe, expect, it } from 'vitest';
import { App, config, definePlugin } from '../../packages/core/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

// core 只持各实例的运行配置：登记与 reload 时把入参拷进注册表，每次激活与 getPlugin 再各交一份拷贝；危险键不进实例配置。
// 配置文档（默认值合并、危险键检查、落盘、外部变更）在 runtime，
// 见 test/runtime/config-store.test.ts 与 test/runtime/config-sync.test.ts。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function makeApp(): App {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  return app;
}

describe('登记入参：原样生效、拷贝、危险键不进实例配置', () => {
  const nestedPlugin = (seen: { config?: Record<string, unknown> }) =>
    definePlugin({
      name: 'np',
      uses: { config },
      apply({ config }) {
        seen.config = config.use;
      },
    });

  it('传入的配置原样生效：core 不补默认值，也不读配置文档（接口约定「基础服务」）', async () => {
    const seen: { config?: Record<string, unknown> } = {};
    const app = makeApp();
    await app.plugins.register(nestedPlugin(seen), { server: { port: 9000 } });
    expect(app.plugins.getPlugin('np')?.state).toBe('active');
    expect(seen.config).toEqual({ server: { port: 9000 } });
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

  it('数组里的数组也拷开：插件就地改内层、调用方事后改内层，都碰不到对方（接口约定「基础服务」、接口约定「管理面」）', async () => {
    const payload = { matrix: [[1, 2]] };
    const seen: { config?: Record<string, unknown> } = {};
    const app = makeApp();
    await app.plugins.register(
      definePlugin({
        name: 'grid',
        uses: { config },
        apply({ config: pluginConfig }) {
          const c = pluginConfig.use as typeof payload;
          seen.config = c;
          c.matrix[0].push(3);
        },
      }),
      payload,
    );
    payload.matrix[0][0] = 999;
    expect(payload.matrix).toEqual([[999, 2]]);
    expect(seen.config).toEqual({ matrix: [[1, 2, 3]] });
  });

  it('Date 等非纯对象是原子值：按引用透传，原型保持', async () => {
    const seen: { config?: Record<string, unknown> } = {};
    const stamp = new Date('2021-01-01');
    const app = makeApp();
    await app.plugins.register(nestedPlugin(seen), { stamp });
    expect(seen.config?.stamp).toBe(stamp);
    expect(seen.config?.stamp).toBeInstanceOf(Date);
  });

  it('__proto__ 键不进原型链（配置层不承载原型语义）', async () => {
    const seen: { config?: Record<string, unknown> } = {};
    const app = makeApp();
    // 对象字面量里的 __proto__ 是原型语法糖，只有 JSON.parse（配置文件）这类路径产出自有键
    await app.plugins.register(nestedPlugin(seen), JSON.parse('{"__proto__":{"polluted":"yes"}}'));
    expect(app.plugins.getPlugin('np')?.state).toBe('active');
    expect(Object.getPrototypeOf(seen.config as object)).toBe(Object.prototype);
    expect((seen.config as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('constructor / prototype 键不进插件配置（与 __proto__ 同一条规则）', async () => {
    const seen: { config?: Record<string, unknown> } = {};
    const app = makeApp();
    await app.plugins.register(
      nestedPlugin(seen),
      JSON.parse('{"constructor":{"polluted":1},"prototype":{"x":1},"ok":true}'),
    );
    expect(app.plugins.getPlugin('np')?.state).toBe('active');
    expect(seen.config?.ok).toBe(true);
    expect(Object.hasOwn(seen.config as object, 'constructor')).toBe(false);
    expect(Object.hasOwn(seen.config as object, 'prototype')).toBe(false);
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
    await app.stop();
  });

  it('reload 入参里未铺开的嵌套也要拷：改旧 current.extra 不得改到新快照（接口约定「管理面」）', async () => {
    const app = makeApp();
    await app.plugins.register(
      definePlugin({
        name: 'mcp',
        uses: { config },
        apply() {},
      }),
    );
    expect(app.plugins.getPlugin('mcp')?.state).toBe('active');
    await app.plugins.reload('mcp', {
      config: {
        extra: { token: 'secret' },
        servers: [{ id: 'a', enabled: true }],
      },
    });
    const current = app.plugins.getPlugin('mcp')?.config as {
      extra: { token: string };
      servers: Array<Record<string, unknown>>;
    };
    const servers = [...current.servers];
    servers[0] = { ...servers[0], enabled: false };
    const payload = { ...current, servers };
    await app.plugins.reload('mcp', { config: payload });
    expect(app.plugins.getPlugin('mcp')?.state).toBe('active');
    current.extra.token = 'leaked';
    expect((app.plugins.getPlugin('mcp')?.config as { extra: { token: string } }).extra.token).toBe('secret');
    await app.stop();
  });

  it('reload 后经内置 config 就地改嵌套，调用方传入的对象不变（接口约定「基础服务」、接口约定「管理面」）', async () => {
    let seen: { nested?: { k: number } } | undefined;
    const app = makeApp();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { config },
        apply({ config: pluginConfig }) {
          seen = pluginConfig.use as { nested?: { k: number } };
        },
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    const payload = { nested: { k: 1 } };
    await app.plugins.reload('p', { config: payload });
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    (seen as { nested: { k: number } }).nested.k = 7;
    expect(payload).toEqual({ nested: { k: 1 } });
    await app.stop();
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

  it('管理面改 getPlugin().config：进不了注册表，下次激活照旧（接口约定「管理面」）', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    await app.plugins.register(
      definePlugin({ name: 'reader', uses: { config }, apply: ({ config }) => void seen.push({ ...config.use }) }),
      { mode: 'a' },
    );
    const view = app.plugins.getPlugin('reader')!.config;
    view.mode = 'b';
    expect(app.plugins.getPlugin('reader')?.config).toEqual({ mode: 'a' });
    await app.plugins.reload('reader');
    expect(seen).toEqual([{ mode: 'a' }, { mode: 'a' }]);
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
