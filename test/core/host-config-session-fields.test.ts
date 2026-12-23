import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigProvider } from '../../packages/core/src/config-store.js';
import {
  handleConfigChanged,
  installConfigHotReload,
  reloadFromDocument,
  withPluginConfigSync,
} from '../../packages/core/src/config-sync.js';
import {
  type App,
  type ConfigDocument,
  config,
  definePlugin,
  defineService,
  hostConfig,
  lifecycle,
  provide,
} from '../../packages/core/src/index.js';
import { createPluginDiscovery, type PluginLoader } from '../../packages/core/src/plugin-discovery.js';
import type { ConfigSchema, SchemaField } from '../../packages/schema-config/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { hostedApp, NO_CONFIG_SYNC, registerFromDoc, type TempConfigHandle, tempConfig } from '../fixtures/app.js';
import { deferred } from '../helpers/deferred.js';
import { settle, waitFor } from '../helpers/fs-watch.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 宿主配置与可按会话覆盖的字段（config-store、host-config、config-sync）
//
// 顶层带 session 的字段不进运行态：resolvePluginConfig 剥掉它们，登记、热重载与 applyPluginConfig 拿到的都是剥掉之后的配置，
// 只改这类字段时起来了的实例不重载。宿主文档在内存里确实变了时通知 host-config 的 watch：下一个微任务里调，期间的多次合并成一次。
// ════════════════════════════════════════════════════════════

const field = (extra: Record<string, unknown>) => ({ label: 'F', ...extra }) as SchemaField;

/** 一个普通字段加一个可按会话覆盖的字段 */
const SCHEMA: ConfigSchema = {
  known: field({ type: 'number', default: 0 }),
  mood: field({ type: 'string', default: 'calm', session: {} }),
};

const NO_PLUGINS: PluginLoader = { discover: async () => [], load: async () => null };

const hub = new LogHub();
const apps: App[] = [];
const temps: TempConfigHandle[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const temp of temps.splice(0)) temp.cleanup();
  vi.restoreAllMocks();
});

function world(doc: Partial<ConfigDocument>, provider?: ConfigProvider) {
  const w = hostedApp(doc, { provider, logHub: hub });
  apps.push(w.app);
  const host = w.app.bind({ hostConfig }).hostConfig.use;
  /** watch 的回调被调了几次 */
  const seen = { calls: 0 };
  host.watch(() => void seen.calls++);
  return { ...w, seen, host };
}

/** 等通知发完：它在改动之后的下一个微任务里 */
const notified = () => Promise.resolve();

/** 读 schema 的插件：数 apply 次数，记下每次拿到的配置 */
function probe(name: string, apply?: () => void | Promise<void>) {
  const seen: Record<string, unknown>[] = [];
  const definition = definePlugin({
    name,
    configSchema: SCHEMA,
    uses: { config },
    async apply({ config: value }) {
      seen.push(structuredClone(value.use));
      await apply?.();
    },
  });
  return { definition, seen };
}

describe('运行态不含带标记的字段', () => {
  it('登记之后 entry.config 与插件拿到的配置里没有带标记的键，文档里照旧有', async () => {
    const w = world({ plugins: { p: { known: 1, mood: 'sunny' } } });
    const p = probe('p');
    await registerFromDoc(w.app, w.store, p.definition);
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ known: 1 });
    expect(p.seen).toEqual([{ known: 1 }]);
    expect(w.store.getPluginConfig('p')).toEqual({ known: 1, mood: 'sunny' });
  });
});

