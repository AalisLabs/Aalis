import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { installHostConfig } from '../../packages/core/src/host-config.js';
import {
  App,
  type ConfigDocument,
  ConfigSaveRefusedError,
  config,
  definePlugin,
  defineService,
  hostConfig,
  type Logger,
  lifecycle,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { hostedApp, NO_NOTES, registerFromDoc, type TempConfigHandle, tempConfig } from '../fixtures/app.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 宿主配置文档（core 的 config-store）：内存态、危险键闸、落盘委托、外部变更监听，
// 以及 installHostConfig 交给插件的 host-config（save 契约、启动偏好）。
// ════════════════════════════════════════════════════════════

const UNSAFE_IDS = ['__proto__', 'constructor', 'prototype'] as const;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});
function track<T extends { app: App }>(world: T): T {
  apps.push(world.app);
  return world;
}

function emptyStore() {
  return createConfigStore({ logLevel: 'error', plugins: {} });
}

/** JSON / YAML 把 `__proto__` 解成自有键，对象字面量做不到。 */
function poisonedSnapshot(): ConfigDocument {
  return JSON.parse('{"name":"T","logLevel":"error","plugins":{},"__proto__":{"pollutedA6v":"yes"}}') as ConfigDocument;
}

function expectUnpoisoned(snap: object): void {
  expect(Object.getPrototypeOf(snap)).toBe(Object.prototype);
  expect(Object.hasOwn(snap, '__proto__')).toBe(false);
  expect((snap as { pollutedA6v?: unknown }).pollutedA6v).toBeUndefined();
  expect(({} as { pollutedA6v?: unknown }).pollutedA6v).toBeUndefined();
}

function expectIllegalPluginId(run: () => unknown, id: string): void {
  expect(run).toThrow(new Error(`插件 id 不合法：${id}`));
}

/** provider 经 watch 推送新快照的接线 */
function watched(initial: ConfigDocument) {
  let push!: (next: ConfigDocument) => void;
  const store = createConfigStore(initial, {
    watch(onChange) {
      push = onChange;
      return () => {};
    },
  });
  store.watch(() => {});
  return { store, push: (next: ConfigDocument) => push(next) };
}

describe('配置文档（内存态）', () => {
  it('未传入或留空（YAML 解析成 null）的字段使用默认值', () => {
    for (const input of [{}, { logLevel: null, plugins: null, disabledPlugins: null }]) {
      const store = createConfigStore(input as never);
      expect(store.get('logLevel')).toBe('info');
      expect(store.get('plugins')).toEqual({});
      expect(store.get('disabledPlugins')).toEqual([]);
    }
  });

  it('推送的 JSON 带 __proto__ 不得改快照原型', () => {
    const { store, push } = watched({ logLevel: 'error', plugins: {} });
    push(poisonedSnapshot());
    expectUnpoisoned(store.getAll());
    expect(store.get('pollutedA6v' as never)).toBeUndefined();
  });

  it('构造期外来 JSON 的 __proto__ 不得改快照原型', () => {
    expectUnpoisoned(createConfigStore(poisonedSnapshot()).getAll());
  });

  it('constructor / prototype 与 __proto__ 同一闸，不写入快照', () => {
    const input = JSON.parse(
      '{"name":"T","logLevel":"error","plugins":{},"constructor":{"prototype":{"polluted":"yes"}},"prototype":{"x":1}}',
    ) as ConfigDocument;
    const snap = createConfigStore(input).getAll();
    expect(Object.getPrototypeOf(snap)).toBe(Object.prototype);
    expect(Object.hasOwn(snap, 'constructor')).toBe(false);
    expect(Object.hasOwn(snap, 'prototype')).toBe(false);
    expect(snap.constructor).toBe(Object);
  });

  it('persist() 兑现值的 saved 表示是否交给了 provider 落盘：未注入 provider 或 provider 不提供 save 时为 false', async () => {
    await expect(emptyStore().persist(NO_NOTES)).resolves.toEqual({ saved: false });
    await expect(createConfigStore({}, { watch: () => () => {} }).persist(NO_NOTES)).resolves.toEqual({ saved: false });
    await expect(createConfigStore({}, { save: () => {} }).persist(NO_NOTES)).resolves.toEqual({ saved: true });
  });

  it('persist()：同步 provider 抛错也以拒绝传出，不在调用点同步抛', async () => {
    const store = createConfigStore(
      {},
      {
        save: () => {
          throw new Error('EROFS');
        },
      },
    );
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = store.persist(NO_NOTES);
    }).not.toThrow();
    await expect(pending).rejects.toThrow('EROFS');
  });

  it('setPluginConfig 写入的值也过闸并拷贝：JSON 解出的 __proto__ / constructor 不进文档，调用方之后改它写不穿', () => {
    const store = emptyStore();
    const input = JSON.parse('{"a":1,"nested":{"k":1},"__proto__":{"polluted":true},"constructor":{"x":1}}');
    store.setPluginConfig('p', input);
    const stored = store.getPluginConfig('p') as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(['a', 'nested']);
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
    input.nested.k = 9;
    expect(stored.nested).toEqual({ k: 1 });
  });
});

