import { type App, config, definePlugin, type Logger, lifecycle, type PluginDefinition, services } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import {
  handleConfigChanged,
  installConfigHotReload,
  reloadFromDocument,
  syncPluginDefaults,
  withPluginConfigSync,
} from '../../packages/core/src/config-sync.js';
import {
  type ConfigDocument,
  ConfigSaveRefusedError,
  type HostConfig,
  hostConfig,
} from '../../packages/core/src/index.js';
import { createPluginDiscovery, type PluginLoader } from '../../packages/core/src/plugin-discovery.js';
import { validateConfig } from '../../packages/schema-config/src/index.js';
import { hostedApp, NO_CONFIG_SYNC, registerFromDoc } from '../fixtures/app.js';
import { deferred } from '../helpers/deferred.js';
import { createInspectableApp } from '../helpers/inspectable-app.js';
import { rootActivation } from '../helpers/inspectable-kernel.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 配置同步政策 + 热重载编排（宿主层）
// defaultConfig 回填、按 configSchema 裁剪未知字段、watch → diff → reload。
// App 只持有各实例已生效的配置，政策与编排全在 config-sync。
// ════════════════════════════════════════════════════════════

/** 带配置文档的 App：store 就是宿主持有的那份文档（插件经 host-config 看到的也是它） */
function makeApp(pluginsConfig: Record<string, Record<string, unknown>>, disabledPlugins?: string[]) {
  return hostedApp({ plugins: pluginsConfig, disabledPlugins });
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 改动前的文档里一个配置段也没有：文档里现有的段都算这一次改动写进去的 */
const BLANK: ConfigDocument = { logLevel: 'error', plugins: {} };

/** 不发现任何插件的加载器：热重载登记后缀实例时取注册表里已登记的定义，用不到加载器 */
const NO_PLUGINS: PluginLoader = { discover: async () => [], load: async () => null };

const p1Module = definePlugin({
  name: 'p1',
  configSchema: { known: { type: 'number', label: 'K', default: 0 } },
  apply() {},
});

describe('加载前配置同步', () => {
  function fixture(trimUnknownFields = true, reload = true) {
    const definitions: PluginDefinition[] = [];
    const seen: Record<string, unknown>[] = [];
    const saved: unknown[] = [];
    const loader: PluginLoader = {
      discover: async () => definitions.map(d => ({ name: d.name, source: d.name })),
      load: async d => definitions.find(def => def.name === d.name) ?? null,
    };
    if (reload) loader.reload = loader.load;
    const { app, store } = hostedApp(
      {},
      {
        provider: {
          save: snapshot => {
            saved.push(structuredClone(snapshot));
          },
        },
      },
    );
    const discovery = createPluginDiscovery(
      app,
      loader,
      store,
      withPluginConfigSync(app, store, { trimUnknownFields }),
    );
    function add(name: string) {
      definitions.push(
        definePlugin({
          name,
          reusable: true,
          configSchema: {
            known: { type: 'number', label: 'K', default: 1 },
            nested: { label: 'N', fields: { filled: { type: 'number', label: 'F', default: 7 } } },
          },
          uses: { config },
          apply({ config: value }) {
            seen.push(structuredClone(value.use));
          },
        }),
      );
      store.setPluginConfig(name, { known: 2, unknown: true, nested: { typo: 'x' } });
      store.setPluginConfig(`${name}:other`, { known: 3, unknown: true });
    }
    return { app, store, discovery, loader, add, seen, saved };
  }
  /** 主实例与后缀实例谁先 apply 不作保证：按 known（主实例配的 2、后缀实例配的 3）排好再比 */
  const byKnown = (a: Record<string, unknown>, b: Record<string, unknown>) => Number(a.known) - Number(b.known);

  it('首次 apply、实例记录与持久化一致，主实例和后缀实例均只激活一次；首批只保存一次', async () => {
    const f = fixture();
    f.add('one');
    f.add('two');
    await f.discovery.loadAll();
    expect(f.seen).toHaveLength(4);
    expect(f.seen).toEqual(
      expect.arrayContaining([
        { known: 2, nested: { filled: 7 } },
        { known: 3, nested: { filled: 7 } },
      ]),
    );
    for (const { instanceId } of f.app.plugins.getStatus()) {
      expect(f.app.plugins.getPlugin(instanceId)?.config).toEqual(f.store.getPluginConfig(instanceId));
    }
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]).toMatchObject({
      plugins: {
        one: { known: 2, nested: { filled: 7 } },
        'one:other': { known: 3, nested: { filled: 7 } },
      },
    });
    await f.app.stop();
  });

  it('trimUnknownFields=false 在首次 apply 保留额外字段，同时补齐嵌套默认值', async () => {
    const f = fixture(false);
    f.add('one');
    await f.discovery.loadAll();
    expect(f.seen.toSorted(byKnown)).toEqual([
      { known: 2, unknown: true, nested: { typo: 'x', filled: 7 } },
      { known: 3, unknown: true, nested: { filled: 7 } },
    ]);
    await f.app.stop();
  });

  it('某个定义导入失败不重复激活已加载实例，批次结束仍保存已完成的规范化', async () => {
    const f = fixture();
    f.add('one');
    f.add('broken');
    const load = f.loader.load;
    f.loader.load = async (d, logger) => {
      if (d.name === 'broken') throw new Error('broken module');
      return load(d, logger);
    };
    await f.discovery.loadAll();
    expect(f.app.plugins.getPlugin('broken')).toBeUndefined();
    expect(f.seen).toHaveLength(2);
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]).toMatchObject({
      plugins: {
        one: { known: 2, nested: { filled: 7 } },
        broken: { known: 2, unknown: true, nested: { typo: 'x' } },
      },
    });
    await f.app.stop();
  });

  it('某个定义同步配置时抛错：只记该条、不登记它，同一批其余的照常同步、登记并落盘', async () => {
    const f = fixture();
    f.add('one');
    f.add('bad');
    const errors: string[] = [];
    f.app.logger.error = (...args: unknown[]) => void errors.push(args.map(String).join(' '));
    // 默认值写成了函数：补进配置后写进文档时拷贝不了
    const bad = definePlugin({
      name: 'bad',
      configSchema: { f: { type: 'string', label: 'F', default: (() => 'x') as never } },
      apply() {},
    });
    const load = f.loader.load;
    f.loader.load = async (d, logger) => (d.name === 'bad' ? bad : load(d, logger));
    await f.discovery.loadAll();
    expect(f.app.plugins.getPlugin('bad')).toBeUndefined();
    expect(f.app.plugins.getPlugin('one')?.state).toBe('active');
    expect(errors.filter(line => line.includes('"bad"'))).toHaveLength(1);
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]).toMatchObject({ plugins: { one: { known: 2, nested: { filled: 7 } } } });
    await f.app.stop();
  });

  it('异步落盘失败被记录，不重试整批或撤销已激活实例', async () => {
    let writes = 0;
    const { app, store } = hostedApp(
      { plugins: { p1: { known: 1, unknown: true } } },
      {
        provider: {
          save: () => {
            writes++;
            return Promise.reject(new Error('read only'));
          },
        },
      },
    );
    const prepared = withPluginConfigSync(app, store);
    const warns = captureWarnsOf(app);
    await createPluginDiscovery(
      app,
      { discover: async () => [{ name: p1Module.name, source: 'memory' }], load: async () => p1Module },
      store,
      prepared,
    ).loadAll();
    // 落盘是异步的，拒绝在后续微任务里才到：等一个宏任务再看告警
    await new Promise(r => setTimeout(r, 0));
    expect(writes).toBe(1);
    expect(warns.filter(w => w.includes('配置同步落盘失败'))).toHaveLength(1);
    expect(app.plugins.getPlugin('p1')?.state).toBe('active');
    expect(app.plugins.getPlugin('p1')?.config).toEqual({ known: 1 });
    await app.stop();
  });

  it('provider 拒写（盘上有尚未生效的外部修改）：只记一行告警、不带栈，与 host-config 的 save 同一口径', async () => {
    const warns: unknown[][] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warns.push(args),
      error() {},
      child: () => logger,
    };
    const { app, store } = hostedApp(
      { plugins: { p1: { known: 1, unknown: true } } },
      {
        logger,
        provider: {
          save: () => {
            throw new ConfigSaveRefusedError(
              '配置文件有尚未生效的外部修改，为免覆盖已拒绝本次保存（/x/aalis.config.yaml）',
            );
          },
        },
      },
    );
    const prepared = withPluginConfigSync(app, store);
    await createPluginDiscovery(
      app,
      { discover: async () => [{ name: p1Module.name, source: 'memory' }], load: async () => p1Module },
      store,
      prepared,
    ).loadAll();
    await new Promise(r => setTimeout(r, 0));
    expect(warns.filter(([msg]) => String(msg).includes('落盘'))).toEqual([
      ['配置同步未落盘：配置文件有尚未生效的外部修改，为免覆盖已拒绝本次保存（/x/aalis.config.yaml）'],
    ]);
    await app.stop();
  });

  it.each([true, false])('启动后 rescan 在首次 apply 前同步新定义和复用实例（reload=%s）', async reload => {
    const f = fixture(true, reload);
    await f.discovery.loadAll();
    expect(f.saved).toHaveLength(0);
    f.add('later');
    await f.discovery.rescan();
    expect(f.seen.toSorted(byKnown)).toEqual([
      { known: 2, nested: { filled: 7 } },
      { known: 3, nested: { filled: 7 } },
    ]);
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]).toMatchObject({ plugins: { later: { known: 2, nested: { filled: 7 } } } });
    await f.app.stop();
  });

  it('已登记的可复用模块，文档里新写进一个后缀段（不经热重载）：rescan 登记它时首次 apply 拿到的与文档里的都是规范化之后的', async () => {
    const f = fixture();
    f.add('one');
    await f.discovery.loadAll();
    f.seen.length = 0;
    f.store.setPluginConfig('one:late', { known: 4, unknown: true });
    expect(await f.discovery.rescan()).toEqual([]);
    const expected = { known: 4, nested: { filled: 7 } };
    expect(f.seen).toEqual([expected]);
    expect(f.store.getPluginConfig('one:late')).toEqual(expected);
    await f.app.stop();
  });

  it('宿主直接登记的可复用模块，冷启动时文档里已有它的后缀段：同样规范化之后再登记', async () => {
    const f = fixture();
    const hosted = definePlugin({
      name: 'hosted',
      reusable: true,
      configSchema: { known: { type: 'number', label: 'K', default: 1 } },
      uses: { config },
      apply({ config: value }) {
        f.seen.push(structuredClone(value.use));
      },
    });
    await f.app.plugins.register(hosted, { known: 1 });
    f.seen.length = 0;
    f.store.setPluginConfig('hosted:x', { unknown: true });
    await f.discovery.loadAll();
    expect(f.seen).toEqual([{ known: 1 }]);
    expect(f.store.getPluginConfig('hosted:x')).toEqual({ known: 1 });
    await f.app.stop();
  });

  it('在册模块的后缀段同步时抛错：只有那个实例登记不上，冷启动照常走完，别的插件照常加载', async () => {
    const f = fixture();
    // 默认值写成了函数：按它同步时抛错
    const broken = definePlugin({
      name: 'broken',
      reusable: true,
      configSchema: { known: { type: 'number', label: 'K', default: (() => 1) as never } },
      apply() {},
    });
    await f.app.plugins.register(broken, { known: 1 });
    f.store.setPluginConfig('broken:x', { known: 5 });
    f.add('one');
    await f.discovery.loadAll();
    expect(f.app.plugins.getStatus().map(status => status.instanceId)).toEqual(['broken', 'one', 'one:other']);
    expect(f.store.getPluginConfig('broken:x')).toEqual({ known: 5 });
    await f.app.stop();
  });

  it('给已登记的包换代码，文档里另有它还没登记的后缀段：换代码不动那一段，之后登记它时按新定义同步，新定义多出的字段不被旧定义的 schema 裁掉', async () => {
    const f = fixture();
    f.add('one');
    await f.discovery.loadAll();
    f.store.setPluginConfig('one:late', { known: 4, extra: 9 });
    f.loader.reload = async () =>
      definePlugin({
        name: 'one',
        reusable: true,
        configSchema: {
          known: { type: 'number', label: 'K', default: 1 },
          nested: { label: 'N', fields: { filled: { type: 'number', label: 'F', default: 7 } } },
          extra: { type: 'number', label: 'E', default: 5 },
        },
        apply() {},
      });
    expect(await f.discovery.reload('one')).toBe(true);
    expect(f.store.getPluginConfig('one:late')).toEqual({ known: 4, extra: 9 });
    expect(await f.discovery.rescan()).toEqual([]);
    expect(f.store.getPluginConfig('one:late')).toEqual({ known: 4, extra: 9, nested: { filled: 7 } });
    await f.app.stop();
  });

  it('新导入的一份同步时抛错、主实例已卸载而后缀实例还在册：文档里还没登记的后缀段按在册的定义规范化之后再登记', async () => {
    const f = fixture();
    f.add('one');
    await f.discovery.loadAll();
    await f.app.plugins.unload('one');
    f.seen.length = 0;
    f.store.setPluginConfig('one:late', { known: 4, unknown: true });
    // 默认值写成了函数：这一份同步时抛错，不登记
    f.loader.reload = async () =>
      definePlugin({
        name: 'one',
        reusable: true,
        configSchema: { known: { type: 'number', label: 'K', default: (() => 1) as never } },
        apply() {},
      });
    expect(await f.discovery.rescan()).toEqual([]);
    const expected = { known: 4, nested: { filled: 7 } };
    expect(f.seen).toEqual([expected]);
    expect(f.store.getPluginConfig('one:late')).toEqual(expected);
    await f.app.stop();
  });

  it('已登记的实例 rescan 时不再同步：配置段不动、不落盘，校验告警不重记', async () => {
    const f = fixture();
    f.add('one');
    await f.discovery.loadAll();
    const warns: string[] = [];
    f.app.logger.warn = (...args: unknown[]) => void warns.push(args.map(String).join(' '));
    // 只写文档、不重载：对齐运行态是热重载与 applyPluginConfig 的事
    f.store.setPluginConfig('one', { known: 'x', unknown: true, nested: { filled: 7 } });
    f.saved.length = 0;
    expect(await f.discovery.rescan()).toEqual([]);
    expect(f.store.getPluginConfig('one')).toEqual({ known: 'x', unknown: true, nested: { filled: 7 } });
    expect(f.saved).toEqual([]);
    expect(warns).toEqual([]);
    await f.app.stop();
  });
});

