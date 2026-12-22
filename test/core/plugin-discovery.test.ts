import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { withPluginConfigSync } from '../../packages/core/src/config-sync.js';
import {
  App,
  type ConfigDocument,
  config,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  type PluginDefinition,
  provide,
} from '../../packages/core/src/index.js';
import {
  createPluginDiscovery,
  moduleDefinitionOf,
  type PluginDescriptor,
  type PluginDiscoveryOptions,
  type PluginLoader,
} from '../../packages/core/src/plugin-discovery.js';
import { t as coreText } from '../../packages/core/src/texts.js';
import { resolveText, TextError, type TextRef } from '../../packages/schema-i18n/src/index.js';
import { NO_CONFIG_SYNC } from '../fixtures/app.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 宿主层的插件发现：冷启动登记完等到没有正在初始化的插件才返回，热扫描只等新登记的各自落定、只报真正登记的、
// 与冷启动同样收齐配置里的 name:suffix 实例；登记时各实例的配置与停用标记取自配置文档。经它登记的包声明要提供的服务按
// 加载器交来的包清单回答；发现了却没加载上的包，原因按包名问得到。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});
function world(doc: Partial<ConfigDocument> = {}, logger: Logger = silentLogger()) {
  const store = createConfigStore(doc);
  const app = new App({ logger });
  apps.push(app);
  return {
    app,
    store,
    discovery: (loader: PluginLoader) => createPluginDiscovery(app, loader, store, NO_CONFIG_SYNC),
  };
}
function memoryLoader(definitions: PluginDefinition[]): PluginLoader {
  return {
    async discover(): Promise<PluginDescriptor[]> {
      return definitions.map(d => ({ name: d.name, source: 'mem' }));
    },
    async load(desc) {
      return definitions.find(d => d.name === desc.name) ?? null;
    },
  };
}
function gated(name: string) {
  const entered = deferred();
  const gate = deferred();
  const definition = definePlugin({
    name,
    async apply() {
      entered.resolve();
      await gate.promise;
    },
  });
  return { definition, entered: entered.promise, release: gate.resolve };
}
const reusable = (name: string) => definePlugin({ name, reusable: true, apply() {} });
/** 不同步配置，只按先后记下交来同步的定义；收尾时调 `settle` */
const recordingSync = (prepared: PluginDefinition[], settle = () => {}): PluginDiscoveryOptions => ({
  prepare(definition) {
    prepared.push(definition);
    return () => {};
  },
  settle,
});
function recording() {
  const warnings: string[] = [];
  const errors: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => void errors.push(args.map(String).join(' ')),
    child: () => logger,
  };
  return { logger, warnings, errors };
}

describe('加载器的日志', () => {
  it('发现、导入与热扫描里的重新导入，交给加载器的都是 App 日志器下的 loader 子日志器', async () => {
    const children: string[] = [];
    const sink = { debug() {}, info() {}, warn() {}, error() {} };
    const loaderLogger: Logger = { ...sink, child: () => loaderLogger };
    const logger: Logger = {
      ...sink,
      child: scope => {
        children.push(scope);
        return scope === 'loader' ? loaderLogger : logger;
      },
    };
    const received: Array<[step: string, given: Logger]> = [];
    const first = definePlugin({ name: 'logged', apply() {} });
    const later = definePlugin({ name: 'logged-later', apply() {} });
    const found = [first];
    const { discovery } = world({}, logger);
    const driver = discovery({
      async discover(given) {
        received.push(['discover', given]);
        return found.map(definition => ({ name: definition.name, source: 'mem' }));
      },
      async load(_desc, given) {
        received.push(['load', given]);
        return first;
      },
      async reload(_desc, given) {
        received.push(['reload', given]);
        return later;
      },
    });
    await driver.loadAll();
    found.push(later);
    await driver.rescan();
    expect(children).toContain('loader');
    // 冷启动经 load 导入；热扫描里已登记的不再导入，新发现的经 reload 导入
    expect(received.map(([step]) => step)).toEqual(['discover', 'load', 'discover', 'reload']);
    expect(received.every(([, given]) => given === loaderLogger)).toBe(true);
  });
});

describe('冷启动：全部登记，等到没有正在初始化的插件才返回', () => {
  it('别处登记、还在初始化的插件也等它落定', async () => {
    const { app, discovery } = world();
    const g = gated('occupier');
    const occupying = app.plugins.register(g.definition);
    await g.entered;
    const booted = definePlugin({ name: 'booted', apply() {} });
    const loading = discovery(memoryLoader([booted])).loadAll();
    const statesAtResolve = loading.then(() => ['booted', 'occupier'].map(name => app.plugins.getPlugin(name)?.state));
    await new Promise(r => setTimeout(r, 10));
    g.release();
    expect(await statesAtResolve).toEqual(['active', 'active']);
    await occupying;
  });

  it('等完之后，挂在根激活的取消信号与插件状态通知上的监听都摘掉', async () => {
    const { app, discovery } = world();
    const { signal } = app.bind({ lifecycle }).lifecycle.use;
    const watch = app.plugins.watch;
    let watching = 0;
    vi.spyOn(app.plugins, 'watch').mockImplementation(listener => {
      const off = watch(listener);
      watching++;
      return () => {
        watching--;
        off();
      };
    });
    const g = gated('occupier');
    const occupying = app.plugins.register(g.definition);
    await g.entered;
    const loading = discovery(memoryLoader([])).loadAll();
    await macrotask();
    expect([getEventListeners(signal, 'abort').length, watching]).toEqual([1, 1]);
    g.release();
    await loading;
    expect([getEventListeners(signal, 'abort').length, watching]).toEqual([0, 0]);
    await occupying;
  });

  it('靠这一批里别的插件上线的服务才起的插件，返回时也已落定', async () => {
    const { app, discovery } = world();
    const late = defineService<object>('pd-late');
    // 提供者过一会儿才提供：依赖方登记时缺服务、不在它的登记里等，之后才起
    const provider = definePlugin({
      name: 'pd-provider',
      uses: { provide },
      async apply({ provide }) {
        await new Promise(r => setTimeout(r, 10));
        provide.use(late, {});
      },
    });
    const dependent = definePlugin({
      name: 'pd-dependent',
      uses: { late },
      async apply() {
        await new Promise(r => setTimeout(r, 30));
      },
    });
    await discovery(memoryLoader([dependent, provider])).loadAll();
    expect(app.plugins.getPlugin('pd-dependent')?.state).toBe('active');
  });

  it('初始化失败的插件回滚时清理不返回、一直显示正在关：冷启动照常返回，不被它挡住', async () => {
    const { app, discovery } = world();
    const held = deferred();
    const failing = definePlugin({
      name: 'pd-failing',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => held.promise);
        throw new Error('起不来');
      },
    });
    await discovery(memoryLoader([failing, definePlugin({ name: 'pd-fine', apply() {} })])).loadAll();
    expect(['pd-failing', 'pd-fine'].map(id => app.plugins.getPlugin(id)?.state)).toEqual(['deactivating', 'active']);
    held.resolve();
  });

  it('等着的时候开始停机：插件状态的通知不再来，停机关到根激活时返回', async () => {
    const { app, discovery } = world();
    const late = defineService<object>('pd-late-stop');
    const provider = definePlugin({
      name: 'pd-provider',
      uses: { provide },
      async apply({ provide }) {
        await new Promise(r => setTimeout(r, 10));
        provide.use(late, {});
      },
    });
    // 依赖方一直初始化到被停机打断：冷启动停在等它的那一步
    const dependent = definePlugin({
      name: 'pd-dependent',
      uses: { late, lifecycle },
      apply: ({ lifecycle }) =>
        new Promise<void>(resolve => lifecycle.use.signal.addEventListener('abort', () => resolve())),
    });
    let returned = false;
    const loading = discovery(memoryLoader([dependent, provider]))
      .loadAll()
      .then(() => {
        returned = true;
      });
    await vi.waitFor(() => expect(app.plugins.getPlugin('pd-provider')?.state).toBe('active'));
    await new Promise(r => setTimeout(r, 10));
    expect(returned).toBe(false);
    // 根激活的清理压着不放：冷启动在根激活开始关时就返回，不等停机做完
    const held = deferred();
    app.bind({ lifecycle }).lifecycle.use.onDispose(() => held.promise);
    let stopped = false;
    const stopping = app.stop().then(() => {
      stopped = true;
    });
    await loading;
    expect(stopped).toBe(false);
    held.resolve();
    await stopping;
  });

  it('没发现的插件留下的配置段（单实例与后缀实例）不登记、不告警：插件之后才被发现时，热扫描按这些段登记', async () => {
    const { logger, warnings } = recording();
    const { app, discovery } = world({ plugins: { late: { k: 1 }, 'late:x': { k: 2 } } }, logger);
    const definitions: PluginDefinition[] = [];
    const d = discovery(memoryLoader(definitions));
    await d.loadAll();
    expect(app.plugins.getPlugin('late')).toBeUndefined();
    expect(app.plugins.getPlugin('late:x')).toBeUndefined();
    // 插件可以晚到（如数据目录里自装、由别的插件接上的）：冷启动时找不到不等于没装
    definitions.push(definePlugin({ name: 'late', reusable: true, apply() {} }));
    await d.rescan();
    expect(app.plugins.getPlugin('late')?.config).toEqual({ k: 1 });
    expect(app.plugins.getPlugin('late:x')?.config).toEqual({ k: 2 });
    expect(warnings).toEqual([]);
  });

  it('发现途中开始了停机：加载器返回之后不再发起导入', async () => {
    const { app, discovery } = world();
    const found = deferred<PluginDescriptor[]>();
    const imported: string[] = [];
    const loading = discovery({
      discover: () => found.promise,
      async load(desc) {
        imported.push(desc.name);
        return definePlugin({ name: desc.name, apply() {} });
      },
    }).loadAll();
    await app.stop();
    found.resolve([{ name: 'a', source: 'mem' }]);
    await loading;
    expect(imported).toEqual([]);
  });

  it('导入途中开始了停机：在途的那一个照常等，余下的不再导入', async () => {
    const { app, discovery } = world();
    const held = deferred<PluginDefinition>();
    const imported: string[] = [];
    const loading = discovery({
      async discover() {
        return [
          { name: 'a', source: 'mem' },
          { name: 'b', source: 'mem' },
        ];
      },
      load(desc) {
        imported.push(desc.name);
        return desc.name === 'a' ? held.promise : Promise.resolve(definePlugin({ name: 'b', apply() {} }));
      },
    }).loadAll();
    let returned = false;
    void loading.then(() => {
      returned = true;
    });
    await macrotask();
    await app.stop();
    await macrotask();
    expect(returned, '在途的导入还没落定').toBe(false);
    held.resolve(definePlugin({ name: 'a', apply() {} }));
    await loading;
    expect(imported).toEqual(['a']);
  });
});

