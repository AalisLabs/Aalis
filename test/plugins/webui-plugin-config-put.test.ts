import type { Logger, PluginManagerService, ServiceSelection } from '@aalis/core';
import type { ConfigSchema } from '@aalis/schema-config';
import { afterEach, describe, expect, it } from 'vitest';
import { type ConfigDocument, type HostConfig, hostConfig } from '../../packages/api-host-config/src/index.js';
import { assertValidInstanceId } from '../../packages/core/src/composition/plugin-definition.js';
import { App, config, definePlugin, lifecycle, pluginsService } from '../../packages/core/src/index.js';
import { registerPluginRoutes } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import { type ConfigStore, createConfigStore, installHostConfig } from '../../packages/runtime/src/config-store.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { within } from '../helpers/settling.js';

// PUT /api/plugins/:name/config 必须与 YAML watch 同一政策：按 configSchema 裁未知键。
// :name 非法时 core 抛 Error，路由映射为 400 并透出 message（不把管理面输入变成 500）。

function refStub<T>(instance: unknown): ServiceSelection<T> {
  return fixedRef(instance as T);
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function silentLogger(): Logger {
  const l: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child: () => l,
  };
  return l;
}

/** 落盘像写文件一样隔一个宏任务才落定：插件按新配置重建得比落盘快的，回执时已经落定 */
const fileLike = { save: macrotask };

function silentApp(opts?: { config?: Partial<ConfigDocument>; logger?: Logger }): { app: App; store: ConfigStore } {
  const hosted = hostedApp(opts?.config, { logger: opts?.logger ?? silentLogger(), provider: fileLike });
  apps.push(hosted.app);
  return hosted;
}

function attachRoutes(opts: { plugins: PluginManagerService; hostConfig: HostConfig; logger?: Logger }): {
  putPlugin: (name: string, body: unknown) => Promise<{ status: number; body?: unknown }>;
} {
  const { expressApp, invoke } = captureRoutes();
  registerPluginRoutes(
    expressApp,
    {
      restart: { use: { restart() {} } },
      source: ref(),
      plugins: refStub(opts.plugins),
      hostConfig: refStub(opts.hostConfig),
      tools: ref(),
      commands: ref(),
      services: { names: () => [], preferred: () => undefined, inspect: () => [] },
      self: 'zz-webui',
      versions: () => () => undefined,
      logger: opts.logger,
    },
    () => (_req: unknown, _res: unknown, next: () => void) => next(),
  );

  return {
    putPlugin: (name, body) =>
      invoke('PUT /api/plugins/:name/config', {
        params: { name },
        body: { config: body },
        headers: {},
      }),
  };
}

const SCHEMA: ConfigSchema = {
  apiKey: { type: 'string', label: 'API Key' },
  baseUrl: { type: 'string', label: 'Base URL', default: 'https://api.example.com' },
  timeoutMs: { type: 'number', label: '超时', default: 30000 },
};

