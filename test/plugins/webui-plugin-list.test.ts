import type { CommandService } from '@aalis/api-commands';
import type { ToolService } from '@aalis/api-tools';
import type { PluginListResponse } from '@aalis/api-webui';
import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import {
  App,
  config,
  definePlugin,
  defineService,
  hostConfig,
  lifecycle,
  logger,
  optional,
  type PluginSourceService,
  pluginsService,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { createPluginDiscovery } from '../../packages/core/src/plugin-discovery.js';
import { registerPluginRoutes } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import type { ConfigSchema } from '../../packages/schema-config/src/index.js';
import { hostedApp, NO_CONFIG_SYNC, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// GET /api/plugins 必须按 instanceId 归属工具 / 指令 / displayName。
// 生产里 tools.register 的 pluginName 就是 contextId（= instanceId）；按 definition.name
// 索引会让 name:suffix 误挂主实例的工具。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const tag = defineService<{ tag: string }>('webui-list-tag');

function reusableDef(name = 'probe-pkg') {
  return definePlugin({
    name,
    reusable: true,
    displayName: '探针包',
    uses: { provide, config },
    apply({ provide, config }) {
      provide.use(tag, { tag: String(config.use.tag ?? 'main') });
    },
  });
}

function silentApp(): App {
  const { app } = hostedApp();
  apps.push(app);
  return app;
}

type RegistryStub = { getAll(): Array<{ name: string; pluginName: string }> };

function mountPluginRoutes(
  app: App,
  extras: {
    tools?: RegistryStub;
    commands?: RegistryStub;
    /** 宿主的插件来源；不给即宿主没有插件来源 */
    source?: PluginSourceService;
  } = {},
) {
  const { expressApp, invoke } = captureRoutes();
  registerPluginRoutes(expressApp, {
    restart: { use: { restart() {} } },
    source: fixedRef(extras.source),
    plugins: app.bind({ pluginsService }).pluginsService,
    hostConfig: app.bind({ hostConfig }).hostConfig,
    tools: fixedRef(extras.tools as ToolService | undefined),
    commands: fixedRef(extras.commands as CommandService | undefined),
    services: app.bind({ services }).services.use,
    self: 'zz-webui',
    versions: () => () => undefined,
  });
  return { invoke };
}

describe('WebUI 插件列表按 instanceId 归属工具与指令', () => {
  it('披露全部 uses：核心服务也参与依赖闸，保留参数别名与可选声明，不混入敏感标签', async () => {
    const app = silentApp();
    // hooks / contributions 由提供者插件给出：先登记它们，探针才能激活；行按名字取，列表里还有这两个提供者
    await registerHubs(app);
    // 同名描述符解析同一提供者；是否可选取决于 uses 声明，不取决于描述符来自哪里。
    const sameEvents = defineService<object>('events');
    let sameProvider = false;
    const def = definePlugin({
      name: 'declared-capabilities',
      uses: {
        bus: events,
        hooks,
        contributions,
        lifecycle,
        log: logger,
        config,
        provide,
        services,
        optionalEvents: optional(sameEvents),
      },
      apply({ optionalEvents, services }) {
        sameProvider = optionalEvents.list()[0]?.id === services.use.inspect(events)[0]?.contextId;
      },
    });
    await app.plugins.register(def);
    const { invoke } = mountPluginRoutes(app);
    const out = await invoke('GET /api/plugins');
    const row = (out.body as { plugins: Array<Record<string, unknown>> }).plugins.find(
      p => p.name === 'declared-capabilities',
    );
    expect(row?.state).toBe('active');
    expect(sameProvider).toBe(true);
    expect(row).not.toHaveProperty('uses');
    expect(row?.requiredServices).toEqual([
      'events',
      'hooks',
      'contributions',
      'lifecycle',
      'logger',
      'config',
      'provide',
      'services',
    ]);
    expect(row?.optionalServices).toEqual(['events']);
    // 返回的是声明快照，修改投影不能反向改写插件定义。
    const statusOf = () => app.plugins.getStatus().find(s => s.name === 'declared-capabilities');
    const snapshot = statusOf();
    if (snapshot) snapshot.uses[0].service = 'changed';
    expect(statusOf()?.uses[0].service).toBe('events');
  });

  it('required 缺席的 pending 插件也披露依赖；零声明返回空列表', async () => {
    const app = silentApp();
    const needed = defineService<object>('needed');
    const extra = defineService<object>('extra');
    await app.plugins.register(
      definePlugin({
        name: 'waiting',
        uses: { db: needed, cache: optional(extra), log: optional(logger) },
        apply() {},
      }),
    );
    await app.plugins.register(definePlugin({ name: 'empty', apply() {} }));
    const { invoke } = mountPluginRoutes(app);
    const rows = async () =>
      ((await invoke('GET /api/plugins')).body as { plugins: Array<Record<string, unknown>> }).plugins;
    const before = await rows();
    expect(before.find(p => p.name === 'waiting')).toMatchObject({
      state: 'pending',
      requiredServices: ['needed'],
      optionalServices: ['extra', 'logger'],
    });
    expect(before.find(p => p.name === 'empty')).toMatchObject({ requiredServices: [], optionalServices: [] });
    app.bind({ provide }).provide.use(needed, {});
    await pluginsSettled(app);
    expect((await rows()).find(p => p.name === 'waiting')).toMatchObject({
      state: 'active',
      requiredServices: ['needed'],
      optionalServices: ['extra', 'logger'],
    });
  });

  it('激活中的插件：列表是 activating', async () => {
    const app = silentApp();
    const entered = deferred();
    const gate = deferred();
    const { invoke } = mountPluginRoutes(app);
    // 登记一直等着激活落定，不 await；apply 开始之后、挂起时查列表
    const registering = app.plugins.register(
      definePlugin({
        name: 'hanging-probe',
        apply: () => {
          entered.resolve();
          return gate.promise;
        },
      }),
    );
    try {
      await entered.promise;
      const row = ((await invoke('GET /api/plugins')).body as { plugins: Array<Record<string, unknown>> }).plugins.find(
        p => p.name === 'hanging-probe',
      );
      expect(row?.state).toBe('activating');
    } finally {
      gate.resolve();
      await registering;
    }
  });

  it('插件列表在没有提供者时仍返回实例偏好，不生成选择项', async () => {
    const app = silentApp();
    await app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { missing: optional(defineService<object>('missing')) },
        apply() {},
      }),
    );
    app.bind({ services }).services.use.prefer('missing', 'absent', { for: 'consumer' });
    const { invoke } = mountPluginRoutes(app);
    const { body } = await invoke('GET /api/plugins');
    const row = (body as PluginListResponse).plugins.find(p => p.instanceId === 'consumer');
    expect(row?.servicePreferences).toEqual({ missing: 'absent' });
    expect(row?.serviceSelections).toEqual({});
  });

  it('GET /api/plugins 的 tools/commands 必须按 instanceId 索引，不能用 definition.name', async () => {
    const def = reusableDef();
    const app = silentApp();
    await app.plugins.register(def, { tag: 'main' });
    await app.plugins.register(def, { tag: 'work' }, 'probe-pkg:work');
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('probe-pkg')?.state).toBe('active');
    expect(app.plugins.getPlugin('probe-pkg:work')?.state).toBe('active');

    const { invoke } = mountPluginRoutes(app, {
      tools: {
        getAll: () => [
          { name: 'tool-main', pluginName: 'probe-pkg' },
          { name: 'tool-work', pluginName: 'probe-pkg:work' },
        ],
      },
      commands: {
        getAll: () => [
          { name: 'cmd-main', pluginName: 'probe-pkg' },
          { name: 'cmd-work', pluginName: 'probe-pkg:work' },
          { name: 'cmd-next', pluginName: 'probe-pkg:work' },
        ],
      },
    });
    const out = await invoke('GET /api/plugins');
    expect(out.status).toBe(200);
    const plugins = (out.body as { plugins: Array<Record<string, unknown>> }).plugins;
    const main = plugins.find(p => p.instanceId === 'probe-pkg');
    const extra = plugins.find(p => p.instanceId === 'probe-pkg:work');
    expect(main).toBeDefined();
    expect(extra).toBeDefined();
    expect(main?.tools, '主实例只列自己的工具').toEqual(['tool-main']);
    expect(extra?.tools, '额外实例必须列自己的工具，不得误挂主实例的、也不得空').toEqual(['tool-work']);
    expect(extra?.commands).toEqual(['cmd-work', 'cmd-next']);
  });

  const SECRET_SCHEMA = {
    apiKey: { type: 'string', label: 'API Key', secret: true },
    auth: {
      label: '认证',
      fields: {
        user: { type: 'string', label: '用户' },
        credential: { type: 'string', label: '凭据', secret: true },
      },
    },
    connections: {
      type: 'array',
      label: '连接',
      items: {
        url: { type: 'string', label: '地址' },
        accessToken: { type: 'string', label: '令牌', secret: true },
      },
    },
    timeoutMs: { type: 'number', label: '超时', default: 30 },
  } as const;

  it('GET /api/plugins 列表给文档形态：密钥字段（顶层、分组内、数组元素内）是引用，原值不出接口；另给各键的引用处数', async () => {
    const seen: unknown[] = [];
    const def = definePlugin({
      name: 'secret-probe',
      configSchema: SECRET_SCHEMA,
      uses: { config },
      apply({ config: value }) {
        seen.push(value.use);
      },
    });
    const doc = {
      apiKey: { $secret: 'k.top' },
      auth: { user: 'placeholder-user', credential: { $secret: 'k.group' } },
      connections: [{ url: 'ws://127.0.0.1:0', accessToken: { $secret: 'k.item' } }],
      timeoutMs: 30,
    };
    const { app, store } = hostedApp(
      // other 只在文档里、没有登记：它对 k.top 的引用同样计数
      { plugins: { 'secret-probe': structuredClone(doc), other: { apiKey: { $secret: 'k.top' } } } },
      {
        secrets: {
          values: {
            'k.top': 'sk-PLACEHOLDER-TOP',
            'k.group': 'cred-PLACEHOLDER-GROUP',
            'k.item': 'tok-PLACEHOLDER-ITEM',
          },
        },
      },
    );
    apps.push(app);
    await registerFromDoc(app, store, def);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('secret-probe')?.state).toBe('active');
    expect(seen, '插件拿到的是解析后的原值').toEqual([
      {
        apiKey: 'sk-PLACEHOLDER-TOP',
        auth: { user: 'placeholder-user', credential: 'cred-PLACEHOLDER-GROUP' },
        connections: [{ url: 'ws://127.0.0.1:0', accessToken: 'tok-PLACEHOLDER-ITEM' }],
        timeoutMs: 30,
      },
    ]);

    const { invoke } = mountPluginRoutes(app);
    const list = await invoke('GET /api/plugins');
    expect(list.status).toBe(200);
    const body = list.body as {
      plugins: Array<{ instanceId: string; config: Record<string, unknown> }>;
      secretRefCounts: Record<string, number>;
    };
    expect(body.plugins.find(p => p.instanceId === 'secret-probe')?.config).toEqual(doc);
    expect(JSON.stringify(list.body)).not.toContain('PLACEHOLDER-');
    expect(body.secretRefCounts).toEqual({ 'k.top': 2, 'k.group': 1, 'k.item': 1 });
  });

  it('configSection：配置文件里有这个实例的段才为 true，空段也算；没有段的为 false', async () => {
    const { app, store } = hostedApp({ plugins: { 'blank-probe': {} } });
    apps.push(app);
    await registerFromDoc(app, store, definePlugin({ name: 'blank-probe', apply() {} }));
    await registerFromDoc(app, store, definePlugin({ name: 'bare-probe', apply() {} }));
    await pluginsSettled(app);
    const { invoke } = mountPluginRoutes(app);
    const body = (await invoke('GET /api/plugins')).body as {
      plugins: Array<{ instanceId: string; configSection: boolean }>;
    };
    const section = (id: string) => body.plugins.find(p => p.instanceId === id)?.configSection;
    expect(section('blank-probe')).toBe(true);
    expect(section('bare-probe')).toBe(false);
  });

  it('reusable 取自插件定义：声明了的为 true，没声明的为 false', async () => {
    const app = silentApp();
    await app.plugins.register(reusableDef());
    await app.plugins.register(definePlugin({ name: 'single-probe', apply() {} }));
    const { invoke } = mountPluginRoutes(app);
    const body = (await invoke('GET /api/plugins')).body as {
      plugins: Array<{ instanceId: string; reusable: boolean }>;
    };
    const reusable = (id: string) => body.plugins.find(p => p.instanceId === id)?.reusable;
    expect(reusable('probe-pkg')).toBe(true);
    expect(reusable('single-probe')).toBe(false);
  });

  it('宿主不提供配置文档：给运行态配置，去掉密钥字段（运行态里是原值）；不合法的值也按运行态配置校验', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const MODE_SCHEMA: ConfigSchema = {
      mode: {
        type: 'select',
        label: '模式',
        options: [
          { label: 'A', value: 'a' },
          { label: 'B', value: 'b' },
        ],
      },
    };
    await app.plugins.register(definePlugin({ name: 'mode-probe', configSchema: MODE_SCHEMA, apply() {} }), {
      mode: 'zzz',
    });
    await app.plugins.register(definePlugin({ name: 'secret-probe', configSchema: SECRET_SCHEMA, apply() {} }), {
      apiKey: 'sk-PLACEHOLDER-TOP',
      auth: { user: 'placeholder-user', credential: 'cred-PLACEHOLDER-GROUP' },
      connections: [{ url: 'ws://127.0.0.1:0', accessToken: 'tok-PLACEHOLDER-ITEM' }],
      timeoutMs: 30,
    });
    await pluginsSettled(app);
    const { invoke } = mountPluginRoutes(app);
    const body = (await invoke('GET /api/plugins')).body as {
      plugins: Array<{
        instanceId: string;
        configSection: boolean;
        config: Record<string, unknown>;
        invalid: unknown[];
      }>;
      secretRefCounts: Record<string, number>;
    };
    expect(body.plugins.find(p => p.instanceId === 'mode-probe')?.invalid).toEqual([
      expect.objectContaining({ path: 'mode', code: 'not-option' }),
    ]);
    const probe = body.plugins.find(p => p.instanceId === 'secret-probe');
    expect(probe?.config).toEqual({
      auth: { user: 'placeholder-user' },
      connections: [{ url: 'ws://127.0.0.1:0' }],
      timeoutMs: 30,
    });
    expect(probe?.configSection, '没有配置文件，也就没有配置段').toBe(false);
    expect(body.secretRefCounts).toEqual({});
  });
});