describe('热扫描', () => {
  it('别的插件还在初始化时照常返回：新登记的已落定，别的插件不等', async () => {
    const w = world();
    const { app } = w;
    const g = gated('occupier');
    const occupying = app.plugins.register(g.definition);
    await g.entered;
    const discovery = w.discovery(memoryLoader([definePlugin({ name: 'scanned', apply() {} })]));
    // 等了别的插件的话，200ms 后放行它，下面读到的就不是 activating
    const timer = setTimeout(() => g.release(), 200);
    expect(await discovery.rescan()).toEqual(['scanned']);
    expect(app.plugins.getPlugin('scanned')?.state).toBe('active');
    expect(app.plugins.getPlugin('occupier')?.state).toBe('activating');
    clearTimeout(timer);
    g.release();
    await occupying;
  });

  it('新登记的插件还在初始化时不返回，它落定之后才返回', async () => {
    const w = world();
    const g = gated('scanned-slow');
    const discovery = w.discovery(memoryLoader([g.definition]));
    let done = false;
    const scanning = discovery.rescan().finally(() => {
      done = true;
    });
    await g.entered;
    await macrotask();
    expect(done).toBe(false);
    g.release();
    expect(await scanning).toEqual(['scanned-slow']);
    expect(w.app.plugins.getPlugin('scanned-slow')?.state).toBe('active');
  });

  it('同一遍登记的主实例已起来、后缀实例还在初始化时不返回', async () => {
    const gate = deferred();
    const entered = deferred();
    const def = definePlugin({
      name: 'rs-slow-suffix',
      reusable: true,
      uses: { lifecycle },
      async apply({ lifecycle }) {
        if (lifecycle.use.id === 'rs-slow-suffix') return;
        entered.resolve();
        await gate.promise;
      },
    });
    const w = world({ plugins: { 'rs-slow-suffix:2': {} } });
    const discovery = w.discovery(memoryLoader([def]));
    let done = false;
    const scanning = discovery.rescan().finally(() => {
      done = true;
    });
    await entered.promise;
    await macrotask();
    expect(w.app.plugins.getPlugin('rs-slow-suffix')?.state).toBe('active');
    expect(done).toBe(false);
    gate.resolve();
    expect(await scanning).toEqual(['rs-slow-suffix']);
    expect(w.app.plugins.getPlugin('rs-slow-suffix:2')?.state).toBe('active');
  });

  it('core 拒收的（定义校验不过）不报进返回的名单；同一批里还登记了配置里的后缀实例时，名单仍与主实例逐项对应，被拒的主实例不因后缀实例登记上而报进去', async () => {
    const w = world({ plugins: { 'zz-accepted:two': {} } });
    const refused = { name: 'zz-refused', uses: { x: {} }, apply() {} } as unknown as PluginDefinition;
    const accepted = definePlugin({ name: 'zz-accepted', reusable: true, apply() {} });
    expect(await w.discovery(memoryLoader([refused, accepted])).rescan()).toEqual(['zz-accepted']);
    expect(w.app.plugins.getPlugin('zz-accepted:two')?.state).toBe('active');
  });

  it('插件在 apply 里触发热扫描不自锁', async () => {
    const w = world();
    const { app } = w;
    const discovery = w.discovery(memoryLoader([definePlugin({ name: 'late', apply() {} })]));
    let scanned: string[] | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'scanner',
        async apply() {
          scanned = await discovery.rescan();
        },
      }),
    );
    expect(scanned).toEqual(['late']);
    expect(app.plugins.getPlugin('late')?.state).toBe('active');
  });
});

describe('热重载登记配置里的后缀实例', () => {
  it('模块取注册表里已登记的定义，它的来源算不算撤掉了都照样登记，配置与停用标记取自文档；已注册的跳过，模块没登记的不登记、不告警', async () => {
    const { logger, warnings } = recording();
    const { app, store, discovery } = world({}, logger);
    // 模块不经加载器、直接登记：加载器什么也发现不到，定义只能从注册表取。来源算撤掉了的，如正在重新构建、入口文件暂时不在
    await app.plugins.register(definePlugin({ name: 'rs-hot', reusable: true, apply() {} }));
    const d = discovery({ ...memoryLoader([]), stale: () => true });
    store.setPluginConfig('rs-hot:a', { k: 1 });
    store.setPluginConfig('rs-hot:off', { k: 2 });
    store.setPluginEnabled('rs-hot:off', false);
    store.setPluginConfig('rs-gone:x', {});

    await d.registerConfiguredInstances();
    expect(app.plugins.getPlugin('rs-hot:a')?.state).toBe('active');
    expect(app.plugins.getPlugin('rs-hot:a')?.config).toEqual({ k: 1 });
    expect(app.plugins.getPlugin('rs-hot:off')?.state).toBe('disabled');
    expect(app.plugins.getPlugin('rs-gone:x')).toBeUndefined();

    await d.registerConfiguredInstances();
    expect(warnings).toEqual([]);
  });

  it('配置里给没声明 reusable 的插件写了后缀段：这一段不登记并记 error，主实例照常', async () => {
    const { logger, errors } = recording();
    const { app, discovery } = world({ plugins: { 'zz-solo:2': {} } }, logger);
    await app.plugins.register(definePlugin({ name: 'zz-solo', apply() {} }));
    await discovery(memoryLoader([])).registerConfiguredInstances();
    expect(app.plugins.getStatus().map(status => [status.instanceId, status.state])).toEqual([['zz-solo', 'active']]);
    expect(errors).toEqual(['插件 "zz-solo" 未声明 reusable，配置里的实例 "zz-solo:2" 不登记']);
  });

  it('新登记的后缀实例还在初始化时不返回，它落定之后才返回', async () => {
    const entered = deferred();
    const gate = deferred();
    const { app, store, discovery } = world();
    await app.plugins.register(
      definePlugin({
        name: 'rs-slow',
        reusable: true,
        uses: { lifecycle },
        async apply({ lifecycle }) {
          if (lifecycle.use.id !== 'rs-slow:a') return;
          entered.resolve();
          await gate.promise;
        },
      }),
    );
    store.setPluginConfig('rs-slow:a', {});
    let done = false;
    const registering = discovery(memoryLoader([]))
      .registerConfiguredInstances()
      .finally(() => {
        done = true;
      });
    await entered.promise;
    await macrotask();
    expect(done).toBe(false);
    gate.resolve();
    await registering;
    expect(app.plugins.getPlugin('rs-slow:a')?.state).toBe('active');
  });

  it('主实例已卸载、后缀实例还在册：新出现的后缀段取在册实例的定义照常登记', async () => {
    const { app, store, discovery } = world();
    await app.plugins.register(definePlugin({ name: 'rs-main', reusable: true, apply() {} }));
    const d = discovery(memoryLoader([]));
    store.setPluginConfig('rs-main:a', {});
    await d.registerConfiguredInstances();
    await app.plugins.unload('rs-main');

    store.setPluginConfig('rs-main:b', {});
    await d.registerConfiguredInstances();
    expect(app.plugins.getPlugin('rs-main:b')?.state).toBe('active');
  });

  it('同模块在册实例的定义不一致（主实例换过代码）：取主实例的', async () => {
    const { app, store, discovery } = world();
    const v1 = definePlugin({ name: 'rs-ver', reusable: true, apply() {} });
    const v2 = definePlugin({ name: 'rs-ver', reusable: true, apply() {} });
    await app.plugins.register(v1);
    const d = discovery(memoryLoader([]));
    store.setPluginConfig('rs-ver:a', {});
    await d.registerConfiguredInstances();
    // 换代码走 unload + register：rs-ver:a 仍是旧定义；rs-ver:c 以旧定义登记在主实例之后，
    // 注册表里主实例前后都有旧定义，按先到或后到取都会拿到 v1
    await app.plugins.unload('rs-ver');
    await app.plugins.register(v2);
    await app.plugins.register(v1, {}, 'rs-ver:c');

    store.setPluginConfig('rs-ver:b', {});
    await d.registerConfiguredInstances();
    expect(app.plugins.getPlugin('rs-ver:b')?.definition).toBe(v2);
  });
});

describe('按配置文档登记', () => {
  it('冷启动与热扫描都按实例 id 从文档取配置与停用标记，配置原样交给 core', async () => {
    const seen: Record<string, unknown> = {};
    const probe = (name: string) =>
      definePlugin({
        name,
        uses: { config },
        apply: ({ config }) => {
          seen[name] = config.use;
        },
      });
    const { app, store, discovery } = world({
      plugins: { a: { k: 1 }, b: { k: 2 }, c: { k: 3 } },
      disabledPlugins: ['b'],
    });
    await discovery(memoryLoader([probe('a'), probe('b')])).loadAll();
    expect(seen).toEqual({ a: { k: 1 } });
    expect(app.plugins.getPlugin('b')?.state).toBe('disabled');
    expect(app.plugins.getPlugin('b')?.config).toEqual({ k: 2 });

    store.setPluginEnabled('c', false);
    expect(await discovery(memoryLoader([probe('a'), probe('b'), probe('c')])).rescan()).toEqual(['c']);
    expect(app.plugins.getPlugin('c')?.state).toBe('disabled');
    expect(app.plugins.getPlugin('c')?.config).toEqual({ k: 3 });
  });
});