describe('FsYamlConfigProvider（集成）', () => {
  let cfg: TempConfigHandle;
  afterEach(() => cfg?.cleanup());

  it('从 YAML 加载配置树', () => {
    cfg = tempConfig('logLevel: debug\nplugins:\n  myplug:\n    apikey: literal-secret\n');
    const store = createConfigStore(cfg.config, cfg.provider);
    expect(store.get('logLevel')).toBe('debug');
    expect(store.getPluginConfig('myplug').apikey, '值原样加载，不做任何替换').toBe('literal-secret');
  });

  it('persist() 原样写回字符串值（密钥直接住在 config 里，不得被改写）', async () => {
    cfg = tempConfig('logLevel: info\nplugins:\n  myplug:\n    token: sk-literal\n');
    const store = createConfigStore(cfg.config, cfg.provider);
    store.set('logLevel', 'debug');
    await store.persist(NO_NOTES);
    const written = readFileSync(cfg.path, 'utf-8');
    expect(written).toMatch(/logLevel: debug/);
    expect(written).toContain('sk-literal');
  });
});

describe('插件 id 走危险键闸', () => {
  it('setPluginConfig("__proto__") 抛错且不得改 plugins 原型', () => {
    const store = emptyStore();
    expectIllegalPluginId(() => store.setPluginConfig('__proto__', { injected: 1 }), '__proto__');
    expect(Object.getPrototypeOf(store.getAll().plugins)).toBe(Object.prototype);
    expect((store.getAll().plugins as { injected?: number }).injected).toBeUndefined();
  });

  it('三危险键在按插件 id 取放的全部方法上都抛同一文案', () => {
    const store = emptyStore();
    for (const id of UNSAFE_IDS) {
      expectIllegalPluginId(() => store.getPluginConfig(id), id);
      expectIllegalPluginId(() => store.setPluginConfig(id, { x: 1 }), id);
      expectIllegalPluginId(() => store.removePluginConfig(id), id);
      expectIllegalPluginId(() => store.isPluginDisabled(id), id);
      expectIllegalPluginId(() => store.setPluginEnabled(id, false), id);
    }
  });

  it('三危险键作服务偏好的 scope.for：三个方法都抛同一文案，文档里不出现这样的自有键', () => {
    const store = emptyStore();
    for (const id of UNSAFE_IDS) {
      expectIllegalPluginId(() => store.getServicePreferences({ for: id }), id);
      expectIllegalPluginId(() => store.setServicePreference('llm', 'x', { for: id }), id);
      // 服务名也是危险键时照样抛：不因为这个名字本来就不写而放过实例 id
      expectIllegalPluginId(() => store.setServicePreference(id, 'x', { for: id }), id);
      expectIllegalPluginId(() => store.removeServicePreference('llm', { for: id }), id);
    }
    expect(Object.keys(store.getAll().pluginServicePreferences ?? {})).toEqual([]);
  });

  it('删掉一个插件最后一条本插件偏好：它那一段一并去掉，别的插件的那一段不动', () => {
    const store = createConfigStore({
      logLevel: 'error',
      plugins: {},
      pluginServicePreferences: { a: { llm: 'x', tts: 'y' }, b: { llm: 'z' } },
    });
    store.removeServicePreference('llm', { for: 'a' });
    expect(store.getAll().pluginServicePreferences).toEqual({ a: { tts: 'y' }, b: { llm: 'z' } });
    store.removeServicePreference('tts', { for: 'a' });
    expect(store.getAll().pluginServicePreferences).toEqual({ b: { llm: 'z' } });
  });
});

describe('plugins 子树套闸并拷贝', () => {
  it('plugins 子树 JSON __proto__ 不得作为自有键留下，Object.assign 不得改目标原型', () => {
    const poisoned = JSON.parse(
      '{"name":"T","logLevel":"error","plugins":{"p":{"ok":1,"__proto__":{"pollutedS5p":"yes"}}}}',
    );
    const pc = createConfigStore(poisoned).getPluginConfig('p');
    expect(Object.hasOwn(pc, '__proto__')).toBe(false);
    expect(pc.ok).toBe(1);
    const target: Record<string, unknown> = { keep: true };
    Object.assign(target, pc);
    expect(Object.getPrototypeOf(target)).toBe(Object.prototype);
    expect((Object.getPrototypeOf(target) as { pollutedS5p?: string }).pollutedS5p).toBeUndefined();
  });

  it('plugins 子树是拷贝：改传入快照不得写穿文档', () => {
    const input = JSON.parse('{"name":"T","logLevel":"error","plugins":{"p":{"ok":1,"nested":{"k":1}}}}') as {
      name: string;
      logLevel: string;
      plugins: { p: { ok: number; nested: { k: number } } };
    };
    const store = createConfigStore(input);
    input.plugins.p.ok = 9;
    input.plugins.p.nested.k = 9;
    expect(store.getPluginConfig('p')).toEqual({ ok: 1, nested: { k: 1 } });
  });

  it('plugins 字典上的危险键本身也被剥掉', () => {
    const poisoned = JSON.parse(
      '{"name":"T","logLevel":"error","plugins":{"keep":{"ok":1},"__proto__":{"injected":1},"constructor":{"x":1}}}',
    );
    const snap = createConfigStore(poisoned).getAll().plugins;
    expect(Object.getPrototypeOf(snap)).toBe(Object.prototype);
    expect(Object.hasOwn(snap, '__proto__')).toBe(false);
    expect(Object.hasOwn(snap, 'constructor')).toBe(false);
    expect(snap.keep).toEqual({ ok: 1 });
  });
});