describe('PUT /api/plugins/:name/config 与 watch 路径对齐', () => {
  it('叠加 stored、PUT 响应不回显密钥、reload 后 config 是新的且与配置文档不别名', async () => {
    const { app, store } = silentApp({
      config: {
        plugins: {
          target: {
            apiKey: 'sk-REAL-SECRET',
            baseUrl: 'https://api.example.com',
            timeoutMs: 30000,
          },
        },
      },
    });
    let seen: Record<string, unknown> | undefined;
    await registerFromDoc(
      app,
      store,
      definePlugin({
        name: 'target',
        configSchema: SCHEMA,
        uses: { config },
        apply({ config: cfg }) {
          seen = cfg.use as Record<string, unknown>;
        },
      }),
    );
    expect(app.plugins.getPlugin('target')?.state).toBe('active');
    expect(seen?.apiKey).toBe('sk-REAL-SECRET');

    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
    });

    const put = await api.putPlugin('target', { timeoutMs: 60000 });
    expect(put.status).toBe(200);
    const putText = JSON.stringify(put.body);
    expect(putText, 'PUT 响应不得回显密钥').not.toContain('sk-REAL-SECRET');
    expect(app.plugins.getPlugin('target')?.state).toBe('active');

    expect(seen?.timeoutMs, 'reload 后内置 config 是新值').toBe(60000);
    expect(seen?.apiKey, '未提交的密钥必须从 stored 叠回去').toBe('sk-REAL-SECRET');
    expect(app.plugins.getPlugin('target')?.config).toMatchObject({
      apiKey: 'sk-REAL-SECRET',
      timeoutMs: 60000,
    });

    const fromDoc = store.getPluginConfig('target') as { timeoutMs: number };
    expect(fromDoc).not.toBe(seen);
    expect(fromDoc).not.toBe(app.plugins.getPlugin('target')?.config);
    (seen as { timeoutMs: number }).timeoutMs = 1;
    expect(fromDoc.timeoutMs, '就地改插件 config 不得写穿配置文档').toBe(60000);
    expect(store.getPluginConfig('target').timeoutMs).toBe(60000);
  });

  it('PUT 未知键不进 stored / 现场 config，并 warn 点名（与 config-sync 同一政策）', async () => {
    const warnings: string[] = [];
    const logger = silentLogger();
    logger.warn = (msg: string, ...rest: unknown[]) => {
      warnings.push([msg, ...rest].map(String).join(' '));
    };
    const { app, store } = silentApp({
      logger,
      config: {
        plugins: { target: { apiKey: 'sk-REAL-SECRET', timeoutMs: 30000 } },
      },
    });
    await registerFromDoc(
      app,
      store,
      definePlugin({
        name: 'target',
        configSchema: SCHEMA,
        uses: { config },
        apply() {},
      }),
    );
    expect(app.plugins.getPlugin('target')?.state).toBe('active');

    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
      logger,
    });
    const unknown = await api.putPlugin('target', { timeoutMs: 70000, sneaky: true });
    expect(unknown.status).toBe(200);
    expect(unknown.body, '被裁的字段回给调用方，不静默吞掉').toEqual({
      ok: true,
      message: '插件 target 配置已更新（已忽略未声明的配置字段：sneaky）',
      ignored: ['sneaky'],
      removed: [],
    });
    expect(
      (store.getPluginConfig('target') as { sneaky?: unknown }).sneaky,
      'PUT 未知键应裁掉（与 config-sync 同一政策）',
    ).toBeUndefined();
    expect((app.plugins.getPlugin('target')?.config as { sneaky?: unknown }).sneaky).toBeUndefined();
    expect(store.getPluginConfig('target').timeoutMs).toBe(70000);
    const hit = warnings.find(w => w.includes('裁掉 schema 外字段'));
    expect(hit, '裁剪必须点名，不能静默').toBeTruthy();
    expect(hit).toContain('sneaky');
    expect(hit).toContain('target');
  });

  it('文档里原有的 schema 外字段不算本次提交被忽略：另列 removed，写回时从配置文件删除', async () => {
    const { app, store } = silentApp({
      config: { plugins: { target: { apiKey: 'sk-PLACEHOLDER', timeoutMs: 30000, legacyKnob: 1 } } },
    });
    await registerFromDoc(app, store, definePlugin({ name: 'target', configSchema: SCHEMA, apply() {} }));
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
    });

    const reply = await api.putPlugin('target', { timeoutMs: 60000, sneaky: true });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      ok: true,
      message: '插件 target 配置已更新（已忽略未声明的配置字段：sneaky）（已从配置文件移除未声明的字段：legacyKnob）',
      ignored: ['sneaky'],
      removed: ['legacyKnob'],
    });
    expect(Object.hasOwn(store.getPluginConfig('target'), 'legacyKnob'), '照现有政策从文件删除').toBe(false);
  });
});