describe('applyPluginConfig：只改带标记字段', () => {
  it.each(['active', 'pending'] as const)('%s 态：回 reloaded: false、不调 reload，文档照写', async state => {
    const w = world({ plugins: { p: { known: 1, mood: 'sunny' } } });
    const definition =
      state === 'pending'
        ? definePlugin({
            name: 'p',
            configSchema: SCHEMA,
            uses: { missing: defineService<object>('hcs-missing') },
            apply() {},
          })
        : probe('p').definition;
    await registerFromDoc(w.app, w.store, definition);
    expect(w.app.plugins.getPlugin('p')?.state, '前提').toBe(state);
    const update = vi.spyOn(w.app.plugins, 'reload');

    const result = await w.host.applyPluginConfig('p', { known: 1, mood: 'stormy' });
    expect(result).toEqual({ status: 'applied', reloaded: false, changed: true, trimmed: [] });
    expect(update).not.toHaveBeenCalled();
    expect(w.store.getPluginConfig('p')).toEqual({ known: 1, mood: 'stormy' });
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ known: 1 });
  });

  it('正在启动：原样再存不打断它，改了就叫停、重来一次（在跑的那一次可能是按旧值走的）', async () => {
    const w = world({ plugins: { p: { known: 1, mood: 'sunny' } } });
    const [entered, hold] = [deferred(), deferred()];
    const p = probe('p', () => {
      entered.resolve();
      return hold.promise;
    });
    const registering = registerFromDoc(w.app, w.store, p.definition);
    await entered.promise;
    expect(w.app.plugins.getPlugin('p')?.state, '前提').toBe('activating');

    const same = await w.host.applyPluginConfig('p', { known: 1, mood: 'sunny' });
    expect(same).toMatchObject({ reloaded: false, changed: false });
    const edited = await w.host.applyPluginConfig('p', { known: 1, mood: 'stormy' });
    expect(edited).toMatchObject({ reloaded: true, changed: true });
    hold.resolve();
    await registering;
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')?.state).toBe('active');
    expect(p.seen).toHaveLength(2);
  });

  it('error 态照旧走 reload 重试激活', async () => {
    const w = world({ plugins: { p: { known: 1, mood: 'sunny' } } });
    let fail = true;
    const p = probe('p', () => {
      if (fail) throw new Error('zz-boom');
    });
    await registerFromDoc(w.app, w.store, p.definition);
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')?.state, '前提').toBe('error');
    const update = vi.spyOn(w.app.plugins, 'reload');
    fail = false;

    const result = await w.host.applyPluginConfig('p', { known: 1, mood: 'stormy' });
    expect(result).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: [] });
    expect(update).toHaveBeenCalledWith('p', { config: { known: 1 } });
    expect(w.app.plugins.getPlugin('p')?.state).toBe('active');
  });

  // 插件正在关与写文档无关：运行配置没变就只写文档，不调 reload（它会连带重启去掉这个插件之后站不住的插件）
  it('正在关（提供者没了、清理还没返回）：回 reloaded: false、不调 reload、不等它关完，文档照写', async () => {
    const w = world({ plugins: { p: { known: 1, mood: 'sunny' } } });
    const needed = defineService<object>('hcs-needed');
    const cleaning = deferred();
    const release = deferred();
    await w.app.plugins.register(
      definePlugin({ name: 'provider', uses: { provide }, apply: ({ provide }) => void provide.use(needed, {}) }),
    );
    await registerFromDoc(
      w.app,
      w.store,
      definePlugin({
        name: 'p',
        configSchema: SCHEMA,
        uses: { needed, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            cleaning.resolve();
            return release.promise;
          });
        },
      }),
    );
    const disabling = w.app.plugins.disable('provider');
    await cleaning.promise;
    expect(w.app.plugins.getPlugin('p')?.state, '前提').toBe('deactivating');
    const update = vi.spyOn(w.app.plugins, 'reload');

    const result = await Promise.race([
      w.host.applyPluginConfig('p', { known: 1, mood: 'stormy' }),
      new Promise(resolve => setTimeout(() => resolve('一直没返回'), 200)),
    ]);
    expect(result).toEqual({ status: 'applied', reloaded: false, changed: true, trimmed: [] });
    expect(update).not.toHaveBeenCalled();
    expect(w.store.getPluginConfig('p')).toEqual({ known: 1, mood: 'stormy' });
    release.resolve();
    await disabling;
  });

  // 后缀实例由配置段定义：段已删、卸载还没关完时把段写回去，下一次热重载会按这一段把它重新登记
  it('等着卸载的后缀实例（配置段已删、卸载还没关完）回 refused：配置段不写回、不通知', async () => {
    const w = world({ plugins: { 'p:a': { known: 1, mood: 'sunny' } } });
    const cleaning = deferred();
    const release = deferred();
    await w.app.plugins.register(
      definePlugin({
        name: 'p',
        reusable: true,
        configSchema: SCHEMA,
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
    w.store.removePluginConfig('p:a');
    const unloading = w.app.plugins.unload('p:a');
    await cleaning.promise;
    expect(w.app.plugins.getPlugin('p:a')?.state, '前提').toBe('deactivating');
    w.seen.calls = 0;

    expect(await w.host.applyPluginConfig('p:a', { known: 1, mood: 'stormy' })).toEqual({ status: 'refused' });
    expect(Object.hasOwn(w.store.get('plugins'), 'p:a')).toBe(false);
    expect(w.seen.calls).toBe(0);
    release.resolve();
    await unloading;
  });
});

describe('host-config 的 watch', () => {
  it('五个写方法改了文档各通知一次', async () => {
    const w = world({ plugins: { p: { known: 1 } } });
    const writes = [
      () => w.host.set('zz-key', { v: 1 }),
      () => w.host.setPluginConfig('p', { known: 2 }),
      () => w.host.setServicePreference('zz-svc', 'a'),
      () => w.host.setServicePreference('zz-svc', 'b', { for: 'p' }),
      () => w.host.removeServicePreference('zz-svc'),
      () => w.host.removeServicePreference('zz-svc', { for: 'p' }),
      () => w.host.removePluginConfig('p'),
    ];
    for (const [i, write] of writes.entries()) {
      write();
      await notified();
      expect(w.seen.calls, `第 ${i + 1} 个`).toBe(i + 1);
    }
  });

  it('建出空的配置段、删掉空的配置段：文档多了一段、少了一段，各通知一次', async () => {
    const w = world({});
    w.host.setPluginConfig('p', {});
    await notified();
    expect(w.seen.calls, '建出空段').toBe(1);
    w.host.removePluginConfig('p');
    await notified();
    expect(w.seen.calls, '删掉空段').toBe(2);
  });

  it('登记时不调；同一个同步段里的几次改动合并成一次，在下一个微任务里调；退订之后不调', async () => {
    const w = world({ plugins: { p: { known: 1 } } });
    let mine = 0;
    const off = w.host.watch(() => void mine++);
    await notified();
    expect(mine, '登记时').toBe(0);
    w.host.set('zz-key', { v: 1 });
    w.host.setPluginConfig('p', { known: 2 });
    expect(mine, '同一个同步段里').toBe(0);
    await notified();
    expect(mine).toBe(1);
    off();
    w.host.set('zz-key', { v: 2 });
    await notified();
    expect(mine, '退订之后').toBe(1);
    expect(w.seen.calls, '别的订阅方').toBe(2);
  });

  it('回调抛错或返回被拒的 Promise：各记一条 error，别的订阅方照常调，不变成未处理的拒绝', async () => {
    const w = world({});
    const errors: string[] = [];
    const offHub = hub.onEntry(entry => {
      if (entry.level === 'error') errors.push(entry.message);
    });
    try {
      w.host.watch(() => {
        throw new Error('zz-sync-throw');
      });
      w.host.watch(() => Promise.reject(new Error('zz-async-reject')));
      let later = 0;
      w.host.watch(() => void later++);
      w.host.set('zz-key', { v: 1 });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(later).toBe(1);
      expect(w.seen.calls).toBe(1);
      expect(errors.filter(line => line.includes('zz-sync-throw'))).toHaveLength(1);
      expect(errors.filter(line => line.includes('zz-async-reject'))).toHaveLength(1);
    } finally {
      offHub();
    }
  });

  it('写入与原值相同时不通知；删掉不存在的配置段或偏好不通知；setPluginEnabled 不通知', async () => {
    const w = world({
      plugins: { p: { known: 1 } },
      servicePreferences: { 'zz-svc': 'a' },
      pluginServicePreferences: { p: { 'zz-svc': 'b' } },
      'zz-key': { v: 1 },
    });
    w.host.set('zz-key', { v: 1 });
    w.host.set('logLevel', 'error');
    w.host.setPluginConfig('p', { known: 1 });
    w.host.removePluginConfig('zz-absent');
    w.host.setServicePreference('zz-svc', 'a');
    w.host.setServicePreference('zz-svc', 'b', { for: 'p' });
    w.host.removeServicePreference('zz-absent');
    w.host.removeServicePreference('zz-absent', { for: 'p' });
    w.host.setPluginEnabled('p', false);
    w.host.setPluginEnabled('p', true);
    await notified();
    expect(w.seen.calls).toBe(0);
  });

  it('读出来就地改、再写回：照常通知，文档换上改后的值', async () => {
    const w = world({ plugins: { p: { known: 1 } }, 'zz-key': { v: 1 } });
    const value = w.host.get('zz-key') as { v: number };
    value.v = 2;
    w.host.set('zz-key', value);
    await notified();
    expect(w.seen.calls).toBe(1);
    const section = w.host.getPluginConfig('p');
    section.known = 2;
    w.host.setPluginConfig('p', section);
    await notified();
    expect(w.seen.calls).toBe(2);
    expect(w.store.get('zz-key')).toEqual({ v: 2 });
    expect(w.store.getPluginConfig('p')).toEqual({ known: 2 });
  });

  it('set 存的是复制品：写完再改入参不动文档，再写回照常通知', async () => {
    const w = world({});
    const value = { v: 1 };
    w.host.set('zz-key', value);
    value.v = 2;
    expect(w.store.get('zz-key')).toEqual({ v: 1 });
    await notified();
    w.host.set('zz-key', value);
    await notified();
    expect(w.seen.calls).toBe(2);
    expect(w.store.get('zz-key')).toEqual({ v: 2 });
  });

  it('set 复制不了的值（函数）在写入方抛错：文档不动、不通知，别的插件的读法不受连累', async () => {
    const w = world({ 'zz-key': { v: 1 } });
    expect(() => w.host.set('zz-key', { fn: () => {} })).toThrow();
    expect(w.store.get('zz-key')).toEqual({ v: 1 });
    await notified();
    expect(w.seen.calls).toBe(0);
  });

  it('applyPluginConfig 受理且文档变了时通知一次，落盘失败也通知；文档没变、refused 都不通知', async () => {
    let failSave = false;
    const w = world(
      { plugins: { p: { known: 1, mood: 'sunny' } } },
      {
        save: () => {
          if (failSave) throw new Error('zz-disk-full');
        },
      },
    );
    await registerFromDoc(w.app, w.store, probe('p').definition);

    expect((await w.host.applyPluginConfig('p', { known: 2, mood: 'sunny' })).status).toBe('applied');
    expect(w.seen.calls).toBe(1);
    expect(await w.host.applyPluginConfig('p', { known: 2, mood: 'sunny' })).toEqual({
      status: 'applied',
      reloaded: false,
      changed: false,
      trimmed: [],
    });
    expect(w.seen.calls, '文档没变').toBe(1);

    failSave = true;
    const unsaved = await w.host.applyPluginConfig('p', { known: 2, mood: 'stormy' });
    expect(unsaved).toMatchObject({ status: 'applied', saveError: expect.any(Error) });
    expect(w.seen.calls).toBe(2);
    failSave = false;

    vi.spyOn(w.app.plugins, 'reload').mockReturnValue(false);
    expect(await w.host.applyPluginConfig('p', { known: 3, mood: 'stormy' })).toEqual({ status: 'refused' });
    expect(w.seen.calls, '已登记的实例 refused').toBe(2);
  });

  it('新建后缀实例：受理通知一次；登记被拒时不写文档、不通知', async () => {
    const w = world({ plugins: { p: {} } });
    await registerFromDoc(
      w.app,
      w.store,
      definePlugin({ name: 'p', reusable: true, configSchema: SCHEMA, apply() {} }),
    );

    expect((await w.host.applyPluginConfig('p:a', { known: 1 })).status).toBe('applied');
    expect(w.seen.calls).toBe(1);
    vi.spyOn(w.app.plugins, 'register').mockReturnValue(false);
    expect(await w.host.applyPluginConfig('p:b', { known: 1 })).toEqual({ status: 'refused' });
    expect(w.seen.calls).toBe(1);
  });

  it('加载插件时补写了配置段（首批与之后的热加载都算）就通知；配置段已齐时不通知', async () => {
    const w = world({ plugins: { q: { known: 0, mood: 'calm' } } });
    const sync = withPluginConfigSync(w.app, w.store);
    sync.prepare(probe('q').definition, 'q')(true);
    await notified();
    expect(w.seen.calls, '配置段已齐').toBe(0);
    sync.prepare(probe('p').definition, 'p')(true);
    await notified();
    expect(w.seen.calls).toBe(1);
    sync.prepare(probe('r').definition, 'r')(true);
    await notified();
    expect(w.store.getPluginConfig('r')).toEqual({ known: 0, mood: 'calm' });
    expect(w.seen.calls).toBe(2);
    sync.prepare(probe('s').definition, 's')(false);
    await notified();
    expect(w.store.getAll().plugins, 'App 不受理的撤销，不通知').not.toHaveProperty('s');
    expect(w.seen.calls).toBe(2);
  });
});

describe('写入口的拷贝口径', () => {
  it('两个写入口同一个口径：外来对象里 JSON 解出的 __proto__ 等键不进文档，函数在写入方抛', () => {
    const w = world({ plugins: { p: { v: 1 } } });
    const polluted = JSON.parse('{"a":{"__proto__":{"x":1},"b":[{"constructor":2,"c":3}]}}') as Record<string, unknown>;
    w.host.set('zz-key', polluted);
    w.host.setPluginConfig('p', polluted);
    for (const doc of [w.store.get('zz-key'), w.store.getPluginConfig('p')]) {
      expect(JSON.stringify(doc)).toBe('{"a":{"b":[{"c":3}]}}');
    }
    expect(() => w.host.setPluginConfig('p', { fn: () => {} })).toThrow();
    expect(w.store.getPluginConfig('p')).toEqual({ a: { b: [{ c: 3 }] } });
  });

  it('applyPluginConfig 提交的配置与写文档同一个口径：JSON 解出的 __proto__ 等键进不了运行态，运行态与文档一致；函数当场抛，两边都不动', async () => {
    const w = world({ plugins: { p: {} } });
    const seen: unknown[] = [];
    const plain = definePlugin({ name: 'p', uses: { config }, apply: ({ config: own }) => void seen.push(own.use) });
    await registerFromDoc(w.app, w.store, plain);
    const submitted = JSON.parse('{"__proto__":{"x":1},"a":{"b":[{"constructor":2,"c":3}]}}');
    expect((await w.host.applyPluginConfig('p', submitted)).status).toBe('applied');
    await pluginsSettled(w.app);
    for (const got of [seen.at(-1), w.app.plugins.getPlugin('p')?.config, w.store.getPluginConfig('p')]) {
      expect(JSON.stringify(got)).toBe('{"a":{"b":[{"c":3}]}}');
    }
    expect(reloadFromDocument(w.app, w.store, 'p', 'zz-sync')).toBeUndefined();

    await expect(w.host.applyPluginConfig('p', { fn: () => {} })).rejects.toThrow();
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ a: { b: [{ c: 3 }] } });
    expect(w.store.getPluginConfig('p')).toEqual({ a: { b: [{ c: 3 }] } });
  });
});

