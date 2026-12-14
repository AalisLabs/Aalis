import { afterEach, describe, expect, it } from 'vitest';
import { App, config, definePlugin, type Logger } from '../../packages/core/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 配置收不下（里面有纯数据之外的值、环状引用、getter 或 Proxy 抛错）时 register / reload 当场返回 false（不是 Promise）、
// 记一条（register 记 error，reload 记 warn），不抛、不交回被拒的 Promise。只用公开 API。

type Rec = { level: string; message: string };
function recording(): Logger & { records: Rec[] } {
  const records: Rec[] = [];
  // 错误作附加参数交来：连同参数记下，拒因才看得到
  const at =
    (level: string) =>
    (message: string, ...args: unknown[]) =>
      void records.push({
        level,
        message: [message, ...args.map(a => (a instanceof Error ? a.message : String(a)))].join(' '),
      });
  const l = { records, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), child: () => l };
  return l;
}
const cyclic = (): Record<string, unknown> => {
  const c: Record<string, unknown> = { a: 1 };
  c.self = c;
  return c;
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function mk(): { app: App; log: ReturnType<typeof recording> } {
  const log = recording();
  const app = new App({ logger: log });
  apps.push(app);
  return { app, log };
}

describe('配置无法拷贝时管理动作返回 false', () => {
  class Tagged extends Array<number> {}
  it.each<[string, () => unknown, string]>([
    ['Date', () => new Date(0), 'Date'],
    ['数组子类', () => Tagged.from([1, 2]), 'Tagged'],
    ['NaN', () => Number.NaN, 'NaN'],
  ])('配置里有纯数据之外的值（%s）：register 返回 false、不登记；reload 返回 false、旧配置与实例不动；拒因点名位置与种类', async (_label, make, kind) => {
    const { app, log } = mk();
    const viaRegister = app.plugins.register(definePlugin({ name: 'bad', apply() {} }), { nested: { at: make() } });
    let applies = 0;
    await app.plugins.register(definePlugin({ name: 'p', apply: () => void applies++ }), { v: 1 });
    const viaReload = app.plugins.reload('p', { config: { v: 2, list: [make()] } });
    await pluginsSettled(app);
    expect({
      viaRegister,
      registered: app.plugins.getPlugin('bad') !== undefined,
      viaReload,
      state: app.plugins.getPlugin('p')?.state,
      config: app.plugins.getPlugin('p')?.config,
      applies,
    }).toEqual({
      viaRegister: false,
      registered: false,
      viaReload: false,
      state: 'active',
      config: { v: 1 },
      applies: 1,
    });
    expect(log.records.filter(r => r.message.includes('not plain data')).map(r => `${r.level} ${r.message}`)).toEqual([
      `error 插件 "bad" 的配置无效，拒绝注册: The config value at "nested.at" is not plain data: ${kind}`,
      `warn reload: 插件 "p" 的新配置无效，不重载: The config value at "list[0]" is not plain data: ${kind}`,
    ]);
  });

  it('register 一个 config.self = config 的插件：应返回 false、不抛、注册表不变', async () => {
    const { app } = mk();
    const result = app.plugins.register(definePlugin({ name: 'cyc', apply() {} }), cyclic());
    expect({ result, registered: app.plugins.getPlugin('cyc') !== undefined }).toEqual({
      result: false,
      registered: false,
    });
  });

  it('reload 带环状 config：应返回 false、保留旧配置、实例不受影响', async () => {
    const { app } = mk();
    let applies = 0;
    await app.plugins.register(definePlugin({ name: 'p', apply: () => void applies++ }), { v: 1 });
    const viaUpdate = app.plugins.reload('p', { config: cyclic() });
    await pluginsSettled(app);
    expect({
      viaUpdate,
      state: app.plugins.getPlugin('p')?.state,
      config: app.plugins.getPlugin('p')?.config,
      applies,
    }).toEqual({
      viaUpdate: false,
      state: 'active',
      config: { v: 1 },
      applies: 1,
    });
  });

  it('共享但无环的引用（同一对象出现两次）照常拷贝成两份', async () => {
    const { app } = mk();
    const shared = { k: 1 };
    const row = [1, 2];
    const ok = await app.plugins.register(definePlugin({ name: 'dag', apply() {} }), {
      x: shared,
      y: shared,
      rows: [row, row],
    });
    const cfg = app.plugins.getPlugin('dag')?.config as { x: unknown; y: unknown; rows: unknown[] };
    expect(ok).toBe(true);
    expect(cfg.x).toEqual({ k: 1 });
    expect(cfg.x).not.toBe(cfg.y);
    expect(cfg.rows).toEqual([row, row]);
    expect(cfg.rows[0]).not.toBe(cfg.rows[1]);
  });

  it('数组里的环同样拒收；拒因写明是环状引用，不靠调用栈溢出', async () => {
    const { app, log } = mk();
    const loop: unknown[] = [];
    loop.push(loop);
    const viaArray = await app.plugins.register(definePlugin({ name: 'arr', apply() {} }), { loop });
    const viaObject = await app.plugins.register(definePlugin({ name: 'obj', apply() {} }), cyclic());
    expect({ viaArray, viaObject }).toEqual({ viaArray: false, viaObject: false });
    expect(log.records.filter(r => r.message.includes('circular reference'))).toHaveLength(2);
    expect(log.records.some(r => r.message.includes('call stack'))).toBe(false);
  });

  it('getter 或 Proxy 抛错同样只让本条返回 false，旧配置不变', async () => {
    const { app } = mk();
    const getterCfg: Record<string, unknown> = {};
    Object.defineProperty(getterCfg, 'k', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    const viaRegister = app.plugins.register(definePlugin({ name: 'g', apply() {} }), getterCfg);
    await app.plugins.register(definePlugin({ name: 'h', apply() {} }), { ok: 1 });
    const proxyCfg = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('ownKeys boom');
        },
      },
    ) as Record<string, unknown>;
    const viaUpdate = app.plugins.reload('h', { config: proxyCfg });
    expect({
      viaRegister,
      gRegistered: app.plugins.getPlugin('g') !== undefined,
      viaUpdate,
      hConfig: app.plugins.getPlugin('h')?.config,
    }).toEqual({ viaRegister: false, gRegistered: false, viaUpdate: false, hConfig: { ok: 1 } });
  });
});