describe('PUT /api/plugins/:name/config 按宿主的裁剪政策', () => {
  it('宿主保留未知字段（trimUnknownFields=false）：WebUI 同样不裁、不附「已忽略」，原样再存判为无改动', async () => {
    const store = createConfigStore(
      {
        logLevel: 'error',
        plugins: { target: { apiKey: 'sk-PLACEHOLDER', timeoutMs: 30000, legacyKnob: 1 } },
      },
      fileLike,
    );
    const app = new App({ logLevel: 'error', logger: silentLogger() });
    apps.push(app);
    installHostConfig(app, store, { trimUnknownFields: false });
    let applies = 0;
    await registerFromDoc(
      app,
      store,
      definePlugin({
        name: 'target',
        configSchema: SCHEMA,
        apply() {
          applies++;
        },
      }),
    );
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({ plugins: bound.plugins.use, hostConfig: bound.hostConfig.use });

    const reply = await api.putPlugin('target', { timeoutMs: 60000, sneaky: true });
    expect(reply.body).toEqual({ ok: true, message: '插件 target 配置已更新', ignored: [], removed: [] });
    expect(store.getPluginConfig('target')).toMatchObject({ legacyKnob: 1, sneaky: true, timeoutMs: 60000 });
    expect(app.plugins.getPlugin('target')?.config).toMatchObject({ legacyKnob: 1, sneaky: true });

    // 未知字段同在比较里：原样再存判为无改动，不重建插件
    const before = applies;
    const again = await api.putPlugin('target', { ...store.getPluginConfig('target') });
    expect((again.body as { message: string }).message).toBe('插件 target 配置无改动，已写回配置文件');
    expect(applies).toBe(before);
  });
});

describe('PUT /api/plugins/:name/config 无改动时不重建插件', () => {
  const FULL = { apiKey: 'sk-PLACEHOLDER', baseUrl: 'https://api.example.com', timeoutMs: 30000 };

  /** 登记 target 并挂路由；save 计数经窄面外包一层，apply 计数即激活（含 reload 重建）次数 */
  async function bootTarget(opts: { config: Record<string, unknown>; failFirstApply?: boolean }) {
    const { app, store } = silentApp({ config: { plugins: { target: opts.config } } });
    let applies = 0;
    await registerFromDoc(
      app,
      store,
      definePlugin({
        name: 'target',
        configSchema: SCHEMA,
        apply() {
          applies++;
          if (opts.failFirstApply && applies === 1) throw new Error('首次激活失败');
        },
      }),
    );
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    // 落盘计数挂在存储层：applyPluginConfig 在宿主内部落盘，不经插件拿到的 save
    let saves = 0;
    const persist = store.persist;
    store.persist = notes => {
      saves++;
      return persist(notes);
    };
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
    });
    return { app, store, api, applies: () => applies, saves: () => saves };
  }

  it('只带 schema 外字段：回「无改动，已写回配置文件」并点名被裁字段，不 reload，照常落盘', async () => {
    const w = await bootTarget({ config: { ...FULL } });
    expect(w.app.plugins.getPlugin('target')?.state).toBe('active');
    expect(w.applies()).toBe(1);

    const reply = await w.api.putPlugin('target', { typoField: 1 });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      ok: true,
      message: '插件 target 配置无改动，已写回配置文件（已忽略未声明的配置字段：typoField）',
      ignored: ['typoField'],
      removed: [],
    });
    expect(w.applies(), '配置没变，插件（及其下游）不该被重建').toBe(1);
    expect(w.saves(), '仍要落盘：原样重试得能补上此前写文件失败的保存').toBe(1);
    expect(w.store.getPluginConfig('target')).toEqual(FULL);
  });

  it('原样提交现值：同样回「无改动」', async () => {
    const w = await bootTarget({ config: { ...FULL } });
    const reply = await w.api.putPlugin('target', { ...FULL });
    expect(reply.body).toEqual({
      ok: true,
      message: '插件 target 配置无改动，已写回配置文件',
      ignored: [],
      removed: [],
    });
    expect(w.applies()).toBe(1);
    expect(w.saves()).toBe(1);
  });

  it('运行态已是这份配置、文档却不同：照常写文档并落盘', async () => {
    const { app, store } = silentApp();
    // 运行态直接拿到 FULL，文档里没有这个插件的配置段
    await app.plugin(definePlugin({ name: 'target', configSchema: SCHEMA, apply() {} }), { ...FULL });
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
    });

    const reply = await api.putPlugin('target', { ...FULL });
    expect((reply.body as { message: string }).message).toBe('插件 target 配置已更新');
    expect(store.getPluginConfig('target')).toEqual(FULL);
  });

  it('error 态插件原样保存：照旧走 reload 重试激活并落盘', async () => {
    const w = await bootTarget({ config: { ...FULL }, failFirstApply: true });
    expect(w.app.plugins.getPlugin('target')?.state).toBe('error');

    const reply = await w.api.putPlugin('target', { ...FULL });
    expect(reply.status).toBe(200);
    expect((reply.body as { message: string }).message).toBe('插件 target 配置已更新');
    expect(w.applies()).toBe(2);
    expect(w.app.plugins.getPlugin('target')?.state).toBe('active');
    expect(w.saves()).toBe(1);
  });
});