describe('每一项轮到它时才按文档判、取配置', () => {
  const plain = (name: string) => definePlugin({ name, apply() {} });

  it('登记同一批里前一个时文档变了（内核登记时读定义的字段，取值可以发起动作）：后面的照变了之后的配置与停用标记登记', async () => {
    const { app, store, discovery } = world({ plugins: { b: { k: 1 }, c: { k: 1 } } });
    let once = true;
    // 手写定义：apply 是取值函数，内核登记它时读
    const a = {
      name: 'a',
      get apply() {
        if (once) {
          once = false;
          store.setPluginConfig('b', { k: 2 });
          store.setPluginEnabled('c', false);
        }
        return () => {};
      },
    } as PluginDefinition;
    await discovery(memoryLoader([a, plain('b'), plain('c')])).loadAll();
    expect(app.plugins.getPlugin('b')?.config).toEqual({ k: 2 });
    expect(app.plugins.getPlugin('c')?.state).toBe('disabled');
  });

  it('登记前一个后缀实例时后一个的配置段被删掉：轮到它时段已不在，不登记', async () => {
    const { app, store, discovery } = world({ plugins: { 'p:a': {}, 'p:b': {} } });
    const p = {
      name: 'p',
      reusable: true,
      get apply() {
        // 主实例在册之后的头一次读，是登记 p:a 的时候
        if (app.plugins.getPlugin('p')) store.removePluginConfig('p:b');
        return () => {};
      },
    } as PluginDefinition;
    await discovery(memoryLoader([p])).loadAll();
    expect(app.plugins.getPlugin('p:a')?.state).toBe('active');
    expect(app.plugins.getPlugin('p:b')).toBeUndefined();
  });

  it('后缀实例备登记项时出错（定义的 configSchema 这一次读不了）：只记该条，主实例与别的实例照常，包不算没加载上', async () => {
    const { logger, errors } = recording();
    const { app, discovery } = world({ plugins: { 'p:a': {}, 'p:b': {} } }, logger);
    let reads = 0;
    // 读它的只有发现驱动：主实例、p:a、p:b 各一次
    const p = {
      name: 'p',
      reusable: true,
      get configSchema(): undefined {
        if (++reads === 2) throw new Error('schema 读不了');
        return undefined;
      },
      apply() {},
    } as PluginDefinition;
    const source = discovery(memoryLoader([p]));
    await source.loadAll();
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    expect(app.plugins.getPlugin('p:a')).toBeUndefined();
    expect(app.plugins.getPlugin('p:b')?.state).toBe('active');
    expect(errors).toEqual([expect.stringContaining('登记实例 "p:a" 失败')]);
    expect(source.loadFailure('p')).toBeUndefined();
  });
});

describe('插件名即包名', () => {
  /** 依次发现的条目：[描述符名（包名）, 来源, 它的入口导出的定义]；记下每个来源被导入的次数 */
  function entries(list: Array<[string, string, PluginDefinition]>) {
    const imports = new Map<string, number>();
    const loader: PluginLoader = {
      async discover() {
        return list.map(([name, source]) => ({
          name,
          source,
          manifest: { name, aalis: { service: { provides: [source] } } },
        }));
      },
      async load(desc) {
        imports.set(desc.source, (imports.get(desc.source) ?? 0) + 1);
        return list.find(([, source]) => source === desc.source)?.[2] ?? null;
      },
    };
    return { loader, imports };
  }

  it('定义名与描述符名（包名）不同：报错点名两样、拒载，不同步它的配置', async () => {
    const { logger, errors } = recording();
    const { app, store } = world({ plugins: { 'zz-other': { keep: 1 } } }, logger);
    const definition = definePlugin({
      name: 'zz-other',
      configSchema: { x: { type: 'number', label: 'X', default: 1 } },
      apply() {},
    });
    const { loader } = entries([['@zz/pkg', 'mem', definition]]);
    await createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store)).loadAll();
    expect(app.plugins.getPlugin('zz-other')).toBeUndefined();
    expect(store.getPluginConfig('zz-other')).toEqual({ keep: 1 });
    expect(errors).toEqual(['插件包 "@zz/pkg" 的定义 name 是 "zz-other"，必须与包名相同，已拒绝加载']);
  });

  it('包名带冒号（后缀实例的写法）：导入之前拒载并记下原因；同名的后缀实例照常归它的模块，那一段配置不交给这个包', async () => {
    const { logger, errors } = recording();
    const { app, store } = world({ plugins: { 'zz-multi:b': { apiKey: 'K' } } }, logger);
    const multi = definePlugin({ name: 'zz-multi', reusable: true, apply() {} });
    const { loader, imports } = entries([
      ['zz-multi:b', '/squatter', definePlugin({ name: 'zz-multi:b', apply() {} })],
      ['zz-multi', '/multi', multi],
    ]);
    const source = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await source.loadAll();
    expect(imports.get('/squatter')).toBeUndefined();
    expect(app.plugins.getPlugin('zz-multi:b')?.definition).toBe(multi);
    expect(app.plugins.getPlugin('zz-multi:b')?.config).toEqual({ apiKey: 'K' });
    expect(errors).toEqual([`插件包 "zz-multi:b" 已拒绝加载：${coreText('unusablePackageName').source}`]);
    expect(resolveText(source.loadFailure('zz-multi:b') as TextRef, ['en'])).toBe(
      'the package name cannot be a plugin name: it must not contain ":" and must not be "root", blank, or one of "__proto__" / "constructor" / "prototype"',
    );
  });

  it.each([
    'root',
    '',
    '  ',
    '__proto__',
    'constructor',
    'prototype',
  ])('包名是 %j（内核留给宿主根的、空白的、不能当配置文档的键的）：导入之前拒载并记下原因，不把它的配置段写进文档', async name => {
    const { logger, errors, warnings } = recording();
    const { app, store } = world({}, logger);
    const definition = definePlugin({
      name,
      configSchema: { x: { type: 'number', label: 'X', default: 1 } },
      apply() {},
    });
    const { loader, imports } = entries([[name, '/reserved', definition]]);
    const source = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await source.loadAll();
    expect(imports.get('/reserved')).toBeUndefined();
    expect(store.get('plugins')).toEqual({});
    expect(warnings).toEqual([]);
    expect(errors).toEqual([`插件包 "${name}" 已拒绝加载：${coreText('unusablePackageName').source}`]);
    expect(source.loadFailure(name)).toBeDefined();
  });

  it('冷启动同一个名字发现了两份：只导入前一份，主实例与后缀实例都用它，配置段只按它的 schema 同步；告警点名两处来源', async () => {
    const { logger, warnings } = recording();
    const { app, store } = world({ plugins: { 'zz-same': { apiKey: 'k' }, 'zz-same:2': {} } }, logger);
    const ran: string[] = [];
    const copy = (from: string, configSchema: PluginDefinition['configSchema']) =>
      definePlugin({ name: 'zz-same', reusable: true, configSchema, apply: () => void ran.push(from) });
    const { loader, imports } = entries([
      ['zz-same', '/a', copy('a', { apiKey: { type: 'string', label: 'K' } })],
      ['zz-same', '/b', copy('b', { token: { type: 'string', label: 'T', default: 'from-b' } })],
    ]);
    await createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store)).loadAll();
    expect(app.plugins.getPlugin('zz-same:2')?.state).toBe('active');
    expect(ran).toEqual(['a', 'a']);
    expect(imports.get('/b')).toBeUndefined();
    expect(store.getPluginConfig('zz-same')).toEqual({ apiKey: 'k' });
    expect(warnings.filter(line => line.includes('zz-same'))).toEqual([
      '插件 "zz-same" 发现了两份（/a 与 /b），只加载前一份',
    ]);
  });

  it('同一个名字的两份里前面的没导入成（导入失败、定义名与包名不同）：照常导入后面那份，不告警两份', async () => {
    const { logger, warnings } = recording();
    const w = world({}, logger);
    const good = definePlugin({ name: 'zz-dup', apply() {} });
    const { loader } = entries([
      ['zz-dup', '/broken', definePlugin({ name: 'zz-dup', apply() {} })],
      ['zz-dup', '/renamed', definePlugin({ name: 'zz-renamed', apply() {} })],
      ['zz-dup', '/good', good],
    ]);
    const load = loader.load;
    loader.load = async (desc, logger) => {
      if (desc.source === '/broken') throw new Error('入口坏了');
      return load(desc, logger);
    };
    const discovery = w.discovery(loader);
    await discovery.loadAll();
    expect(w.app.plugins.getPlugin('zz-dup')?.definition).toBe(good);
    expect(discovery.declaredProvides('zz-dup')).toEqual(['/good']);
    expect(warnings.filter(line => line.includes('两份'))).toEqual([]);
  });

  it('热扫描：名字已由宿主直接登记，不导入同名包、告警；后缀实例用已登记的定义，loaded 为 false', async () => {
    const { logger, warnings } = recording();
    const w = world({ plugins: { 'zz-host:2': {} } }, logger);
    const ran: string[] = [];
    const copy = (from: string) => definePlugin({ name: 'zz-host', reusable: true, apply: () => void ran.push(from) });
    await w.app.plugins.register(copy('host'));
    const { loader, imports } = entries([['zz-host', 'mem', copy('pkg')]]);
    const discovery = w.discovery(loader);
    expect(await discovery.rescan()).toEqual([]);
    expect(imports.size).toBe(0);
    expect(w.app.plugins.getPlugin('zz-host:2')?.state).toBe('active');
    expect(ran).toEqual(['host', 'host']);
    expect(discovery.loaded('zz-host')).toBe(false);
    expect(warnings).toEqual(['插件 "zz-host" 已由宿主直接登记，跳过发现到的同名包']);
  });

  it('热扫描：已从这个包登记的不再导入，不告警，后缀实例用已登记的定义', async () => {
    const { logger, warnings } = recording();
    const w = world({}, logger);
    let version = 0;
    const ran: number[] = [];
    const discovery = w.discovery({
      async discover() {
        return [{ name: 'zz-loaded', source: 'mem' }];
      },
      async load() {
        const v = ++version;
        return definePlugin({ name: 'zz-loaded', reusable: true, apply: () => void ran.push(v) });
      },
    });
    await discovery.loadAll();
    w.store.setPluginConfig('zz-loaded:2', {});
    expect(await discovery.rescan()).toEqual([]);
    expect(version, '热扫描没有再导入').toBe(1);
    expect(w.app.plugins.getPlugin('zz-loaded:2')?.state).toBe('active');
    expect(ran).toEqual([1, 1]);
    expect(discovery.loaded('zz-loaded')).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('两次热扫描并发导入同一个包：只登记后开始导入的那一次，先开始的那一次不交给 core，不告警', async () => {
    const { logger, warnings } = recording();
    const w = world({}, logger);
    const late = deferred();
    let imports = 0;
    const discovery = w.discovery({
      async discover() {
        return [{ name: 'zz-twice', source: 'mem' }];
      },
      async load() {
        if (++imports === 2) await late.promise;
        return definePlugin({ name: 'zz-twice', apply() {} });
      },
    });
    const first = discovery.rescan();
    const second = discovery.rescan();
    expect(await first).toEqual([]);
    expect(w.app.plugins.getPlugin('zz-twice')).toBeUndefined();
    late.resolve();
    expect(await second).toEqual(['zz-twice']);
    expect(imports).toBe(2);
    expect(warnings).toEqual([]);
  });

  it('热扫描：从这个包登记的主实例卸载后（后缀实例还在册），照旧重新导入登记', async () => {
    const w = world({ plugins: { 'zz-unloaded:2': {} } });
    const { loader } = entries([
      ['zz-unloaded', 'mem', definePlugin({ name: 'zz-unloaded', reusable: true, apply() {} })],
    ]);
    const discovery = w.discovery(loader);
    await discovery.loadAll();
    await w.app.plugins.unload('zz-unloaded');
    expect(w.app.plugins.getPlugin('zz-unloaded:2')?.state).toBe('active');
    expect(discovery.loaded('zz-unloaded')).toBe(false);
    expect(await discovery.rescan()).toEqual(['zz-unloaded']);
    expect(discovery.loaded('zz-unloaded')).toBe(true);
  });

  it('热扫描：主实例卸载后重新导入的这一批里，新出现的后缀段用这一批新登记的定义，不取在册后缀实例的旧定义', async () => {
    const old = definePlugin({ name: 'zz-fresh', reusable: true, apply() {} });
    const fresh = definePlugin({ name: 'zz-fresh', reusable: true, apply() {} });
    const w = world({ plugins: { 'zz-fresh:a': {} } });
    let current = old;
    const discovery = w.discovery({
      discover: async () => [{ name: 'zz-fresh', source: 'mem' }],
      load: async () => current,
    });
    await discovery.loadAll();
    await w.app.plugins.unload('zz-fresh');
    current = fresh;
    w.store.setPluginConfig('zz-fresh:b', {});
    expect(await discovery.rescan()).toEqual(['zz-fresh']);
    expect(w.app.plugins.getPlugin('zz-fresh:a')?.definition).toBe(old);
    expect(w.app.plugins.getPlugin('zz-fresh')?.definition).toBe(fresh);
    expect(w.app.plugins.getPlugin('zz-fresh:b')?.definition).toBe(fresh);
  });

  it('拿后缀实例的 id 当包名查：以这个名字登记的是别的包的后缀实例时，loaded 为 false、取不到定义', async () => {
    const { app, discovery } = world({ plugins: { 'p:x': {} } });
    const d = discovery(memoryLoader([reusable('p'), reusable('p:x')]));
    await d.loadAll();
    expect(app.plugins.getPlugin('p:x')?.definition.name).toBe('p');
    expect([d.loaded('p'), d.loaded('p:x')]).toEqual([true, false]);
    expect(moduleDefinitionOf(app, 'p:x')).toBeUndefined();
  });
});