describe('嵌套至多 64 层：配置本身是第 1 层', () => {
  /** depth 层的纯对象：最里面一层是 { leaf: 1 } */
  const nested = (depth: number): Record<string, unknown> => {
    let value: Record<string, unknown> = { leaf: 1 };
    for (let i = 1; i < depth; i++) value = { a: value };
    return value;
  };

  it('register：64 层的配置受理，65 层的返回 false、不登记，error 点名过深', async () => {
    const { app, log } = mk();
    expect(await accepted(app.plugins.register(definePlugin({ name: 'deep', apply() {} }), nested(64)))).toBe(true);
    expect(app.plugins.getPlugin('deep')?.config).toEqual(nested(64));
    expect(app.plugins.register(definePlugin({ name: 'deeper', apply() {} }), nested(65))).toBe(false);
    expect(app.plugins.getPlugin('deeper')).toBeUndefined();
    expect(log.records.some(r => r.level === 'error' && r.message.includes('nested deeper than 64 levels'))).toBe(true);
  });

  it('reload：64 层的新配置受理并换上，65 层的返回 false、旧配置留着', async () => {
    const { app } = mk();
    await app.plugins.register(definePlugin({ name: 'p', apply() {} }), { v: 1 });
    expect(await accepted(app.plugins.reload('p', { config: nested(64) }))).toBe(true);
    expect(app.plugins.getPlugin('p')?.config).toEqual(nested(64));
    expect(app.plugins.reload('p', { config: nested(65) })).toBe(false);
    expect(app.plugins.getPlugin('p')?.config).toEqual(nested(64));
  });
});

describe('拒收日志的错误', () => {
  it('配置无法拷贝、新配置无法拷贝：抛出的错误作日志的附加参数，不拼进消息；登记被拒记 error，重载被拒记 warn，都记在那个实例名下', async () => {
    const calls: Array<{ scope: string; level: string; message: string; args: unknown[] }> = [];
    const scoped = (scope: string): Logger => {
      const record =
        (level: string) =>
        (message: string, ...args: unknown[]) =>
          void calls.push({ scope, level, message, args });
      return {
        debug: record('debug'),
        info: record('info'),
        warn: record('warn'),
        error: record('error'),
        child: scoped,
      };
    };
    const app = new App({ logger: scoped('') });
    apps.push(app);
    const throwing = (error: Error) => ({
      get bad(): never {
        throw error;
      },
    });
    const configError = new Error('配置读取失败');
    const updateError = new Error('新配置读取失败');
    expect(app.plugins.register(definePlugin({ name: 'cfg', apply() {} }), throwing(configError))).toBe(false);
    expect(await app.plugins.register(definePlugin({ name: 'live', apply() {} }))).toBe(true);
    expect(app.plugins.reload('live', { config: throwing(updateError) })).toBe(false);
    for (const [error, level, instance] of [
      [configError, 'error', 'cfg'],
      [updateError, 'warn', 'live'],
    ] as const) {
      const call = calls.find(c => c.args.includes(error));
      expect([call?.scope, call?.level], error.message).toEqual([instance, level]);
      expect(call?.message).not.toContain(error.message);
    }
  });
});