describe('PUT /api/plugins/:name/config 不等重载做完', () => {
  it('插件的清理不返回：照常写进配置文档并回 200，回执写尚未激活', async () => {
    const { app, store } = silentApp({ config: { plugins: { target: { apiKey: 'sk-PLACEHOLDER' } } } });
    const release = deferred();
    await registerFromDoc(
      app,
      store,
      definePlugin({
        name: 'target',
        configSchema: SCHEMA,
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => release.promise);
        },
      }),
    );
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({ plugins: bound.plugins.use, hostConfig: bound.hostConfig.use });
    try {
      const reply = await within(api.putPlugin('target', { timeoutMs: 5000 }), 1000);
      expect(reply).toEqual({
        status: 200,
        body: { ok: true, message: '插件 target 配置已更新；尚未激活，结果以插件列表为准', ignored: [], removed: [] },
      });
      expect(store.getPluginConfig('target')).toMatchObject({ timeoutMs: 5000 });
      expect(app.plugins.getPlugin('target')?.state).toBe('deactivating');
    } finally {
      release.resolve();
    }
  });
});

describe('PUT /api/plugins/:name/config 保存前校验：拦新不追旧', () => {
  const CHECKED: ConfigSchema = {
    mode: {
      type: 'select',
      label: '模式',
      default: 'a',
      options: [
        { label: 'A', value: 'a' },
        { label: 'B', value: 'b' },
      ],
    },
    tags: {
      type: 'multiselect',
      label: '标签',
      default: [],
      options: [
        { label: 'X', value: 'x' },
        { label: 'Y', value: 'y' },
      ],
    },
    token: { type: 'string', label: '口令', required: true },
    port: { type: 'number', label: '端口', default: 8080 },
    note: { type: 'string', label: '备注' },
  };

  async function boot(stored: Record<string, unknown>) {
    const { app, store } = silentApp({ config: { plugins: { target: stored } } });
    await registerFromDoc(app, store, definePlugin({ name: 'target', configSchema: CHECKED, apply() {} }));
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
    });
    return { store, api };
  }

  it('新写入选项外的 select 值：400，响应带 issues，不落盘', async () => {
    const { store, api } = await boot({ token: 't', mode: 'a' });
    const reply = await api.putPlugin('target', { mode: 'zzz' });
    expect(reply.status).toBe(400);
    expect((reply.body as { issues: unknown }).issues).toEqual([
      { path: 'mode', message: '不是可选值（"a"、"b"）之一', kind: 'invalid', code: 'not-option' },
    ]);
    expect(store.getPluginConfig('target').mode).toBe('a');
  });

  it('文档里存着选项外的旧值：只改别的字段照常保存，旧值原样保留', async () => {
    const { store, api } = await boot({ token: 't', mode: 'legacy' });
    const reply = await api.putPlugin('target', { note: 'n' });
    expect(reply.status).toBe(200);
    expect(store.getPluginConfig('target')).toMatchObject({ mode: 'legacy', note: 'n' });
  });

  it('本次编辑造成必填字段缺失（没配全）：放行落盘', async () => {
    const { store, api } = await boot({ token: 't' });
    // 顶层 null 表示清空：必填、没有默认值的字符串回到空串占位
    const reply = await api.putPlugin('target', { token: null });
    expect(reply.status).toBe(200);
    expect(store.getPluginConfig('target').token).toBe('');
  });

  it('number 字段提交加引号的数字：放行，按提交的原样落盘（插件读取时由 parseConfig 换算）', async () => {
    const { store, api } = await boot({ token: 't' });
    const reply = await api.putPlugin('target', { port: '9090' });
    expect(reply.status).toBe(200);
    expect(store.getPluginConfig('target').port).toBe('9090');
  });

  it('删掉存量坏元素前面的元素、它的下标随之前移：仍算存量，照常保存', async () => {
    const { store, api } = await boot({ token: 't', tags: ['x', 'legacy'] });
    const reply = await api.putPlugin('target', { tags: ['legacy'] });
    expect(reply.status).toBe(200);
    expect(store.getPluginConfig('target').tags).toEqual(['legacy']);
  });

  it('在存量坏元素之外再加一个选项外元素：多出的那条算新增，400', async () => {
    const { store, api } = await boot({ token: 't', tags: ['legacy'] });
    const reply = await api.putPlugin('target', { tags: ['legacy', 'other'] });
    expect(reply.status).toBe(400);
    expect((reply.body as { issues: unknown }).issues).toEqual([
      { path: 'tags[1]', message: '不是可选值（"x"、"y"）之一', kind: 'invalid', code: 'not-option' },
    ]);
    expect(store.getPluginConfig('target').tags).toEqual(['legacy']);
  });
});

