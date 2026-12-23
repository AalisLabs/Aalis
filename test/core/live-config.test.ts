import { afterEach, describe, expect, it, vi } from 'vitest';
import { installConfigHotReload, withPluginConfigSync } from '../../packages/core/src/config-sync.js';
import {
  App,
  type ConfigDocument,
  config,
  definePlugin,
  hostConfig,
  lifecycle,
  liveConfig,
  logger,
  optional,
  ownHostConfig,
} from '../../packages/core/src/index.js';
import { createPluginDiscovery } from '../../packages/core/src/plugin-discovery.js';
import {
  type ConfigSchema,
  defineConfig,
  missingConfigError,
  parseConfig,
} from '../../packages/schema-config/src/index.js';
import { LogHub } from '../../packages/schema-log/src/index.js';
import { hostedApp, NO_CONFIG_SYNC, registerFromDoc } from '../fixtures/app.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 改了当场生效、不重载插件的配置（schema 顶层条目写 live，插件经 liveConfig 用时现读）
//
// 运行态不含 live 条目，只改它们时登记、热重载与 applyPluginConfig 比出来没有变化，起来了的实例不重启；插件每次读的都是配置文档里
// 自己那一段此刻的值。宿主不提供配置文档时读运行态配置。
// ════════════════════════════════════════════════════════════

const SCHEMA = defineConfig({
  uri: { type: 'string', label: 'U', default: 'x' },
  limit: { type: 'number', label: 'L', default: 500, live: true },
});
const uses = { config, lifecycle, logger, document: optional(ownHostConfig) };

const hub = new LogHub();
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 装配好热重载的宿主；edit 等于手改配置文件之后读到的那一份 */
function world(doc: Partial<ConfigDocument>) {
  let edit!: (next: Partial<ConfigDocument>) => void;
  const provider = {
    watch(fn: (next: Partial<ConfigDocument>) => void) {
      edit = fn;
      return () => {};
    },
  };
  const w = hostedApp(doc, { provider, logHub: hub });
  apps.push(w.app);
  const loader = { discover: async () => [], load: async () => null };
  installConfigHotReload(w.app, w.store, createPluginDiscovery(w.app, loader, w.store, NO_CONFIG_SYNC));
  return { ...w, edit, host: w.app.bind({ hostConfig }).hostConfig.use };
}

/** 记下起了几次；read 是最近一次激活拿到的读取函数，closing 是它关的途中读到的 */
function probe(schema: ConfigSchema = SCHEMA) {
  const seen: { starts: Record<string, unknown>[]; read: () => Record<string, unknown>; closing?: unknown } = {
    starts: [],
    read: () => ({}),
  };
  const definition = definePlugin({
    name: 'p',
    reusable: true,
    configSchema: schema,
    uses,
    apply(caps) {
      seen.starts.push(parseConfig(schema, caps.config.use));
      seen.read = liveConfig(schema, caps);
      caps.lifecycle.use.onDispose(() => {
        seen.closing = seen.read();
      });
    },
  });
  return { definition, seen };
}