// 导入到登记之间隔着同一批里别的包的导入：这期间来源撤掉了的定义（加载器的 stale 说了算）不再登记
describe('导入之后来源撤掉了的定义', () => {
  const gone = definePlugin({
    name: 'zz-gone',
    configSchema: { n: { type: 'number', label: 'N', default: 1 } },
    apply() {},
  });
  const kept = definePlugin({ name: 'zz-kept', apply() {} });

  it.each(['loadAll', 'rescan'] as const)('%s：登记前问加载器，撤掉了的不登记、不同步配置', async method => {
    const w = world();
    const stale = new Set<PluginDefinition>();
    const gate = deferred();
    const prepared: PluginDefinition[] = [];
    const discovery = createPluginDiscovery(
      w.app,
      {
        async discover() {
          return [gone, kept].map(d => ({ name: d.name, source: 'mem' }));
        },
        // 导入 zz-kept 时卡住：这时 zz-gone 已导入、还没登记
        async load(desc) {
          if (desc.name === 'zz-gone') return gone;
          await gate.promise;
          return kept;
        },
        stale: definition => stale.has(definition),
      },
      w.store,
      recordingSync(prepared),
    );
    const running = discovery[method]();
    await macrotask();
    stale.add(gone);
    gate.resolve();
    await running;
    expect(w.app.plugins.getStatus().map(status => status.instanceId)).toEqual(['zz-kept']);
    expect(prepared).toEqual([kept]);
    expect(discovery.loaded('zz-gone')).toBe(false);
  });

  it('给已登记的包换代码：新定义导入出来时来源已撤掉，交回 false 并告警，在册的定义不动、配置不按新定义同步', async () => {
    const { logger, warnings } = recording();
    const w = world({}, logger);
    const v1 = definePlugin({ name: 'zz-gone', apply() {} });
    const stale = new Set<PluginDefinition>();
    const prepared: PluginDefinition[] = [];
    const discovery = createPluginDiscovery(
      w.app,
      {
        async discover() {
          return [{ name: 'zz-gone', source: 'mem' }];
        },
        async load() {
          return v1;
        },
        async reload() {
          stale.add(gone);
          return gone;
        },
        stale: definition => stale.has(definition),
      },
      w.store,
      recordingSync(prepared),
    );
    await discovery.loadAll();
    expect(await discovery.reload('zz-gone')).toBe(false);
    expect(w.app.plugins.getPlugin('zz-gone')?.definition).toBe(v1);
    expect(prepared).toEqual([v1]);
    expect(warnings).toEqual(['插件 "zz-gone" 的来源已撤掉，实例 "zz-gone" 不换上新导入的定义']);
  });

  // 同步配置时跑的外来代码（如 schema 里的 validate）、换代码时被叫停的实例的取消监听，都在交出下一个之前当场跑
  it('登记同一批里前面的那个时，外来代码撤掉了后面那个的来源：后面的不登记，不报进名单', async () => {
    const w = world();
    const stale = new Set<PluginDefinition>();
    const discovery = createPluginDiscovery(
      w.app,
      {
        discover: async () => [kept, gone].map(d => ({ name: d.name, source: 'mem' })),
        load: async desc => (desc.name === 'zz-gone' ? gone : kept),
        stale: definition => stale.has(definition),
      },
      w.store,
      { prepare: () => () => void stale.add(gone), settle() {} },
    );
    expect(await discovery.rescan()).toEqual(['zz-kept']);
    expect(w.app.plugins.getStatus().map(status => status.instanceId)).toEqual(['zz-kept']);
  });

  it('换代码途中，主实例的取消监听撤掉了新定义的来源：后面的实例不换上它，交回 false', async () => {
    const { logger, warnings } = recording();
    const w = world({ plugins: { 'zz-gone:x': {} } }, logger);
    const stale = new Set<PluginDefinition>();
    const next = reusable('zz-gone');
    const v1 = definePlugin({
      name: 'zz-gone',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        if (lifecycle.use.id !== 'zz-gone') return;
        return new Promise<void>(resolve => {
          lifecycle.use.signal.addEventListener('abort', () => {
            stale.add(next);
            resolve();
          });
        });
      },
    });
    const discovery = w.discovery({
      discover: async () => [{ name: 'zz-gone', source: 'mem' }],
      load: async () => v1,
      reload: async () => next,
      stale: definition => stale.has(definition),
    });
    const loading = discovery.loadAll();
    await macrotask();
    expect(await discovery.reload('zz-gone')).toBe(false);
    await loading;
    expect(w.app.plugins.getPlugin('zz-gone:x')?.definition).toBe(v1);
    expect(warnings).toEqual(['插件 "zz-gone" 的来源已撤掉，实例 "zz-gone:x" 不换上新导入的定义']);
  });

  // 加载器再导入一次交回的可以是同一个定义对象，包清单却是盘上现在的
  it.each([
    'reload',
    'rescan',
  ] as const)('%s 交回在册实例的那同一个定义对象，来源却已撤掉：包清单照旧按在册的那一次回答', async again => {
    const w = world({ plugins: { 'zz-gone:x': {} } });
    const shared = reusable('zz-gone');
    let provides = 'old';
    const discovery = w.discovery({
      discover: async () => [
        { name: 'zz-gone', source: 'mem', manifest: { aalis: { service: { provides: [provides] } } } },
      ],
      load: async () => shared,
      reload: async () => shared,
      stale: () => provides === 'new',
    });
    await discovery.loadAll();
    if (again === 'rescan') await w.app.plugins.unload('zz-gone');
    provides = 'new';
    await discovery[again]('zz-gone');
    expect(discovery.declaredProvides('zz-gone')).toEqual(['old']);
  });
});

describe('包清单声明要提供的服务', () => {
  /** 带包清单的条目：provides 写在 aalis.service.provides */
  const manifested = (name: string, provides: string[]): PluginDescriptor => ({
    name,
    source: 'mem',
    manifest: { name, aalis: { service: { provides } } },
  });

  it('经本来源登记的包按它的包清单回答（停用的也一样），后缀实例的插件名问到同一份；回答不重新发现，改返回值不影响下一次', async () => {
    const w = world({ plugins: { 'zz-decl:2': {} }, disabledPlugins: ['zz-decl'] });
    let discovered = 0;
    const discovery = w.discovery({
      async discover() {
        discovered++;
        return [manifested('zz-decl', ['zz-a', 'zz-b'])];
      },
      async load() {
        return definePlugin({ name: 'zz-decl', reusable: true, apply() {} });
      },
    });
    await discovery.loadAll();
    expect(w.app.plugins.getPlugin('zz-decl')?.state).toBe('disabled');
    expect(w.app.plugins.getPlugin('zz-decl:2')?.state).toBe('active');
    const declared = discovery.declaredProvides('zz-decl');
    expect(declared).toEqual(['zz-a', 'zz-b']);
    declared?.push('zz-c');
    expect(discovery.declaredProvides('zz-decl')).toEqual(['zz-a', 'zz-b']);
    expect(discovered).toBe(1);
  });

  it('经本来源登记、包清单没有声明或描述符不带包清单：为空；名字由宿主直接登记、来源里没有这个包：读不到包清单', async () => {
    const w = world();
    await w.app.plugins.register(definePlugin({ name: 'zz-hosted', apply() {} }));
    const discovery = w.discovery({
      async discover() {
        return [
          { name: 'zz-plain', source: 'mem', manifest: { name: 'zz-plain' } },
          { name: 'zz-bare', source: 'mem' },
          manifested('zz-hosted', ['zz-a']),
        ];
      },
      async load(desc) {
        return definePlugin({ name: desc.name, apply() {} });
      },
    });
    await discovery.loadAll();
    for (const name of ['zz-plain', 'zz-bare']) expect(discovery.declaredProvides(name), name).toEqual([]);
    for (const name of ['zz-hosted', 'zz-absent']) expect(discovery.declaredProvides(name), name).toBeUndefined();
  });

  it('同模块的实例全部卸载之后读不到包清单；装了新版的包、重扫之后读到新包清单', async () => {
    const w = world({ plugins: { 'zz-swap:2': {} } });
    let provides = ['zz-old'];
    const discovery = w.discovery({
      async discover() {
        return [manifested('zz-swap', provides)];
      },
      async load() {
        return definePlugin({ name: 'zz-swap', reusable: true, apply() {} });
      },
    });
    await discovery.loadAll();
    await w.app.plugins.unload('zz-swap');
    expect(discovery.declaredProvides('zz-swap'), '主实例卸载了，后缀实例还在册').toEqual(['zz-old']);
    await w.app.plugins.unload('zz-swap:2');
    expect(discovery.declaredProvides('zz-swap')).toBeUndefined();
    provides = ['zz-new'];
    expect(await discovery.rescan()).toEqual(['zz-swap']);
    expect(discovery.declaredProvides('zz-swap')).toEqual(['zz-new']);
  });
});