describe('PUT /api/plugins/:name/config 保留配置块键序', () => {
  it('文档里原有的键保持原顺序，缺的默认键追加到末尾', async () => {
    // 默认值的声明顺序是 baseUrl、timeoutMs；文档里是 timeoutMs、apiKey，且没有 baseUrl
    const { app, store } = silentApp({
      config: { plugins: { target: { timeoutMs: 30000, apiKey: 'sk-PLACEHOLDER' } } },
    });
    await registerFromDoc(app, store, definePlugin({ name: 'target', configSchema: SCHEMA, apply() {} }));
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
    });

    expect((await api.putPlugin('target', { timeoutMs: 60000 })).status).toBe(200);
    expect(Object.keys(store.getPluginConfig('target'))).toEqual(['timeoutMs', 'apiKey', 'baseUrl']);
  });
});

const NESTED: ConfigSchema = {
  apiKey: { type: 'string', label: 'API Key' },
  timeoutMs: { type: 'number', label: '超时', default: 30000 },
  retry: {
    label: '重试',
    fields: {
      delayMs: { type: 'number', label: '间隔', default: 100 },
      maxTries: { type: 'number', label: '次数' },
    },
  },
  hosts: {
    type: 'array',
    label: '主机',
    items: { url: { type: 'string', label: '地址' }, port: { type: 'number', label: '端口', default: 80 } },
  },
};

async function bootNested(target: Record<string, unknown>) {
  const { app, store } = silentApp({ config: { plugins: { target } } });
  await registerFromDoc(app, store, definePlugin({ name: 'target', configSchema: NESTED, apply() {} }));
  const bound = app.bind({ plugins: pluginsService, hostConfig });
  const api = attachRoutes({
    plugins: bound.plugins.use,
    hostConfig: bound.hostConfig.use,
  });
  return { app, store, api };
}

describe('PUT /api/plugins/:name/config 分组里的未声明子字段', () => {
  it('提交的分组里多出的子字段算本次忽略，不算从文件移除', async () => {
    const { store, api } = await bootNested({ apiKey: 'sk-PLACEHOLDER', legacyKnob: 1 });

    const reply = await api.putPlugin('target', { retry: { maxTries: 5, extra: true } });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ ignored: ['retry.extra'], removed: ['legacyKnob'] });
    expect(store.getPluginConfig('target').retry).toEqual({ maxTries: 5, delayMs: 100 });
  });
});