describe('字典读写不落原型链', () => {
  it('getPluginConfig 对不存在的 id 返回空对象拷贝，不返回原型链值', () => {
    const store = emptyStore();
    const got = store.getPluginConfig('toString') as { leaked?: boolean };
    expect(got).toEqual({});
    expect(typeof got).not.toBe('function');
    got.leaked = true;
    expect(store.getPluginConfig('toString')).toEqual({});
  });

  it('get 只读文档自有的顶层键：经 host-config 读 constructor、toString、__proto__ 都交回 undefined，不抛错', () => {
    const { app } = track(hostedApp());
    const doc = app.bind({ hostConfig }).hostConfig.use;
    for (const key of ['constructor', 'toString', '__proto__']) expect(() => doc.get(key as never), key).not.toThrow();
    expect(['constructor', 'toString', '__proto__'].map(key => doc.get(key as never))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('servicePreferences 的 JSON 危险键与 set 危险键都不写入', () => {
    const poisoned = JSON.parse(
      '{"name":"T","logLevel":"error","plugins":{},"servicePreferences":{"llm":"a","__proto__":{"pollutedPref":"yes"},"constructor":"x"}}',
    );
    const store = createConfigStore(poisoned);
    const prefs = store.getServicePreferences();
    expect(Object.hasOwn(prefs, '__proto__')).toBe(false);
    expect(Object.hasOwn(prefs, 'constructor')).toBe(false);
    expect(prefs.llm).toBe('a');
    expect(Object.getPrototypeOf(prefs)).toBe(Object.prototype);

    store.setServicePreference('constructor', 'injected');
    store.setServicePreference('prototype', 'injected');
    store.setServicePreference('llm', 'plugin-llm');
    expect(Object.hasOwn(store.getServicePreferences(), 'constructor')).toBe(false);
    expect(store.getServicePreferences().llm).toBe('plugin-llm');
  });

  it('本插件偏好按实例 id 取段只认文档里自有的键：实例名与对象原型上的方法同名时读到空，写进它自己的段', () => {
    const store = createConfigStore({
      logLevel: 'error',
      plugins: {},
      pluginServicePreferences: { other: { llm: 'a' } },
    });
    expect(store.getServicePreferences({ for: 'toString' })).toEqual({});
    store.setServicePreference('llm', 'x', { for: 'toString' });
    expect(store.getServicePreferences({ for: 'toString' })).toEqual({ llm: 'x' });
    expect(Object.hasOwn(Object.prototype.toString, 'llm')).toBe(false);
  });

  it('pluginServicePreferences 读入时危险键与空段都不收', () => {
    const poisoned = JSON.parse(
      '{"name":"T","logLevel":"error","plugins":{},"pluginServicePreferences":{"__proto__":{"llm":"x"},' +
        '"a":{"llm":"b","constructor":"x"},"empty":{}}}',
    );
    const byPlugin = createConfigStore(poisoned).getAll().pluginServicePreferences ?? {};
    expect(byPlugin).toEqual({ a: { llm: 'b' } });
    expect(Object.getPrototypeOf(byPlugin)).toBe(Object.prototype);
  });
});

describe('watch', () => {
  it('返回退订闭包；退订后配置与密钥两个 provider 侧都停表，可再次订阅', () => {
    const base = { logLevel: 'error', plugins: {} };
    const stopped: string[] = [];
    let push!: (next: ConfigDocument) => void;
    const store = createConfigStore(
      base,
      {
        watch: onChange => {
          push = onChange;
          return () => void stopped.push('config');
        },
      },
      { values: {}, provider: { watch: () => () => void stopped.push('secrets') } },
    );
    const seen: number[] = [];
    const off = store.watch(() => seen.push(1));
    push({ ...base, logLevel: 'debug' });
    expect(seen).toHaveLength(1);
    expect(store.get('logLevel')).toBe('debug');
    off();
    expect(stopped).toEqual(['config', 'secrets']);
    expect(() => store.watch(() => {})).not.toThrow();
  });

  it('单订阅者：已有订阅时再 watch 抛错，不静默顶替；报错指向上一次 watch() 交回的退订函数', () => {
    const store = emptyStore();
    store.watch(() => {});
    expect(() => store.watch(() => {})).toThrow(
      new Error(
        'Only one config change subscriber is supported; call the function returned by the previous watch() before subscribing again',
      ),
    );
  });
});

describe('applyPluginConfig 按宿主的配置政策规范化提交（与配置同步同一份）', () => {
  const SCHEMA = {
    model: { type: 'string', label: 'M', default: 'm1' },
    timeoutMs: { type: 'number', label: 'T', default: 30000 },
    note: { type: 'string', label: 'N' },
    retry: { label: 'R', fields: { delayMs: { type: 'number', label: 'D', default: 100 } } },
  } as const;

  async function boot(section: Record<string, unknown>, opts?: { trimUnknownFields?: boolean }) {
    const warns: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...a: unknown[]) => void warns.push(a.map(String).join(' ')),
      error() {},
      child: () => logger,
    };
    const store = createConfigStore({ logLevel: 'error', plugins: { p: section } });
    const app = new App({ logger });
    apps.push(app);
    installHostConfig(app, store, opts);
    const seen: Record<string, unknown>[] = [];
    const definition = definePlugin({
      name: 'p',
      configSchema: SCHEMA,
      uses: { config },
      apply({ config: raw }) {
        seen.push(raw.use as Record<string, unknown>);
      },
    });
    await registerFromDoc(app, store, definition);
    return { app, store, seen, warns, host: app.bind({ hostConfig }).hostConfig.use };
  }

  it('三危险键作实例 id：返回被拒的 Promise，文案同按插件 id 取放的方法', async () => {
    const w = await boot({});
    for (const id of UNSAFE_IDS) {
      await expect(w.host.applyPluginConfig(id, {})).rejects.toThrow(new Error(`插件 id 不合法：${id}`));
    }
  });

  it('补默认值、裁掉 schema 外字段（含分组里的）：文档与运行态都没有它们，结果带回被裁的路径并 warn', async () => {
    const w = await boot({ model: 'm1', timeoutMs: 30000, retry: { delayMs: 100 } });

    const result = await w.host.applyPluginConfig('p', { model: 'm2', sneaky: 1, retry: { extra: true } });
    expect(result).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: ['sneaky', 'retry.extra'] });
    const expected = { model: 'm2', retry: { delayMs: 100 }, timeoutMs: 30000 };
    expect(w.store.getPluginConfig('p')).toEqual(expected);
    await pluginsSettled(w.app);
    expect(w.seen.at(-1)).toEqual(expected);
    expect(w.warns).toContain('配置同步：p 裁掉 schema 外字段 [sneaky, retry.extra]');
  });

  it('宿主保留未知字段（trimUnknownFields=false）：照样补默认值，schema 外字段留着，trimmed 为空', async () => {
    const w = await boot({ model: 'm1' }, { trimUnknownFields: false });

    const result = await w.host.applyPluginConfig('p', { model: 'm2', sneaky: 1 });
    expect(result).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: [] });
    expect(w.store.getPluginConfig('p')).toEqual({
      model: 'm2',
      sneaky: 1,
      timeoutMs: 30000,
      retry: { delayMs: 100 },
    });
    expect(w.warns).toEqual([]);
  });

  it('顶层为 null 的键是清空：有默认值的原地回到默认值，没有的删掉，键序不变', async () => {
    const w = await boot({ timeoutMs: 60000, note: 'x', model: 'm2', retry: { delayMs: 100 } });

    const result = await w.host.applyPluginConfig('p', {
      timeoutMs: null,
      note: null,
      model: 'm2',
      retry: { delayMs: 100 },
    });
    expect(result).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: [] });
    expect(w.store.getPluginConfig('p')).toEqual({ timeoutMs: 30000, model: 'm2', retry: { delayMs: 100 } });
    expect(Object.keys(w.store.getPluginConfig('p'))).toEqual(['timeoutMs', 'model', 'retry']);
  });

  it('规范化之后与文档、运行态都相同：changed 与 reloaded 都为 false（只多带 schema 外字段也算）', async () => {
    const w = await boot({ model: 'm1', timeoutMs: 30000, retry: { delayMs: 100 } });

    const result = await w.host.applyPluginConfig('p', { model: 'm1', sneaky: 1 });
    expect(result).toEqual({ status: 'applied', reloaded: false, changed: false, trimmed: ['sneaky'] });
    expect(w.seen).toHaveLength(1);
  });

  it('被拒时什么都不写，也不 warn', async () => {
    const w = await boot({ model: 'm1' });
    w.app.plugins.reload = () => false;

    const result = await w.host.applyPluginConfig('p', { model: 'm2', sneaky: 1 });
    expect(result).toEqual({ status: 'refused' });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm1' });
    expect(w.warns.filter(line => line.includes('裁掉'))).toEqual([]);
  });
});