describe('只改 live 条目', () => {
  it('经 applyPluginConfig 改；改普通条目照旧重启', async () => {
    const w = world({ plugins: { p: { uri: 'x', limit: 5 } } });
    const { definition, seen } = probe();
    await registerFromDoc(w.app, w.store, definition);
    expect(seen.starts).toEqual([{ uri: 'x' }]);
    expect(seen.read()).toEqual({ limit: 5 });

    const live = await w.host.applyPluginConfig('p', { uri: 'x', limit: 9 });
    expect(live).toMatchObject({ status: 'applied', reloaded: false, changed: true });
    expect(seen.read()).toEqual({ limit: 9 });
    expect(seen.starts).toHaveLength(1);
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ uri: 'x' });

    const ordinary = await w.host.applyPluginConfig('p', { uri: 'y', limit: 9 });
    expect(ordinary).toMatchObject({ status: 'applied', reloaded: true });
    await pluginsSettled(w.app);
    expect(seen.starts).toEqual([{ uri: 'x' }, { uri: 'y' }]);
    expect(seen.read()).toEqual({ limit: 9 });
  });

  it('手改配置文件；普通条目同时变了的重启', async () => {
    const w = world({ plugins: { p: { uri: 'x', limit: 5 } } });
    const { definition, seen } = probe();
    await registerFromDoc(w.app, w.store, definition);

    w.edit({ plugins: { p: { uri: 'x', limit: 9 } } });
    await pluginsSettled(w.app);
    expect(seen.read()).toEqual({ limit: 9 });
    expect(seen.starts).toHaveLength(1);

    w.edit({ plugins: { p: { uri: 'y', limit: 10 } } });
    await pluginsSettled(w.app);
    expect(seen.starts).toEqual([{ uri: 'x' }, { uri: 'y' }]);
    expect(seen.read()).toEqual({ limit: 10 });
  });

  it('启动失败的：手改了 live 条目重试启动，没改到它的不重试', async () => {
    const w = world({ plugins: { p: { uri: 'x' } } });
    let starts = 0;
    const schema = defineConfig({ uri: SCHEMA.uri, model: { type: 'string', label: 'M', live: true } });
    const definition = definePlugin({
      name: 'p',
      configSchema: schema,
      uses,
      apply(caps) {
        starts++;
        if (!liveConfig(schema, caps)().model) throw missingConfigError('model');
      },
    });
    await registerFromDoc(w.app, w.store, definition);
    const state = () => w.app.plugins.getPlugin('p')?.state;
    expect([state(), starts]).toEqual(['error', 1]);

    w.edit({ logLevel: 'debug', plugins: { p: { uri: 'x' } } });
    await pluginsSettled(w.app);
    expect([state(), starts]).toEqual(['error', 1]);

    w.edit({ logLevel: 'debug', plugins: { p: { uri: 'x', model: 'm' } } });
    await pluginsSettled(w.app);
    expect([state(), starts]).toEqual(['active', 2]);
  });

  // 还没起来的那一次可能是按旧值读的，之后没有别的事会让它按新值再起：改的只是 live 条目也重来
  describe.each(['手改配置文件', '经 applyPluginConfig'])('还没起来时%s、只改了 live 条目：按新值重来', via => {
    /** 模型名填错时启动失败；held 是第一次启动里要等的那一步 */
    async function start(held: { starting?: Promise<void>; closing?: Promise<void> }) {
      const w = world({ plugins: { p: { uri: 'x', model: 'bad' } } });
      const schema = defineConfig({ uri: SCHEMA.uri, model: { type: 'string', label: 'M', live: true } });
      let starts = 0;
      const definition = definePlugin({
        name: 'p',
        configSchema: schema,
        uses: { ...uses, lifecycle },
        async apply(caps) {
          starts++;
          const { model } = liveConfig(schema, caps)();
          caps.lifecycle.use.onDispose(() => held.closing);
          await held.starting;
          if (model === 'bad') throw new Error('没有这个模型');
        },
      });
      const registering = registerFromDoc(w.app, w.store, definition);
      const entry = () => w.app.plugins.getPlugin('p');
      const fix = async () => {
        const fixed = { uri: 'x', model: 'good' };
        if (via === '手改配置文件') w.edit({ plugins: { p: fixed } });
        else expect(await w.host.applyPluginConfig('p', fixed)).toMatchObject({ reloaded: true, changed: true });
      };
      const settled = async () => {
        await registering;
        await pluginsSettled(w.app);
        return [entry()?.state, starts];
      };
      return { entry, registering, fix, settled };
    }

    it('正在启动', async () => {
      const starting = deferred();
      const p = await start({ starting: starting.promise });
      expect(p.entry()?.state, '前提').toBe('activating');
      await p.fix();
      starting.resolve();
      expect(await p.settled()).toEqual(['active', 2]);
    });

    it('启动失败，清理还没做完', async () => {
      const closing = deferred();
      const p = await start({ closing: closing.promise });
      await p.registering;
      expect([p.entry()?.state, p.entry()?.failure], '前提').toEqual(['deactivating', expect.any(Error)]);
      await p.fix();
      closing.resolve();
      expect(await p.settled()).toEqual(['active', 2]);
    });
  });

  it('正在启动时手改了别处（日志级别、别的插件的配置段）：不打断它', async () => {
    const w = world({ plugins: { p: { uri: 'x', limit: 5 }, q: { uri: 'x' } } });
    const [entered, hold] = [deferred(), deferred()];
    let starts = 0;
    const definition = definePlugin({
      name: 'p',
      configSchema: SCHEMA,
      uses,
      async apply() {
        starts++;
        entered.resolve();
        await hold.promise;
      },
    });
    const registering = registerFromDoc(w.app, w.store, definition);
    await entered.promise;
    w.edit({ logLevel: 'debug', plugins: { p: { uri: 'x', limit: 5 }, q: { uri: 'y' } } });
    hold.resolve();
    await registering;
    await pluginsSettled(w.app);
    expect([w.app.plugins.getPlugin('p')?.state, starts]).toEqual(['active', 1]);
  });

  // 先发出停用、停下之后再看配置的那一步，等到它时实例可能已被后一次手改拿出名单、按新配置在起
  it.each([
    ['live 条目', { uri: 'x', limit: 9 }],
    ['普通条目', { uri: 'y', limit: 5 }],
  ])('列进停用名单的同时改了 %s，没停完又拿出来：停完之后按新配置只起一次', async (_, next) => {
    const w = world({ plugins: { p: { uri: 'x', limit: 5 } } });
    const [closing, entered, hold] = [deferred(), deferred(), deferred()];
    const starts: unknown[] = [];
    const definition = definePlugin({
      name: 'p',
      configSchema: SCHEMA,
      uses: { ...uses, lifecycle },
      async apply(caps) {
        starts.push({ ...parseConfig(SCHEMA, caps.config.use), ...liveConfig(SCHEMA, caps)() });
        if (starts.length === 1) {
          caps.lifecycle.use.onDispose(() => closing.promise);
          return;
        }
        entered.resolve();
        await hold.promise;
      },
    });
    await registerFromDoc(w.app, w.store, definition);
    w.edit({ plugins: { p: next }, disabledPlugins: ['p'] });
    w.edit({ plugins: { p: next }, disabledPlugins: [] });
    closing.resolve();
    await entered.promise;
    await new Promise(resolve => setTimeout(resolve));
    hold.resolve();
    await pluginsSettled(w.app);
    expect(starts).toEqual([{ uri: 'x', limit: 5 }, next]);
  });

  it('停用期间改的：不重载，启用之后读到新值', async () => {
    const w = world({ plugins: { p: { uri: 'x', limit: 5 } } });
    const { definition, seen } = probe();
    await registerFromDoc(w.app, w.store, definition);
    await w.app.plugins.disable('p');
    const reload = vi.spyOn(w.app.plugins, 'reload');
    w.edit({ plugins: { p: { uri: 'x', limit: 9 } } });
    await w.app.plugins.enable('p');
    expect(reload).not.toHaveBeenCalled();
    expect(seen.starts).toHaveLength(2);
    expect(seen.read()).toEqual({ limit: 9 });
  });

  it('换代码：普通条目变成 live 的不再进运行态，反过来的进；换上的版本里没有这一条时，旧的那次关完之前读到默认值', async () => {
    const plain = defineConfig({ uri: SCHEMA.uri, limit: { type: 'number', label: 'L', default: 500 } });
    const w = world({ plugins: { p: { uri: 'x', limit: 5 } } });
    const versions = [probe(), probe(plain), probe(), probe(defineConfig({ uri: SCHEMA.uri }))];
    let now = 0;
    const loader = {
      discover: async () => [{ name: 'p', source: 'mem', manifest: { name: 'p' } }],
      load: async () => versions[0].definition,
      reload: async () => versions[now].definition,
    };
    const discovery = createPluginDiscovery(w.app, loader, w.store, withPluginConfigSync(w.app, w.store));
    await discovery.loadAll();
    const runtime = () => w.app.plugins.getPlugin('p')?.config;
    expect(runtime()).toEqual({ uri: 'x' });
    for (const inRuntime of [true, false]) {
      now++;
      expect(await discovery.reload('p')).toBe(true);
      expect(runtime()).toEqual(inRuntime ? { uri: 'x', limit: 5 } : { uri: 'x' });
      if (!inRuntime) expect(versions[now].seen.read()).toEqual({ limit: 5 });
    }
    const last = versions[now];
    now++;
    expect(await discovery.reload('p')).toBe(true);
    expect(runtime()).toEqual({ uri: 'x' });
    expect(last.seen.closing).toEqual({ limit: 500 });
  });

  it('后缀实例读自己那一段', async () => {
    const w = world({ plugins: { p: { uri: 'x', limit: 1 }, 'p:a': { uri: 'x', limit: 5 } } });
    const { definition, seen } = probe();
    await registerFromDoc(w.app, w.store, definition, 'p:a');
    w.host.setPluginConfig('p', { uri: 'x', limit: 2 });
    expect(seen.read()).toEqual({ limit: 5 });
    w.host.setPluginConfig('p:a', { uri: 'x', limit: 6 });
    expect(seen.read()).toEqual({ limit: 6 });
  });
});