describe('PUT /api/plugins/:name/config 清空顶层字段', () => {
  it('值为 null 的顶层键删除后按默认值处理；分组整块替换并补齐默认子键，数组整块替换', async () => {
    const { app, store, api } = await bootNested({
      apiKey: 'sk-PLACEHOLDER',
      timeoutMs: 60000,
      retry: { delayMs: 500, maxTries: 3 },
      hosts: [{ url: 'ws://127.0.0.1:0', port: 8080 }],
    });

    const reply = await api.putPlugin('target', {
      apiKey: null,
      timeoutMs: null,
      retry: { maxTries: 5 },
      hosts: [{ url: 'ws://127.0.0.1:1' }],
    });
    expect(reply.status).toBe(200);
    const expected = {
      timeoutMs: 30000,
      retry: { maxTries: 5, delayMs: 100 },
      hosts: [{ url: 'ws://127.0.0.1:1' }],
    };
    expect(store.getPluginConfig('target'), '没有默认值的删掉，有默认值的回到默认值').toEqual(expected);
    expect(Object.keys(store.getPluginConfig('target')), '回到默认值的键留在原位').toEqual([
      'timeoutMs',
      'retry',
      'hosts',
    ]);
    expect(app.plugins.getPlugin('target')?.config).toEqual(expected);
  });

  it('提交里没有的键保持原值：只有显式 null 才删除', async () => {
    const { store, api } = await bootNested({ apiKey: 'sk-PLACEHOLDER', timeoutMs: 60000 });

    expect((await api.putPlugin('target', { retry: { maxTries: 1 } })).status).toBe(200);
    expect(store.getPluginConfig('target')).toEqual({
      apiKey: 'sk-PLACEHOLDER',
      timeoutMs: 60000,
      retry: { maxTries: 1, delayMs: 100 },
    });
  });
});

describe('PUT /api/plugins/:name/config 请求体', () => {
  it('config 是数组时 400，配置文档与运行态不变：数组会被展开成下标键写进配置', async () => {
    const stored = { apiKey: 'sk-PLACEHOLDER', timeoutMs: 30000 };
    const { app, store } = silentApp({ config: { plugins: { loose: structuredClone(stored) } } });
    // 不带 schema：没有裁剪兜底，下标键会原样写进配置文件
    await registerFromDoc(app, store, definePlugin({ name: 'loose', apply() {} }));
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
    });

    expect(await api.putPlugin('loose', [{ timeoutMs: 5 }])).toEqual({
      status: 400,
      body: { error: 'config 字段必须是对象' },
    });
    expect(store.getPluginConfig('loose')).toEqual(stored);
    expect(app.plugins.getPlugin('loose')?.config).toEqual(stored);
  });
});

describe('PUT /api/plugins/:name/config 非法 id', () => {
  it(':name 是危险键时 core 抛 Error，路由返回 400 并透出 message', async () => {
    // `constructor` 是定义闸已拒的形状（危险键）。在窄面外用同一道闸包一层，
    // 钉的是路由「core 抛 Error → 400 + message」而不是自己猜非法规则。
    const { app } = silentApp();
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const inner = bound.hostConfig.use;
    const gated: HostConfig = Object.create(inner) as HostConfig;
    gated.getPluginConfig = (id: string) => {
      assertValidInstanceId(id);
      return inner.getPluginConfig(id);
    };
    gated.setPluginConfig = (id: string, cfg: Record<string, unknown>) => {
      assertValidInstanceId(id);
      inner.setPluginConfig(id, cfg);
    };
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: gated,
    });

    const illegal = 'constructor';
    let thrown: Error | undefined;
    try {
      assertValidInstanceId(illegal);
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown).toBeInstanceOf(Error);

    const put = await api.putPlugin(illegal, { timeoutMs: 1 });
    expect(put.status).toBe(400);
    expect((put.body as { error: string }).error).toBe(thrown?.message);
  });

  it('PUT /api/plugins/__proto__/config 返回 400 且 message 含 插件 id 不合法：__proto__', async () => {
    const { app } = silentApp();
    const bound = app.bind({ plugins: pluginsService, hostConfig });
    const api = attachRoutes({
      plugins: bound.plugins.use,
      hostConfig: bound.hostConfig.use,
    });

    const put = await api.putPlugin('__proto__', { timeoutMs: 1 });
    expect(put.status).toBe(400);
    expect((put.body as { error: string }).error).toContain('插件 id 不合法：__proto__');
  });
});