describe('host-config 的 save 契约（installHostConfig 交给插件的那一份）', () => {
  function capture() {
    const errors: unknown[][] = [];
    const warns: unknown[][] = [];
    const infos: unknown[][] = [];
    const logger: Logger = {
      debug() {},
      info: (...args: unknown[]) => void infos.push(args),
      warn: (...args: unknown[]) => void warns.push(args),
      error: (...args: unknown[]) => void errors.push(args),
      child: () => logger,
    };
    return { errors, warns, infos, logger };
  }
  const docOf = (app: App) => app.bind({ hostConfig }).hostConfig.use;

  it('异步 provider：等到真正落盘才返回', async () => {
    let persisted = false;
    const { app } = track(
      hostedApp(
        {},
        {
          provider: {
            save: async () => {
              await new Promise(r => setTimeout(r, 20));
              persisted = true;
            },
          },
        },
      ),
    );
    await docOf(app).save();
    expect(persisted, '返回时持久化必须已完成').toBe(true);
  });

  it('provider 拒绝 → save 拒绝，不静默吞掉', async () => {
    const { app } = track(
      hostedApp(
        {},
        {
          provider: {
            save: async () => {
              throw new Error('disk full');
            },
          },
        },
      ),
    );
    await expect(docOf(app).save()).rejects.toThrow('disk full');
  });

  /** 进程里另一份 @aalis/core 的拒写类：类身份不同，名字相同 */
  class ForeignCopyRefusedError extends Error {
    override name = 'ConfigSaveRefusedError';
  }

  it.each([
    ['本包的拒写类', ConfigSaveRefusedError],
    ['另一份 core 的同名类', ForeignCopyRefusedError],
  ] as const)('provider 拒写（盘上有尚未生效的外部修改，%s）：只记一行告警、不带栈，调用方仍拿到拒绝', async (_label, Refused) => {
    const { errors, warns, logger } = capture();
    const { app } = track(
      hostedApp(
        {},
        {
          logger,
          provider: {
            save: () => {
              throw new Refused('配置文件有尚未生效的外部修改，为免覆盖已拒绝本次保存（/x/aalis.config.yaml）');
            },
          },
        },
      ),
    );
    await expect(docOf(app).save()).rejects.toBeInstanceOf(Refused);
    await new Promise(r => setTimeout(r, 0));
    expect(errors).toEqual([]);
    expect(warns).toEqual([
      ['配置未保存：配置文件有尚未生效的外部修改，为免覆盖已拒绝本次保存（/x/aalis.config.yaml）'],
    ]);
  });

  it.each([
    ['不注入 provider', undefined],
    ['provider 只提供 watch', { watch: () => () => {} }],
  ] as const)('宿主不持久化（%s）→ 立即完成，不记「配置已保存」', async (_label, provider) => {
    const { infos, logger } = capture();
    const { app } = track(hostedApp({}, { logger, provider }));
    await expect(docOf(app).save()).resolves.toBeUndefined();
    expect(infos.filter(([msg]) => msg === '配置已保存')).toEqual([]);
  });

  it('对照：provider 提供 save → 记「配置已保存」', async () => {
    const { infos, logger } = capture();
    const { app } = track(hostedApp({}, { logger, provider: { save: () => {} } }));
    await docOf(app).save();
    expect(infos.filter(([msg]) => msg === '配置已保存')).toEqual([['配置已保存']]);
  });

  it('不 await 也不 catch 的调用：同步 provider 抛错只记 error，不产生未处理拒绝', async () => {
    const { errors, logger } = capture();
    const { app } = track(
      hostedApp(
        {},
        {
          logger,
          provider: {
            save: () => {
              throw new Error('EACCES');
            },
          },
        },
      ),
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      void docOf(app).save();
      // unhandledRejection 在微任务排空后的下一轮才触发，等两轮宏任务
      await new Promise(r => setTimeout(r, 0));
      await new Promise(r => setTimeout(r, 0));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled, '裸调的失败不得逃成未处理拒绝').toEqual([]);
    expect(
      errors.map(args => `${String(args[0])} ${String(args[1])}`),
      '失败必须出声',
    ).toEqual(['配置保存失败: Error: EACCES']);
  });

  it('交给插件的那一份不带宿主的 persist / 文件监听 / 密钥换算；它的 watch 是订阅，不是宿主开文件监听的那一个', () => {
    const { app, store } = track(hostedApp());
    // 看提供者交出的实例本身：业务句柄是转发句柄，列不出成员
    const doc = app.bind({ services }).services.use.get(hostConfig) as unknown as Record<string, unknown>;
    const hostOnly = ['persist', 'hasSecretStore', 'resolvePluginConfig', 'splitPluginSecrets', 'commitSecrets'];
    // 名单里的确实都是宿主文档上的成员：改名之后这条断言不至于空过
    expect(hostOnly.filter(key => !(key in store))).toEqual([]);
    expect(hostOnly.filter(key => key in doc)).toEqual([]);
    expect(doc.watch).not.toBe(store.watch);
    expect(app.bind({ services }).services.use.inspect('host-config')).toMatchObject([
      { contextId: 'root', exclusive: true },
    ]);
  });
});