describe('syncPluginDefaults 政策', () => {
  it('trimUnknownFields=false：保留 schema 外字段', async () => {
    const { app, store } = makeApp({ p1: { known: 1, unknown: 'x' } });
    await app.plugins.register(p1Module);
    syncPluginDefaults(app, store, BLANK, { trimUnknownFields: false });
    expect(store.getPluginConfig('p1')).toEqual({ known: 1, unknown: 'x' });
    await app.stop();
  });

  it('裁掉字段时 warn 点名（含嵌套前缀），不静默', async () => {
    const mod = definePlugin({
      name: 'p7',
      configSchema: {
        keep: { type: 'number', label: 'K', default: 1 },
        g: { label: 'G', fields: { in: { type: 'number', label: 'I', default: 2 } } },
      },
      apply() {},
    });
    const { app, store } = makeApp({ p7: { keep: 1, junk: 'x', g: { in: 2, deepJunk: 'y' } } });
    const warned: string[] = [];
    const origWarn = app.logger.warn.bind(app.logger);
    app.logger.warn = (msg: string, ...rest: unknown[]) => {
      warned.push(String(msg));
      origWarn(msg, ...rest);
    };
    await app.plugins.register(mod);
    syncPluginDefaults(app, store, BLANK);
    const hit = warned.find(w => w.includes('裁掉 schema 外字段'));
    // 静默裁剪会让「字段被丢弃」与「用户没配」不可分辨——必须点名
    expect(hit).toContain('junk');
    expect(hit).toContain('g.deepJunk');
    await app.stop();
  });

  it('configSchema 是空对象的插件同没有 configSchema 的一样：配置段原样留着，不裁', async () => {
    const mod = definePlugin({ name: 'p4', configSchema: {}, apply() {} });
    const { app, store } = makeApp({ p4: { free: 1, nested: { x: true } } });
    await app.plugins.register(mod);
    syncPluginDefaults(app, store, BLANK);
    expect(store.getPluginConfig('p4')).toEqual({ free: 1, nested: { x: true } });
    await app.stop();
  });
});