describe('给已登记的包换代码', () => {
  /** 一个可以换版的包：discover 交现在这一版的包清单，load 交第一版，reload 交现在这一版（null 是入口不是插件定义，Error 是导入失败） */
  function swappable(first: PluginDefinition, provides: string[] = []) {
    const pkg = { now: first as PluginDefinition | null | Error, provides, installed: true };
    const loader: PluginLoader = {
      async discover() {
        const manifest = { name: first.name, aalis: { service: { provides: pkg.provides } } };
        return pkg.installed ? [{ name: first.name, source: 'mem', manifest }] : [];
      },
      async load() {
        return first;
      },
      async reload() {
        if (pkg.now instanceof Error) throw pkg.now;
        return pkg.now;
      },
    };
    return { pkg, loader };
  }
  /** 一版定义：每次激活记下「版本:拿到的配置」 */
  function version(tag: string, ran: string[], configSchema: PluginDefinition['configSchema']) {
    return definePlugin({
      name: 'zz-hot',
      reusable: true,
      configSchema,
      uses: { config },
      apply: ({ config }) => void ran.push(`${tag}:${JSON.stringify(config.use)}`),
    });
  }
  const a = { a: { type: 'number', label: 'A', default: 0 } } as const;
  const ab = { ...a, b: { type: 'string', label: 'B', default: 'new' } } as const;

  it('主实例与后缀实例都按新定义重新激活，配置先按新定义的 schema 同步；包清单的声明跟着换', async () => {
    const ran: string[] = [];
    const { app, store } = world({ plugins: { 'zz-hot': { a: 1 }, 'zz-hot:2': { a: 2 } } });
    const { pkg, loader } = swappable(version('v1', ran, a), ['zz-old']);
    const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await discovery.loadAll();
    expect(ran.sort()).toEqual(['v1:{"a":1}', 'v1:{"a":2}']);

    ran.length = 0;
    pkg.now = version('v2', ran, ab);
    pkg.provides = ['zz-new'];
    expect(await discovery.reload('zz-hot')).toBe(true);
    expect(ran.sort()).toEqual(['v2:{"a":1,"b":"new"}', 'v2:{"a":2,"b":"new"}']);
    expect(store.getPluginConfig('zz-hot:2')).toEqual({ a: 2, b: 'new' });
    expect(discovery.loaded('zz-hot')).toBe(true);
    expect(discovery.declaredProvides('zz-hot')).toEqual(['zz-new']);
  });

  it('配置同步的收尾：登记与换代码都在等实例起来之前收一次；一个实例也没交出的那一批不收', async () => {
    const w = world();
    const first = gated('zz-hot');
    const { pkg, loader } = swappable(first.definition);
    let settled = 0;
    const discovery = createPluginDiscovery(
      w.app,
      loader,
      w.store,
      recordingSync([], () => settled++),
    );
    const loading = discovery.loadAll();
    await first.entered;
    expect(settled).toBe(1);
    first.release();
    await loading;
    expect(await discovery.rescan()).toEqual([]);
    // 配置里的后缀实例，它的定义没有声明 reusable：不登记
    w.store.setPluginConfig('zz-hot:2', {});
    await discovery.registerConfiguredInstances();
    expect(settled).toBe(1);

    const next = gated('zz-hot');
    pkg.now = next.definition;
    const reloading = discovery.reload('zz-hot');
    await next.entered;
    expect(settled).toBe(2);
    next.release();
    expect(await reloading).toBe(true);
    expect(settled).toBe(2);
  });

  it('配置段已删、还没卸载完的后缀实例：换代码不给它补回配置段', async () => {
    const held = deferred();
    const first = definePlugin({
      name: 'zz-hot',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        if (lifecycle.use.id === 'zz-hot:2') lifecycle.use.onDispose(() => held.promise);
      },
    });
    const { app, store } = world({ plugins: { 'zz-hot': { a: 1 }, 'zz-hot:2': { a: 2 } } });
    const { pkg, loader } = swappable(first);
    const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await discovery.loadAll();
    store.removePluginConfig('zz-hot:2');
    const unloading = app.plugins.unload('zz-hot:2');
    try {
      pkg.now = version('v2', [], ab);
      // 卸载在途的实例内核不受理重载，这一次换代码因此交回 false
      expect(await discovery.reload('zz-hot')).toBe(false);
      expect(store.get('plugins')).toEqual({ 'zz-hot': { a: 1, b: 'new' } });
    } finally {
      held.resolve();
      await unloading;
    }
  });

  it('配置段已删、卸载还没发出的后缀实例：换代码照常受理，不给它补回配置段', async () => {
    const { app, store } = world({ plugins: { 'zz-hot': { a: 1 }, 'zz-hot:2': { a: 2 } } });
    const { pkg, loader } = swappable(version('v1', [], a));
    const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await discovery.loadAll();
    store.removePluginConfig('zz-hot:2');
    const next = version('v2', [], ab);
    pkg.now = next;
    expect(await discovery.reload('zz-hot')).toBe(true);
    expect(app.plugins.getPlugin('zz-hot:2')?.definition).toBe(next);
    expect(store.get('plugins')).toEqual({ 'zz-hot': { a: 1, b: 'new' } });
  });

  it('主实例的清理还没返回时，后缀实例已经在跑新定义', async () => {
    const held = deferred();
    const first = definePlugin({
      name: 'zz-hot',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        if (lifecycle.use.id === 'zz-hot') lifecycle.use.onDispose(() => held.promise);
      },
    });
    const { pkg, loader } = swappable(first);
    const w = world({ plugins: { 'zz-hot:2': { a: 2 } } });
    const discovery = w.discovery(loader);
    await discovery.loadAll();

    const ran: string[] = [];
    pkg.now = version('v2', ran, a);
    let done = false;
    const reloading = discovery.reload('zz-hot').finally(() => {
      done = true;
    });
    await macrotask();
    try {
      expect(w.app.plugins.getPlugin('zz-hot')?.state).toBe('deactivating');
      expect([...ran]).toEqual(['v2:{"a":2}']);
      // 后缀实例已经换完，主实例还没落定：这一次换代码不返回
      expect(done).toBe(false);
    } finally {
      held.resolve();
      expect(await reloading).toBe(true);
    }
  });

  it.each([
    ['宿主直接登记的定义', false],
    ['经本驱动登记的另一个包的定义', true],
  ])('重载前一个实例时，它的取消监听把后一个换成了%s：后一个不换，记一条 warn，交回 false', async (_label, viaDriver) => {
    const { logger, warnings } = recording();
    const w = world({ plugins: { 'zz-hot:2': {} } }, logger);
    const other = definePlugin({ name: 'zz-other', reusable: true, apply() {} });
    const swapped = viaDriver ? other : definePlugin({ name: 'zz-hot', reusable: true, apply() {} });
    // 主实例一直在初始化：重载它时内核当场叫停，取消监听就在换代码的调用栈里跑
    const first = definePlugin({
      name: 'zz-hot',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        if (lifecycle.use.id !== 'zz-hot') return;
        return new Promise<void>(resolve => {
          lifecycle.use.signal.addEventListener('abort', () => {
            void w.app.plugins.reload('zz-hot:2', { definition: swapped });
            resolve();
          });
        });
      },
    });
    const next = definePlugin({ name: 'zz-hot', reusable: true, apply() {} });
    const discovery = w.discovery({
      ...memoryLoader([first, other]),
      reload: async () => next,
    });
    const loading = discovery.loadAll();
    await macrotask();
    expect(w.app.plugins.getPlugin('zz-hot')?.state).toBe('activating');
    expect(await discovery.reload('zz-hot')).toBe(false);
    await loading;
    expect(w.app.plugins.getPlugin('zz-hot')?.definition).toBe(next);
    expect(w.app.plugins.getPlugin('zz-hot:2')?.definition).toBe(swapped);
    expect(warnings).toEqual(['实例 "zz-hot:2" 在换代码途中已不是经插件来源登记的 "zz-hot"，不换上新导入的定义']);
  });

  it('给的名字是某个后缀实例的 id、盘上又有一个包叫这个名字：它不是已加载的包，不导入、交回 false', async () => {
    const { logger, warnings } = recording();
    const { app, store } = world({ plugins: { 'zz-hot:2': {} } }, logger);
    const hot = definePlugin({ name: 'zz-hot', reusable: true, apply() {} });
    const imported: string[] = [];
    const loader: PluginLoader = {
      async discover() {
        return [
          { name: 'zz-hot', source: 'hot' },
          { name: 'zz-hot:2', source: 'same-name-as-instance' },
        ];
      },
      async load(desc) {
        imported.push(desc.source);
        return desc.source === 'hot' ? hot : definePlugin({ name: 'zz-hot:2', apply() {} });
      },
    };
    const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await discovery.loadAll();
    expect(app.plugins.getPlugin('zz-hot:2')?.definition).toBe(hot);

    expect(await discovery.reload('zz-hot:2')).toBe(false);
    expect(imported).toEqual(['hot']);
    expect(warnings.filter(w => w.includes('"zz-hot:2"') && w.includes('不是经插件来源加载的'))).toHaveLength(1);
  });

  it('只同步换上新定义的实例的配置段：宿主以同名模块直接登记的后缀实例、别的模块还没登记的后缀段都不动', async () => {
    const { app, store } = world({ plugins: { 'zz-hot': { a: 1 }, 'zz-hot:own': { keep: 8 } } });
    const { pkg, loader } = swappable(version('v1', [], a));
    const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    const hosted = (name: string) => definePlugin({ name, reusable: true, configSchema: a, apply() {} });
    await app.plugins.register(hosted('zz-hot'), { keep: 8 }, 'zz-hot:own');
    await app.plugins.register(hosted('zz-other'));
    await discovery.loadAll();
    store.setPluginConfig('zz-other:late', { keep: 8 });

    pkg.now = version('v2', [], ab);
    expect(await discovery.reload('zz-hot')).toBe(true);
    expect(store.getPluginConfig('zz-hot')).toEqual({ a: 1, b: 'new' });
    expect(store.getPluginConfig('zz-hot:own')).toEqual({ keep: 8 });
    expect(store.getPluginConfig('zz-other:late')).toEqual({ keep: 8 });
  });

  it('停用着的实例换上新定义与文档里现在的配置、保持停用，启用时按它们起', async () => {
    const ran: string[] = [];
    const { app, store } = world({ plugins: { 'zz-hot': { a: 1 } }, disabledPlugins: ['zz-hot'] });
    const { pkg, loader } = swappable(version('v1', ran, a));
    const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await discovery.loadAll();
    pkg.now = version('v2', ran, a);
    store.setPluginConfig('zz-hot', { a: 2 });
    expect(await discovery.reload('zz-hot')).toBe(true);
    expect(app.plugins.getPlugin('zz-hot')?.state).toBe('disabled');
    await app.plugins.enable('zz-hot');
    expect(ran).toEqual(['v2:{"a":2}']);
  });

  it('换不成的各种情形都交回 false，在册的定义不动', async () => {
    const ran: string[] = [];
    const { logger, warnings, errors } = recording();
    const { app, store } = world({ plugins: { 'zz-hot': { a: 1 } } }, logger);
    const first = version('v1', ran, a);
    const { pkg, loader } = swappable(first);
    const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await discovery.loadAll();
    await app.plugins.register(definePlugin({ name: 'zz-hosted', apply() {} }));
    const unchanged = async (name: string) => {
      expect(await discovery.reload(name)).toBe(false);
      expect(app.plugins.getPlugin('zz-hot')?.definition).toBe(first);
    };

    // 宿主直接登记的、没登记的：不是经本来源加载的
    await unchanged('zz-hosted');
    await unchanged('zz-absent');
    expect(warnings).toEqual([
      '插件 "zz-hosted" 不是经插件来源加载的，无法重新导入',
      '插件 "zz-absent" 不是经插件来源加载的，无法重新导入',
    ]);

    pkg.now = new Error('语法错误');
    await unchanged('zz-hot');
    expect(errors).toEqual([expect.stringContaining('加载插件 "zz-hot" 失败: Error: 语法错误')]);

    pkg.now = null;
    await unchanged('zz-hot');

    pkg.now = definePlugin({ name: 'zz-renamed', apply() {} });
    await unchanged('zz-hot');
    expect(errors[1]).toBe('插件包 "zz-hot" 的定义 name 是 "zz-renamed"，必须与包名相同，已拒绝加载');

    // 按新定义的 schema 同步不了配置的（默认值写成了函数）不换，文档里的配置段不动
    pkg.now = version('v2', ran, { a: { type: 'number', label: 'A', default: (() => 0) as never } });
    await unchanged('zz-hot');
    expect(errors[2]).toContain('实例 "zz-hot" 换上新导入的定义失败:');
    expect(store.getPluginConfig('zz-hot')).toEqual({ a: 1 });

    pkg.installed = false;
    await unchanged('zz-hot');
    expect(warnings[2]).toBe('没有发现插件 "zz-hot" 的包，无法重新导入');
    expect(ran).toEqual(['v1:{"a":1}']);
  });

  it('后缀实例在册而新定义没声明 reusable：主实例换上新定义、这一批照样收尾，后缀实例不换、配置不同步、照旧在跑，记一条 warn，交回 false', async () => {
    const { logger, warnings } = recording();
    const { app, store } = world({ plugins: { 'zz-hot:2': {} } }, logger);
    const ran: string[] = [];
    const first = version('v1', ran, undefined);
    const { pkg, loader } = swappable(first);
    let settled = 0;
    const prepared: PluginDefinition[] = [];
    const sync = recordingSync(prepared, () => settled++);
    const discovery = createPluginDiscovery(app, loader, store, sync);
    await discovery.loadAll();
    const single = definePlugin({ name: 'zz-hot', apply() {} });
    pkg.now = single;
    settled = 0;
    ran.length = 0;
    prepared.length = 0;
    expect(await discovery.reload('zz-hot')).toBe(false);
    // 只同步了主实例的配置
    expect([settled, ran, prepared]).toEqual([1, [], [single]]);
    expect(app.plugins.getPlugin('zz-hot')).toMatchObject({ definition: single, state: 'active' });
    expect(app.plugins.getPlugin('zz-hot:2')).toMatchObject({ definition: first, state: 'active' });
    expect(warnings).toEqual(['插件 "zz-hot" 的新定义没有声明 reusable，实例 "zz-hot:2" 不换上它']);
  });

  it('同名的包发现了几份、头一份导入不成：与冷启动同一口径，换上头一份导入成的，再后面的不导入，每一份都重新导入；都不成才交回 false', async () => {
    const ran: string[] = [];
    const { app, store } = world();
    const later = { now: version('v1', ran, undefined) as PluginDefinition | Error };
    const imported: string[] = [];
    const importBy =
      (how: string) =>
      async ({ source }: { source: string }): Promise<PluginDefinition> => {
        imported.push(`${how} ${source}`);
        if (source === 'broken') throw new Error('头一份导入不成');
        if (source === 'last') return version('last', ran, undefined);
        if (later.now instanceof Error) throw later.now;
        return later.now;
      };
    const loader: PluginLoader = {
      discover: async () =>
        ['broken', 'mem', ...(later.now instanceof Error ? [] : ['last'])].map(source => ({
          name: 'zz-hot',
          source,
          manifest: { name: 'zz-hot', aalis: { service: { provides: [source] } } },
        })),
      load: importBy('load'),
      reload: importBy('reload'),
    };
    const discovery = createPluginDiscovery(app, loader, store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    expect(ran).toEqual(['v1:{}']);

    const second = version('v2', ran, undefined);
    later.now = second;
    imported.length = 0;
    expect(await discovery.reload('zz-hot')).toBe(true);
    expect(imported).toEqual(['reload broken', 'reload mem']);
    expect(app.plugins.getPlugin('zz-hot')).toMatchObject({ definition: second, state: 'active' });
    expect(discovery.loadFailure('zz-hot')).toBeUndefined();
    expect(discovery.declaredProvides('zz-hot')).toEqual(['mem']);

    expect(ran).toEqual(['v1:{}', 'v2:{}']);

    later.now = new Error('后一份也导入不成');
    expect(await discovery.reload('zz-hot')).toBe(false);
    expect(app.plugins.getPlugin('zz-hot')).toMatchObject({ definition: second, state: 'active' });
    expect(discovery.loadFailure('zz-hot')).toBe('后一份也导入不成');
  });
});