describe('配置不是纯对象：register 与 reload 一样拒收', () => {
  // 「没给配置」在接口上只有不传一种写法（即 {}）。null 多半是上游出错，当 {} 会让插件按默认值悄悄启动；
  // 数组、原始值、类实例会被拷成 {"0": …} 之类形状变了的对象。都拒收，本条返回 false 并记一笔
  class Cfg {
    a = 1;
  }
  const shapes: Array<[string, unknown]> = [
    ['null', null],
    ['空数组', []],
    ['数组', [1, 2]],
    ['字符串', 'ab'],
    ['数字', 5],
    ['类实例', new Cfg()],
  ];

  it.each(shapes)('%s：register 返回 false、不登记，error 点名插件', async (_, config) => {
    const { app, log } = mk();
    const ok = await app.plugins.register(
      definePlugin({ name: 'shape', apply() {} }),
      config as Record<string, unknown>,
    );
    expect({ ok, registered: app.plugins.getPlugin('shape') !== undefined }).toEqual({ ok: false, registered: false });
    expect(
      log.records.some(r => r.level === 'error' && r.message.includes('"shape"') && r.message.includes('plain object')),
    ).toBe(true);
  });

  it.each(shapes)('%s：reload 返回 false、保留旧配置，warn 点名插件', async (_, config) => {
    const { app, log } = mk();
    await app.plugins.register(definePlugin({ name: 'shape', apply() {} }), { v: 1 });
    const ok = await app.plugins.reload('shape', { config: config as Record<string, unknown> });
    expect({ ok, config: app.plugins.getPlugin('shape')?.config }).toEqual({ ok: false, config: { v: 1 } });
    expect(
      log.records.some(r => r.level === 'warn' && r.message.includes('"shape"') && r.message.includes('plain object')),
    ).toBe(true);
  });

  it('不传配置即 {}', async () => {
    const { app } = mk();
    expect(await app.plugins.register(definePlugin({ name: 'none', apply() {} }))).toBe(true);
    expect(app.plugins.getPlugin('none')?.config).toEqual({});
  });
});

describe('登记收下的是拷贝', () => {
  it('登记后调用方改它的配置对象：重启后的 config.use 与 getPlugin 仍是登记时的值', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const seen: unknown[] = [];
    const cfg = { a: 1, nested: { list: [[1]] } };
    await app.plugins.register(
      definePlugin({
        name: 'cfg-owner',
        uses: { config },
        apply: ({ config }) => void seen.push(structuredClone(config.use)),
      }),
      cfg,
    );
    cfg.a = 2;
    cfg.nested.list[0].push(9);
    await app.plugins.reload('cfg-owner');
    const registered = { a: 1, nested: { list: [[1]] } };
    expect(seen).toEqual([registered, registered]);
    expect(app.plugins.getPlugin('cfg-owner')?.config).toEqual(registered);
  });
});

// 拷新配置时执行的 getter 与 Proxy 陷阱排在判定之前：里面发起的动作改了条目或应用的状态，判定看得到；
// 返回 false 时配置没有更换
describe('reload 先拷好新配置，再判定与写入', () => {
  /** 一份新配置，读它时执行一次 act：getter 与 Proxy 陷阱两种 */
  const armed: Array<[string, (act: () => void) => Record<string, unknown>]> = [
    [
      'getter',
      act => ({
        v: 2,
        get late() {
          act();
          return 1;
        },
      }),
    ],
    [
      'Proxy 陷阱',
      act =>
        new Proxy(
          { v: 2 },
          {
            ownKeys(target) {
              act();
              return Reflect.ownKeys(target);
            },
          },
        ),
    ],
  ];
  const quiet = (name: string) => definePlugin({ name, apply() {} });

  it.each(armed)('%s：拷新配置时停机，返回 false，旧配置不变', async (_, make) => {
    const { app } = mk();
    await app.plugins.register(quiet('p'), { v: 1 });
    let stopping: Promise<void> | undefined;
    const next = make(() => {
      stopping ??= app.stop();
    });
    expect(app.plugins.reload('p', { config: next })).toBe(false);
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 1 });
    await stopping;
  });

  it('禁用态的条目，新配置的 getter 里停机：返回 false，仍是禁用态，旧配置不变', async () => {
    const { app } = mk();
    await app.plugins.register(quiet('p'), { v: 1 }, undefined, { disabled: true });
    let stopping: Promise<void> | undefined;
    const next = armed[0][1](() => {
      stopping ??= app.stop();
    });
    expect(app.plugins.reload('p', { config: next })).toBe(false);
    expect([app.plugins.getPlugin('p')?.state, app.plugins.getPlugin('p')?.config]).toEqual(['disabled', { v: 1 }]);
    await stopping;
  });

  it('新配置的 getter 里卸载这个插件：返回 false，卸载中的条目上仍是旧配置', async () => {
    const { app } = mk();
    await app.plugins.register(quiet('p'), { v: 1 });
    let unloading: Promise<boolean> | undefined;
    const updating = app.plugins.reload('p', {
      config: armed[0][1](() => {
        unloading ??= accepted(app.plugins.unload('p'));
      }),
    });
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 1 });
    expect([await updating, await unloading]).toEqual([false, true]);
  });

  it('id 不在注册表，新配置的 getter 里登记了它：按登记之后的状态判定，返回 true 并换上新配置', async () => {
    const { app } = mk();
    let registering: Promise<boolean> | undefined;
    const next = armed[0][1](() => {
      registering ??= accepted(app.plugins.register(quiet('p'), { v: 1 }));
    });
    expect([await app.plugins.reload('p', { config: next }), await registering]).toEqual([true, true]);
    expect([app.plugins.getPlugin('p')?.state, app.plugins.getPlugin('p')?.config]).toEqual([
      'active',
      { v: 2, late: 1 },
    ]);
  });
});