describe('host-config 的读法交出复制品（installHostConfig 交给插件的那一份）', () => {
  function world() {
    const w = track(
      hostedApp({
        plugins: { p: { known: 1, nested: { k: 1 }, list: [{ a: 1 }] } },
        disabledPlugins: ['q'],
        servicePreferences: { 'zz-svc': 'a' },
        pluginServicePreferences: { p: { 'zz-svc': 'b' } },
        'zz-key': { v: 1, list: [1] },
      }),
    );
    return { ...w, doc: w.app.bind({ hostConfig }).hostConfig.use, before: structuredClone(w.store.getAll()) };
  }

  it('getAll：改它（含嵌套）不影响文档', () => {
    const { store, doc, before } = world();
    const all = doc.getAll() as ConfigDocument;
    all.name = 'X';
    all.plugins.p.known = 2;
    (all.plugins.p.nested as { k: number }).k = 2;
    all.disabledPlugins!.push('p');
    all.servicePreferences!['zz-svc'] = 'z';
    all.pluginServicePreferences!.p['zz-svc'] = 'z';
    (all['zz-key'] as { list: number[] }).list.push(2);
    expect(store.getAll()).toEqual(before);
  });

  it('getPluginConfig：改它（含嵌套）不影响文档', () => {
    const { store, doc, before } = world();
    const section = doc.getPluginConfig('p');
    section.known = 2;
    (section.nested as { k: number }).k = 2;
    (section.list as Array<{ a: number }>)[0].a = 2;
    expect(store.getAll()).toEqual(before);
  });

  it('get 与 getServicePreferences：改它们不影响文档', () => {
    const { store, doc, before } = world();
    (doc.get('zz-key') as { list: number[] }).list.push(2);
    doc.get('plugins').p.known = 2;
    doc.get('disabledPlugins')!.push('p');
    doc.getServicePreferences()['zz-svc'] = 'z';
    doc.getServicePreferences({ for: 'p' })['zz-svc'] = 'z';
    expect(store.getAll()).toEqual(before);
  });
});