describe('没加载上的原因', () => {
  /** 照剧本答的加载器：按名字交回定义、null（入口不是插件定义）或抛出给的东西；reload 与 load 同一个剧本 */
  function scripted(script: Record<string, PluginDefinition | null | { throws: unknown }>): PluginLoader {
    const load: PluginLoader['load'] = async desc => {
      const outcome = script[desc.name];
      if (outcome && 'throws' in outcome) throw outcome.throws;
      return outcome ?? null;
    };
    return {
      async discover() {
        return Object.keys(script).map(name => ({ name, source: 'stub' }));
      },
      load,
      reload: load,
    };
  }
  const fine = (name: string): PluginDefinition => definePlugin({ name, apply() {} });
  /** 按它的 schema 同步不了配置的定义：默认值写成了函数 */
  const unsyncable = (name: string): PluginDefinition =>
    definePlugin({
      name,
      configSchema: { f: { type: 'string', label: 'F', default: (() => 'x') as never } },
      apply() {},
    });
  /** 原因按英文读者渲染：文字对象取英文，字符串（报错的 message）原样 */
  const inEnglish = (reason: string | TextRef | undefined) =>
    reason === undefined || typeof reason === 'string' ? reason : resolveText(reason, ['en']);

  it('导入抛错、入口不是插件定义、定义名与包名不同、备登记项时出错：各记下原因，宿主自己的话按读者的语言，备登记项出错的记 error；加载上的与没试过的没有', async () => {
    const { logger, errors } = recording();
    const { app, discovery } = world({}, logger);
    const source = discovery(
      scripted({
        'zz-throws': { throws: new Error('Cannot find module ./missing.js') },
        'zz-throws-text': { throws: '不是 Error 的东西' },
        'zz-throws-localized': { throws: new TextError(coreText('unsafePluginId', { id: 'zz-x' })) },
        'zz-no-default': null,
        'zz-misnamed': fine('zz-other'),
        // 手写定义：configSchema 读不了，备登记项时出错
        'zz-broken': {
          name: 'zz-broken',
          get configSchema(): never {
            throw new Error('schema 读不了');
          },
          apply() {},
        } as PluginDefinition,
        'zz-fine': fine('zz-fine'),
      }),
    );
    await source.loadAll();
    expect(source.loadFailure('zz-throws')).toBe('Cannot find module ./missing.js');
    expect(source.loadFailure('zz-throws-text')).toBe('不是 Error 的东西');
    expect(inEnglish(source.loadFailure('zz-throws-localized'))).toBe('Invalid plugin id: zz-x');
    expect(inEnglish(source.loadFailure('zz-no-default'))).toBe(
      'the entry has no default export of a plugin definition',
    );
    expect(inEnglish(source.loadFailure('zz-misnamed'))).toBe(
      'the definition is named "zz-other", which differs from the package name',
    );
    expect(source.loadFailure('zz-broken')).toBe('schema 读不了');
    expect(errors).toContain('加载插件 "zz-broken" 失败: Error: schema 读不了');
    expect(app.plugins.getPlugin('zz-fine')?.state).toBe('active');
    expect(source.loadFailure('zz-fine')).toBeUndefined();
    expect(source.loadFailure('zz-never-seen')).toBeUndefined();
  });

  it('配置同步出错的（冷启动与换代码）：原因是那个错，之后的热扫描同步成了清掉', async () => {
    const { app, store } = world();
    const script: Parameters<typeof scripted>[0] = { 'zz-held': unsyncable('zz-held'), 'zz-fine': fine('zz-fine') };
    const source = createPluginDiscovery(app, scripted(script), store, withPluginConfigSync(app, store));
    const reason = expect.stringContaining('is not plain data: function');
    await source.loadAll();
    expect(source.loaded('zz-held')).toBe(false);
    expect(source.loadFailure('zz-held')).toEqual(reason);
    expect(source.loadFailure('zz-fine')).toBeUndefined();

    script['zz-held'] = fine('zz-held');
    expect(await source.rescan()).toEqual(['zz-held']);
    expect(source.loadFailure('zz-held')).toBeUndefined();

    script['zz-held'] = unsyncable('zz-held');
    expect(await source.reload('zz-held')).toBe(false);
    expect(source.loadFailure('zz-held')).toEqual(reason);
  });

  it('换代码时只有后缀实例同步出错：主实例换上新定义，交回 false，原因是后缀实例的那个错', async () => {
    const { app, store } = world({ plugins: { 'zz-multi:b': {} } });
    const multi = (): PluginDefinition => definePlugin({ name: 'zz-multi', reusable: true, apply() {} });
    const script: Parameters<typeof scripted>[0] = { 'zz-multi': multi() };
    let failing = false;
    const source = createPluginDiscovery(app, scripted(script), store, {
      prepare(_definition, instanceId) {
        if (failing && instanceId === 'zz-multi:b') throw new Error('zz-multi:b 同步不了');
        return () => {};
      },
      settle() {},
    });
    await source.loadAll();
    const next = multi();
    script['zz-multi'] = next;
    failing = true;
    expect(await source.reload('zz-multi')).toBe(false);
    expect(app.plugins.getPlugin('zz-multi')?.definition).toBe(next);
    expect(app.plugins.getPlugin('zz-multi:b')?.definition).not.toBe(next);
    expect(source.loadFailure('zz-multi')).toBe('zz-multi:b 同步不了');
  });

  it('之后的热扫描导入成了：原因清掉；还是不成的换成这一次的原因', async () => {
    const { discovery } = world();
    const script: Parameters<typeof scripted>[0] = {
      'zz-fixed': { throws: new Error('第一次') },
      'zz-still': { throws: new Error('第一次') },
    };
    const source = discovery(scripted(script));
    await source.loadAll();
    expect(source.loadFailure('zz-fixed')).toBe('第一次');
    script['zz-fixed'] = fine('zz-fixed');
    script['zz-still'] = null;
    expect(await source.rescan()).toEqual(['zz-fixed']);
    expect(source.loadFailure('zz-fixed')).toBeUndefined();
    expect(inEnglish(source.loadFailure('zz-still'))).toBe('the entry has no default export of a plugin definition');
  });

  it('给已登记的包换代码没换成：记下这一次的原因，在册的照旧；下一次换成了清掉', async () => {
    const { app, discovery } = world();
    const first = fine('zz-hot');
    const script: Parameters<typeof scripted>[0] = { 'zz-hot': first };
    const source = discovery(scripted(script));
    await source.loadAll();
    script['zz-hot'] = { throws: new Error('新代码有语法错误') };
    expect(await source.reload('zz-hot')).toBe(false);
    expect(source.loadFailure('zz-hot')).toBe('新代码有语法错误');
    expect(app.plugins.getPlugin('zz-hot')?.definition).toBe(first);
    script['zz-hot'] = fine('zz-hot');
    expect(await source.reload('zz-hot')).toBe(true);
    expect(source.loadFailure('zz-hot')).toBeUndefined();
  });

  it.each<[string, (slow: ReturnType<typeof deferred<PluginDefinition>>) => void]>([
    ['没导入成', slow => slow.reject(new Error('先开始的那一次'))],
    ['也导入成了', slow => slow.resolve(fine('zz-twice'))],
  ])('两次换代码交叠，后开始的那一次换成了，先开始的那一次落定得晚、%s：留着后开始的，不留下先开始的那一次的原因', async (_label, settle) => {
    const { app, discovery } = world();
    const slow = deferred<PluginDefinition>();
    const later = fine('zz-twice');
    const reloads = [slow.promise, Promise.resolve(later)];
    const source = discovery({
      async discover() {
        return [{ name: 'zz-twice', source: 'mem' }];
      },
      async load() {
        return fine('zz-twice');
      },
      reload: () => reloads.shift() as Promise<PluginDefinition>,
    });
    await source.loadAll();
    const early = source.reload('zz-twice');
    await macrotask();
    expect(await source.reload('zz-twice')).toBe(true);

    settle(slow);
    expect(await early).toBe(false);
    expect(app.plugins.getPlugin('zz-twice')?.definition).toBe(later);
    expect(source.loadFailure('zz-twice')).toBeUndefined();
  });

  it('两遍热扫描交叠，后开始的那一遍没导入成，先开始的那一遍落定得晚、导入成了：包没加载上，原因是后开始的那一遍的', async () => {
    const { app, discovery } = world();
    const slow = deferred<PluginDefinition>();
    const imports: (() => Promise<PluginDefinition>)[] = [
      () => slow.promise,
      async () => {
        throw new Error('后开始的那一遍');
      },
    ];
    const source = discovery({
      async discover() {
        return [{ name: 'zz-both', source: 'mem' }];
      },
      load: () => (imports.shift() as () => Promise<PluginDefinition>)(),
    });
    const first = source.rescan();
    await macrotask();
    expect(await source.rescan()).toEqual([]);

    slow.resolve(fine('zz-both'));
    expect(await first).toEqual([]);
    expect(app.plugins.getPlugin('zz-both')).toBeUndefined();
    expect(source.loadFailure('zz-both')).toBe('后开始的那一遍');
  });
});