describe('热重载', () => {
  function watchedWorld(initial: Partial<ConfigDocument>) {
    let push!: (next: ConfigDocument) => void;
    const w = world(initial, {
      watch(onChange) {
        push = onChange;
        return () => {};
      },
    });
    const discovery = createPluginDiscovery(w.app, NO_PLUGINS, w.store, NO_CONFIG_SYNC);
    let reloading: Promise<void> = Promise.resolve();
    w.store.watch(previous => {
      reloading = handleConfigChanged(w.app, w.store, discovery, previous);
    });
    const reload = async (next: Partial<ConfigDocument>) => {
      push({ logLevel: 'error', plugins: {}, ...next } as ConfigDocument);
      await reloading;
    };
    return { ...w, reload };
  }

  it('换下文档之后通知一次；换进来的文档与原来相同时不通知', async () => {
    const w = watchedWorld({ plugins: { p: { known: 1, mood: 'sunny' } } });
    await registerFromDoc(w.app, w.store, probe('p').definition);

    await w.reload({ plugins: { p: { known: 1, mood: 'sunny' } } });
    expect(w.seen.calls, '文档没变').toBe(0);
    await w.reload({ plugins: { p: { known: 2, mood: 'sunny' } } });
    expect(w.seen.calls).toBe(1);
  });

  it('一个实例的清理不返回：文档同步完、各实例的动作发出之后的下一个微任务里就通知，不等这一轮做完', async () => {
    const w = watchedWorld({ plugins: { slow: { known: 1, mood: 'sunny' } } });
    const release = deferred();
    try {
      await registerFromDoc(
        w.app,
        w.store,
        definePlugin({
          name: 'slow',
          configSchema: SCHEMA,
          uses: { lifecycle },
          apply({ lifecycle: lc }) {
            lc.use.onDispose(() => release.promise);
          },
        }),
      );
      let finished = false;
      void w.reload({ plugins: { slow: { known: 2, mood: 'sunny' } } }).then(() => {
        finished = true;
      });
      await notified();
      expect(w.seen.calls).toBe(1);
      expect(finished, '这一轮还在等它关完').toBe(false);
    } finally {
      release.resolve();
    }
  });

  it('同步时抛错（在册插件的默认值不是纯数据）、这一轮中止：文档已经换下，照样通知', async () => {
    const w = watchedWorld({ plugins: { p: { known: 1, mood: 'sunny' }, bad: {} } });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    await registerFromDoc(
      w.app,
      w.store,
      definePlugin({
        name: 'bad',
        configSchema: { when: field({ type: 'string', default: new Date(0) }) },
        apply() {},
      }),
    );
    const update = vi.spyOn(w.app.plugins, 'reload');

    await w.reload({ plugins: { p: { known: 2, mood: 'sunny' }, bad: {} } });
    expect(update, '同步段就中止了').not.toHaveBeenCalled();
    expect(w.store.getPluginConfig('p')).toEqual({ known: 2, mood: 'sunny' });
    expect(w.seen.calls).toBe(1);
  });

  it('手改配置文件只动带标记字段：实例不重启，文档换上新值并通知', async () => {
    const w = watchedWorld({ plugins: { p: { known: 1, mood: 'sunny' } } });
    const p = probe('p');
    await registerFromDoc(w.app, w.store, p.definition);
    const update = vi.spyOn(w.app.plugins, 'reload');

    await w.reload({ plugins: { p: { known: 1, mood: 'stormy' } } });
    expect(update).not.toHaveBeenCalled();
    expect(p.seen).toHaveLength(1);
    expect(w.store.getPluginConfig('p')).toEqual({ known: 1, mood: 'stormy' });
    expect(w.seen.calls).toBe(1);
  });

  // 独有的是 installConfigHotReload 接上真实文件监听这一段；解析失败不投递本身由 config-provider-parse-guard 守着
  it('经文件监听：配置文件解析失败、文档没换时不通知；改对之后通知', async () => {
    const temp = tempConfig(
      'logLevel: error\nplugins:\n  p: { known: 1 }\n',
      new DefaultLogger('aalis:config', 'info', hub),
    );
    temps.push(temp);
    const w = world(temp.config, temp.provider);
    installConfigHotReload(w.app, w.store, createPluginDiscovery(w.app, NO_PLUGINS, w.store, NO_CONFIG_SYNC));
    const warns: string[] = [];
    const off = hub.onEntry(e => {
      if (e.level === 'warn' && e.scope === 'aalis:config') warns.push(e.message);
    });
    await settle();

    try {
      writeFileSync(temp.path, 'logLevel: info\nplugins: [unclosed\n');
      // 坏内容确实被监听到、处理过（告警之后这次变更不再投递），再断言没发
      expect(await waitFor(() => warns.some(m => m.includes('解析失败')))).toBe(true);
      expect(w.seen.calls).toBe(0);
    } finally {
      off();
    }
    writeFileSync(temp.path, 'logLevel: error\nplugins:\n  p: { known: 2 }\n');
    expect(await waitFor(() => w.seen.calls > 0)).toBe(true);
    expect(w.seen.calls).toBe(1);
  });
});

it('setPluginConfig 只写文档：不调 reload，运行态不变（插件正在重载时写同一个实例也是）', async () => {
  const w = world({ plugins: { p: { known: 1, mood: 'sunny' } } });
  let hold: Promise<void> | undefined;
  const entered = deferred();
  const p = probe('p', async () => {
    if (!hold) return;
    entered.resolve();
    await hold;
  });
  await registerFromDoc(w.app, w.store, p.definition);
  const before = structuredClone(w.app.plugins.getPlugin('p')?.config);

  const release = deferred();
  hold = release.promise;
  const reloading = w.app.plugins.reload('p');
  const update = vi.spyOn(w.app.plugins, 'reload');
  await entered.promise;
  w.host.setPluginConfig('p', { known: 1, mood: 'stormy' });
  release.resolve();
  await reloading;

  expect(update).not.toHaveBeenCalled();
  expect(w.app.plugins.getPlugin('p')?.config).toEqual(before);
  expect(w.app.plugins.getPlugin('p')?.state).toBe('active');
});