describe('启动偏好与文档的边界', () => {
  it('文档里的服务偏好在任何提供者上线前生效：后登记的低优先级提供者按偏好胜出', async () => {
    const svc = defineService<{ id: string }>('cs-pref');
    const { app } = track(hostedApp({ servicePreferences: { 'cs-pref': 'low' } }));
    const seen: string[] = [];
    await Promise.all(
      [
        definePlugin({
          name: 'high',
          uses: { provide },
          apply: ({ provide }) => void provide.use(svc, { id: 'high' }, { priority: 10 }),
        }),
        definePlugin({ name: 'low', uses: { provide }, apply: ({ provide }) => void provide.use(svc, { id: 'low' }) }),
        definePlugin({ name: 'consumer', uses: { svc }, apply: ({ svc }) => void seen.push(svc.use.id) }),
      ].map(definition => app.plugins.register(definition)),
    );
    await pluginsSettled(app);
    expect(seen).toEqual(['low']);
  });

  it('管理动作只改运行态：disable / enable / reload 之后文档与落盘次数都不变', async () => {
    let saves = 0;
    const { app, store } = track(
      hostedApp(
        { plugins: { p: { v: 1 } } },
        {
          provider: {
            save: () => {
              saves++;
            },
          },
        },
      ),
    );
    await registerFromDoc(app, store, definePlugin({ name: 'p', uses: { config }, apply() {} }));
    const before = structuredClone(store.getAll());

    expect(await app.plugins.disable('p')).toBe(true);
    expect(app.plugins.getPlugin('p')?.state).toBe('disabled');
    expect(await app.plugins.enable('p')).toBe(true);
    expect(await app.plugins.reload('p', { config: { v: 2 } })).toBe(true);
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 2 });

    expect(store.getAll()).toEqual(before);
    expect(saves).toBe(0);
  });

  it('按文档登记时文档与实例配置互不别名：apply 就地改嵌套值、事后改 entry.config 的嵌套值都不写进文档', async () => {
    type Nested = { nested: { k: number } };
    const { app, store } = track(hostedApp({ plugins: { 'probe-pkg:work': { tag: 'work', nested: { k: 1 } } } }));
    const def = definePlugin({
      name: 'probe-pkg',
      reusable: true,
      uses: { config },
      apply({ config: pluginConfig }) {
        (pluginConfig.use as Nested).nested.k = 2;
      },
    });
    expect(await registerFromDoc(app, store, def, 'probe-pkg:work')).toBe(true);
    expect(app.plugins.getPlugin('probe-pkg:work')?.state).toBe('active');
    const inDoc = () => store.getPluginConfig<Nested>('probe-pkg:work').nested.k;
    expect(inDoc(), 'apply 就地改不得写进文档').toBe(1);
    (app.plugins.getPlugin('probe-pkg:work')?.config as Nested).nested.k = 999;
    expect(inDoc(), '返回后改 entry.config 不得改文档').toBe(1);
  });
});