describe('列表行：包清单声明要提供的服务与此刻实际在提供的服务', () => {
  const store = defineService<object>('zz-prov-store');
  const extra = defineService<object>('zz-prov-extra');
  const declaredOnly = 'zz-prov-declared-only';

  /** 多开的提供者：主实例登记 store 两条、extra 一条，后缀实例登记 store 一条 */
  const provider = definePlugin({
    name: 'zz-prov',
    reusable: true,
    uses: { provide, config },
    apply({ provide, config }) {
      if (config.use.main !== true) {
        provide.use(store, {});
        return;
      }
      provide.use(store, {}, { entryId: 'zz-prov/a' });
      provide.use(store, {}, { entryId: 'zz-prov/b' });
      provide.use(extra, {});
    },
  });
  /** 宿主直接登记、没经插件来源加载的另一个提供者 */
  const direct = definePlugin({
    name: 'zz-direct',
    uses: { provide },
    apply({ provide }) {
      provide.use(store, {});
    },
  });
  /** 插件来源只加载了 zz-prov，它的包清单声明 store 与一个它没在提供的服务 */
  const source: PluginSourceService = {
    rescan: async () => [],
    loaded: name => name === provider.name,
    declaredProvides: name => (name === provider.name ? [store.name, declaredOnly] : undefined),
    loadFailure: () => undefined,
  };

  async function rows(app: App, from?: PluginSourceService) {
    const { invoke } = mountPluginRoutes(app, { source: from });
    const { body } = await invoke('GET /api/plugins');
    return (JSON.parse(JSON.stringify(body)) as { plugins: Array<Record<string, unknown>> }).plugins;
  }

  it('实际在提供的按服务数这个实例的登记条数，别的实例与插件登记的不算在它头上；声明的按插件名问插件来源，不是经它加载的没有', async () => {
    const app = silentApp();
    await app.plugins.register(provider, { main: true });
    await app.plugins.register(provider, {}, 'zz-prov:work');
    await app.plugins.register(direct);
    await pluginsSettled(app);
    const list = await rows(app, source);
    const row = (id: string) => list.find(p => p.instanceId === id);
    expect(row('zz-prov')).toMatchObject({
      declaredProvides: [store.name, declaredOnly],
      providing: { [store.name]: 2, [extra.name]: 1 },
    });
    expect(row('zz-prov:work')).toMatchObject({
      declaredProvides: [store.name, declaredOnly],
      providing: { [store.name]: 1 },
    });
    expect(row('zz-direct')?.providing).toEqual({ [store.name]: 1 });
    expect(row('zz-direct'), '没经插件来源加载，读不到它的包清单').not.toHaveProperty('declaredProvides');
  });

  it('宿主没有插件来源：读不到包清单，不给声明的；实际在提供的照数；什么都没登记的为空', async () => {
    const app = silentApp();
    await app.plugins.register(provider, { main: true });
    await app.plugins.register(definePlugin({ name: 'zz-idle', apply() {} }));
    await pluginsSettled(app);
    const list = await rows(app);
    const row = (id: string) => list.find(p => p.instanceId === id);
    expect(row('zz-prov')).not.toHaveProperty('declaredProvides');
    expect(row('zz-prov')?.providing).toEqual({ [store.name]: 2, [extra.name]: 1 });
    expect(row('zz-idle')?.providing).toEqual({});
  });

  it('正在关、条目还没撤回的不算在提供：停用之后、它开始关之前（required 它的插件还没关完），那一行的 providing 为空，写着它在等谁', async () => {
    const userClosed = deferred();
    const closing = definePlugin({
      name: 'zz-prov-closing',
      uses: { provide },
      apply({ provide }) {
        provide.use(store, {});
      },
    });
    // required 它发布的服务、关得慢：它要等这个插件关完才开始关、撤回条目
    const user = definePlugin({
      name: 'zz-prov-user-slow',
      uses: { store, lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => userClosed.promise);
      },
    });
    const app = silentApp();
    await app.plugins.register(closing);
    await app.plugins.register(user);
    const disabling = app.plugins.disable(closing.name);
    const seats = app
      .bind({ services })
      .services.use.inspect(store)
      .map(entry => entry.seat);
    const row = (await rows(app)).find(p => p.instanceId === closing.name);
    userClosed.resolve();
    await disabling;
    expect(seats, '条目还没撤回').toEqual([closing.name]);
    expect(row).toMatchObject({ state: 'deactivating', waitingFor: [user.name], providing: {} });
  });

  it('缺服务按包清单声明的追根：没在跑的提供者只有这样认得出；管理动作的回执同一说法', async () => {
    const needed = defineService<object>('zz-prov-needed');
    const off = definePlugin({
      name: 'zz-prov-off',
      uses: { provide },
      apply({ provide }) {
        provide.use(needed, {});
      },
    });
    const app = silentApp();
    await app.plugins.register(off);
    await app.plugins.register(definePlugin({ name: 'zz-prov-user', uses: { needed }, apply() {} }));
    await app.plugins.disable(off.name);
    await pluginsSettled(app);
    const declaring: PluginSourceService = {
      rescan: async () => [],
      loaded: name => name === off.name,
      declaredProvides: name => (name === off.name ? [needed.name] : undefined),
      loadFailure: () => undefined,
    };
    const { invoke } = mountPluginRoutes(app, { source: declaring });
    const list = ((await invoke('GET /api/plugins')).body as { plugins: Array<Record<string, unknown>> }).plugins;
    expect(list.find(p => p.instanceId === 'zz-prov-user')).toMatchObject({
      state: 'pending',
      lacking: [{ service: needed.name, chain: [off.name], root: { kind: 'disabled', instance: off.name } }],
      waiting: [],
    });
    const reloaded = await invoke('POST /api/plugins/:name/reload', { params: { name: 'zz-prov-user' } });
    expect(JSON.stringify(reloaded.body)).toContain(`${off.name} 已停用`);
  });

  it('主实例已卸载、后缀实例还在且失败：后缀实例那一行带包清单声明，必需它声明的服务的插件，根是后缀实例', async () => {
    const needed = defineService<object>('zz-sfx-needed');
    const pkg = definePlugin({
      name: 'zz-sfx',
      reusable: true,
      uses: { provide, config },
      apply({ provide, config }) {
        if (config.use.fail === true) throw new Error('初始化失败');
        provide.use(needed, {});
      },
    });
    const { app, store } = hostedApp({ plugins: { 'zz-sfx:b': { fail: true } } });
    apps.push(app);
    // 插件来源用宿主的发现驱动：经它从包清单声明了 needed 的包登记主实例与配置里的后缀实例
    const discovery = createPluginDiscovery(
      app,
      {
        discover: async () => [
          {
            name: pkg.name,
            source: 'mem',
            manifest: { name: pkg.name, aalis: { service: { provides: [needed.name] } } },
          },
        ],
        load: async () => pkg,
      },
      store,
      NO_CONFIG_SYNC,
    );
    await discovery.loadAll();
    await app.plugins.register(definePlugin({ name: 'zz-sfx-user', uses: { needed }, apply() {} }));
    await app.plugins.unload(pkg.name);
    await pluginsSettled(app);
    expect(app.plugins.getStatus().map(({ instanceId, state }) => [instanceId, state])).toEqual([
      ['zz-sfx:b', 'error'],
      ['zz-sfx-user', 'pending'],
    ]);
    const list = await rows(app, discovery);
    expect(list.find(p => p.instanceId === 'zz-sfx:b')?.declaredProvides).toEqual([needed.name]);
    expect(list.find(p => p.instanceId === 'zz-sfx-user')).toMatchObject({
      lacking: [{ service: needed.name, chain: ['zz-sfx:b'], root: { kind: 'error', instance: 'zz-sfx:b' } }],
      waiting: [],
    });
  });
});