describe('liveConfig 的读法', () => {
  it('以配置文档为准：直接登记时交入的值不算，文档里没有这一段时读默认值', async () => {
    const w = world({});
    const { definition, seen } = probe();
    await w.app.plugins.register(definition, { uri: 'x', limit: 5 });
    expect(seen.read()).toEqual({ limit: 500 });
    w.host.setPluginConfig('p', { limit: 8 });
    expect(seen.read()).toEqual({ limit: 8 });
    w.host.removePluginConfig('p');
    expect(seen.read()).toEqual({ limit: 500 });
  });

  it('宿主不提供配置文档时读运行态配置', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const { definition, seen } = probe();
    await app.plugins.register(definition, { uri: 'x', limit: 7 });
    expect(seen.read()).toEqual({ limit: 7 });
  });

  it('坏值按默认值读，同一句告警只记一次；激活之后改出来的坏值同样告警', async () => {
    const warns: string[] = [];
    const off = hub.onEntry(entry => {
      if (entry.level === 'warn') warns.push(entry.message);
    });
    try {
      const w = world({ logLevel: 'warn', plugins: { p: { uri: 'x', limit: 5 } } });
      const { definition, seen } = probe();
      await registerFromDoc(w.app, w.store, definition);
      expect(seen.read()).toEqual({ limit: 5 });
      expect(await w.host.applyPluginConfig('p', { uri: 'x', limit: 'abc' })).toMatchObject({ reloaded: false });
      for (let i = 0; i < 3; i++) expect(seen.read()).toEqual({ limit: 500 });
      expect(warns.filter(message => message.includes('limit'))).toHaveLength(1);
      await w.host.applyPluginConfig('p', { uri: 'x', limit: true });
      seen.read();
      expect(
        warns.filter(message => message.includes('limit')),
        '另一种坏值另记',
      ).toHaveLength(2);
    } finally {
      off();
    }
  });

  it('live 条目写了会让读取抛错的写法：激活失败，点名是哪一项', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const { definition } = probe({ key: { type: 'string', label: 'K', live: true, secret: true } });
    await app.plugins.register(definition, {});
    const entry = app.plugins.getPlugin('p');
    expect(entry?.state).toBe('error');
    expect(String(entry?.failure)).toContain('live 条目 key：');
  });
});