describe('同步途中配置段被删掉的后缀实例：轮到它时不补回', () => {
  /** 文档里有 m:a 与 m:b 两段。校验 m:a 的配置时，字段自己的校验函数经 host-config 删掉 m:b 的段 */
  function setup() {
    const box: { host?: HostConfig } = {};
    const m = definePlugin({
      name: 'm',
      reusable: true,
      configSchema: {
        k: {
          type: 'number',
          label: 'K',
          default: 0,
          validate: value => {
            if (value === 7) box.host?.removePluginConfig('m:b');
            return undefined;
          },
        },
      },
      apply() {},
    });
    const { app, store } = hostedApp({ plugins: { m: { k: 1 }, 'm:a': { k: 7 }, 'm:b': {} } });
    box.host = app.bind({ hostConfig }).hostConfig.use;
    return { app, store, m };
  }

  it('热重载的同步', async () => {
    const { app, store, m } = setup();
    for (const id of ['m', 'm:a', 'm:b']) await registerFromDoc(app, store, m, id);
    syncPluginDefaults(app, store, BLANK);
    expect(store.get('plugins')).toEqual({ m: { k: 1 }, 'm:a': { k: 7 } });
    await app.stop();
  });

  it('登记前的同步', async () => {
    const { app, store, m } = setup();
    const loader = { discover: async () => [{ name: 'm', source: 'memory' }], load: async () => m };
    await createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store)).loadAll();
    expect(app.plugins.getStatus().map(status => status.instanceId)).toEqual(['m', 'm:a']);
    expect(store.get('plugins')).toEqual({ m: { k: 1 }, 'm:a': { k: 7 } });
    await app.stop();
  });
});