describe('导入途中注册表变了', () => {
  it.each([
    ['各实例都卸掉了', false],
    ['卸掉之后宿主直接登记了同名的另一份', true],
  ])('给已登记的包换代码，重新导入途中%s：交回 false，不碰宿主登记的那一份', async (_, replaced) => {
    const { app, discovery } = world();
    const entered = deferred();
    const gate = deferred();
    const host = reusable('p');
    const d = discovery({
      ...memoryLoader([reusable('p')]),
      async reload() {
        entered.resolve();
        await gate.promise;
        return reusable('p');
      },
    });
    await d.loadAll();
    const swapping = d.reload('p');
    await entered.promise;
    await app.plugins.unload('p');
    if (replaced) await app.plugins.register(host, { host: 1 });
    gate.resolve();
    expect(await swapping).toBe(false);
    const current = app.plugins.getPlugin('p');
    expect([current?.definition === host, current?.config]).toEqual(
      replaced ? [true, { host: 1 }] : [false, undefined],
    );
  });

  it('同一批里先导入的包，名字在导入后面的包时被宿主占了：它不交给 prepare、不同步配置，后缀实例跟在册的定义走', async () => {
    const { app, store } = world({ plugins: { p: { keep: 1 }, 'p:x': { keep: 2 } } });
    const host = reusable('p');
    const found = definePlugin({
      name: 'p',
      reusable: true,
      configSchema: { drop: { type: 'number', label: 'D', default: 0 } },
      apply() {},
    });
    const sync = withPluginConfigSync(app, store);
    const prepared: string[] = [];
    const d = createPluginDiscovery(
      app,
      {
        discover: async () => [
          { name: 'p', source: 'mem' },
          { name: 'q', source: 'mem' },
        ],
        async load(desc) {
          if (desc.name === 'p') return found;
          await app.plugins.register(host);
          return reusable('q');
        },
      },
      store,
      {
        ...sync,
        prepare(definition, instanceId) {
          prepared.push(instanceId);
          return sync.prepare(definition, instanceId);
        },
      },
    );
    expect(await d.rescan()).toEqual(['q']);
    expect(prepared).toEqual(['q', 'p:x']);
    expect(store.getPluginConfig('p')).toEqual({ keep: 1 });
    expect(app.plugins.getPlugin('p:x')?.definition).toBe(host);
  });
});