describe('插件配置段须为映射', () => {
  // 「没给配置」在文件里有三种写法：不写这一段、写 {}、留空（YAML 解析成 null）。留空与整份文件为空同一规则，读入时就是 {}。
  // 数组、字符串、数字是写错了：读入时报错点名那一段（启动失败，热重载搁置这次变更），不悄悄改形或换成默认值写回文件。
  // 写入文档的入口（setPluginConfig、applyPluginConfig）同一条规则，免得写进去的坏段让下次启动失败
  const wrong: Array<[string, unknown, string]> = [
    ['数组', [1, 2], 'array'],
    ['字符串', 'ab', 'string'],
    ['数字', 5, 'number'],
  ];
  const written: Array<[string, unknown]> = [
    ['数组', [1, 2]],
    ['字符串', 'ab'],
    ['数字', 5],
    ['null', null],
  ];

  it('留空的插件段与留空的 plugins 读入即 {}', () => {
    const store = createConfigStore({ logLevel: 'error', plugins: { a: null } } as never);
    expect(store.getAll().plugins).toEqual({ a: {} });
    expect(store.getPluginConfig('a')).toEqual({});
    expect(createConfigStore({ logLevel: 'error', plugins: null } as never).getAll().plugins).toEqual({});
  });

  it.each(wrong)('插件段是%s：读入时报错点名那一段', (_, section, kind) => {
    expect(() => createConfigStore({ logLevel: 'error', plugins: { a: section } } as never)).toThrow(
      `配置文档里的 plugins.a 不是映射（得到 ${kind}）`,
    );
  });

  it('plugins 本身是数组：读入时报错', () => {
    expect(() => createConfigStore({ logLevel: 'error', plugins: [] } as never)).toThrow(
      '配置文档里的 plugins 不是映射（得到 array）',
    );
  });

  it('热重载推来的插件段是数组：处理器拒收，文档不动', () => {
    const { store, push } = watched({ logLevel: 'error', plugins: { a: { v: 1 } } });
    expect(() => push({ logLevel: 'error', plugins: { a: [1, 2] } } as never)).toThrow('plugins.a');
    expect(store.getAll().plugins).toEqual({ a: { v: 1 } });
  });

  it.each(written)('host-config 的 setPluginConfig 收到%s：抛错，文档不动', (_, section) => {
    const w = track(hostedApp({ plugins: { a: { v: 1 } } }));
    const doc = w.app.bind({ hostConfig }).hostConfig.use;
    expect(() => doc.setPluginConfig('a', section as Record<string, unknown>)).toThrow(
      '插件 a 的配置须为映射，不能是 null、数组或标量',
    );
    expect(w.store.getPluginConfig('a')).toEqual({ v: 1 });
  });

  it.each(written)('host-config 的 applyPluginConfig 收到%s：拒绝，运行态与文档都不动', async (_, section) => {
    const w = track(hostedApp({ plugins: { a: { v: 1 } } }));
    await registerFromDoc(w.app, w.store, definePlugin({ name: 'a', apply() {} }));
    const doc = w.app.bind({ hostConfig }).hostConfig.use;
    await expect(doc.applyPluginConfig('a', section as Record<string, unknown>)).rejects.toThrow(
      '插件 a 的配置须为映射，不能是 null、数组或标量',
    );
    expect(w.app.plugins.getPlugin('a')?.config).toEqual({ v: 1 });
    expect(w.store.getPluginConfig('a')).toEqual({ v: 1 });
  });
});

describe('disabledPlugins 须为字符串列表', () => {
  // 停用名单是实例 id 的列表。留空（YAML 解析成 null）读入即 []；写成字符串、映射或列表里混了别的值是写错了，
  // 与插件段不是映射同一处置：读入时报错点名（启动失败，热重载搁置这次变更）。照收的话，字符串按子串判停用
  // （写 "@aalis/plugin-agent" 时 plugin-agent、agent 都算停用），启停开关与写成映射时的读取直接抛 TypeError
  const doc = (disabledPlugins: unknown) => ({ logLevel: 'error', plugins: {}, disabledPlugins }) as never;

  it('留空读入即 []，启停照常；停用两次只列一项', () => {
    const store = createConfigStore(doc(null));
    expect(store.isPluginDisabled('a')).toBe(false);
    store.setPluginEnabled('a', false);
    store.setPluginEnabled('a', false);
    expect(store.getAll().disabledPlugins).toEqual(['a']);
  });

  it.each([
    ['字符串', '@aalis/plugin-agent', '配置文档里的 disabledPlugins 不是列表（得到 string）'],
    ['映射', { a: 1 }, '配置文档里的 disabledPlugins 不是列表（得到 mapping）'],
    ['混了数字的列表', ['a', 2], '配置文档里的 disabledPlugins[1] 不是字符串（得到 number）'],
    ['有空项的列表', [null], '配置文档里的 disabledPlugins[0] 不是字符串（得到 empty）'],
  ])('写成%s：读入时报错点名', (_, value, message) => {
    expect(() => createConfigStore(doc(value))).toThrow(new Error(message));
  });

  it.each([
    ['文件里写了两遍', (store: ReturnType<typeof createConfigStore>) => store],
    [
      '经 set 写进来的有重复',
      (store: ReturnType<typeof createConfigStore>) => {
        store.set('disabledPlugins', ['x', 'a', 'x']);
        return store;
      },
    ],
  ])('同一个 id %s：启用时全部拿掉，之后不再停用它，落盘的名单里也没有它', async (_, prepare) => {
    const saved: ConfigDocument[] = [];
    const store = prepare(
      createConfigStore(doc(['x', 'a', 'x']), { save: snapshot => void saved.push(structuredClone(snapshot)) }),
    );
    store.setPluginEnabled('x', true);
    expect(store.isPluginDisabled('x')).toBe(false);
    await store.persist(NO_NOTES);
    expect(saved.at(-1)?.disabledPlugins).toEqual(['a']);
  });

  it('热重载推来的 disabledPlugins 是字符串：处理器拒收，文档不动', () => {
    const { store, push } = watched({ logLevel: 'error', plugins: {}, disabledPlugins: ['a'] });
    expect(() => push(doc('a'))).toThrow('disabledPlugins');
    expect(store.getAll().disabledPlugins).toEqual(['a']);
    expect(store.isPluginDisabled('a')).toBe(true);
  });
});