describe('配置热重载编排（watch → 同政策裁剪 → reload）', () => {
  it('等着卸载的后缀实例（配置段已删、卸载还没关完）：reloadFromDocument 不重载，也不记「正在重新加载」', async () => {
    const lines: string[] = [];
    const logger: Logger = { ...silentLogger(), info: (...a: unknown[]) => void lines.push(a.map(String).join(' ')) };
    const { app, store } = hostedApp({ plugins: { 'p:a': { known: 1 } } }, { logger });
    const cleaning = deferred();
    const release = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        reusable: true,
        configSchema: { known: { type: 'number', label: 'K', default: 0 } },
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            cleaning.resolve();
            return release.promise;
          });
        },
      }),
      { known: 1 },
      'p:a',
    );
    store.removePluginConfig('p:a');
    const unloading = app.plugins.unload('p:a');
    await cleaning.promise;
    expect(reloadFromDocument(app, store, 'p:a', '配置已变更')).toBeUndefined();
    expect(lines).toEqual([]);
    release.resolve();
    await unloading;
    await app.stop();
  });

  it('内核没受理这次重载（实例正在卸载、配置段还在）：reloadFromDocument 交回 false，不记「正在重新加载」', async () => {
    const lines: string[] = [];
    const logger: Logger = { ...silentLogger(), info: (...a: unknown[]) => void lines.push(a.map(String).join(' ')) };
    const { app, store } = hostedApp({ plugins: { p: { known: 1 } } }, { logger });
    const cleaning = deferred();
    const release = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        configSchema: { known: { type: 'number', label: 'K', default: 0 } },
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            cleaning.resolve();
            return release.promise;
          });
        },
      }),
      { known: 1 },
    );
    const unloading = app.plugins.unload('p');
    await cleaning.promise;
    store.setPluginConfig('p', { known: 2 });
    expect(reloadFromDocument(app, store, 'p', '配置已变更')).toBe(false);
    expect(lines).toEqual([]);
    release.resolve();
    await unloading;
    await app.stop();
  });

  it('服务偏好只应用文件里改了的：没变的那一项不改回管理动作在运行态设的偏好，改了的照常应用', async () => {
    let push: ((next: Record<string, unknown>) => void) | undefined;
    const { app, store } = hostedApp(
      { servicePreferences: { 'zz-svc': 'a' } },
      {
        provider: {
          watch: cb => {
            push = cb as (next: Record<string, unknown>) => void;
            return () => {};
          },
        },
      },
    );
    installConfigHotReload(app, store, createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC));
    const live = app.bind({ services }).services.use;
    // 管理动作只改运行态，文档里还是 a
    live.prefer('zz-svc', 'b');
    // 偏好的应用在热重载的同步段里，push 返回时已做完
    push?.({ logLevel: 'error', plugins: {}, servicePreferences: { 'zz-svc': 'a' }, zzOther: 1 });
    expect(live.preferred('zz-svc')).toBe('b');
    push?.({ logLevel: 'error', plugins: {}, servicePreferences: { 'zz-svc': 'c' }, zzOther: 1 });
    expect(live.preferred('zz-svc')).toBe('c');
    await app.stop();
  });

  it('watch 推送的快照裁剪 schema 外字段并 reload：apply 重跑且内置 config 拿到新值', async () => {
    let pushSnapshot: ((next: Record<string, unknown>) => void) | undefined;
    const { app, store } = hostedApp(
      { plugins: { p1: { known: 1 } } },
      {
        provider: {
          save: () => {},
          watch: cb => {
            pushSnapshot = cb as (next: Record<string, unknown>) => void;
            return () => {};
          },
        },
      },
    );
    let applies = 0;
    let seen: Readonly<Record<string, unknown>> | undefined;
    const mod = definePlugin({
      name: 'p1',
      configSchema: { known: { type: 'number', label: 'K', default: 0 } },
      uses: { config },
      apply({ config: cfg }) {
        applies++;
        seen = cfg.use;
      },
    });
    await registerFromDoc(app, store, mod);
    expect(app.plugins.getPlugin('p1')?.state).toBe('active');
    expect(applies).toBe(1);
    expect(seen).toEqual({ known: 1 });

    installConfigHotReload(app, store, createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC));

    // 模拟外部把 schema 外字段写进配置文件
    pushSnapshot?.({ logLevel: 'error', plugins: { p1: { known: 2, sneaky: true } } });
    // watch 回调同步进入 handleConfigChanged，它在首个 await 之前就发起了 reload；这次重建只绕微任务，pluginsSettled 等得到它落定
    await pluginsSettled(app);

    // 政策默认裁剪：sneaky 不应留在文档里（syncPluginDefaults 已写回文档）
    expect(store.getPluginConfig('p1')).toEqual({ known: 2 });
    // 只钉文档会假绿：去掉 reload 后同步政策仍会 setPluginConfig。
    // apply 次数与内置 config（即这次激活的 entry.config）才证明插件被重建且拿到新值。
    expect(applies).toBe(2);
    expect(seen).toEqual({ known: 2 });
    expect(app.plugins.getPlugin('p1')?.config).toEqual({ known: 2 });
    expect(app.plugins.getPlugin('p1')?.state).toBe('active');
    await app.stop();
  });

  it('配置相同不重载：按内容比，重新读入的文档是新造的对象也不算变', async () => {
    let pushSnapshot: ((next: Record<string, unknown>) => void) | undefined;
    let pushSecrets: ((next: Record<string, unknown>) => void) | undefined;
    const doc = () => ({
      logLevel: 'error',
      plugins: { plain: { list: [1, { a: -0 }], group: { b: 'x' } }, other: { since: '2020-01-01' } },
    });
    const { app, store } = hostedApp(doc(), {
      provider: {
        save: () => {},
        watch: cb => {
          pushSnapshot = cb as (next: Record<string, unknown>) => void;
          return () => {};
        },
      },
      secrets: {
        values: {},
        provider: {
          save: () => {},
          watch: cb => {
            pushSecrets = cb;
            return () => {};
          },
        },
      },
    });
    const applies = { plain: 0, other: 0 };
    for (const name of ['plain', 'other'] as const) {
      await registerFromDoc(app, store, definePlugin({ name, apply: () => void applies[name]++ }));
    }
    installConfigHotReload(app, store, createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC));

    // 只换了密钥文件：文档还是那一份
    pushSecrets?.({ unused: 1 });
    await pluginsSettled(app);
    expect(applies).toEqual({ plain: 1, other: 1 });

    // 配置文件重新读入，内容没变：都不重载
    pushSnapshot?.(doc());
    await pluginsSettled(app);
    expect(applies).toEqual({ plain: 1, other: 1 });
    await app.stop();
  });

  it('停用插件的配置段改了：热重载只换配置、保持停用，日志如实说明；启用时按新配置激活', async () => {
    let push: ((next: Record<string, unknown>) => void) | undefined;
    const { app, store } = hostedApp(
      { plugins: { p1: { known: 1 } }, disabledPlugins: ['p1'] },
      {
        provider: {
          save: () => {},
          watch: cb => {
            push = cb as (next: Record<string, unknown>) => void;
            return () => {};
          },
        },
      },
    );
    const seen: Record<string, unknown>[] = [];
    const mod = definePlugin({
      name: 'p1',
      configSchema: { known: { type: 'number', label: 'K', default: 0 } },
      uses: { config },
      apply({ config: value }) {
        seen.push(structuredClone(value.use));
      },
    });
    await registerFromDoc(app, store, mod);
    expect(app.plugins.getPlugin('p1')?.state).toBe('disabled');

    const infos: string[] = [];
    const origInfo = app.logger.info.bind(app.logger);
    app.logger.info = (msg: string, ...rest: unknown[]) => {
      infos.push(String(msg));
      origInfo(msg, ...rest);
    };
    const discovery = createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC);
    let reloading: Promise<void> = Promise.resolve();
    store.watch(previous => {
      reloading = handleConfigChanged(app, store, discovery, previous);
    });
    push?.({ logLevel: 'error', plugins: { p1: { known: 2 } }, disabledPlugins: ['p1'] });
    await reloading;

    expect(app.plugins.getPlugin('p1')?.state).toBe('disabled');
    expect(seen).toEqual([]);
    expect(infos.filter(m => m.includes('p1'))).toEqual(['插件 p1 配置已变更；插件已停用，启用时按新配置激活']);

    await app.plugins.enable('p1');
    expect(seen).toEqual([{ known: 2 }]);
    await app.stop();
  });

  describe('各实例的动作在发出的那一刻按当时的文档判：前一个动作的调用栈里改了后一个实例的，后一个照改过的来', () => {
    const SCHEMA = { known: { type: 'number', label: 'K', default: 0 } } as const;
    /**
     * a 先登记、第一次初始化不返回：热重载换它的配置时，取消信号在 reload 的调用栈里同步触发，监听里跑 `inside`。
     * b 后登记，它的动作排在 a 之后发出
     */
    async function reentered(disabledPlugins: string[], inside: (host: HostConfig) => unknown) {
      let push: ((next: Record<string, unknown>) => void) | undefined;
      const { app, store } = hostedApp(
        { plugins: { a: { known: 1 }, b: { known: 1 } }, disabledPlugins },
        {
          provider: {
            save: () => {},
            watch: cb => {
              push = cb as (next: Record<string, unknown>) => void;
              return () => {};
            },
          },
        },
      );
      let inner: unknown;
      const a = definePlugin({
        name: 'a',
        configSchema: SCHEMA,
        uses: { config, lifecycle },
        apply: ({ config: value, lifecycle }) =>
          value.use.known !== 1
            ? undefined
            : new Promise<void>(resolve => {
                lifecycle.use.signal.addEventListener('abort', () => {
                  resolve();
                  inner = inside(app.bind({ hostConfig }).hostConfig.use);
                });
              }),
      });
      const seen: unknown[] = [];
      const b = definePlugin({
        name: 'b',
        configSchema: SCHEMA,
        uses: { config },
        apply({ config: value }) {
          seen.push(structuredClone(value.use));
        },
      });
      void registerFromDoc(app, store, a);
      await registerFromDoc(app, store, b);
      installConfigHotReload(app, store, createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC));
      return { app, store, seen, push: (next: Record<string, unknown>) => push?.(next), inner: () => inner };
    }

    it('监听里提交了后一个实例的配置：它不再按文件里的重载，跑着的配置与文档一致', async () => {
      const w = await reentered([], host => host.applyPluginConfig('b', { known: 9 }));
      w.push({ logLevel: 'error', plugins: { a: { known: 2 }, b: { known: 2 } } });
      expect(await w.inner()).toMatchObject({ status: 'applied', changed: true });
      await pluginsSettled(w.app);
      expect(w.app.plugins.getPlugin('b')?.config).toEqual({ known: 9 });
      expect(w.store.getPluginConfig('b')).toEqual({ known: 9 });
      expect(w.seen.at(-1)).toEqual({ known: 9 });
      await w.app.stop();
    });

    it('监听里把文件刚从停用名单拿掉的后一个实例重新列进去：它不被启用，状态与文档一致', async () => {
      const w = await reentered(['b'], host => host.setPluginEnabled('b', false));
      expect(w.app.plugins.getPlugin('b')?.state).toBe('disabled');
      w.push({ logLevel: 'error', plugins: { a: { known: 2 }, b: { known: 1 } }, disabledPlugins: [] });
      await macrotask();
      await pluginsSettled(w.app);
      expect(w.store.isPluginDisabled('b')).toBe(true);
      expect(w.app.plugins.getPlugin('b')?.state).toBe('disabled');
      await w.app.stop();
    });
  });

  describe('停用名单以配置文件为准：这一轮新列进去的停用，拿掉的启用', () => {
    /**
     * 起 p1、p2 两个实例（doc 里各有配置段），记下各自每次 apply 拿到的配置与宿主这一层的 info 日志；push 推一份外部改过的文档并等这一轮
     * 热重载走完。failing 里的实例 apply 抛错
     */
    async function listed(disabledPlugins: string[], { failing = [] as string[] } = {}) {
      let emit: ((next: Record<string, unknown>) => void) | undefined;
      const { app, store } = hostedApp(
        { plugins: { p1: { known: 1 }, p2: { known: 1 } }, disabledPlugins },
        {
          provider: {
            save: () => {},
            watch: cb => {
              emit = cb as (next: Record<string, unknown>) => void;
              return () => {};
            },
          },
        },
      );
      const seen: Record<string, Array<Record<string, unknown>>> = { p1: [], p2: [] };
      for (const name of ['p1', 'p2']) {
        const definition = definePlugin({
          name,
          configSchema: { known: { type: 'number', label: 'K', default: 0 } },
          uses: { config },
          apply({ config: value }) {
            seen[name].push(structuredClone(value.use));
            if (failing.includes(name)) throw new Error('<起不来>');
          },
        });
        await registerFromDoc(app, store, definition);
      }
      const infos: string[] = [];
      const info = app.logger.info.bind(app.logger);
      app.logger.info = (msg: string, ...rest: unknown[]) => {
        infos.push(String(msg));
        info(msg, ...rest);
      };
      const discovery = createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC);
      let round: Promise<void> = Promise.resolve();
      store.watch(previous => {
        round = handleConfigChanged(app, store, discovery, previous);
      });
      const push = async (plugins: Record<string, Record<string, unknown>>, disabled: string[]) => {
        emit?.({ logLevel: 'error', plugins, disabledPlugins: disabled });
        await round;
      };
      const stateOf = (id: string) => app.plugins.getPlugin(id)?.state;
      return { app, seen, infos, push, stateOf };
    }
    const SAME = { p1: { known: 1 }, p2: { known: 1 } };

    it('新列进名单的实例停用，别的实例不重起；再从名单里拿掉：按当时的配置启用', async () => {
      const { app, seen, infos, push, stateOf } = await listed([]);
      expect([stateOf('p1'), stateOf('p2')]).toEqual(['active', 'active']);

      await push(SAME, ['p1']);
      expect([stateOf('p1'), stateOf('p2')]).toEqual(['disabled', 'active']);

      await push(SAME, []);
      expect([stateOf('p1'), stateOf('p2')]).toEqual(['active', 'active']);
      expect(seen).toEqual({ p1: [{ known: 1 }, { known: 1 }], p2: [{ known: 1 }] });
      expect(
        infos.filter(line => line.includes('配置已变更')),
        '配置没变的实例不记换配置的那一行',
      ).toEqual([]);
      await app.stop();
    });

    it('同一次改动里列进名单又改了配置段：停下之后只换配置，不带着新配置再起一次，日志如实说明', async () => {
      const { app, seen, infos, push, stateOf } = await listed([]);
      await push({ ...SAME, p1: { known: 2 } }, ['p1']);
      expect(stateOf('p1')).toBe('disabled');
      expect(seen.p1).toEqual([{ known: 1 }]);
      expect(app.plugins.getPlugin('p1')?.config).toEqual({ known: 2 });
      expect(infos.filter(m => m.includes('p1'))).toEqual(['插件 p1 配置已变更；插件已停用，启用时按新配置激活']);
      await app.stop();
    });

    it('同一次改动里从名单拿掉又改了配置段：只激活一次，起来就是新配置', async () => {
      const { app, seen, push, stateOf } = await listed(['p1']);
      expect(stateOf('p1')).toBe('disabled');
      await push({ ...SAME, p1: { known: 2 } }, []);
      expect(stateOf('p1')).toBe('active');
      expect(seen.p1).toEqual([{ known: 2 }]);
      await app.stop();
    });

    it('从名单拿掉的那一轮还没发出启用，下一轮又把它列了回去：前一轮不再启用它，状态与文档一致', async () => {
      const { app, seen, push, stateOf } = await listed(['p1']);
      const first = push({ p1: { known: 2 }, p2: { known: 1 } }, []);
      await push({ p1: { known: 3 }, p2: { known: 1 } }, ['p1']);
      await first;
      expect(stateOf('p1')).toBe('disabled');
      expect(app.plugins.getPlugin('p1')?.config).toEqual({ known: 3 });
      expect(seen.p1).toEqual([]);
      await app.stop();
    });

    it('名单没变的实例不碰：记着失败的不重试，管理动作停用了、名单里还没有的不被启用', async () => {
      const { app, seen, push, stateOf } = await listed([], { failing: ['p1'] });
      expect(stateOf('p1')).toBe('error');
      await app.plugins.disable('p2');

      await push(SAME, []);
      expect([stateOf('p1'), stateOf('p2')]).toEqual(['error', 'disabled']);
      expect(seen).toEqual({ p1: [{ known: 1 }], p2: [{ known: 1 }] });
      await app.stop();
    });

    it('停着的后缀实例，配置段与名单里它那一项一起删掉：卸载它，不借名单的变化把它起起来', async () => {
      let emit: ((next: Record<string, unknown>) => void) | undefined;
      const { app, store } = hostedApp(
        { plugins: { multi: {}, 'multi:b': {} }, disabledPlugins: ['multi:b'] },
        {
          provider: {
            save: () => {},
            watch: cb => {
              emit = cb as (next: Record<string, unknown>) => void;
              return () => {};
            },
          },
        },
      );
      const applied: string[] = [];
      const multi = definePlugin({
        name: 'multi',
        reusable: true,
        uses: { lifecycle },
        apply({ lifecycle }) {
          applied.push(lifecycle.use.id);
        },
      });
      await registerFromDoc(app, store, multi);
      await registerFromDoc(app, store, multi, 'multi:b');
      expect(app.plugins.getPlugin('multi:b')?.state).toBe('disabled');
      const discovery = createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC);
      let round: Promise<void> = Promise.resolve();
      store.watch(previous => {
        round = handleConfigChanged(app, store, discovery, previous);
      });

      emit?.({ logLevel: 'error', plugins: { multi: {} }, disabledPlugins: [] });
      await round;
      await pluginsSettled(app);
      expect(app.plugins.getPlugin('multi:b')).toBeUndefined();
      expect(applied).toEqual(['multi']);
      await app.stop();
    });
  });

  it('外部新增已登记模块的后缀实例：热重载按政策补默认值后直接登记，首次 apply 即带默认值', async () => {
    let push: ((next: Record<string, unknown>) => void) | undefined;
    const { app, store } = hostedApp(
      {},
      {
        provider: {
          save: () => {},
          watch: cb => {
            push = cb as (next: Record<string, unknown>) => void;
            return () => {};
          },
        },
      },
    );
    const seen: Record<string, unknown>[] = [];
    const multi = definePlugin({
      name: 'multi',
      reusable: true,
      configSchema: {
        port: { type: 'number', label: 'P', default: 8080 },
        server: { label: 'S', fields: { host: { type: 'string', label: 'H', default: 'localhost' } } },
      },
      uses: { config },
      apply({ config: value }) {
        seen.push(structuredClone(value.use));
      },
    });
    const prepared = withPluginConfigSync(app, store);
    const discovery = createPluginDiscovery(
      app,
      { discover: async () => [{ name: 'multi', source: 'memory' }], load: async () => multi },
      store,
      prepared,
    );
    await discovery.loadAll();
    installConfigHotReload(app, store, discovery);

    // 模拟外部编辑：给已登记的 reusable 模块加一个只写了半块嵌套组的实例
    push?.({
      logLevel: 'error',
      plugins: { multi: store.getPluginConfig('multi'), 'multi:b': { server: {} } },
    });
    // 不经热扫描：watch 回调同步进入重载，其间没有卸载与 reload 要等，登记在首个 await 前已完成，pluginsSettled 等到它激活
    await pluginsSettled(app);
    const expected = { port: 8080, server: { host: 'localhost' } };
    expect(store.getPluginConfig('multi:b')).toEqual(expected);
    expect(app.plugins.getPlugin('multi:b')?.state).toBe('active');
    expect(app.plugins.getPlugin('multi:b')?.config).toEqual(expected);
    // 主实例冷启动 apply 一次；后缀实例登记即带规范化后的配置，也只 apply 一次
    expect(seen).toEqual([expected, expected]);
    await app.stop();
  });

  describe('没有配置段的实例：后缀实例卸载、段重新出现时登记，正在关的主实例不碰', () => {
    /** slowToClose：这个实例的清理要等一会儿；给了 hold 就等到它兑现，关它的动作在那之前不返回 */
    function fixture(plugins: Record<string, Record<string, unknown>>, slowToClose?: string, hold?: Promise<void>) {
      let push: ((next: Record<string, unknown>) => void) | undefined;
      const saved: Array<{ plugins: Record<string, unknown> }> = [];
      const { app, store } = hostedApp(
        { plugins },
        {
          provider: {
            save: snapshot => {
              saved.push(structuredClone(snapshot));
            },
            watch: cb => {
              push = cb as (next: Record<string, unknown>) => void;
              return () => {};
            },
          },
        },
      );
      const multi = definePlugin({
        name: 'multi',
        reusable: true,
        configSchema: {
          port: { type: 'number', label: 'P', default: 8080 },
          tag: { type: 'string', label: 'T' },
        },
        uses: { config, lifecycle },
        apply({ config: cfg, lifecycle }) {
          applied.push(`${lifecycle.use.id} ${JSON.stringify(cfg.use)}`);
          if (lifecycle.use.id === slowToClose) lifecycle.use.onDispose(() => hold ?? sleep(150));
        },
      });
      /** 每次激活拿到的配置 */
      const applied: string[] = [];
      // 与 installConfigHotReload 同一接线（每次变更各起一轮，不排队），另外留住各轮重载的 Promise，等它们整段走完再断言
      const discovery = createPluginDiscovery(app, NO_PLUGINS, store, withPluginConfigSync(app, store));
      const rounds: Promise<void>[] = [];
      store.watch(previous => void rounds.push(handleConfigChanged(app, store, discovery, previous)));
      const edit = (next: Record<string, Record<string, unknown>>) => push?.({ logLevel: 'error', plugins: next });
      async function settled() {
        await Promise.all(rounds);
        await pluginsSettled(app);
      }
      async function fileChanged(next: Record<string, Record<string, unknown>>) {
        edit(next);
        await settled();
      }
      return { app, store, multi, saved, applied, rounds, edit, settled, fileChanged };
    }

    it('WebUI 新建后未能落盘的实例：修好配置文件后热重载将其卸载，不按默认值重建，也不写回文件', async () => {
      const f = fixture({ multi: { port: 8080 } });
      await registerFromDoc(f.app, f.store, f.multi);
      // 与 WebUI 建实例同一编排：先写文档再登记；随后落盘被拒，配置文件里没有这一段
      f.store.setPluginConfig('multi:b', { port: 9000, tag: 'mine' });
      await f.app.plugins.register(f.multi, { port: 9000, tag: 'mine' }, 'multi:b');
      expect(f.app.plugins.getPlugin('multi:b')?.state).toBe('active');

      await f.fileChanged({ multi: { port: 8080 } });
      expect(f.app.plugins.getPlugin('multi:b')).toBeUndefined();
      expect(f.store.get('plugins')).toEqual({ multi: { port: 8080 } });
      expect(f.saved.filter(s => Object.hasOwn(s.plugins, 'multi:b'))).toEqual([]);
      expect(f.app.plugins.getPlugin('multi')?.state).toBe('active');
      await f.app.stop();
    });

    it('WebUI 删除后未能落盘的实例：配置段仍在文件里，修好配置文件后热重载按文件重新登记', async () => {
      const f = fixture({ multi: { port: 8081 }, 'multi:b': { port: 9000, tag: 'mine' } });
      await registerFromDoc(f.app, f.store, f.multi);
      await registerFromDoc(f.app, f.store, f.multi, 'multi:b');
      // 与 WebUI 删实例同一编排：先卸载，再移除配置段与停用标记；随后落盘被拒，配置文件里仍有这一段
      await f.app.plugins.unload('multi:b');
      f.store.removePluginConfig('multi:b');
      f.store.setPluginEnabled('multi:b', true);
      expect(f.app.plugins.getPlugin('multi:b')).toBeUndefined();

      await f.fileChanged({ multi: { port: 8081 }, 'multi:b': { port: 9000, tag: 'mine' } });
      expect(f.app.plugins.getPlugin('multi:b')?.state).toBe('active');
      expect(f.app.plugins.getPlugin('multi:b')?.config).toEqual({ port: 9000, tag: 'mine' });
      await f.app.stop();
    });

    it('手动删掉配置段同一处理：后缀实例卸载；主实例没有配置段则按默认值重建（与冷启动一致）', async () => {
      const f = fixture({ multi: { port: 8081 }, 'multi:b': { port: 9000, tag: 'mine' } });
      await registerFromDoc(f.app, f.store, f.multi);
      await registerFromDoc(f.app, f.store, f.multi, 'multi:b');

      await f.fileChanged({});
      expect(f.app.plugins.getPlugin('multi:b')).toBeUndefined();
      expect(f.app.plugins.getPlugin('multi')?.config).toEqual({ port: 8080 });
      expect(f.saved.at(-1)?.plugins).toEqual({ multi: { port: 8080 } });
      await f.app.stop();
    });

    describe('主实例正在关', () => {
      /** 只有主实例，清理要等 finish 才返回；closing 是让它关的那个动作，deleted 时动作发出之后经文档删掉它的配置段 */
      async function closing(action: 'unload' | 'reload', deleted: boolean) {
        const gate = deferred();
        const f = fixture({ multi: { port: 8081 } }, 'multi', gate.promise);
        await registerFromDoc(f.app, f.store, f.multi);
        const done = Promise.resolve(f.app.plugins[action]('multi'));
        if (deleted) f.store.removePluginConfig('multi');
        await macrotask();
        expect(f.app.plugins.getPlugin('multi')?.state).toBe('deactivating');
        const finish = async () => {
          gate.resolve();
          await done;
          await f.settled();
        };
        return { ...f, finish };
      }

      it('卸载并删掉了配置，还没关完时文件别处改了：不按默认值把它的配置段写回来', async () => {
        const f = await closing('unload', true);
        f.edit({ other: { a: 1 } });
        await f.finish();
        expect(f.app.plugins.getPlugin('multi')).toBeUndefined();
        expect(f.store.get('plugins')).toEqual({ other: { a: 1 } });
        expect(f.saved.filter(s => Object.hasOwn(s.plugins, 'multi'))).toEqual([]);
      });

      it('重启途中，它的配置段早先删了：这一轮不碰它，照原来的配置起来', async () => {
        const f = await closing('reload', true);
        f.edit({ other: { a: 1 } });
        await f.finish();
        expect(f.store.get('plugins')).toEqual({ other: { a: 1 } });
        expect(f.applied).toEqual(['multi {"port":8081}', 'multi {"port":8081}']);
        await f.app.stop();
      });

      it('重启途中，配置段是这一次手改删掉的：照常按默认值补上，起来就是它', async () => {
        const f = await closing('reload', false);
        f.edit({});
        await f.finish();
        expect(f.store.get('plugins')).toEqual({ multi: { port: 8080 } });
        expect(f.applied.at(-1)).toBe('multi {"port":8080}');
        await f.app.stop();
      });

      it('重启途中，早先删掉的配置段这一次手改又写了回来：照文件的来', async () => {
        const f = await closing('reload', true);
        f.edit({ multi: { tag: 'x' } });
        await f.finish();
        expect(f.store.get('plugins')).toEqual({ multi: { port: 8080, tag: 'x' } });
        expect(f.app.plugins.getPlugin('multi')?.config).toEqual({ port: 8080, tag: 'x' });
        await f.app.stop();
      });
    });

    it('外部编辑器半截写入卸掉的实例，随下一次完整写入按文件重新登记', async () => {
      const f = fixture({ multi: { port: 8081 }, 'multi:b': { port: 9000, tag: 'mine' } });
      await registerFromDoc(f.app, f.store, f.multi);
      await registerFromDoc(f.app, f.store, f.multi, 'multi:b');

      await f.fileChanged({ multi: { port: 8081 } });
      expect(f.app.plugins.getPlugin('multi:b')).toBeUndefined();

      await f.fileChanged({ multi: { port: 8081 }, 'multi:b': { port: 9000, tag: 'mine' } });
      expect(f.app.plugins.getPlugin('multi:b')?.state).toBe('active');
      expect(f.app.plugins.getPlugin('multi:b')?.config).toEqual({ port: 9000, tag: 'mine' });
      await f.app.stop();
    });

    async function threeInstances(hold?: Promise<void>) {
      const f = fixture({ multi: { port: 1 }, 'multi:x': { port: 2 }, 'multi:b': { port: 3 } }, 'multi:x', hold);
      await registerFromDoc(f.app, f.store, f.multi);
      await registerFromDoc(f.app, f.store, f.multi, 'multi:x');
      await registerFromDoc(f.app, f.store, f.multi, 'multi:b');
      return f;
    }

    it('两轮重载交叠：前一轮还在等一个实例卸载时文件又删掉另一个，后者照样卸载，不带着默认值重新激活，也不写回文件', async () => {
      const f = await threeInstances();
      f.edit({ multi: { port: 1 }, 'multi:b': { port: 3 } });
      await f.fileChanged({ multi: { port: 1 } });

      expect(f.app.plugins.getStatus().map(s => s.instanceId)).toEqual(['multi']);
      expect(f.store.get('plugins')).toEqual({ multi: { port: 1 } });
      expect(f.saved.filter(s => Object.hasOwn(s.plugins, 'multi:b'))).toEqual([]);
      expect(f.applied).toEqual(['multi {"port":1}', 'multi:x {"port":2}', 'multi:b {"port":3}']);
      await f.app.stop();
    });

    it('前一轮正在重载别的实例时文件删掉两个实例：两个都卸载，不按文档里已经没有的配置段重载', async () => {
      const f = await threeInstances();
      // 前一轮：主实例换配置，在等它重新激活
      f.edit({ multi: { port: 5 }, 'multi:x': { port: 2 }, 'multi:b': { port: 3 } });
      // 后一轮：两个后缀实例都删掉，multi:x 的卸载要等一会儿
      await f.fileChanged({ multi: { port: 5 } });

      expect(f.app.plugins.getStatus().map(s => s.instanceId)).toEqual(['multi']);
      expect(f.applied).toEqual(['multi {"port":1}', 'multi:x {"port":2}', 'multi:b {"port":3}', 'multi {"port":5}']);
      await f.app.stop();
    });

    it('删掉的实例还没卸完文件又把它加了回来：卸完之后按当前文档重新登记', async () => {
      const f = await threeInstances();
      f.edit({ multi: { port: 1 } });
      await f.fileChanged({ multi: { port: 1 }, 'multi:b': { port: 3 } });

      expect(f.app.plugins.getStatus().map(s => s.instanceId)).toEqual(['multi', 'multi:b']);
      expect(f.applied).toEqual(['multi {"port":1}', 'multi:x {"port":2}', 'multi:b {"port":3}', 'multi:b {"port":3}']);
      await f.app.stop();
    });

    /** 让出若干轮宏任务等条件成立；一直不成立就返回，由后面的断言报错 */
    async function until(cond: () => boolean): Promise<void> {
      for (let i = 0; i < 100 && !cond(); i++) await macrotask();
    }

    it('删掉的实例还没卸完，这时经文档新写进另一段：它随那个实例卸完登记，首次 apply 拿到的与文档里的都是规范化之后的', async () => {
      const hold = deferred();
      const f = fixture({ multi: { port: 8080 }, 'multi:a': { port: 1 } }, 'multi:a', hold.promise);
      await registerFromDoc(f.app, f.store, f.multi);
      await registerFromDoc(f.app, f.store, f.multi, 'multi:a');
      f.edit({ multi: { port: 8080 } });
      f.store.setPluginConfig('multi:c', { typo: 1, tag: 'mine' });
      hold.resolve();
      await f.settled();
      const expected = { tag: 'mine', port: 8080 };
      expect(f.applied.at(-1)).toBe(`multi:c ${JSON.stringify(expected)}`);
      expect(f.store.getPluginConfig('multi:c')).toEqual(expected);
      expect(f.saved.at(-1)?.plugins).toEqual({ multi: { port: 8080 }, 'multi:c': expected });
      await f.app.stop();
    });

    it('一个实例重载时清理不返回：同一轮里别的实例照常重载，新出现的后缀实例照常登记；这一轮等它关完才算走完', async () => {
      const release = deferred();
      const f = await threeInstances(release.promise);
      let finished = false;
      try {
        f.edit({ multi: { port: 1 }, 'multi:x': { port: 20 }, 'multi:b': { port: 30 }, 'multi:c': { port: 4 } });
        void f.rounds[0].then(() => {
          finished = true;
        });
        await until(() => f.applied.length === 5);
        expect(f.applied.slice(3).sort()).toEqual(['multi:b {"port":30}', 'multi:c {"port":4}']);
        expect(f.app.plugins.getPlugin('multi:x')?.state).toBe('deactivating');
        expect(finished).toBe(false);
      } finally {
        release.resolve();
      }
      await f.settled();
      expect(f.applied.at(-1)).toBe('multi:x {"port":20}');
      await f.app.stop();
    });

    it('一个实例卸载时清理不返回：同一轮里别的实例照常卸载与重载', async () => {
      const release = deferred();
      const f = await threeInstances(release.promise);
      try {
        f.edit({ multi: { port: 5 } });
        await until(() => f.applied.length === 4 && !f.app.plugins.getPlugin('multi:b'));
        expect(f.app.plugins.getStatus().map(s => s.instanceId)).toEqual(['multi', 'multi:x']);
        expect(f.applied.at(-1)).toBe('multi {"port":5}');
      } finally {
        release.resolve();
      }
      await f.settled();
      expect(f.app.plugins.getStatus().map(s => s.instanceId)).toEqual(['multi']);
      await f.app.stop();
    });

    it('删掉的实例还没卸完文件又把它加了回来，同一轮删掉的另一个一直关不完：它卸完之后照样重新登记', async () => {
      const release = deferred();
      const f = await threeInstances(release.promise);
      try {
        f.edit({ multi: { port: 1 } });
        f.edit({ multi: { port: 1 }, 'multi:b': { port: 3 } });
        await until(() => f.applied.length === 4);
        expect(f.app.plugins.getPlugin('multi:b')?.state).toBe('active');
        expect(f.app.plugins.getPlugin('multi:x')?.state).toBe('deactivating');
      } finally {
        release.resolve();
      }
      await f.settled();
      expect(f.app.plugins.getStatus().map(s => s.instanceId)).toEqual(['multi', 'multi:b']);
      await f.app.stop();
    });

    it('重载途中开始停机：配置段已经删掉的实例不写回文件', async () => {
      const f = await threeInstances();
      f.edit({ multi: { port: 1 } });
      await f.app.stop();
      await f.settled();

      expect(f.store.get('plugins')).toEqual({ multi: { port: 1 } });
      expect(f.saved.filter(s => Object.hasOwn(s.plugins, 'multi:b'))).toEqual([]);
    });
  });

  it('停机时停止监听外部变更：provider 的退订被调用，停完之后可以重新订阅', async () => {
    let stops = 0;
    let push: (() => void) | undefined;
    const { app, store } = hostedApp(
      {},
      {
        provider: {
          watch: cb => {
            push = () => cb({ logLevel: 'error', plugins: {} });
            return () => {
              stops++;
            };
          },
        },
      },
    );
    installConfigHotReload(app, store, createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC));
    expect(push).toBeDefined();
    await app.stop();
    expect(stops).toBe(1);
    // 已退订：store 不再持有订阅者，可以重新订阅
    expect(() => store.watch(() => {})).not.toThrow();
  });

  it('停机开始之后推送的外部变更不触发重载：别的插件还在收尾、监听还没摘掉的这段时间也不', async () => {
    let push: (() => void) | undefined;
    const infos: string[] = [];
    const logger: Logger = {
      debug() {},
      info: (...args: unknown[]) => void infos.push(args.map(String).join(' ')),
      warn() {},
      error() {},
      child: () => logger,
    };
    const { app, store } = hostedApp(
      {},
      {
        logger,
        provider: {
          watch: cb => {
            push = () => cb({ logLevel: 'error', plugins: {} });
            return () => {};
          },
        },
      },
    );
    installConfigHotReload(app, store, createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC));
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let reached!: () => void;
    const draining = new Promise<void>(resolve => (reached = resolve));
    await app.plugins.register(
      definePlugin({
        name: 'zz-slow-drain',
        uses: { lifecycle },
        apply: caps =>
          void caps.lifecycle.use.onDispose(() => {
            reached();
            return held;
          }),
      }),
    );
    push?.();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(
      infos.filter(line => line.includes('检测到配置变更')),
      '运行中的推送照常重载',
    ).toHaveLength(1);

    const stopping = app.stop();
    await draining;
    push?.();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(infos.filter(line => line.includes('检测到配置变更'))).toHaveLength(1);
    release();
    await stopping;
  });

  it('热重载与发现时的配置同步反复做：根激活名下的登记不随次数增长', async () => {
    const store = createConfigStore({ logLevel: 'error', plugins: {} });
    const app = createInspectableApp({ logger: silentLogger() });
    const discovery = createPluginDiscovery(app, NO_PLUGINS, store, NO_CONFIG_SYNC);
    const { settle } = withPluginConfigSync(app, store);
    const held = () => rootActivation(app).resources.withdrawals.labels().length;
    await handleConfigChanged(app, store, discovery, BLANK);
    settle();
    const before = held();
    for (let i = 0; i < 5; i++) {
      await handleConfigChanged(app, store, discovery, BLANK);
      settle();
    }
    expect(held()).toBe(before);
    await app.stop();
  });
});