describe('同一个包的导入交叠：以后开始的那一次为准', () => {
  const tagged = (name: string, tag: string, ran: string[]) => definePlugin({ name, apply: () => void ran.push(tag) });

  it('两遍热扫描交叠，前一遍导入出来、还没登记时后一遍又开始导入同一个包：前一遍不登记它，等后一遍的', async () => {
    const w = world();
    const ran: string[] = [];
    const other = deferred<PluginDefinition>();
    const later = deferred<PluginDefinition>();
    const imports = [Promise.resolve(tagged('zz-both', 'first', ran)), later.promise];
    const discovery = w.discovery({
      async discover() {
        return [
          { name: 'zz-both', source: 'mem' },
          { name: 'zz-other', source: 'mem' },
        ];
      },
      load: desc => (desc.name === 'zz-both' ? (imports.shift() as Promise<PluginDefinition>) : other.promise),
    });
    // 前一遍：zz-both 导入出来了，卡在同一批的 zz-other 上；后一遍这时开始导入 zz-both
    const first = discovery.rescan();
    await macrotask();
    const second = discovery.rescan();
    await macrotask();
    other.resolve(tagged('zz-other', 'other', ran));
    expect(await first).toEqual(['zz-other']);
    expect(w.app.plugins.getPlugin('zz-both')).toBeUndefined();

    later.resolve(tagged('zz-both', 'second', ran));
    expect(await second).toEqual(['zz-both']);
    expect(ran).toEqual(['other', 'second']);
  });

  it.each([
    'loadAll',
    'rescan',
  ] as const)('先开始的 %s 发现得慢，轮到时后开始的一遍已经在导入同一个包：不再导入它，同一批里别的包照常', async older => {
    const w = world();
    const ran: string[] = [];
    const slow = deferred<PluginDescriptor[]>();
    const later = deferred<PluginDefinition>();
    const finds = [slow.promise, Promise.resolve([{ name: 'zz-both', source: 'new' }])];
    const imported: string[] = [];
    const discovery = w.discovery({
      discover: () => finds.shift() as Promise<PluginDescriptor[]>,
      async load({ name, source }) {
        imported.push(source);
        return source === 'new' ? later.promise : tagged(name, source, ran);
      },
    });
    const first = discovery[older]();
    const second = discovery.rescan();
    await macrotask();
    slow.resolve([
      { name: 'zz-both', source: 'old' },
      { name: 'zz-only', source: 'only' },
    ]);
    await first;
    expect(imported).toEqual(['new', 'only']);
    later.resolve(tagged('zz-both', 'new', ran));
    expect(await second).toEqual(['zz-both']);
    expect(ran).toEqual(['only', 'new']);
  });

  it('先开始的换代码发现得慢，轮到时后开始的一次已经在导入：不再导入，交回 false 并告警', async () => {
    const { logger, warnings } = recording();
    const w = world({}, logger);
    const ran: string[] = [];
    const slow = deferred<PluginDescriptor[]>();
    const later = deferred<PluginDefinition>();
    const found = (source: string): PluginDescriptor[] => [{ name: 'zz-hot', source }];
    const finds = [Promise.resolve(found('v1')), slow.promise, Promise.resolve(found('v3'))];
    const imported: string[] = [];
    const discovery = w.discovery({
      discover: () => finds.shift() as Promise<PluginDescriptor[]>,
      load: async ({ source }) => tagged('zz-hot', source, ran),
      async reload({ source }) {
        imported.push(source);
        return source === 'v3' ? later.promise : tagged('zz-hot', source, ran);
      },
    });
    await discovery.loadAll();
    const first = discovery.reload('zz-hot');
    const second = discovery.reload('zz-hot');
    await macrotask();
    slow.resolve(found('v2'));
    expect(await first).toBe(false);
    expect(imported).toEqual(['v3']);
    expect(warnings.some(line => line.includes('以后开始的那一次为准'))).toBe(true);
    later.resolve(tagged('zz-hot', 'v3', ran));
    expect(await second).toBe(true);
    expect(ran).toEqual(['v1', 'v3']);
  });

  it('换代码导入途中又来一遍热扫描：名字在册的它不导入，这次换代码照样换上', async () => {
    const w = world();
    const slow = deferred<PluginDefinition>();
    const discovery = w.discovery({
      discover: async () => [{ name: 'zz-hot', source: 'mem' }],
      load: async () => reusable('zz-hot'),
      reload: () => slow.promise,
    });
    await discovery.loadAll();
    const reloading = discovery.reload('zz-hot');
    await macrotask();
    expect(await discovery.rescan()).toEqual([]);
    const next = reusable('zz-hot');
    slow.resolve(next);
    expect(await reloading).toBe(true);
    expect(w.app.plugins.getPlugin('zz-hot')?.definition).toBe(next);
  });

  it('先开始的换代码导入途中，主实例由后开始的热扫描登记上了：不换上先导入的那一份', async () => {
    const w = world({ plugins: { 'zz-hot:x': {} } });
    const slow = deferred<PluginDefinition>();
    const newer = reusable('zz-hot');
    const imports = [slow.promise, Promise.resolve(newer)];
    const discovery = w.discovery({
      discover: async () => [{ name: 'zz-hot', source: 'mem' }],
      load: async () => reusable('zz-hot'),
      reload: () => imports.shift() as Promise<PluginDefinition>,
    });
    await discovery.loadAll();
    await w.app.plugins.unload('zz-hot');
    const first = discovery.reload('zz-hot');
    await macrotask();
    expect(await discovery.rescan()).toEqual(['zz-hot']);
    slow.resolve(reusable('zz-hot'));
    expect(await first).toBe(false);
    expect(w.app.plugins.getPlugin('zz-hot')?.definition).toBe(newer);
  });

  // 加载器不带代号导入时交回的是模块缓存里的那一份：两遍拿到同一个定义对象
  function sameObjectTwice(sameImports: Array<Promise<PluginDefinition>>) {
    const w = world();
    const others = [deferred<null>(), deferred<null>()];
    const pending = [...others];
    let scans = 0;
    const discovery = w.discovery({
      async discover() {
        const manifest = { name: 'zz-same', aalis: { service: { provides: [scans++ === 0 ? 'old' : 'new'] } } };
        return [
          { name: 'zz-same', source: 'mem', manifest },
          { name: 'zz-other', source: 'mem' },
        ];
      },
      load: desc =>
        desc.name === 'zz-same' ? (sameImports.shift() as Promise<PluginDefinition>) : pending.shift()!.promise,
    });
    return { discovery, others };
  }

  it('两遍热扫描交叠、加载器两遍交回同一个定义对象：由后开始的那一遍登记，包清单取它那一遍的', async () => {
    const shared = definePlugin({ name: 'zz-same', apply() {} });
    const { discovery, others } = sameObjectTwice([Promise.resolve(shared), Promise.resolve(shared)]);
    // 两遍都导入出了 zz-same，各自卡在同一批的 zz-other 上
    const first = discovery.rescan();
    await macrotask();
    const second = discovery.rescan();
    await macrotask();
    others[0].resolve(null);
    expect(await first).toEqual([]);
    others[1].resolve(null);
    expect(await second).toEqual(['zz-same']);
    expect(discovery.declaredProvides('zz-same')).toEqual(['new']);
  });

  it('两遍热扫描交叠、交回同一个定义对象，后开始的那一遍先导入出来：照样由它登记', async () => {
    const shared = definePlugin({ name: 'zz-same', apply() {} });
    const slow = deferred<PluginDefinition>();
    const { discovery, others } = sameObjectTwice([slow.promise, Promise.resolve(shared)]);
    const first = discovery.rescan();
    await macrotask();
    const second = discovery.rescan();
    await macrotask();
    // 后一遍已在导入 zz-other，前一遍的 zz-same 这时才导入出来
    slow.resolve(shared);
    expect(await first).toEqual([]);
    others[0].resolve(null);
    expect(await second).toEqual(['zz-same']);
  });

  it('两次换代码交叠，先开始的那一次头一份没导入成：同名的后一份不再导入，不换上', async () => {
    const { logger, warnings } = recording();
    const w = world({}, logger);
    const ran: string[] = [];
    const slow = deferred<PluginDefinition | null>();
    const front = [slow.promise, Promise.resolve(tagged('zz-two', 'v3', ran))];
    const imported: string[] = [];
    const discovery = w.discovery({
      async discover() {
        return [
          { name: 'zz-two', source: 'front' },
          { name: 'zz-two', source: 'back' },
        ];
      },
      async load() {
        return tagged('zz-two', 'v1', ran);
      },
      async reload({ source }) {
        imported.push(source);
        return source === 'front' ? front.shift()! : tagged('zz-two', 'back', ran);
      },
    });
    await discovery.loadAll();
    const early = discovery.reload('zz-two');
    await macrotask();
    expect(await discovery.reload('zz-two')).toBe(true);
    expect(ran).toEqual(['v1', 'v3']);

    slow.resolve(null);
    expect(await early).toBe(false);
    expect(imported).toEqual(['front', 'front']);
    expect(ran).toEqual(['v1', 'v3']);
    expect(warnings.some(line => line.includes('以后开始的那一次为准'))).toBe(true);
  });

  it('两遍热扫描交叠，先开始的那一遍头一份没导入成：同名的后一份不再导入，由后开始的那一遍登记', async () => {
    const w = world();
    const ran: string[] = [];
    const slow = deferred<PluginDefinition | null>();
    const fronts = [slow.promise, Promise.resolve(tagged('zz-two', 'v2', ran))];
    const imported: string[] = [];
    const other = deferred<null>();
    const discovery = w.discovery({
      async discover() {
        return [
          { name: 'zz-two', source: 'front' },
          { name: 'zz-two', source: 'back' },
          { name: 'zz-other', source: 'mem' },
        ];
      },
      async load({ name, source }) {
        if (name === 'zz-other') return other.promise;
        imported.push(source);
        return source === 'front' ? fronts.shift()! : tagged('zz-two', 'back', ran);
      },
    });
    const first = discovery.rescan();
    await macrotask();
    // 后一遍导入出头一份，卡在同一批的 zz-other 上；前一遍的头一份这时才落定、没导入成
    const second = discovery.rescan();
    await macrotask();
    slow.resolve(null);
    expect(await first).toEqual([]);
    other.resolve(null);
    expect(await second).toEqual(['zz-two']);
    expect(imported).toEqual(['front', 'front']);
    expect(ran).toEqual(['v2']);
  });

  it('两次热扫描并发导入同一个包，先开始的那次先落定、没成：不记它的原因，后开始的那次成了也没有原因', async () => {
    const { discovery } = world();
    const gates = [deferred(), deferred()];
    const both = deferred();
    let calls = 0;
    const d = discovery({
      discover: async () => [{ name: 'p', source: 'mem' }],
      async load() {
        const i = calls++;
        if (calls === 2) both.resolve();
        await gates[i].promise;
        if (i === 0) throw new Error('第一次没成');
        return reusable('p');
      },
    });
    const first = d.rescan();
    const second = d.rescan();
    await both.promise;
    gates[0].resolve();
    expect(await first).toEqual([]);
    expect(d.loadFailure('p')).toBeUndefined();
    gates[1].resolve();
    expect(await second).toEqual(['p']);
    expect(d.loadFailure('p')).toBeUndefined();
  });
});

describe('导入途中开始停机', () => {
  it('导入途中开始停机：落定的定义不交给配置同步，prepare 与 settle 一次也不调', async () => {
    const w = world();
    const gate = deferred<PluginDefinition>();
    const prepared: PluginDefinition[] = [];
    let settled = 0;
    const discovery = createPluginDiscovery(
      w.app,
      {
        async discover() {
          return [{ name: 'zz-late', source: 'mem' }];
        },
        load: () => gate.promise,
      },
      w.store,
      recordingSync(prepared, () => settled++),
    );
    const scanning = discovery.rescan();
    await macrotask();
    const stopping = w.app.stop();
    gate.resolve(definePlugin({ name: 'zz-late', apply() {} }));
    expect(await scanning).toEqual([]);
    await stopping;
    expect(prepared).toEqual([]);
    expect(settled).toBe(0);
  });

  it('登记了前一个之后开始停机：后一个不登记，这一批不收尾', async () => {
    const w = world();
    let settled = 0;
    const discovery = createPluginDiscovery(
      w.app,
      memoryLoader(['zz-a', 'zz-b'].map(name => definePlugin({ name, apply() {} }))),
      w.store,
      {
        prepare: () => () => void w.app.stop(),
        settle: () => settled++,
      },
    );
    await discovery.rescan();
    expect(w.app.plugins.getPlugin('zz-b')).toBeUndefined();
    expect(settled).toBe(0);
  });

  it('换代码的导入途中开始停机：交回 false，原因记进日志', async () => {
    const { logger, warnings } = recording();
    const w = world({}, logger);
    const gate = deferred<PluginDefinition>();
    const discovery = w.discovery({
      async discover() {
        return [{ name: 'zz-late', source: 'mem' }];
      },
      async load() {
        return definePlugin({ name: 'zz-late', apply() {} });
      },
      reload: () => gate.promise,
    });
    await discovery.loadAll();
    const reloading = discovery.reload('zz-late');
    await macrotask();
    const stopping = w.app.stop();
    gate.resolve(definePlugin({ name: 'zz-late', apply() {} }));
    expect(await reloading).toBe(false);
    await stopping;
    expect(warnings.filter(line => line.includes('zz-late'))).toEqual([expect.stringContaining('已开始停机')]);
  });

  it('换代码的发现途中开始停机：发现返回之后不再发起导入，交回 false，原因记进日志', async () => {
    const { logger, warnings } = recording();
    const w = world({}, logger);
    let found: Promise<PluginDescriptor[]> | PluginDescriptor[] = [{ name: 'zz-late', source: 'mem' }];
    let reimported = 0;
    const discovery = w.discovery({
      discover: async () => found,
      async load() {
        return definePlugin({ name: 'zz-late', apply() {} });
      },
      async reload() {
        reimported++;
        return definePlugin({ name: 'zz-late', apply() {} });
      },
    });
    await discovery.loadAll();
    const gate = deferred<PluginDescriptor[]>();
    found = gate.promise;
    const reloading = discovery.reload('zz-late');
    await w.app.stop();
    gate.resolve([{ name: 'zz-late', source: 'mem' }]);
    expect(await reloading).toBe(false);
    expect(reimported).toBe(0);
    expect(warnings.filter(line => line.includes('zz-late'))).toEqual([expect.stringContaining('已开始停机')]);
  });
});