describe('服务偏好须为「服务名: 提供者」的映射', () => {
  // 全局偏好（servicePreferences）与各插件自己的偏好（pluginServicePreferences）写错形状，与插件段不是映射同一处置：
  // 读入时报错点名（启动失败，热重载搁置这次变更）。照收的话这一段当成没写，下一次保存就从文件里抹掉
  const doc = (extra: Record<string, unknown>) => ({ logLevel: 'error', plugins: {}, ...extra }) as never;

  it('留空读入即没有偏好；本插件偏好里留空的一段不留', () => {
    expect(createConfigStore(doc({ servicePreferences: null })).getServicePreferences()).toEqual({});
    expect(createConfigStore(doc({ pluginServicePreferences: null })).getAll().pluginServicePreferences).toEqual({});
    const store = createConfigStore(doc({ pluginServicePreferences: { a: null, b: { llm: 'x' } } }));
    expect(store.getAll().pluginServicePreferences).toEqual({ b: { llm: 'x' } });
  });

  it.each([
    ['全局偏好写成列表', { servicePreferences: ['llm'] }, 'servicePreferences 不是映射（得到 array）'],
    ['全局偏好写成一个值', { servicePreferences: 'llm' }, 'servicePreferences 不是映射（得到 string）'],
    ['全局偏好里有一项是数字', { servicePreferences: { llm: 3 } }, 'servicePreferences.llm 不是字符串（得到 number）'],
    ['全局偏好里有一项留空', { servicePreferences: { llm: null } }, 'servicePreferences.llm 不是字符串（得到 empty）'],
    [
      '全局偏好里有一项是映射',
      { servicePreferences: { llm: { id: 'x' } } },
      'servicePreferences.llm 不是字符串（得到 mapping）',
    ],
    ['本插件偏好写成列表', { pluginServicePreferences: ['a'] }, 'pluginServicePreferences 不是映射（得到 array）'],
    [
      '某个插件的偏好写成一个值',
      { pluginServicePreferences: { a: 'llm' } },
      'pluginServicePreferences.a 不是映射（得到 string）',
    ],
    [
      '某个插件的偏好里有一项是数字',
      { pluginServicePreferences: { a: { llm: 3 } } },
      'pluginServicePreferences.a.llm 不是字符串（得到 number）',
    ],
  ])('%s：读入时报错点名', (_, extra, message) => {
    expect(() => createConfigStore(doc(extra))).toThrow(new Error(`配置文档里的 ${message}`));
  });

  it('热重载推来的全局偏好是列表：处理器拒收，文档不动', () => {
    const { store, push } = watched({ logLevel: 'error', plugins: {}, servicePreferences: { llm: 'a' } });
    expect(() => push({ logLevel: 'error', plugins: {}, servicePreferences: ['llm'] } as never)).toThrow(
      'servicePreferences 不是映射',
    );
    expect(store.getServicePreferences()).toEqual({ llm: 'a' });
  });
});

describe('文档改动的订阅', () => {
  it('一轮通知里被前面的订阅方退订的，这一轮不再调', async () => {
    const store = emptyStore();
    const calls: string[] = [];
    let offLater = (): void => {};
    store.subscribe(() => {
      calls.push('先');
      offLater();
    });
    offLater = store.subscribe(() => void calls.push('后'));
    store.changed();
    await Promise.resolve();
    expect(calls).toEqual(['先']);
  });
});

describe('停机中的 applyPluginConfig', () => {
  it('停机开始之后一律 refused：与运行态相同的提交也不写文档、不落盘（还在关的、停用着的都一样）', async () => {
    const saved: unknown[] = [];
    const gate = deferred();
    const { app, store } = track(
      hostedApp(
        { plugins: { slow: { v: 1 }, off: { v: 1 } }, disabledPlugins: ['off'] },
        { provider: { save: () => void saved.push(1) } },
      ),
    );
    const slow = definePlugin({
      name: 'slow',
      uses: { lifecycle },
      apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => gate.promise),
    });
    await registerFromDoc(app, store, slow);
    await registerFromDoc(app, store, definePlugin({ name: 'off', apply() {} }));
    const host = app.bind({ hostConfig }).hostConfig.use;
    const stopping = app.stop();
    try {
      expect(app.plugins.getPlugin('slow')?.state).toBe('deactivating');
      expect(await host.applyPluginConfig('slow', { v: 1 })).toEqual({ status: 'refused' });
      expect(await host.applyPluginConfig('off', { v: 1 })).toEqual({ status: 'refused' });
      expect(saved).toEqual([]);
    } finally {
      gate.resolve();
      await stopping;
    }
  });
});