function captureWarnsOf(app: App): string[] {
  const warned: string[] = [];
  const origWarn = app.logger.warn.bind(app.logger);
  app.logger.warn = (msg: string, ...rest: unknown[]) => {
    warned.push(String(msg));
    origWarn(msg, ...rest);
  };
  return warned;
}

describe('配置结构校验（validateConfig 接线：只告警不拒载）', () => {
  const badMod = definePlugin({
    name: 'pv',
    configSchema: {
      port: { type: 'number', label: 'P', default: 8080 },
      mode: { type: 'select', label: 'M', default: 'a', options: [{ label: 'A', value: 'a' }] },
    },
    apply() {},
  });

  it('坏值 warn 点名（path + 期望），配置原样保留、插件不受影响', async () => {
    const { app, store } = makeApp({ pv: { port: 'abc' } });
    const warned = captureWarnsOf(app);
    await app.plugins.register(badMod);
    syncPluginDefaults(app, store, BLANK);
    const hit = warned.find(w => w.includes('配置校验'));
    const [issue] = validateConfig(badMod.configSchema, { port: 'abc', mode: 'a' });
    expect(hit).toContain('pv');
    expect(hit).toContain(`port: ${issue?.message}`);
    // 只告警不改值：坏值原样保留（校验器绝不参与取值链路）
    expect(store.getPluginConfig('pv').port).toBe('abc');
    expect(app.plugins.getStatus().find(s => s.instanceId === 'pv')?.state).toBe('active');
    await app.stop();
  });

  it('合法配置零告警（默认值合并后校验，缺省字段不误报）', async () => {
    const { app, store } = makeApp({ pv: {} });
    const warned = captureWarnsOf(app);
    await app.plugins.register(badMod);
    syncPluginDefaults(app, store, BLANK);
    expect(warned.find(w => w.includes('配置校验'))).toBeUndefined();
    await app.stop();
  });

  it('停用插件跳过校验（休眠配置的必填缺失不是噪音源）', async () => {
    const mod = definePlugin({
      name: 'pd',
      configSchema: { apiKey: { type: 'string', label: 'K', required: true } },
      apply() {},
    });
    const { app, store } = makeApp({ pd: {} }, ['pd']);
    const warned = captureWarnsOf(app);
    await registerFromDoc(app, store, mod);
    syncPluginDefaults(app, store, BLANK);
    expect(warned.find(w => w.includes('配置校验'))).toBeUndefined();
    await app.stop();
  });
  it('required 无 default 的缺失也告警（missing 与 invalid 都出声）', async () => {
    const mod = definePlugin({
      name: 'pm',
      configSchema: { apiKey: { type: 'string', label: 'K', required: true } },
      apply() {},
    });
    const { app, store } = makeApp({ pm: {} });
    const warned = captureWarnsOf(app);
    await app.plugins.register(mod);
    syncPluginDefaults(app, store, BLANK);
    const [issue] = validateConfig(mod.configSchema, {});
    expect(issue?.kind).toBe('missing');
    expect(warned.find(w => w.includes('配置校验'))).toContain(`apiKey: ${issue?.message}`);
    await app.stop();
  });

  it('加载前同步也校验：同步没改文档的实例照样记', async () => {
    const mod = definePlugin({
      name: 'pl',
      configSchema: { port: { type: 'number', label: 'P', required: true } },
      apply() {},
    });
    const { app, store } = makeApp({});
    const warned = captureWarnsOf(app);
    const announce = withPluginConfigSync(app, store).prepare(mod, 'pl');
    expect(warned, '交出之前不记日志').toEqual([]);
    announce(true);
    // 必填的数字没有默认值、也不写占位：同步没给它写配置段
    expect(store.getAll().plugins).toEqual({});
    const [issue] = validateConfig(mod.configSchema, {});
    expect(warned.find(w => w.includes('配置校验'))).toContain(`port: ${issue?.message}`);
    await app.stop();
  });

  describe('热重载：同步后的配置段与停用标记都与改动前相同的实例不再校验', () => {
    const needsKey = (name: string, withNote = true) =>
      definePlugin({
        name,
        configSchema: {
          port: { type: 'number', label: 'P', required: true },
          ...(withNote ? { note: { type: 'string', label: 'N', default: '' } } : {}),
        },
        apply() {},
      });
    const checked = (warned: string[]) => warned.filter(w => w.includes('配置校验'));

    it('只记配置变了的那一个；文档没变（只换了密钥文件）时一条不记', async () => {
      const { app, store } = makeApp({});
      const warned = captureWarnsOf(app);
      // bare 的 schema 只有没有默认值的必填数字，同步不给它写配置段：前后两份文档里都没有它
      await app.plugins.register(needsKey('bare', false));
      for (const name of ['kept', 'edited', 'rewritten']) await app.plugins.register(needsKey(name));
      syncPluginDefaults(app, store, BLANK);
      // 另外三个的配置段是这一次同步补出来的，与改动前不同
      expect(checked(warned)).toHaveLength(3);

      warned.length = 0;
      const previous = structuredClone(store.getAll());
      store.setPluginConfig('edited', { note: 'x' });
      // 文件里这一段被重写、少了带默认值的字段：同步补回之后与改动前相同
      store.setPluginConfig('rewritten', {});
      syncPluginDefaults(app, store, previous);
      expect(checked(warned)).toHaveLength(1);
      expect(checked(warned)[0]).toContain('edited');

      warned.length = 0;
      syncPluginDefaults(app, store, structuredClone(store.getAll()));
      expect(checked(warned)).toEqual([]);
      await app.stop();
    });

    it('比的是内存里改动前的文档：文件上的与同步后相同、内存里的不同时照记', async () => {
      const { app, store } = makeApp({});
      const warned = captureWarnsOf(app);
      await app.plugins.register(needsKey('p'));
      syncPluginDefaults(app, store, BLANK);
      warned.length = 0;
      // 内存里改过、没写进文件，文件按原样读回来：运行态从内存里那一份回到文件上这一份
      syncPluginDefaults(app, store, { ...structuredClone(store.getAll()), plugins: { p: { note: 'x' } } });
      expect(checked(warned)).toHaveLength(1);
      await app.stop();
    });

    it('停用着的实例经这一次启用：配置段没动也记', async () => {
      const { app, store } = makeApp({}, ['pa']);
      const warned = captureWarnsOf(app);
      await registerFromDoc(app, store, needsKey('pa'));
      syncPluginDefaults(app, store, BLANK);
      expect(checked(warned)).toEqual([]);

      const previous = structuredClone(store.getAll());
      store.setPluginEnabled('pa', true);
      syncPluginDefaults(app, store, previous);
      expect(checked(warned)).toHaveLength(1);
      expect(checked(warned)[0]).toContain('pa');
      await app.stop();
    });
  });
});
