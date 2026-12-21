import { afterEach, describe, expect, it } from 'vitest';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { alignConfigFile, installConfigHotReload, withPluginConfigSync } from '../../packages/core/src/config-sync.js';
import {
  type App,
  type ConfigDocument,
  ConfigSaveRefusedError,
  config,
  definePlugin,
  type HostConfig,
  hostConfig,
  isConfigSaveRefused,
  type Logger,
  lifecycle,
  type PluginDefinition,
} from '../../packages/core/src/index.js';
import { createPluginDiscovery, type PluginLoader } from '../../packages/core/src/plugin-discovery.js';
import { type ConfigSchema, parseConfig } from '../../packages/schema-config/src/index.js';
import { defineTexts, resolveSource, resolveText, type TextRef, textOf } from '../../packages/schema-i18n/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { hostedApp, NO_CONFIG_SYNC, NO_NOTES, registerFromDoc } from '../fixtures/app.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// @aalis/core — 密钥存储与配置文档
//
// 文档里密钥字段只放引用，值在密钥存储（secrets.yaml）。插件拿到的 host-config：applyPluginConfig 一步完成
// 拆密钥、运行态、文档与落盘（先密钥后文档）；setPluginConfig 不收密钥字段上的明文。登记与热重载解析引用；
// 悬空引用让插件激活失败、点名键名。配置同步把文档里的明文移进密钥存储。孤儿键只在宿主经自己的写入换掉或删掉
// 最后一处引用后、文档落盘之后删除。provider 是替身，记录每次落盘的快照与顺序。
// ════════════════════════════════════════════════════════════

const SCHEMA = {
  apiKey: { type: 'string', label: 'Key', secret: true },
  model: { type: 'string', label: 'Model', default: 'm1' },
  conns: {
    type: 'array',
    label: 'C',
    items: { url: { type: 'string', label: 'U' }, token: { type: 'string', label: 'T', secret: true } },
  },
} satisfies ConfigSchema;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function recorder() {
  const lines: string[] = [];
  const logger: Logger = {
    debug() {},
    info: (...a: unknown[]) => void lines.push(`info ${a.map(String).join(' ')}`),
    warn: (...a: unknown[]) => void lines.push(`warn ${a.map(String).join(' ')}`),
    error: (...a: unknown[]) => void lines.push(`error ${a.map(String).join(' ')}`),
    child: () => logger,
  };
  return { logger, lines };
}

/** 插件照真实写法经 parseConfig 读配置：记下每次激活拿到的值与失败 */
function probe(name: string, opts: { reusable?: boolean } = {}) {
  const seen: Record<string, unknown>[] = [];
  const definition = definePlugin({
    name,
    reusable: opts.reusable,
    configSchema: SCHEMA,
    uses: { config },
    apply({ config: raw }) {
      seen.push(parseConfig(SCHEMA, raw.use) as Record<string, unknown>);
    },
  });
  return { definition, seen };
}

function world(doc: Partial<ConfigDocument>, secrets: Record<string, unknown> = {}) {
  const order: string[] = [];
  const savedConfigs: ConfigDocument[] = [];
  const savedSecrets: Record<string, unknown>[] = [];
  const failConfigSave = { on: false };
  // 密钥文件下一次（或接下来几次）保存失败：缺省模拟盘上有尚未生效的外部修改而拒写，refused 为 false 时是写入失败
  const failSecretsSave = { times: 0, refused: true };
  // 设上之后的下一次保存挂起到它兑现：快照在调用时拍下，兑现后才记为写成（模拟异步 provider）
  const hold: { config?: Promise<void>; secrets?: Promise<void> } = {};
  const emit: { config?: (next: ConfigDocument) => void; secrets?: (next: Record<string, unknown>) => void } = {};
  const { logger, lines } = recorder();
  const { app, store } = hostedApp(doc, {
    logger,
    provider: {
      save: snapshot => {
        if (failConfigSave.on) throw new Error('写盘失败');
        const copy = structuredClone(snapshot);
        const done = () => {
          order.push('config');
          savedConfigs.push(copy);
        };
        const gate = hold.config;
        hold.config = undefined;
        if (gate) return gate.then(done);
        done();
      },
      watch: cb => {
        emit.config = cb;
        return () => {};
      },
    },
    secrets: {
      values: structuredClone(secrets),
      provider: {
        save: values => {
          if (failSecretsSave.times > 0) {
            failSecretsSave.times--;
            if (!failSecretsSave.refused) throw new Error('写盘失败');
            throw new ConfigSaveRefusedError('密钥文件有尚未生效的外部修改，为免覆盖已拒绝本次保存');
          }
          const copy = structuredClone(values);
          const done = () => {
            order.push('secrets');
            savedSecrets.push(copy);
          };
          const gate = hold.secrets;
          hold.secrets = undefined;
          if (gate) return gate.then(done);
          done();
        },
        watch: cb => {
          emit.secrets = cb;
          return () => {};
        },
      },
    },
  });
  apps.push(app);
  const host = (): HostConfig => app.bind({ hostConfig }).hostConfig.use;
  return { app, store, host, order, savedConfigs, savedSecrets, failConfigSave, failSecretsSave, hold, emit, lines };
}

function loaderOf(definitions: PluginDefinition[]): PluginLoader {
  return {
    discover: async () => definitions.map(d => ({ name: d.name, source: d.name })),
    load: async d => definitions.find(def => def.name === d.name) ?? null,
  };
}

/** 日志的订阅方在头一条含 needle 的 level 级日志记下之后，当场提交 config；交回的函数取那次提交 */
function submitOnLog(
  w: ReturnType<typeof world>,
  level: 'info' | 'warn' | 'error',
  needle: string,
  config: Record<string, unknown>,
  instanceId = 'p',
) {
  let inner: Promise<unknown> | undefined;
  let fired = false;
  const log = w.app.logger[level].bind(w.app.logger);
  w.app.logger[level] = (msg: string, ...rest: unknown[]) => {
    log(msg, ...rest);
    if (fired || !msg.includes(needle)) return;
    // 里层那一次也可能记同一种日志：只在头一条上提交
    fired = true;
    inner = w.host().applyPluginConfig(instanceId, config);
  };
  return () => inner;
}

describe('applyPluginConfig', () => {
  it('密钥字段上的明文：值进密钥存储、文档换成引用、运行态拿到原值；先写密钥再写文档，文档快照里没有原值', async () => {
    const w = world({ plugins: { p: { model: 'm1' } } });
    const p = probe('p');
    await registerFromDoc(w.app, w.store, p.definition);

    const result = await w.host().applyPluginConfig('p', { model: 'm2', apiKey: 'sk-PLACEHOLDER-1' });
    expect(result).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: [] });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm2', apiKey: { $secret: 'p.apiKey' } });
    await pluginsSettled(w.app);
    expect(p.seen.at(-1)).toEqual({ model: 'm2', apiKey: 'sk-PLACEHOLDER-1' });
    expect(w.order).toEqual(['secrets', 'config']);
    expect(w.savedSecrets.at(-1)).toEqual({ 'p.apiKey': 'sk-PLACEHOLDER-1' });
    expect(JSON.stringify(w.savedConfigs)).not.toContain('sk-PLACEHOLDER-1');
    expect(w.lines.join('\n')).not.toContain('sk-PLACEHOLDER-1');
    expect(w.lines).toContain('info 已把 p 的 apiKey 写进 密钥存储（键 p.apiKey）');
  });

  it('原样交回引用：解析结果与运行态相同，不重建插件，照常落盘', async () => {
    const w = world({ plugins: { p: { model: 'm1', apiKey: { $secret: 'k' } } } }, { k: 'sk-PLACEHOLDER' });
    const p = probe('p');
    await registerFromDoc(w.app, w.store, p.definition);
    expect(p.seen).toEqual([{ model: 'm1', apiKey: 'sk-PLACEHOLDER' }]);

    const result = await w.host().applyPluginConfig('p', { model: 'm1', apiKey: { $secret: 'k' } });
    expect(result).toEqual({ status: 'applied', reloaded: false, changed: false, trimmed: [] });
    expect(p.seen).toHaveLength(1);
    expect(w.order).toEqual(['config']);
  });

  it('提交与已存相同的密钥明文：写回原来那个键，文档段与运行态都没变，changed 与 reloaded 都为 false', async () => {
    const w = world({ plugins: { p: { model: 'm1', apiKey: { $secret: 'k' } } } }, { k: 'sk-PLACEHOLDER' });
    const p = probe('p');
    await registerFromDoc(w.app, w.store, p.definition);

    const result = await w.host().applyPluginConfig('p', { model: 'm1', apiKey: 'sk-PLACEHOLDER' });
    expect(result).toEqual({ status: 'applied', reloaded: false, changed: false, trimmed: [] });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm1', apiKey: { $secret: 'k' } });
    expect(p.seen).toHaveLength(1);
  });

  it('替换被共用的键：写进那个键，共用它的实例按新值重载', async () => {
    const shared = { apiKey: { $secret: 'shared' } };
    const w = world({ plugins: { a: { ...shared }, b: { ...shared } } }, { shared: 'old-PLACEHOLDER' });
    const a = probe('a');
    const b = probe('b');
    await registerFromDoc(w.app, w.store, a.definition);
    await registerFromDoc(w.app, w.store, b.definition);

    await w.host().applyPluginConfig('a', { apiKey: 'new-PLACEHOLDER' });
    expect(w.store.getPluginConfig('a')).toEqual({ ...shared, model: 'm1' });
    await pluginsSettled(w.app);
    expect(b.seen.at(-1)?.apiKey).toBe('new-PLACEHOLDER');
    expect(w.app.plugins.getPlugin('b')?.config).toMatchObject({ apiKey: 'new-PLACEHOLDER' });
  });

  it('没引用这个键的实例不动：它的配置段被宿主改过、还没交给它的，不跟着换上', async () => {
    const w = world({ plugins: { a: { apiKey: { $secret: 'k' } }, b: {} } }, { k: 'old-PLACEHOLDER' });
    const b = probe('b');
    await registerFromDoc(w.app, w.store, probe('a').definition);
    await registerFromDoc(w.app, w.store, b.definition);
    w.host().setPluginConfig('b', { model: 'm9' });

    await w.host().applyPluginConfig('a', { apiKey: 'new-PLACEHOLDER' });
    await pluginsSettled(w.app);
    expect(b.seen).toEqual([{ model: 'm1' }]);
  });

  it('字段名里带点的顶层密钥字段：同样写进原处引用的键，共用它的实例按新值重载', async () => {
    const schema = { 'api.key': { type: 'string', label: 'Key', secret: true } } satisfies ConfigSchema;
    const shared = { 'api.key': { $secret: 'shared' } };
    const w = world({ plugins: { a: { ...shared }, b: { ...shared } } }, { shared: 'old-PLACEHOLDER' });
    await registerFromDoc(w.app, w.store, definePlugin({ name: 'a', configSchema: schema, apply() {} }));
    await registerFromDoc(w.app, w.store, definePlugin({ name: 'b', configSchema: schema, apply() {} }));

    await w.host().applyPluginConfig('a', { 'api.key': 'new-PLACEHOLDER' });
    expect(w.store.getPluginConfig('a')).toEqual(shared);
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('b')?.config).toEqual({ 'api.key': 'new-PLACEHOLDER' });
  });

  it('共用这个键的实例处于禁用态：只换上新值、保持禁用，日志与热重载同一说法', async () => {
    const shared = { apiKey: { $secret: 'shared' } };
    const w = world(
      { plugins: { a: { ...shared }, b: { ...shared } }, disabledPlugins: ['b'] },
      { shared: 'old-PLACEHOLDER' },
    );
    const b = probe('b');
    await registerFromDoc(w.app, w.store, probe('a').definition);
    await registerFromDoc(w.app, w.store, b.definition);

    await w.host().applyPluginConfig('a', { apiKey: 'new-PLACEHOLDER' });
    expect(w.app.plugins.getPlugin('b')?.state).toBe('disabled');
    expect(w.app.plugins.getPlugin('b')?.config).toMatchObject({ apiKey: 'new-PLACEHOLDER' });
    expect(b.seen).toEqual([]);
    expect(w.lines.filter(l => l.includes('共用的密钥'))).toEqual([
      'info 插件 b 共用的密钥已更改；插件已禁用，启用时按新配置激活',
    ]);
  });

  it('共用这个键的实例里有一个清理不返回：其余共用它的照常按新值重载，改动照常落盘，这次调用不等它关完', async () => {
    const shared = { apiKey: { $secret: 'shared' } };
    const w = world(
      { plugins: { a: { ...shared }, b: { ...shared }, c: { ...shared } } },
      { shared: 'old-PLACEHOLDER' },
    );
    const release = deferred();
    const stuck = definePlugin({
      name: 'b',
      configSchema: SCHEMA,
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => release.promise);
      },
    });
    const c = probe('c');
    await registerFromDoc(w.app, w.store, probe('a').definition);
    await registerFromDoc(w.app, w.store, stuck);
    await registerFromDoc(w.app, w.store, c.definition);

    try {
      expect(await within(w.host().applyPluginConfig('a', { apiKey: 'new-PLACEHOLDER' }), 1000)).toEqual({
        status: 'applied',
        reloaded: true,
        changed: true,
        trimmed: [],
      });
      expect(w.savedSecrets.at(-1)).toEqual({ shared: 'new-PLACEHOLDER' });
      expect(w.app.plugins.getPlugin('b')?.state).toBe('deactivating');
      for (let i = 0; i < 100 && c.seen.length < 2; i++) await macrotask();
      expect(c.seen.at(-1)?.apiKey).toBe('new-PLACEHOLDER');
    } finally {
      release.resolve();
    }
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('b')?.config).toMatchObject({ apiKey: 'new-PLACEHOLDER' });
  });

  it('重载受理了就写文档、落盘并返回：实例的清理不返回时照常返回，这时它还在关', async () => {
    const w = world({ plugins: { p: { model: 'm1' } } });
    const release = deferred();
    const stuck = definePlugin({
      name: 'p',
      configSchema: SCHEMA,
      uses: { lifecycle, config },
      apply({ lifecycle, config: raw }) {
        if (raw.use.model === 'm1') lifecycle.use.onDispose(() => release.promise);
      },
    });
    await registerFromDoc(w.app, w.store, stuck);
    try {
      expect(await within(w.host().applyPluginConfig('p', { model: 'm2' }), 1000)).toEqual({
        status: 'applied',
        reloaded: true,
        changed: true,
        trimmed: [],
      });
      expect(w.app.plugins.getPlugin('p')?.state).toBe('deactivating');
      expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'm2' });
    } finally {
      release.resolve();
    }
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')).toMatchObject({ state: 'active', config: { model: 'm2' } });
  });

  it('重载叫停的那次激活在取消监听里又提交了同一个实例：以后受理的那一份为准，密钥与文件里都是它的', async () => {
    const w = world({ plugins: { p: { model: 'm1', apiKey: { $secret: 'k' } } } }, { k: 'sk-test-000' });
    const started = deferred();
    let inner: Promise<unknown> | undefined;
    // 初始化还没做完时来了换配置：取消信号在 reload 的调用栈里同步触发，监听里再换一次
    const pending = definePlugin({
      name: 'p',
      configSchema: SCHEMA,
      uses: { lifecycle, config },
      apply: ({ lifecycle, config: raw }) =>
        raw.use.model !== 'm1'
          ? undefined
          : new Promise<void>(resolve => {
              lifecycle.use.signal.addEventListener('abort', () => {
                resolve();
                inner ??= w.host().applyPluginConfig('p', { model: 'inner', apiKey: 'sk-test-002' });
              });
              started.resolve();
            }),
    });
    void registerFromDoc(w.app, w.store, pending);
    await started.promise;

    const outer = await w.host().applyPluginConfig('p', { model: 'outer', apiKey: 'sk-test-001', extra: 1 });
    expect(outer).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: ['extra'] });
    expect(await inner).toMatchObject({ status: 'applied', changed: true });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ model: 'inner', apiKey: 'sk-test-002' });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'inner', apiKey: { $secret: 'k' } });
    expect(w.store.resolvePluginConfig('p', SCHEMA).config).toEqual({ model: 'inner', apiKey: 'sk-test-002' });
    expect(w.savedSecrets.at(-1)).toEqual({ k: 'sk-test-002' });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'inner', apiKey: { $secret: 'k' } });
  });

  it('取消监听里再提交的那一份解析出的值与外层相同、引用的密钥键不同：照样以后受理的为准，文档留它的引用', async () => {
    const w = world(
      { plugins: { p: { model: 'm1', apiKey: { $secret: 'a' } } } },
      { a: 'sk-test-000', b: 'sk-test-000' },
    );
    const started = deferred();
    let inner: Promise<unknown> | undefined;
    const pending = definePlugin({
      name: 'p',
      configSchema: SCHEMA,
      uses: { lifecycle, config },
      apply: ({ lifecycle, config: raw }) =>
        raw.use.model !== 'm1'
          ? undefined
          : new Promise<void>(resolve => {
              lifecycle.use.signal.addEventListener('abort', () => {
                resolve();
                inner ??= w.host().applyPluginConfig('p', { model: 'm2', apiKey: { $secret: 'b' } });
              });
              started.resolve();
            }),
    });
    void registerFromDoc(w.app, w.store, pending);
    await started.promise;

    const outer = await w.host().applyPluginConfig('p', { model: 'm2', apiKey: { $secret: 'a' } });
    expect(outer).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: [] });
    expect(await inner).toEqual({ status: 'applied', reloaded: false, changed: true, trimmed: [] });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm2', apiKey: { $secret: 'b' } });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'm2', apiKey: { $secret: 'b' } });
  });

  it('取消监听里改了与另一个实例共用的密钥：外层提交的别的字段留着，两个实例都是新的密钥', async () => {
    const shared = { $secret: 'shared' };
    const w = world(
      { plugins: { p: { model: 'm1', apiKey: shared }, q: { apiKey: shared } } },
      { shared: 'sk-test-000' },
    );
    const started = deferred();
    let inner: Promise<unknown> | undefined;
    const pending = definePlugin({
      name: 'p',
      configSchema: SCHEMA,
      uses: { lifecycle, config },
      apply: ({ lifecycle, config: raw }) =>
        raw.use.model !== 'm1'
          ? undefined
          : new Promise<void>(resolve => {
              lifecycle.use.signal.addEventListener('abort', () => {
                resolve();
                inner ??= w.host().applyPluginConfig('q', { apiKey: 'sk-test-001' });
              });
              started.resolve();
            }),
    });
    await registerFromDoc(w.app, w.store, probe('q').definition);
    void registerFromDoc(w.app, w.store, pending);
    await started.promise;

    const outer = await w.host().applyPluginConfig('p', { model: 'outer', apiKey: shared });
    expect(outer).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: [] });
    expect(await inner).toMatchObject({ status: 'applied' });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'outer', apiKey: shared });
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ model: 'outer', apiKey: 'sk-test-001' });
    expect(w.app.plugins.getPlugin('q')?.config).toMatchObject({ apiKey: 'sk-test-001' });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'outer', apiKey: shared });
    expect(w.savedSecrets.at(-1)).toEqual({ shared: 'sk-test-001' });
  });

  it('取消监听里卸掉了这个后缀实例、删掉了它的配置段：外层不把段写回去', async () => {
    const w = world({ plugins: { m: {}, 'm:a': { model: 'm1' } } });
    const started = deferred();
    const reusable = definePlugin({
      name: 'm',
      reusable: true,
      configSchema: SCHEMA,
      uses: { lifecycle, config },
      apply: ({ lifecycle, config: raw }) =>
        raw.use.model !== 'm1'
          ? undefined
          : new Promise<void>(resolve => {
              lifecycle.use.signal.addEventListener('abort', () => {
                resolve();
                void w.app.plugins.unload('m:a');
                w.host().removePluginConfig('m:a');
              });
              started.resolve();
            }),
    });
    void registerFromDoc(w.app, w.store, reusable, 'm:a');
    await started.promise;

    expect(await w.host().applyPluginConfig('m:a', { model: 'm2' })).toMatchObject({ status: 'applied' });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('m:a')).toBeUndefined();
    expect(w.store.getAll().plugins).toEqual({ m: {} });
    expect(w.savedConfigs.at(-1)?.plugins).toEqual({ m: {} });
  });

  /** 登记好的 p，它的清理要等 `release` 才返回：卸载或停用发起之后一直在关。卸载途中内核不受理对它的重载 */
  async function slowToClose(doc: Partial<ConfigDocument>, secrets?: Record<string, unknown>) {
    const w = world(doc, secrets);
    const release = deferred();
    const definition = definePlugin({
      name: 'p',
      configSchema: SCHEMA,
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => release.promise);
      },
    });
    await registerFromDoc(w.app, w.store, definition);
    return { w, release: release.resolve };
  }

  it('实例正在卸载、内核不受理：密钥、文档与没人引用的键都和提交之前一样，不通知，之后的保存什么都不删', async () => {
    const section = { model: 'm1', apiKey: { $secret: 'k' } };
    const { w, release } = await slowToClose({ plugins: { p: section } }, { k: 'sk-test-000', left: 'sk-test-009' });
    let notified = 0;
    w.host().watch(() => void notified++);
    void w.app.plugins.unload('p');
    try {
      // 三处都要还原：原处引用的键换了新值，元素里的密钥新建了键，另一处改成引用一个还没人引用的键
      const submitted = {
        model: 'm2',
        apiKey: 'sk-test-001',
        conns: [
          { url: 'u', token: 'sk-test-002' },
          { url: 'v', token: { $secret: 'left' } },
        ],
      };
      expect(await w.host().applyPluginConfig('p', submitted)).toEqual({ status: 'refused' });
      expect(w.store.getPluginConfig('p')).toEqual(section);
      expect(w.store.resolvePluginConfig('p', SCHEMA).config).toEqual({ model: 'm1', apiKey: 'sk-test-000' });
      expect(w.host().unreferencedSecrets()).toEqual(['left']);
      await w.host().save();
      expect(w.savedSecrets, '没有要写的密钥，也没有要删的键').toEqual([]);
      expect(w.host().unreferencedSecrets()).toEqual(['left']);
      expect(notified).toBe(0);
    } finally {
      release();
    }
  });

  it('不受理时，提交之前就没写成的密钥照旧算没写成：下次保存写出去', async () => {
    const { w, release } = await slowToClose({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'sk-test-000' });
    w.failSecretsSave.times = 1;
    w.failSecretsSave.refused = false;
    // 实例停用着：只换配置，不碰它的清理
    void w.app.plugins.disable('p');
    expect(await w.host().applyPluginConfig('p', { apiKey: 'sk-test-001' })).toMatchObject({
      status: 'applied',
      saveError: expect.anything(),
    });
    void w.app.plugins.unload('p');
    try {
      expect(await w.host().applyPluginConfig('p', { apiKey: 'sk-test-002' })).toEqual({ status: 'refused' });
      expect(w.store.resolvePluginConfig('p', SCHEMA).config).toMatchObject({ apiKey: 'sk-test-001' });
      await w.host().save();
      expect(w.savedSecrets.at(-1)).toEqual({ k: 'sk-test-001' });
    } finally {
      release();
    }
  });

  it('不受理时，它去掉的引用不留下待删的记号：之后配置同步裁掉那个字段，键照样留着', async () => {
    const { w, release } = await slowToClose({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'sk-test-000' });
    void w.app.plugins.unload('p');
    try {
      expect(await w.host().applyPluginConfig('p', { model: 'm2' })).toEqual({ status: 'refused' });
      w.store.setPluginConfig('p', {}, { keepSecrets: true });
      await w.host().save();
      expect(w.host().unreferencedSecrets()).toEqual(['k']);
    } finally {
      release();
    }
  });

  it('不受理时，它新建的键不留下待删的记号：之后手加进密钥文件的同名键照样留着', async () => {
    const { w, release } = await slowToClose({ plugins: { p: {} } });
    w.store.watch(() => {});
    void w.app.plugins.unload('p');
    try {
      expect(await w.host().applyPluginConfig('p', { apiKey: 'sk-test-001' })).toEqual({ status: 'refused' });
      w.emit.secrets?.({ 'p.apiKey': 'sk-test-002' });
      await w.host().save();
      expect(w.host().unreferencedSecrets()).toEqual(['p.apiKey']);
    } finally {
      release();
    }
  });

  /** 登记好的 p，与一种 App 换配置时拒收的提交：它引用的值在密钥存储里放得下、换进配置里就过深，过得了文档的检查 */
  async function refusesTooDeep() {
    let deep: unknown = 'sk-test-009';
    for (let i = 0; i < 62; i++) deep = [deep];
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'sk-test-000', deep });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    const tooDeep = (apiKey: string) => ({ apiKey, conns: [{ url: 'u', token: { $secret: 'deep' } }] });
    return { w, tooDeep };
  }

  it('记不受理的告警时日志的订阅方又提交了同一个实例，那一次也不受理：两次都撤销，段与密钥和最初一样', async () => {
    const { w, tooDeep } = await refusesTooDeep();
    const inner = submitOnLog(w, 'warn', '新配置无效', tooDeep('sk-test-002'));
    expect(await w.host().applyPluginConfig('p', tooDeep('sk-test-001'))).toEqual({ status: 'refused' });
    expect(await inner()).toEqual({ status: 'refused' });
    expect(w.store.getPluginConfig('p')).toEqual({ apiKey: { $secret: 'k' } });
    expect(w.store.resolvePluginConfig('p', SCHEMA).config).toEqual({ apiKey: 'sk-test-000' });
    await w.host().save();
    expect(w.savedSecrets).toEqual([]);
  });

  it.each([
    ['另一个', 'sk-test-002'],
    ['同一个', 'sk-test-001'],
  ])('记不受理的告警时日志的订阅方又提交了同一个实例，密钥填的是%s值：撤销不动它写下的段与密钥', async (_label, apiKey) => {
    const { w, tooDeep } = await refusesTooDeep();
    const inner = submitOnLog(w, 'warn', '新配置无效', { model: 'm3', apiKey });
    expect(await w.host().applyPluginConfig('p', tooDeep('sk-test-001'))).toEqual({ status: 'refused' });
    expect(await inner()).toMatchObject({ status: 'applied', changed: true });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ model: 'm3', apiKey });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'm3', apiKey: { $secret: 'k' } });
    expect(w.savedSecrets.at(-1)).toMatchObject({ k: apiKey });
    expect(w.store.resolvePluginConfig('p', SCHEMA).config).toEqual({ model: 'm3', apiKey });
  });

  it('记裁剪告警时日志的订阅方又提交了同一个实例：告警排在写完文档之后，运行态与文档都是后受理的那一份', async () => {
    const w = world({ plugins: { p: { model: 'm1' } } });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    const inner = submitOnLog(w, 'warn', '裁掉', { model: 'm3' });

    const outer = await w.host().applyPluginConfig('p', { model: 'm2', extra: 1 });
    expect(outer).toEqual({ status: 'applied', reloaded: true, changed: true, trimmed: ['extra'] });
    expect(await inner()).toMatchObject({ status: 'applied', changed: true });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')?.config).toEqual({ model: 'm3' });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm3' });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'm3' });
  });

  /** 不经 parseConfig 读配置的插件：带着悬空引用也激活得成 */
  const plain = (name: string) => definePlugin({ name, configSchema: SCHEMA, apply() {} });
  const STALE_TOKEN = [{ url: 'u', token: { $secret: 'missing' } }];

  it('记悬空引用时日志的订阅方改了这个实例共用的密钥：这条 error 排在写完文档之后，运行态是密钥存储里的新值', async () => {
    const shared = { $secret: 'shared' };
    const w = world(
      { plugins: { p: { model: 'm1', apiKey: shared, conns: STALE_TOKEN }, q: { apiKey: shared } } },
      { shared: 'sk-test-000' },
    );
    await registerFromDoc(w.app, w.store, plain('q'));
    await registerFromDoc(w.app, w.store, plain('p'));
    const inner = submitOnLog(w, 'error', 'missing', { apiKey: 'sk-test-001' }, 'q');

    const outer = await w.host().applyPluginConfig('p', { model: 'm2', apiKey: shared, conns: STALE_TOKEN });
    expect(outer).toMatchObject({ status: 'applied' });
    expect(await inner()).toMatchObject({ status: 'applied' });
    await pluginsSettled(w.app);
    expect(w.store.resolvePluginConfig('p', SCHEMA).config).toMatchObject({ model: 'm2', apiKey: 'sk-test-001' });
    expect(w.app.plugins.getPlugin('p')?.config).toMatchObject({ model: 'm2', apiKey: 'sk-test-001' });
  });

  it('带着提交前就有的悬空引用、这次又往共用的键里写了值：悬空引用的 error 只记一条（提交的这个实例不再按文档重载一遍）', async () => {
    const shared = { $secret: 'shared' };
    const w = world(
      { plugins: { p: { apiKey: shared, conns: STALE_TOKEN }, q: { apiKey: shared } } },
      { shared: 'sk-test-000' },
    );
    await registerFromDoc(w.app, w.store, plain('q'));
    await registerFromDoc(w.app, w.store, plain('p'));
    w.lines.length = 0;
    expect(await w.host().applyPluginConfig('p', { apiKey: 'sk-test-001', conns: STALE_TOKEN })).toMatchObject({
      status: 'applied',
    });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('q')?.config).toMatchObject({ apiKey: 'sk-test-001' });
    expect(w.lines.filter(l => l.startsWith('error') && l.includes('missing'))).toHaveLength(1);
  });

  it.each([
    'constructor',
    '__proto__',
    'prototype',
  ])('原处引用的键是 %s（密钥文件读入时不收的键名）：另取新键，按写出的两份文件重新读入时引用不悬空', async key => {
    const w = world({ plugins: { p: { apiKey: { $secret: key } } } });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    expect(await w.host().applyPluginConfig('p', { apiKey: 'sk-test-000' })).toMatchObject({ status: 'applied' });
    expect(w.store.getPluginConfig('p')).toEqual({ apiKey: { $secret: 'p.apiKey' }, model: 'm1' });
    // 重启：按写出的配置与密钥重新组装，密钥经读入的同一口径
    const reread = createConfigStore(w.savedConfigs.at(-1) ?? {}, undefined, { values: w.savedSecrets.at(-1) ?? {} });
    expect(reread.resolvePluginConfig('p', SCHEMA)).toEqual({
      config: { apiKey: 'sk-test-000', model: 'm1' },
      dangling: [],
    });
  });

  it('新建的后缀实例已在停用名单里：登记成停用，不启动', async () => {
    const w = world({ plugins: { p: {} }, disabledPlugins: ['p:x'] });
    const p = probe('p', { reusable: true });
    await registerFromDoc(w.app, w.store, p.definition);
    expect(await w.host().applyPluginConfig('p:x', { model: 'm2' })).toMatchObject({ status: 'applied' });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p:x')).toMatchObject({ state: 'disabled', config: { model: 'm2' } });
    expect(p.seen, '起来的只有主实例').toEqual([{ model: 'm1' }]);
  });

  it('新建后缀实例受理了就写文档、落盘并返回：它的 apply 不返回时照常返回，这时它还在初始化', async () => {
    const w = world({ plugins: { p: {} } });
    const gate = deferred();
    const hanging = definePlugin({
      name: 'p',
      reusable: true,
      configSchema: SCHEMA,
      uses: { config },
      apply: ({ config: raw }) => (raw.use.model === 'm2' ? gate.promise : undefined),
    });
    await registerFromDoc(w.app, w.store, hanging);
    try {
      expect(await within(w.host().applyPluginConfig('p:b', { model: 'm2' }), 1000)).toEqual({
        status: 'applied',
        reloaded: true,
        changed: true,
        trimmed: [],
      });
      expect(w.app.plugins.getPlugin('p:b')?.state).toBe('activating');
      expect(w.savedConfigs.at(-1)?.plugins['p:b']).toEqual({ model: 'm2' });
    } finally {
      gate.resolve();
    }
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p:b')?.state).toBe('active');
  });

  it('落盘被拒：不记「已把……写进 密钥存储」，值这时只在内存里', async () => {
    const w = world({ plugins: { p: {} } });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    w.failSecretsSave.times = 1;
    const result = await w.host().applyPluginConfig('p', { apiKey: 'typed-PLACEHOLDER' });
    expect(isConfigSaveRefused((result as { saveError?: unknown }).saveError)).toBe(true);
    expect(w.lines.filter(l => l.includes('写进 密钥存储'))).toEqual([]);
  });

  it('只有后缀实例在册时，对没登记的主实例提交配置被拒：按同模块定义新建的只有后缀实例', async () => {
    const w = world({ plugins: { p: {}, 'p:b': {} } });
    await registerFromDoc(w.app, w.store, probe('p', { reusable: true }).definition, 'p:b');
    await expect(w.host().applyPluginConfig('p', {})).rejects.toThrow(/没有可用来新建它的同模块定义/);
  });

  it('新建后缀实例：按同模块定义登记、拿到解析后的值；core 不受理时文档与密钥都不写，返回 refused', async () => {
    const w = world({ plugins: { p: {} } });
    const p = probe('p', { reusable: true });
    await registerFromDoc(w.app, w.store, p.definition);

    const created = await w.host().applyPluginConfig('p:b', { apiKey: 'sk-PLACEHOLDER-B' });
    expect(created.status).toBe('applied');
    expect(w.app.plugins.getPlugin('p:b')?.state).toBe('active');
    expect(p.seen.at(-1)).toMatchObject({ apiKey: 'sk-PLACEHOLDER-B' });
    expect(w.store.getPluginConfig('p:b')).toEqual({ apiKey: { $secret: 'p:b.apiKey' }, model: 'm1' });

    const register = w.app.plugins.register.bind(w.app.plugins);
    w.app.plugins.register = () => false;
    const refused = await w.host().applyPluginConfig('p:c', { apiKey: 'sk-PLACEHOLDER-C' });
    w.app.plugins.register = register;
    expect(refused).toEqual({ status: 'refused' });
    expect(Object.hasOwn(w.store.getAll().plugins, 'p:c')).toBe(false);
    expect(w.store.resolvePluginConfig('x', SCHEMA, { apiKey: { $secret: 'p:c.apiKey' } }).dangling).toHaveLength(1);
  });

  it('与运行态只差键序（表单按 schema 顺序重建分组）：不算改动，不重建插件', async () => {
    const w = world({ plugins: { p: { model: 'm1', apiKey: { $secret: 'k' } } } }, { k: 'v' });
    const p = probe('p');
    await registerFromDoc(w.app, w.store, p.definition);
    const result = await w.host().applyPluginConfig('p', { apiKey: { $secret: 'k' }, model: 'm1' });
    expect(result).toMatchObject({ reloaded: false });
    expect(p.seen).toHaveLength(1);
  });

  it('本次提交新引入的悬空引用拒收（运行态与文档都不动）；提交前就悬空、原样带回的放行', async () => {
    const w = world({ plugins: { p: { conns: [{ url: 'a', token: { $secret: 'was-dangling' } }] } } });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    await expect(
      w.host().applyPluginConfig('p', {
        apiKey: { $secret: 'nowhere' },
        conns: [{ url: 'a', token: { $secret: 'was-dangling' } }],
      }),
    ).rejects.toThrow('apiKey（键 nowhere）');
    expect(w.store.getPluginConfig('p')).toEqual({ conns: [{ url: 'a', token: { $secret: 'was-dangling' } }] });
    const kept = await w.host().applyPluginConfig('p', {
      model: 'm2',
      conns: [{ url: 'a', token: { $secret: 'was-dangling' } }],
    });
    expect(kept.status).toBe('applied');
  });

  it('本次提交新引入的引用指向值是空的键（null、空串）：同样算悬空、拒收，运行态与文档都不动', async () => {
    const w = world({ plugins: { p: { model: 'm1' } } }, { n: null, e: '' });
    const p = probe('p');
    await registerFromDoc(w.app, w.store, p.definition);
    await expect(w.host().applyPluginConfig('p', { apiKey: { $secret: 'n' } })).rejects.toThrow(
      'p 引用的密钥不在 密钥存储 里，或在里面但值是空的：apiKey（键 n）',
    );
    await expect(w.host().applyPluginConfig('p', { apiKey: { $secret: 'e' } })).rejects.toThrow('apiKey（键 e）');
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm1' });
    expect(p.seen).toEqual([{ model: 'm1' }]);
  });

  it('未登记、也没有可用定义的实例抛错（PUT 不经这里新建主实例）', async () => {
    const w = world({});
    await expect(w.host().applyPluginConfig('nobody', {})).rejects.toThrow('nobody 不存在');
  });

  it('落盘失败：改动已在运行态与文档里生效，saveError 带回失败', async () => {
    const w = world({ plugins: { p: {} } });
    const p = probe('p');
    await registerFromDoc(w.app, w.store, p.definition);
    w.failConfigSave.on = true;
    const result = await w.host().applyPluginConfig('p', { model: 'm9' });
    expect(result.status).toBe('applied');
    expect((result as { saveError?: Error }).saveError?.message).toBe('写盘失败');
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm9' });
  });

  it('提交里新引入、指向缺省新键名的悬空引用照样拒收，不被同一次提交新建的键接上', async () => {
    const schema = {
      apiKey: { type: 'string', label: 'K', secret: true },
      token: { type: 'string', label: 'T', secret: true },
    } satisfies ConfigSchema;
    const w = world({ plugins: { p: {} } });
    await registerFromDoc(
      w.app,
      w.store,
      definePlugin({ name: 'p', configSchema: schema, uses: { config }, apply() {} }),
    );
    await expect(
      w.host().applyPluginConfig('p', { apiKey: 'k-PLACEHOLDER', token: { $secret: 'p.apiKey' } }),
    ).rejects.toThrow('token（键 p.apiKey）');
    expect(w.store.getPluginConfig('p')).toEqual({});
  });
});

describe('插件拿到的 setPluginConfig 只收文档形态', () => {
  it('密钥字段上的明文（例如把 caps.config 写回）抛错并点名字段；引用与非密钥字段照写；查不到 schema 的照写', async () => {
    const w = world({ plugins: { p: {} } });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    const host = w.host();
    expect(() => host.setPluginConfig('p', { apiKey: 'sk-PLACEHOLDER', conns: [{ token: 't' }] })).toThrow(
      'p 的 apiKey、conns.token 是密钥字段',
    );
    expect(w.store.getPluginConfig('p')).toEqual({});
    host.setPluginConfig('p', { apiKey: { $secret: 'k' }, model: 'm3', conns: [{ token: '' }] });
    expect(w.store.getPluginConfig('p')).toMatchObject({ model: 'm3' });
    host.setPluginConfig('unknown-plugin', { apiKey: 'whatever' });
    expect(w.store.getPluginConfig('unknown-plugin')).toEqual({ apiKey: 'whatever' });
  });

  it('set 不能整块替换 plugins（会绕过上面的形态检查与孤儿键记录）；别的顶层字段照写', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'v' });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    const host = w.host();
    expect(() => host.set('plugins', { p: { apiKey: 'sk-PLACEHOLDER' } })).toThrow('plugins 不能整块替换');
    expect(w.store.getPluginConfig('p')).toEqual({ apiKey: { $secret: 'k' } });
    host.set('logLevel', 'debug');
    expect(w.store.get('logLevel')).toBe('debug');
  });
});

describe('孤儿键', () => {
  it('宿主经自己的写入换掉的键在文档落盘之后删除；仍被别处引用的、手加进存储还没人引用的不动', async () => {
    const w = world(
      {
        plugins: {
          p: { conns: [{ url: 'a', token: { $secret: 'old' } }] },
          q: { apiKey: { $secret: 'kept' } },
        },
      },
      { old: 'o', kept: 'k', handAdded: 'h' },
    );
    await registerFromDoc(w.app, w.store, probe('p').definition);
    await registerFromDoc(w.app, w.store, probe('q').definition);

    await w.host().applyPluginConfig('p', { conns: [{ url: 'a', token: 'new' }] });
    expect(w.savedSecrets.at(-1)).toEqual({ kept: 'k', handAdded: 'h', 'p.conns.token': 'new' });
    expect(w.order).toEqual(['secrets', 'config', 'secrets']);
  });

  it('文档没写成时不删（盘上旧文档可能还引用着），下一次成功落盘时再删；删实例同样', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'gone' } } } }, { gone: 'g' });
    const host = w.host();
    host.removePluginConfig('p');
    w.failConfigSave.on = true;
    await expect(host.save()).rejects.toThrow('写盘失败');
    expect(w.savedSecrets).toEqual([]);
    w.failConfigSave.on = false;
    await host.save();
    expect(w.savedSecrets).toEqual([{}]);
  });

  it('宿主新建、后来又没人引用的键同样删掉（密钥写成、主配置被拒后按文件核对回到旧引用）', async () => {
    const w = world({ plugins: { p: { conns: [{ url: 'a', token: { $secret: 'old' } }] } } }, { old: 'o' });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    w.store.watch(() => {});
    w.failConfigSave.on = true;
    const result = await w.host().applyPluginConfig('p', { conns: [{ url: 'a', token: 'typed' }] });
    expect((result as { saveError?: Error }).saveError?.message).toBe('写盘失败');
    expect(w.savedSecrets.at(-1)).toEqual({ old: 'o', 'p.conns.token': 'typed' });
    // 修好之后按文件核对：文档回到引用 old
    w.emit.config?.({
      logLevel: 'error',
      plugins: { p: { conns: [{ url: 'a', token: { $secret: 'old' } }] } },
    });
    w.failConfigSave.on = false;
    await w.host().save();
    expect(w.savedSecrets.at(-1)).toEqual({ old: 'o' });
  });

  it('删宿主新建的键那次写密钥文件失败、文档随后又按文件换下：键放回去时仍算宿主新建的，下一次落盘之后照删', async () => {
    const before = { logLevel: 'error', plugins: { p: { conns: [{ url: 'a', token: { $secret: 'old' } }] } } };
    const w = world(before, { old: 'o' });
    w.store.watch(() => {});
    // 宿主新建键 n 并引用它：密钥写成，主配置没写成；文档按文件换下之后 n 没人引用
    w.store.commitSecrets(new Map([['n', 'n-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { conns: [{ url: 'a', token: { $secret: 'n' } }] });
    w.failConfigSave.on = true;
    await expect(w.store.persist(NO_NOTES)).rejects.toThrow('写盘失败');
    w.failConfigSave.on = false;
    w.emit.config?.(structuredClone(before));
    // 删 n 的那次写密钥文件失败：n 放回去
    w.failSecretsSave.times = 1;
    w.failSecretsSave.refused = false;
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({ old: 'o', n: 'n-PLACEHOLDER' });
    w.emit.config?.(structuredClone(before));
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({ old: 'o' });
  });

  it('手改配置文件去掉引用（经 watch 整份替换）不触发删除', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'v' });
    w.store.watch(() => {});
    w.emit.config?.({ logLevel: 'error', plugins: { p: {} } });
    await w.host().save();
    expect(w.savedSecrets).toEqual([]);
  });

  it('宿主新建、已经随引用落盘的键：之后手改去掉引用同样不触发删除，由 unreferencedSecrets 列出', async () => {
    const w = world({ plugins: { p: {} } });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    w.store.watch(() => {});
    await w.host().applyPluginConfig('p', { apiKey: 'a-PLACEHOLDER' });
    w.emit.config?.({ logLevel: 'error', plugins: { p: {} } });
    await w.host().save();
    expect(w.savedSecrets).toEqual([{ 'p.apiKey': 'a-PLACEHOLDER' }]);
    expect(w.host().unreferencedSecrets()).toEqual(['p.apiKey']);
  });

  it('原样交回引用的提交没写成、文档按文件换下：之后手改去掉引用不触发删除', async () => {
    const w = world({ plugins: { p: { model: 'm1', apiKey: { $secret: 'k' } } } }, { k: 'v' });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    w.store.watch(() => {});
    w.failConfigSave.on = true;
    const result = await w.host().applyPluginConfig('p', { model: 'm2', apiKey: { $secret: 'k' } });
    expect((result as { saveError?: Error }).saveError?.message).toBe('写盘失败');
    w.failConfigSave.on = false;
    // 文件里这时已经没有 apiKey 那一行（手改去掉的）
    w.emit.config?.({ logLevel: 'error', plugins: { p: { model: 'm1' } } });
    await w.host().save();
    expect(w.savedSecrets, '没为删 k 重写密钥文件').toEqual([]);
    expect(w.host().unreferencedSecrets()).toEqual(['k']);
  });

  it('写进原处已有的键、那次落盘没写成：这个键不是宿主新建的，之后手改去掉引用不触发删除', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'v1-PLACEHOLDER' });
    w.store.watch(() => {});
    // 配置同步把手写的明文写进原处引用的键、把引用写回（不记待删），主配置这次没写成
    w.store.commitSecrets(new Map([['k', 'v2-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { apiKey: { $secret: 'k' } }, { keepSecrets: true });
    w.failConfigSave.on = true;
    await expect(w.store.persist(NO_NOTES)).rejects.toThrow('写盘失败');
    w.failConfigSave.on = false;
    w.emit.config?.({ logLevel: 'error', plugins: { p: {} } });
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1), '没为删 k 重写密钥文件').toEqual({ k: 'v2-PLACEHOLDER' });
    expect(w.host().unreferencedSecrets()).toEqual(['k']);
  });

  it('密钥文件拒写之后按文件核对、文档退回：退回之前留下的待删记号作废，之后同步裁掉引用不触发删除', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'v' });
    w.store.watch(() => {});
    // 宿主删掉 p 的段、另提交一个新键；密钥文件拒写，这次保存没写成
    w.store.removePluginConfig('p');
    w.store.commitSecrets(new Map([['n', 'n-PLACEHOLDER']]));
    w.store.setPluginConfig('q', { apiKey: { $secret: 'n' } });
    w.failSecretsSave.times = 1;
    await expect(w.store.persist(NO_NOTES)).rejects.toThrow(ConfigSaveRefusedError);
    // 密钥文件的变更进来，按文件核对：文档退回还引用着 k 的那一份
    w.emit.secrets?.({ k: 'v' });
    expect(w.store.getPluginConfig('p')).toEqual({ apiKey: { $secret: 'k' } });
    // 配置同步裁掉这个引用（不记待删）并落盘
    w.store.setPluginConfig('p', {}, { keepSecrets: true });
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets, '没为删 k 重写密钥文件').toEqual([]);
    expect(w.host().unreferencedSecrets()).toEqual(['k']);
  });

  // 宿主新建的键一次都没写成就随那次改动作废：密钥文件里之后读到的同名键不是宿主写的
  it.each([
    [
      '密钥文件拒写之后按文件核对',
      async (w: ReturnType<typeof world>) => {
        w.failSecretsSave.times = 1;
        await expect(w.store.persist(NO_NOTES)).rejects.toThrow(ConfigSaveRefusedError);
      },
    ],
    [
      '还没保存、文档先按配置文件换下',
      async (w: ReturnType<typeof world>) => w.emit.config?.({ logLevel: 'error', plugins: { p: {} } }),
    ],
  ])('新建的键没写成就作废（%s）：随后读进来的同名键是手加的，之后的保存不删它', async (_label, voided) => {
    const w = world({ plugins: { p: {} } });
    w.store.watch(() => {});
    w.store.commitSecrets(new Map([['p.apiKey', 'host-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { apiKey: { $secret: 'p.apiKey' } });
    await voided(w);
    // 密钥文件的手改读进来：里面有手加的同名键，主配置还没引用它
    w.emit.secrets?.({ 'p.apiKey': 'user-PLACEHOLDER' });
    expect(w.store.getPluginConfig('p')).toEqual({});
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets, '没为删它重写密钥文件').toEqual([]);
    expect(w.host().unreferencedSecrets()).toEqual(['p.apiKey']);
  });

  // 写成过的不一样：它是宿主留在密钥文件里的，引用它的文档没落盘就该删
  it('新建的键写进了密钥文件、主配置没写成，文档按文件换下：这个键仍算宿主新建的，下一次保存删掉', async () => {
    const w = world({ plugins: { p: {} } });
    w.store.watch(() => {});
    w.store.commitSecrets(new Map([['p.apiKey', 'host-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { apiKey: { $secret: 'p.apiKey' } });
    w.failConfigSave.on = true;
    await expect(w.store.persist(NO_NOTES)).rejects.toThrow('写盘失败');
    w.failConfigSave.on = false;
    expect(w.savedSecrets).toEqual([{ 'p.apiKey': 'host-PLACEHOLDER' }]);
    w.emit.config?.({ logLevel: 'error', plugins: { p: {} } });
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({});
  });

  it('新建的键写进了密钥文件、主配置没写成，随后改的值还没写就作废：这个键仍算宿主新建的，下一次保存删掉', async () => {
    const w = world({ plugins: { p: {} } });
    w.store.watch(() => {});
    w.store.commitSecrets(new Map([['p.apiKey', 'first-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { apiKey: { $secret: 'p.apiKey' } });
    w.failConfigSave.on = true;
    await expect(w.store.persist(NO_NOTES)).rejects.toThrow('写盘失败');
    w.failConfigSave.on = false;
    // 这个键已在密钥文件里；再改它的值，还没保存文档就按配置文件换下
    w.store.commitSecrets(new Map([['p.apiKey', 'second-PLACEHOLDER']]));
    w.emit.config?.({ logLevel: 'error', plugins: { p: {} } });
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({});
  });

  it('被拒的 setPluginConfig 不算换掉过这些键：之后手改配置文件去掉引用，同样不触发删除', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'v' });
    w.store.watch(() => {});
    expect(() => w.host().setPluginConfig('p', { ratio: Number.NaN })).toThrow('not plain data');
    w.emit.config?.({ logLevel: 'error', plugins: { p: {} } });
    await w.host().save();
    expect(w.savedSecrets).toEqual([]);
  });

  it('写主配置途中文档又去掉了引用：刚写出的那份还引用着，键留到下一次落盘之后再删', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'v' });
    const gate = deferred();
    w.hold.config = gate.promise;
    const saving = w.store.persist(NO_NOTES);
    w.store.removePluginConfig('p');
    gate.resolve();
    await saving;
    expect(w.savedConfigs.at(-1)?.plugins.p, '盘上的主配置还引用着 k').toEqual({ apiKey: { $secret: 'k' } });
    expect(w.savedSecrets, '不能先删').toEqual([]);
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets).toEqual([{}]);
  });

  it('写主配置途中才被新引用的键：刚写出的那份还没引用它，留作候选；引用随后随文件回退，下一次落盘之后删', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'old' } } } }, { old: 'o' });
    w.store.watch(() => {});
    const gate = deferred();
    w.hold.config = gate.promise;
    const saving = w.store.persist(NO_NOTES);
    // 落盘途中另一次提交新建键 k 并引用它，它的保存排在后面，轮到时主配置没写成
    w.store.commitSecrets(new Map([['k', 'k-PLACEHOLDER']]));
    w.store.setPluginConfig('q', { apiKey: { $secret: 'k' } });
    w.failConfigSave.on = true;
    const next = w.store.persist(NO_NOTES);
    gate.resolve();
    await saving;
    await expect(next).rejects.toThrow('写盘失败');
    // 修好之后按文件核对：文档回到没有 q 的那一份，k 没人引用了
    w.emit.config?.({ logLevel: 'error', plugins: { p: { apiKey: { $secret: 'old' } } } });
    w.failConfigSave.on = false;
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({ old: 'o' });
  });

  it('密钥存储不落盘的宿主：落盘时删掉的孤儿键不因密钥文件之后的外部变更回到存储里', async () => {
    let push!: (next: Record<string, unknown>) => void;
    const store = createConfigStore({ plugins: {} }, undefined, {
      values: {},
      provider: {
        watch: onChange => {
          push = onChange;
          return () => {};
        },
      },
    });
    store.watch(() => {});
    store.commitSecrets(new Map([['k', 'k-PLACEHOLDER']]));
    store.setPluginConfig('p', { apiKey: { $secret: 'k' } });
    store.removePluginConfig('p');
    await store.persist(NO_NOTES);
    expect(store.unreferencedSecrets()).toEqual([]);
    push({ other: 'o-PLACEHOLDER' });
    expect(store.unreferencedSecrets()).toEqual(['other']);
  });

  it('删孤儿键的那次写密钥文件失败：键放回去，删的时候还没写进密钥文件的照旧算没写成，之后又被引用时随那次保存写出', async () => {
    const w = world({ plugins: {} });
    const gate = deferred();
    w.hold.config = gate.promise;
    const saving = w.store.persist(NO_NOTES);
    // 写主配置途中提交键 k、引用它又去掉引用：k 成了孤儿候选，这时还没写进密钥文件
    w.store.commitSecrets(new Map([['k', 'k-PLACEHOLDER']]));
    w.store.setPluginConfig('q', { apiKey: { $secret: 'k' } });
    w.store.removePluginConfig('q');
    w.failSecretsSave.times = 1;
    w.failSecretsSave.refused = false;
    gate.resolve();
    await saving;
    expect(w.savedSecrets).toEqual([]);

    w.store.setPluginConfig('q', { apiKey: { $secret: 'k' } });
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1), '主配置引用着的键写进了密钥文件').toEqual({ k: 'k-PLACEHOLDER' });
    expect(w.savedConfigs.at(-1)?.plugins.q).toEqual({ apiKey: { $secret: 'k' } });
  });

  it('删孤儿键的那次写密钥文件失败：等待期间同名的键又提交了新值的，留着新值，随下一次保存写出', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'old-PLACEHOLDER' });
    w.store.removePluginConfig('p');
    const gate = deferred();
    w.hold.secrets = gate.promise;
    const saving = w.store.persist(NO_NOTES);
    await macrotask();
    // 主配置已写成，删 k 的那一次写密钥文件挂着：k 已不在存储里，这时又提交同名的键并引用它
    w.store.commitSecrets(new Map([['k', 'new-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { apiKey: { $secret: 'k' } });
    gate.reject(new Error('写盘失败'));
    await saving;
    expect(w.store.resolvePluginConfig('p', SCHEMA).config.apiKey).toBe('new-PLACEHOLDER');
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({ k: 'new-PLACEHOLDER' });
  });

  it('删孤儿键的那次写密钥文件失败：等待期间密钥文件的外部变更读进来了的，存储照读进来的那一份；还在的键下次保存照删', async () => {
    const w = world(
      { plugins: { p: { apiKey: { $secret: 'k1' } }, q: { apiKey: { $secret: 'k2' } } } },
      { k1: 'old-PLACEHOLDER', k2: 'old-PLACEHOLDER' },
    );
    w.store.watch(() => {});
    w.store.removePluginConfig('p');
    w.store.removePluginConfig('q');
    const gate = deferred();
    w.hold.secrets = gate.promise;
    const saving = w.store.persist(NO_NOTES);
    await macrotask();
    // 外部把 k1 改了值、把 k2 删了
    w.emit.secrets?.({ k1: 'file-PLACEHOLDER' });
    gate.reject(new Error('写盘失败'));
    await saving;
    expect(w.store.unreferencedSecrets()).toEqual(['k1']);
    expect(w.store.resolvePluginConfig('p', SCHEMA, { apiKey: { $secret: 'k1' } }).config.apiKey).toBe(
      'file-PLACEHOLDER',
    );
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({});
  });
});

describe('没人引用的密钥', () => {
  it('unreferencedSecrets 只列没被任何配置段引用的键，只有键名；没登记的实例留下的段里的引用照算；没有密钥存储时为空', async () => {
    const w = world(
      { plugins: { gone: { apiKey: { $secret: 'used' }, conns: [{ url: 'a', token: { $secret: 'inArray' } }] } } },
      { used: 'u-PLACEHOLDER', inArray: 'a-PLACEHOLDER', handAdded: 'h-PLACEHOLDER', left: 'l-PLACEHOLDER' },
    );
    expect(w.host().unreferencedSecrets()).toEqual(['handAdded', 'left']);

    const bare = hostedApp({ plugins: {} });
    apps.push(bare.app);
    expect(bare.app.bind({ hostConfig }).hostConfig.use.unreferencedSecrets()).toEqual([]);
  });

  it('removeSecret：落盘之后才从密钥存储里删掉，别的键不动；还被引用的、不在存储里的抛错', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'used' } } } }, { used: 'u', left: 'l', other: 'o' });
    const host = w.host();
    expect(() => host.removeSecret('used')).toThrow('密钥 used 不在 密钥存储 里，或还被配置引用着，不能删');
    expect(() => host.removeSecret('nope')).toThrow('密钥 nope 不在 密钥存储 里，或还被配置引用着，不能删');

    host.removeSecret('left');
    expect(w.savedSecrets).toEqual([]);
    await host.save();
    expect(w.order).toEqual(['config', 'secrets']);
    expect(w.savedSecrets).toEqual([{ used: 'u', other: 'o' }]);
    expect(host.unreferencedSecrets()).toEqual(['other']);
  });

  it('removeSecret 之后、落盘之前这个键又被配置引用：留着', async () => {
    const w = world({ plugins: { p: {} } }, { left: 'l' });
    const host = w.host();
    host.removeSecret('left');
    host.setPluginConfig('p', { apiKey: { $secret: 'left' } });
    await host.save();
    expect(w.savedSecrets).toEqual([]);
    expect(w.store.resolvePluginConfig('p', SCHEMA).dangling).toEqual([]);
  });

  it('removeSecret 之后那次落盘没写成、文档按文件换下：点名作废，之后的落盘不删这个键', async () => {
    const w = world({ plugins: { p: {} } }, { left: 'l' });
    w.store.watch(() => {});
    w.host().removeSecret('left');
    w.failConfigSave.on = true;
    await expect(w.store.persist(NO_NOTES)).rejects.toThrow('写盘失败');
    w.failConfigSave.on = false;
    w.emit.config?.({ logLevel: 'error', plugins: { p: { model: 'm1' } } });
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets, '没为删 left 重写密钥文件').toEqual([]);
    expect(w.host().unreferencedSecrets()).toEqual(['left']);
  });
});

describe('热重载途中记的日志：都排在写完文档、发出重载之后', () => {
  /**
   * p 按 doc 在跑并接上热重载；日志里头一条含 needle 的 level 级日志上，订阅方提交 { model: 'm9' }；
   * 推一份外部改过的文档，等两边都落定
   */
  async function reentered(level: 'info' | 'warn' | 'error', needle: string, pushed: Record<string, unknown>) {
    const w = world({ plugins: { p: { model: 'm1' } } });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    installConfigHotReload(w.app, w.store, { registerConfiguredInstances: async () => {} });
    const inner = submitOnLog(w, level, needle, { model: 'm9' });
    w.emit.config?.({ logLevel: 'error', plugins: { p: pushed } });
    await macrotask();
    expect(await inner()).toMatchObject({ status: 'applied', changed: true });
    await pluginsSettled(w.app);
    return w;
  }

  it('记「正在重新加载」时日志的订阅方又提交了同一个实例：运行态与文档都是后受理的那一份', async () => {
    const w = await reentered('info', '正在重新加载', { model: 'm2' });
    expect(w.app.plugins.getPlugin('p')).toMatchObject({ state: 'active', config: { model: 'm9' } });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm9' });
  });

  it('记悬空引用时日志的订阅方又提交了同一个实例：运行态与文档都是后受理的那一份', async () => {
    const w = await reentered('error', 'missing', { model: 'm2', apiKey: { $secret: 'missing' } });
    expect(w.app.plugins.getPlugin('p')).toMatchObject({ state: 'active', config: { model: 'm9' } });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm9' });
  });

  it('同步记裁剪告警时日志的订阅方又提交了同一个实例：告警排在写完文档之后，运行态与文档都是后受理的那一份', async () => {
    const w = await reentered('warn', '裁掉', { model: 'm2', extra: 1 });
    expect(w.app.plugins.getPlugin('p')).toMatchObject({ state: 'active', config: { model: 'm9' } });
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm9' });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'm9' });
  });

  it('登记时同步记的裁剪告警上，日志的订阅方又提交了同一个实例：那时它已在册，运行态与文档都是提交的那一份', async () => {
    const w = world({ plugins: { p: { model: 'm2', extra: 1 } } });
    const inner = submitOnLog(w, 'warn', '裁掉', { model: 'm9' });
    const loader = loaderOf([probe('p').definition]);
    await createPluginDiscovery(w.app, loader, w.store, withPluginConfigSync(w.app, w.store)).loadAll();
    expect(await inner()).toMatchObject({ status: 'applied', changed: true });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')).toMatchObject({ state: 'active', config: { model: 'm9' } });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'm9' });
  });
});

describe('写密钥文件途中的提交', () => {
  it('途中主配置按文件换下了文档：没写成的密钥作废，按换下之后的再写一遍，盘上与内存里是同一份', async () => {
    const shared = { $secret: 'shared' };
    const w = world({ plugins: { p: { apiKey: shared } } }, { shared: 'sk-test-000' });
    w.store.watch(() => {});
    await registerFromDoc(w.app, w.store, probe('p').definition);
    const gate = deferred();
    w.hold.secrets = gate.promise;
    const applying = w.host().applyPluginConfig('p', { apiKey: 'sk-test-001' });
    // 写密钥挂着的时候，配置文件在外面被改了（内容是盘上原来那一份）
    w.emit.config?.({ logLevel: 'error', plugins: { p: { apiKey: shared } } });
    gate.resolve();
    await applying;
    expect(w.savedSecrets.map(saved => saved.shared)).toEqual(['sk-test-001', 'sk-test-000']);
    expect(w.store.resolvePluginConfig('p', SCHEMA).config.apiKey).toBe('sk-test-000');
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ apiKey: shared });
  });

  it('写成后只清掉这次写出去的：途中提交的密钥下一次保存照样写出，主配置的引用不会落空', async () => {
    const w = world({ plugins: {} });
    const gate = deferred();
    w.hold.secrets = gate.promise;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { apiKey: { $secret: 'a' } });
    const saving = w.store.persist(NO_NOTES);
    w.store.commitSecrets(new Map([['b', 'b-PLACEHOLDER']]));
    w.store.setPluginConfig('q', { apiKey: { $secret: 'b' } });
    gate.resolve();
    await saving;
    expect(w.savedSecrets).toEqual([{ a: 'a-PLACEHOLDER' }]);
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({ a: 'a-PLACEHOLDER', b: 'b-PLACEHOLDER' });
  });

  it('途中同一个键又提交了新值：下一次保存写出新值', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'a' } } } });
    const gate = deferred();
    w.hold.secrets = gate.promise;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    const saving = w.store.persist(NO_NOTES);
    w.store.commitSecrets(new Map([['a', 'a2-PLACEHOLDER']]));
    gate.resolve();
    await saving;
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets).toEqual([{ a: 'a-PLACEHOLDER' }, { a: 'a2-PLACEHOLDER' }]);
  });

  it('途中发起的保存排在后面、轮到时被拒：之后的密钥文件变更照样按文件核对，被拒的密钥作废', async () => {
    const w = world({ plugins: {} });
    w.store.watch(() => {});
    const gate = deferred();
    w.hold.secrets = gate.promise;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { apiKey: { $secret: 'a' } });
    const saving = w.store.persist(NO_NOTES);
    w.failSecretsSave.times = 1;
    w.store.commitSecrets(new Map([['b', 'b-PLACEHOLDER']]));
    w.store.setPluginConfig('q', { apiKey: { $secret: 'b' } });
    const next = w.store.persist(NO_NOTES);
    gate.resolve();
    await saving;
    await expect(next).rejects.toSatisfy(isConfigSaveRefused);
    w.emit.secrets?.({ a: 'a-PLACEHOLDER', added: 'y' });
    expect(
      w.store.resolvePluginConfig('x', SCHEMA, { apiKey: { $secret: 'b' } }).dangling,
      'b 没写成，作废',
    ).toHaveLength(1);
  });

  it('写成的密钥不再算没写成的：密钥文件随后在外面改了同一个键，用的是文件里的值', async () => {
    const shared = { $secret: 'shared' };
    const w = world({ plugins: { p: { apiKey: shared } } }, { shared: 'sk-test-000' });
    w.store.watch(() => {});
    await registerFromDoc(w.app, w.store, probe('p').definition);
    await w.host().applyPluginConfig('p', { apiKey: 'sk-test-001' });
    expect(w.savedSecrets.at(-1)).toEqual({ shared: 'sk-test-001' });
    w.emit.secrets?.({ shared: 'sk-test-002' });
    expect(w.store.resolvePluginConfig('p', SCHEMA).config.apiKey).toBe('sk-test-002');
  });
});

describe('保存一个接一个做', () => {
  // 上一次保存落定才开始下一次；每次开始时把密钥与文档各定格一份，写出去的是这两份。
  // 交叠着写的话，前一次的主配置会带上后一次才提交的引用，那个键要等后一次保存才写出去
  const REF = (key: string) => ({ apiKey: { $secret: key } });

  it('写密钥途中又提交了新密钥：这次写出去的主配置不引用还没写出去的键，下一次保存一并写出', async () => {
    const w = world({ plugins: {} });
    const gate = deferred();
    w.hold.secrets = gate.promise;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('p', REF('a'));
    const first = w.store.persist(NO_NOTES);
    w.store.commitSecrets(new Map([['b', 'b-PLACEHOLDER']]));
    w.store.setPluginConfig('q', REF('b'));
    gate.resolve();
    await first;
    expect(w.savedSecrets).toEqual([{ a: 'a-PLACEHOLDER' }]);
    expect(w.savedConfigs.at(-1)?.plugins).toEqual({ p: REF('a') });
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({ a: 'a-PLACEHOLDER', b: 'b-PLACEHOLDER' });
    expect(w.savedConfigs.at(-1)?.plugins).toEqual({ p: REF('a'), q: REF('b') });
  });

  it('上一次还没落定时发起的保存排在它后面：先发起的先写成，盘上最后是后发起的那一份', async () => {
    const w = world({ plugins: {} });
    const gate = deferred();
    w.hold.config = gate.promise;
    w.store.setPluginConfig('p', { v: 1 });
    const first = w.store.persist(NO_NOTES);
    w.store.setPluginConfig('p', { v: 2 });
    const second = w.store.persist(NO_NOTES);
    await new Promise(resolve => setImmediate(resolve));
    expect(w.savedConfigs, '前一次还没写成，后一次不抢先写').toEqual([]);
    gate.resolve();
    await Promise.all([first, second]);
    expect(w.savedConfigs.map(doc => doc.plugins.p)).toEqual([{ v: 1 }, { v: 2 }]);
  });

  it('前一次落定时后一次还在途：这时再发起的排在后一次后面', async () => {
    const w = world({ plugins: {} });
    const gate1 = deferred();
    w.hold.config = gate1.promise;
    w.store.setPluginConfig('p', { v: 1 });
    const first = w.store.persist(NO_NOTES);
    const gate2 = deferred();
    w.hold.config = gate2.promise;
    w.store.setPluginConfig('p', { v: 2 });
    const second = w.store.persist(NO_NOTES);
    gate1.resolve();
    await first;
    w.store.setPluginConfig('p', { v: 3 });
    const third = w.store.persist(NO_NOTES);
    await macrotask();
    expect(
      w.savedConfigs.map(doc => doc.plugins.p),
      '第二次还没写成，第三次不抢先写',
    ).toEqual([{ v: 1 }]);
    gate2.resolve();
    await Promise.all([second, third]);
    expect(w.savedConfigs.map(doc => doc.plugins.p)).toEqual([{ v: 1 }, { v: 2 }, { v: 3 }]);
  });

  it('前一次保存失败不挡后一次：排在后面的照常写出', async () => {
    const w = world({ plugins: {} });
    w.failSecretsSave.times = 1;
    w.failSecretsSave.refused = false;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('p', REF('a'));
    const first = w.store.persist(NO_NOTES);
    const second = w.store.persist(NO_NOTES);
    await expect(first).rejects.toThrow('写盘失败');
    await expect(second).resolves.toEqual({ saved: true });
    expect(w.savedSecrets).toEqual([{ a: 'a-PLACEHOLDER' }]);
    expect(w.savedConfigs.map(doc => doc.plugins)).toEqual([{ p: REF('a') }]);
  });

  it('写密钥途中主配置按文件换下了文档：随后写出去的是换下之后的那一份，不把换下之前的写回去', async () => {
    const w = world({ plugins: { p: { v: 1 } } });
    w.store.watch(() => {});
    const gate = deferred();
    w.hold.secrets = gate.promise;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('p', REF('a'));
    const saving = w.store.persist(NO_NOTES);
    w.emit.config?.({ logLevel: 'error', plugins: { p: { v: 2 } } });
    gate.resolve();
    await saving;
    expect(w.savedConfigs.at(-1)?.plugins).toEqual({ p: { v: 2 } });
  });

  it('写密钥途中密钥文件的变更按文件核对、文档退回配置文件上那一份：随后写出去的是退回之后的那一份', async () => {
    const w = world({ plugins: { p: { v: 1 } } });
    w.store.watch(() => {});
    w.failSecretsSave.times = 1;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('p', REF('a'));
    await expect(w.store.persist(NO_NOTES)).rejects.toSatisfy(isConfigSaveRefused);
    const gate = deferred();
    w.hold.secrets = gate.promise;
    const saving = w.store.persist(NO_NOTES);
    w.emit.secrets?.({ added: 'y' });
    gate.resolve();
    await saving;
    expect(w.savedConfigs.at(-1)?.plugins).toEqual({ p: { v: 1 } });
  });

  it('写主配置途中文档按文件换下：照换下之后的再写一遍；之后密钥文件拒写、按文件核对时，文档退回的也是这一份', async () => {
    const w = world({ plugins: { p: { v: 1 } } });
    w.store.watch(() => {});
    const gate = deferred();
    w.hold.config = gate.promise;
    w.store.setPluginConfig('p', { v: 2 });
    const saving = w.store.persist(NO_NOTES);
    w.emit.config?.({ logLevel: 'error', plugins: { p: { v: 3 } } });
    gate.resolve();
    await saving;
    expect(w.savedConfigs.map(doc => doc.plugins.p)).toEqual([{ v: 2 }, { v: 3 }]);

    w.failSecretsSave.times = 1;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('p', REF('a'));
    await expect(w.store.persist(NO_NOTES)).rejects.toSatisfy(isConfigSaveRefused);
    w.emit.secrets?.({});
    expect(w.store.getPluginConfig('p')).toEqual({ v: 3 });
  });

  /** 写主配置挂着时文件换下文档，回调里（热重载的同步）把手写的明文移进密钥存储、文档里换成引用；交回那次保存与放行 */
  function replacedWhileSavingConfig() {
    const w = world({ plugins: { p: { v: 1 } } });
    w.store.watch(() => {
      w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
      w.store.setPluginConfig('p', REF('a'));
    });
    const gate = deferred();
    w.hold.config = gate.promise;
    w.store.setPluginConfig('p', { v: 2 });
    const saving = w.store.persist(NO_NOTES);
    w.emit.config?.({ logLevel: 'error', plugins: { p: { key: 'a-PLACEHOLDER' } } });
    return { w, saving, release: gate.resolve };
  }

  it('写主配置途中文档按文件换下、换下之后又提交了密钥：再写的那一遍先写密钥、后写主配置，引用落盘时键已在盘上', async () => {
    const { w, saving, release } = replacedWhileSavingConfig();
    release();
    await saving;
    expect(w.order).toEqual(['config', 'secrets', 'config']);
    expect(w.savedSecrets).toEqual([{ a: 'a-PLACEHOLDER' }]);
    expect(w.savedConfigs.map(doc => doc.plugins.p)).toEqual([{ v: 2 }, REF('a')]);
  });

  it('同上，再写的那一遍写密钥失败：保存失败，主配置不再写，盘上的主配置不引用没写成的键', async () => {
    const { w, saving, release } = replacedWhileSavingConfig();
    w.failSecretsSave.times = 1;
    w.failSecretsSave.refused = false;
    release();
    await expect(saving).rejects.toThrow('写盘失败');
    expect(w.savedConfigs.map(doc => doc.plugins.p)).toEqual([{ v: 2 }]);
  });

  it('上一次落定之后发起的保存当场开始：发起之后才做的改动不在这次写出去的文档里', async () => {
    const w = world({ plugins: {} });
    w.store.setPluginConfig('p', { v: 1 });
    await w.store.persist(NO_NOTES);
    w.store.setPluginConfig('p', { v: 2 });
    const next = w.store.persist(NO_NOTES);
    w.store.setPluginConfig('p', { v: 3 });
    await next;
    expect(w.savedConfigs.map(doc => doc.plugins.p)).toEqual([{ v: 1 }, { v: 2 }]);
  });

  it('排队不替调用方接住失败：没人接住的那几次照旧各算一次未处理的拒绝', async () => {
    const w = world({ plugins: {} });
    w.failConfigSave.on = true;
    // 测试框架自己的监听会把未处理的拒绝记成这一轮的错误：这一段先摘下，量完装回
    const others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      void w.store.persist(NO_NOTES);
      void w.store.persist(NO_NOTES);
      // unhandledRejection 在微任务排空后的下一轮才触发，等两轮宏任务
      await macrotask();
      await macrotask();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      for (const listener of others) process.on('unhandledRejection', listener);
    }
    expect(unhandled.map(String)).toEqual(['Error: 写盘失败', 'Error: 写盘失败']);
  });
});

describe('主配置有尚未生效的外部修改，与之后按文件换下文档', () => {
  it('没有待写的密钥时不问 assertSavable，有待写的密钥时写密钥文件之前问一次', async () => {
    let checks = 0;
    const store = createConfigStore(
      { plugins: {} },
      { save: () => {}, assertSavable: () => void checks++ },
      { values: {}, provider: { save: () => {} } },
    );
    await store.persist(NO_NOTES);
    expect(checks).toBe(0);
    store.commitSecrets(new Map([['k', 'sk-test-000']]));
    await store.persist(NO_NOTES);
    expect(checks).toBe(1);
  });

  it('密钥存储不落盘的宿主：主配置热重载不作废还没写成的密钥', () => {
    let emitConfig: ((next: ConfigDocument) => void) | undefined;
    const store = createConfigStore(
      { plugins: {} },
      {
        watch: cb => {
          emitConfig = cb;
          return () => {};
        },
      },
      { values: {} },
    );
    store.watch(() => {});
    store.commitSecrets(new Map([['p.apiKey', 'sk-test-000']]));
    store.setPluginConfig('p', { apiKey: { $secret: 'p.apiKey' } });
    emitConfig?.({ logLevel: 'error', plugins: { p: { apiKey: { $secret: 'p.apiKey' } } } });
    expect(store.resolvePluginConfig('p', SCHEMA)).toEqual({ config: { apiKey: 'sk-test-000' }, dangling: [] });
  });

  it('按文件换下文档时密钥退回密钥文件上最后写出的那一份（写出待写的密钥、删掉孤儿键之后），之后才提交的不留', async () => {
    const w = world(
      { plugins: { p: { apiKey: { $secret: 'gone' } } } },
      { gone: 'g-PLACEHOLDER', kept: 'k-PLACEHOLDER' },
    );
    w.store.watch(() => {});
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('q', { apiKey: { $secret: 'a' } });
    await w.store.persist(NO_NOTES);
    w.store.commitSecrets(new Map([['x', 'x-PLACEHOLDER']]));
    w.emit.config?.({
      logLevel: 'error',
      plugins: { p: { apiKey: { $secret: 'gone' } }, q: { apiKey: { $secret: 'a' } } },
    });
    expect(w.store.resolvePluginConfig('q', SCHEMA).dangling).toEqual([]);
    expect(w.host().unreferencedSecrets()).toEqual(['kept']);

    w.store.removePluginConfig('p');
    await w.store.persist(NO_NOTES);
    expect(w.savedSecrets.at(-1)).toEqual({ kept: 'k-PLACEHOLDER', a: 'a-PLACEHOLDER' });
    w.store.commitSecrets(new Map([['y', 'y-PLACEHOLDER']]));
    w.emit.config?.({ logLevel: 'error', plugins: { q: { apiKey: { $secret: 'a' } } } });
    expect(w.host().unreferencedSecrets(), '删掉的孤儿键不回来').toEqual(['kept']);
  });

  it('按文件换下文档时密钥退回密钥文件上最后读入的那一份：读入的值不退回旧值，读入时并进来的待写密钥不留', () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: 'v1-PLACEHOLDER' });
    w.store.watch(() => {});
    w.store.commitSecrets(new Map([['typed', 'typed-PLACEHOLDER']]));
    w.emit.secrets?.({ k: 'v2-PLACEHOLDER' });
    w.emit.config?.({ logLevel: 'error', plugins: { p: { apiKey: { $secret: 'k' } } } });
    expect(w.store.resolvePluginConfig('p', SCHEMA).config).toEqual({ apiKey: 'v2-PLACEHOLDER' });
    expect(w.store.resolvePluginConfig('x', SCHEMA, { apiKey: { $secret: 'typed' } }).dangling).toHaveLength(1);
  });

  it('写密钥文件途中又有提交：按文件换下文档时密钥只留这次写出去的，途中提交的还没写进密钥文件，一并作废', async () => {
    const w = world({ plugins: {} });
    w.store.watch(() => {});
    const gate = deferred();
    w.hold.secrets = gate.promise;
    w.store.commitSecrets(new Map([['a', 'a-PLACEHOLDER']]));
    w.store.setPluginConfig('p', { apiKey: { $secret: 'a' } });
    const saving = w.store.persist(NO_NOTES);
    w.store.commitSecrets(new Map([['b', 'b-PLACEHOLDER']]));
    w.store.setPluginConfig('q', { apiKey: { $secret: 'b' } });
    gate.resolve();
    await saving;
    w.emit.config?.({
      logLevel: 'error',
      plugins: { p: { apiKey: { $secret: 'a' } }, q: { apiKey: { $secret: 'b' } } },
    });
    expect(w.store.resolvePluginConfig('p', SCHEMA).dangling).toEqual([]);
    expect(w.store.resolvePluginConfig('q', SCHEMA).dangling).toEqual([{ path: 'apiKey', key: 'b' }]);
  });
});

describe('登记、同步与热重载', () => {
  it('热扫描登记前同步新写进的后缀实例段、记裁剪告警时日志的订阅方提交了这个实例：文档与运行态都是它提交的那一份', async () => {
    const w = world({ plugins: { p: { model: 'main' } } });
    const p = probe('p', { reusable: true });
    await registerFromDoc(w.app, w.store, p.definition);
    const discovery = createPluginDiscovery(w.app, loaderOf([]), w.store, withPluginConfigSync(w.app, w.store));
    w.host().setPluginConfig('p:x', { model: 'file', extra: 1 });
    let inner: Promise<unknown> | undefined;
    const warn = w.app.logger.warn.bind(w.app.logger);
    w.app.logger.warn = (msg: string, ...rest: unknown[]) => {
      warn(msg, ...rest);
      if (msg.includes('裁掉')) inner ??= w.host().applyPluginConfig('p:x', { model: 'm9' });
    };
    await discovery.rescan();
    expect(await inner).toMatchObject({ status: 'applied' });
    await pluginsSettled(w.app);
    expect(w.store.getPluginConfig('p:x')).toEqual({ model: 'm9' });
    expect(w.app.plugins.getPlugin('p:x')?.config).toEqual({ model: 'm9' });
  });

  /** 不经 parseConfig 读配置的插件：带着悬空引用也激活得成 */
  const plain = (name: string) => definePlugin({ name, configSchema: SCHEMA, apply() {} });
  const STALE = [{ url: 'u', token: { $secret: 'missing' } }];
  /** 头一条说到 missing 的 error 上，日志的订阅方经 q 改掉共用的密钥；交回那次提交 */
  function rekeyOnDangling(w: ReturnType<typeof world>): () => Promise<unknown> | undefined {
    let inner: Promise<unknown> | undefined;
    let fired = false;
    const error = w.app.logger.error.bind(w.app.logger);
    // 那次提交带着共用这个键的实例按文档重载，又会记它们的悬空引用：只在头一条上提交
    w.app.logger.error = (msg: string, ...rest: unknown[]) => {
      error(msg, ...rest);
      if (fired || !msg.includes('missing')) return;
      fired = true;
      inner = w.host().applyPluginConfig('q', { apiKey: 'sk-test-001' });
    };
    return () => inner;
  }

  it('一批里记后一个实例的悬空引用时日志的订阅方改了前一个共用的密钥：error 排在交给 App 之后，前一个已在册、跟着换上新值', async () => {
    const shared = { $secret: 'shared' };
    const w = world(
      { plugins: { q: { apiKey: shared }, b: { apiKey: shared }, a: { conns: STALE } } },
      { shared: 'sk-test-000' },
    );
    await registerFromDoc(w.app, w.store, plain('q'));
    const inner = rekeyOnDangling(w);
    const loader = loaderOf([plain('b'), plain('a')]);
    await createPluginDiscovery(w.app, loader, w.store, withPluginConfigSync(w.app, w.store)).rescan();
    expect(await inner()).toMatchObject({ status: 'applied' });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('b')?.config).toMatchObject({ apiKey: 'sk-test-001' });
  });

  it('换代码时记这个实例的悬空引用、日志的订阅方改了它共用的密钥：error 排在发出重载之后，新定义带着密钥存储里的新值起', async () => {
    const shared = { $secret: 'shared' };
    const w = world(
      { plugins: { q: { apiKey: shared }, p: { apiKey: shared, conns: STALE } } },
      { shared: 'sk-test-000' },
    );
    await registerFromDoc(w.app, w.store, plain('q'));
    const next = plain('p');
    const discovery = createPluginDiscovery(
      w.app,
      { ...loaderOf([plain('p')]), reload: async () => next },
      w.store,
      withPluginConfigSync(w.app, w.store),
    );
    await discovery.loadAll();
    const inner = rekeyOnDangling(w);
    expect(await discovery.reload('p')).toBe(true);
    expect(await inner()).toMatchObject({ status: 'applied' });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('p')?.definition).toBe(next);
    expect(w.app.plugins.getPlugin('p')?.config).toMatchObject({ apiKey: 'sk-test-001' });
  });

  it('悬空引用：登记时记 error 点名键，插件激活失败、消息点名键名', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'missing-key' } } } });
    const p = probe('p');
    const discovery = createPluginDiscovery(w.app, loaderOf([p.definition]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    expect(w.lines.some(l => l.startsWith('error') && l.includes('missing-key'))).toBe(true);
    const entry = w.app.plugins.getPlugin('p');
    expect(entry?.state).toBe('error');
    expect(summarizeError(entry?.failure)).toContain('missing-key');
  });

  it('danglingSecrets 列出各实例配置里悬空的引用（实例、字段位置与键，数组元素里的也列），解析得到的不列；补上之后为空', async () => {
    const w = world(
      {
        plugins: {
          p: { apiKey: { $secret: 'missing-key' }, conns: [{ url: 'u', token: { $secret: 'gone' } }] },
          q: { apiKey: { $secret: 'k' } },
        },
      },
      { k: 'v' },
    );
    await registerFromDoc(w.app, w.store, probe('p').definition);
    await registerFromDoc(w.app, w.store, probe('q').definition);
    expect(w.host().danglingSecrets()).toEqual([
      {
        instanceId: 'p',
        refs: [
          { path: 'apiKey', key: 'missing-key' },
          { path: 'conns.token', key: 'gone' },
        ],
      },
    ]);
    await w.host().applyPluginConfig('p', { apiKey: 'fixed-PLACEHOLDER', conns: [] });
    expect(w.host().danglingSecrets()).toEqual([]);
  });

  it.each([
    null,
    '',
  ])('密钥存储里键在、值是 %j：与键不在一样，登记时记 error 点名键、插件激活失败，danglingSecrets 列出', async empty => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } } } }, { k: empty });
    const p = probe('p');
    await createPluginDiscovery(w.app, loaderOf([p.definition]), w.store, NO_CONFIG_SYNC).loadAll();
    expect(w.lines.filter(l => l.startsWith('error') && l.includes('apiKey（键 k）'))).toHaveLength(1);
    expect(w.app.plugins.getPlugin('p')?.state).toBe('error');
    expect(p.seen).toEqual([]);
    expect(w.host().danglingSecrets()).toEqual([{ instanceId: 'p', refs: [{ path: 'apiKey', key: 'k' }] }]);
  });

  it('配置同步把文档里的明文移进密钥存储：插件拿到原值，落盘的文档只有引用，日志只写路径与键', async () => {
    const w = world({
      plugins: { p: { apiKey: 'sk-PLACEHOLDER-HAND', conns: [{ url: 'u', token: 'tok-PLACEHOLDER' }] } },
    });
    const p = probe('p');
    await createPluginDiscovery(
      w.app,
      loaderOf([p.definition]),
      w.store,
      withPluginConfigSync(w.app, w.store),
    ).loadAll();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(p.seen).toEqual([
      { apiKey: 'sk-PLACEHOLDER-HAND', model: 'm1', conns: [{ url: 'u', token: 'tok-PLACEHOLDER' }] },
    ]);
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({
      apiKey: { $secret: 'p.apiKey' },
      model: 'm1',
      conns: [{ url: 'u', token: { $secret: 'p.conns.token' } }],
    });
    expect(w.order).toEqual(['secrets', 'config']);
    const moved = w.lines.filter(l => l.includes('移进 密钥存储'));
    expect(moved).toEqual([
      'info 配置同步：已把 p 的 apiKey 移进 密钥存储（键 p.apiKey）',
      'info 配置同步：已把 p 的 conns.token 移进 密钥存储（键 p.conns.token）',
    ]);
    expect(w.lines.join('\n')).not.toContain('PLACEHOLDER');
  });

  it('配置同步给必填的密钥写空串占位：带默认值的也只写空串，密钥存储不新增键，插件照常拿到默认值', async () => {
    const schema = {
      uri: { type: 'string', label: 'U', secret: true, required: true, default: 'db://default-PLACEHOLDER' },
    } satisfies ConfigSchema;
    const seen: unknown[] = [];
    const definition = definePlugin({
      name: 'p',
      configSchema: schema,
      uses: { config },
      apply({ config: raw }) {
        seen.push(parseConfig(schema, raw.use));
      },
    });
    const w = world({ plugins: {} });
    await createPluginDiscovery(w.app, loaderOf([definition]), w.store, withPluginConfigSync(w.app, w.store)).loadAll();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ uri: '' });
    expect(w.savedSecrets).toEqual([]);
    expect(w.host().unreferencedSecrets()).toEqual([]);
    expect(seen).toEqual([{ uri: 'db://default-PLACEHOLDER' }]);
  });

  it('热重载：手改把引用所在的字段名写错，同步当 schema 外字段裁掉它并落盘：引用的键留在密钥存储里，由 unreferencedSecrets 列出', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'p.apiKey' } } } }, { 'p.apiKey': 'sk-test-000' });
    const discovery = createPluginDiscovery(w.app, loaderOf([probe('p').definition]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    w.emit.config?.({ logLevel: 'error', plugins: { p: { apiKye: { $secret: 'p.apiKey' } } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(w.savedConfigs.at(-1)?.plugins.p, '同步裁掉了写错的字段并落盘').toEqual({ model: 'm1' });
    expect(w.savedSecrets, '密钥文件没为删键重写').toEqual([]);
    expect(w.host().unreferencedSecrets()).toEqual(['p.apiKey']);
  });

  it('冷启动：同步裁掉的字段里的引用同样不触发删除', async () => {
    const w = world({ plugins: { p: { apiKye: { $secret: 'p.apiKey' } } } }, { 'p.apiKey': 'sk-test-000' });
    await createPluginDiscovery(
      w.app,
      loaderOf([probe('p').definition]),
      w.store,
      withPluginConfigSync(w.app, w.store),
    ).loadAll();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(w.savedConfigs.at(-1)?.plugins.p, '同步裁掉了写错的字段并落盘').toEqual({ model: 'm1' });
    expect(w.savedSecrets, '密钥文件没为删键重写').toEqual([]);
    expect(w.host().unreferencedSecrets()).toEqual(['p.apiKey']);
  });

  it('默认值不是纯数据的定义：同步时抛错、不加载，它各实例的配置段原样留着，不记「已移进 密钥存储」；别的定义照常', async () => {
    const w = world({
      plugins: {
        p: { apiKey: 'sk-PLACEHOLDER-P' },
        bad: { apiKey: 'sk-PLACEHOLDER-BAD', f: 'set' },
        'bad:x': { apiKey: 'sk-PLACEHOLDER-X' },
      },
    });
    // 默认值写成了函数：派生默认值时就被拒，这份定义的实例一个都还没动
    const bad = definePlugin({
      name: 'bad',
      reusable: true,
      configSchema: { ...SCHEMA, f: { type: 'string', label: 'F', default: (() => 'x') as never } },
      apply() {},
    });
    await createPluginDiscovery(
      w.app,
      loaderOf([probe('p').definition, bad]),
      w.store,
      withPluginConfigSync(w.app, w.store),
    ).loadAll();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(w.app.plugins.getPlugin('bad')).toBeUndefined();
    expect(w.store.getPluginConfig('bad')).toEqual({ apiKey: 'sk-PLACEHOLDER-BAD', f: 'set' });
    expect(w.store.getPluginConfig('bad:x')).toEqual({ apiKey: 'sk-PLACEHOLDER-X' });
    expect(w.savedSecrets.at(-1)).toEqual({ 'p.apiKey': 'sk-PLACEHOLDER-P' });
    expect(w.lines.filter(l => l.includes('移进 密钥存储'))).toEqual([
      'info 配置同步：已把 p 的 apiKey 移进 密钥存储（键 p.apiKey）',
    ]);
    expect(w.lines.filter(l => l.startsWith('error'))).toEqual([
      'error 加载插件 "bad" 失败: Error: The config value at "" is not plain data: function',
    ]);
  });

  it('配置同步落盘被拒或写失败：不记「已移进 密钥存储」，只记没落盘', async () => {
    // 首次加载批次：密钥文件拒写
    const w = world({ plugins: { p: { apiKey: 'sk-PLACEHOLDER-HAND' } } });
    w.failSecretsSave.times = 1;
    await createPluginDiscovery(
      w.app,
      loaderOf([probe('p').definition]),
      w.store,
      withPluginConfigSync(w.app, w.store),
    ).loadAll();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(w.savedConfigs).toEqual([]);
    expect(w.lines.filter(l => l.includes('移进 密钥存储'))).toEqual([]);
    expect(w.lines.filter(l => l.startsWith('warn 配置同步未落盘'))).toHaveLength(1);

    // 热重载：密钥文件写失败
    const h = world({ plugins: { p: {} } });
    const discovery = createPluginDiscovery(h.app, loaderOf([probe('p').definition]), h.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(h.app, h.store, discovery);
    h.failSecretsSave.times = 1;
    h.failSecretsSave.refused = false;
    h.emit.config?.({ logLevel: 'error', plugins: { p: { apiKey: 'sk-PLACEHOLDER-NEW' } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(h.app);
    expect(h.savedConfigs).toEqual([]);
    expect(h.lines.filter(l => l.includes('移进 密钥存储'))).toEqual([]);
    expect(h.lines.filter(l => l.startsWith('warn 配置同步落盘失败'))).toHaveLength(1);
  });

  it('首次加载之后热扫描新装的插件：同步把明文移进密钥存储，落盘写成之后记「已移进 密钥存储」；下一次热扫描不重记', async () => {
    const w = world({ plugins: { p: {}, q: { apiKey: 'sk-PLACEHOLDER-LATE' } } });
    const definitions = [probe('p').definition];
    const discovery = createPluginDiscovery(
      w.app,
      loaderOf(definitions),
      w.store,
      withPluginConfigSync(w.app, w.store),
    );
    await discovery.loadAll();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(w.lines.filter(l => l.includes('移进 密钥存储'))).toEqual([]);

    const q = probe('q');
    definitions.push(q.definition);
    expect(await discovery.rescan()).toEqual(['q']);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(q.seen).toEqual([{ apiKey: 'sk-PLACEHOLDER-LATE', model: 'm1' }]);
    expect(w.savedConfigs.at(-1)?.plugins.q).toEqual({ apiKey: { $secret: 'q.apiKey' }, model: 'm1' });
    const moved = ['info 配置同步：已把 q 的 apiKey 移进 密钥存储（键 q.apiKey）'];
    expect(w.lines.filter(l => l.includes('移进 密钥存储'))).toEqual(moved);

    definitions.push(probe('r').definition);
    expect(await discovery.rescan()).toEqual(['r']);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(w.savedConfigs.at(-1)?.plugins.r).toEqual({ model: 'm1' });
    expect(w.lines.filter(l => l.includes('移进 密钥存储'))).toEqual(moved);
  });

  it('写密钥文件失败（不是拒写）后文件被外部改动：已提交、还没写成的值并进新内容，文档里的引用不会落空，下次保存写入', async () => {
    const w = world({ plugins: { p: {} } }, { other: 'x' });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    w.store.watch(() => {});
    w.failSecretsSave.times = 1;
    w.failSecretsSave.refused = false;
    const result = await w.host().applyPluginConfig('p', { apiKey: 'typed-PLACEHOLDER' });
    expect((result as { saveError?: Error }).saveError?.message).toBe('写盘失败');
    expect(w.savedConfigs).toEqual([]);
    w.emit.secrets?.({ other: 'x', added: 'y' });
    expect(w.store.resolvePluginConfig('p', SCHEMA).config).toEqual({ apiKey: 'typed-PLACEHOLDER', model: 'm1' });
    await w.host().save();
    expect(w.savedSecrets.at(-1)).toEqual({ other: 'x', added: 'y', 'p.apiKey': 'typed-PLACEHOLDER' });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ apiKey: { $secret: 'p.apiKey' }, model: 'm1' });
  });

  it('密钥文件拒写之后修好：同主配置拒写，按文件核对——没写成的密钥作废、文档退回文件上那一份，插件按文件重载', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' } }, q: {} } }, { k: 'v1-PLACEHOLDER' });
    const p = probe('p');
    const q = probe('q');
    const discovery = createPluginDiscovery(w.app, loaderOf([p.definition, q.definition]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    w.failSecretsSave.times = 2;
    // 替换已有的键、新建一个键，两次都被拒：运行态已换上，文件都没动
    await w.host().applyPluginConfig('p', { apiKey: 'v3-PLACEHOLDER' });
    await w.host().applyPluginConfig('q', { apiKey: 'typed-PLACEHOLDER' });
    expect(p.seen.at(-1)?.apiKey).toBe('v3-PLACEHOLDER');
    expect(w.store.getPluginConfig('q')).toEqual({ apiKey: { $secret: 'q.apiKey' }, model: 'm1' });

    // 用户修好密钥文件，同一个键写了自己的值
    w.emit.secrets?.({ k: 'v2-PLACEHOLDER' });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(p.seen.at(-1)?.apiKey, '文件里的值生效').toBe('v2-PLACEHOLDER');
    expect(q.seen.at(-1)?.apiKey, '没写成的新键作废').toBeUndefined();
    expect(w.store.getPluginConfig('q'), '文档退回文件上那一份（热重载补上默认值），不留指向作废键的引用').toEqual({
      model: 'm1',
    });
    expect(w.lines.filter(l => l.startsWith('error'))).toEqual([]);

    // 之后的保存不覆盖文件里的值
    await w.host().save();
    expect(w.savedSecrets).toEqual([]);
    expect(w.store.resolvePluginConfig('p', SCHEMA).config).toEqual({ apiKey: 'v2-PLACEHOLDER', model: 'm1' });
  });

  it.each([
    [
      '写出（经宿主保存成功）',
      async (w: ReturnType<typeof world>) => {
        await w.host().applyPluginConfig('p', { model: 'm2' });
        expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ model: 'm2' });
      },
    ],
    [
      '读入（手改配置文件）',
      async (w: ReturnType<typeof world>) => {
        w.emit.config?.({ logLevel: 'error', plugins: { p: { model: 'm2' }, q: { model: 'm1' } } });
        await new Promise(resolve => setTimeout(resolve, 10));
      },
    ],
  ])('密钥文件拒写之后修好：文档退回的是配置文件上最后%s的那一份，不是启动时的', async (_label, touchFile) => {
    const w = world({ plugins: { p: { model: 'm1' }, q: { model: 'm1' } } });
    const p = probe('p');
    const discovery = createPluginDiscovery(
      w.app,
      loaderOf([p.definition, probe('q').definition]),
      w.store,
      NO_CONFIG_SYNC,
    );
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    await touchFile(w);
    await pluginsSettled(w.app);
    w.failSecretsSave.times = 1;
    await w.host().applyPluginConfig('q', { apiKey: 'typed-PLACEHOLDER' });
    w.emit.secrets?.({});
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(w.store.getPluginConfig('p')).toEqual({ model: 'm2' });
    expect(w.store.getPluginConfig('q')).toEqual({ model: 'm1' });
    expect(p.seen.at(-1)?.model).toBe('m2');
  });

  it('配置不落盘的宿主：密钥文件拒写之后修好，文档不动（没有文件上的那一份可退），没写成的密钥并进读入的内容，下次保存再写', async () => {
    let emitSecrets: ((next: Record<string, unknown>) => void) | undefined;
    let refuse = true;
    const saved: Record<string, unknown>[] = [];
    const store = createConfigStore({ logLevel: 'error', plugins: { p: {} } }, undefined, {
      values: {},
      provider: {
        save: values => {
          if (refuse) throw new ConfigSaveRefusedError('密钥文件有尚未生效的外部修改，为免覆盖已拒绝本次保存');
          saved.push({ ...values });
        },
        watch: cb => {
          emitSecrets = cb;
          return () => {};
        },
      },
    });
    store.watch(() => {});
    store.commitSecrets(new Map([['p.apiKey', 'typed-PLACEHOLDER']]));
    store.setPluginConfig('p', { apiKey: { $secret: 'p.apiKey' } });
    store.set('logLevel', 'debug');
    await expect(store.persist(NO_NOTES)).rejects.toSatisfy(isConfigSaveRefused);
    refuse = false;
    emitSecrets?.({ other: 'x' });
    expect(store.get('logLevel')).toBe('debug');
    expect(store.getPluginConfig('p')).toEqual({ apiKey: { $secret: 'p.apiKey' } });
    expect(store.resolvePluginConfig('p', SCHEMA), '引用不悬空').toEqual({
      config: { apiKey: 'typed-PLACEHOLDER' },
      dangling: [],
    });
    await store.persist(NO_NOTES);
    expect(saved).toEqual([{ other: 'x', 'p.apiKey': 'typed-PLACEHOLDER' }]);
  });

  it('密钥文件拒写之后按文件核对过一次：之后的密钥文件变更不再按文件核对，不撤掉文档里没保存的改动', async () => {
    const w = world({ plugins: { p: {} } }, { other: 'x' });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    w.store.watch(() => {});
    w.failSecretsSave.times = 1;
    await w.host().applyPluginConfig('p', { apiKey: 'typed-PLACEHOLDER' });
    w.emit.secrets?.({ other: 'x' });
    w.host().set('logLevel', 'debug');
    w.emit.secrets?.({ other: 'x', added: 'y' });
    expect(w.store.get('logLevel')).toBe('debug');
  });

  it('密钥文件拒写、按文件核对之后文档又改了没保存，密钥文件再次拒写：第二次核对照样退回文件上那一份', async () => {
    const w = world({ plugins: { p: {} } }, { other: 'x' });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    w.store.watch(() => {});
    for (const _ of [1, 2]) {
      w.failSecretsSave.times = 1;
      await w.host().applyPluginConfig('p', { apiKey: 'typed-PLACEHOLDER' });
      w.host().set('logLevel', 'debug');
      w.emit.secrets?.({ other: 'x' });
      expect(w.store.getPluginConfig('p')).toEqual({});
      expect(w.store.get('logLevel')).toBe('error');
    }
  });

  it('密钥文件拒写之后又保存成功（文件被原样改回）：不再按文件核对，之后无关的外部改动不撤掉文档里没保存的改动', async () => {
    const w = world({ plugins: { p: {} } }, { other: 'x' });
    await registerFromDoc(w.app, w.store, probe('p').definition);
    w.store.watch(() => {});
    w.failSecretsSave.times = 1;
    await w.host().applyPluginConfig('p', { apiKey: 'typed-PLACEHOLDER' });
    await w.host().save();
    expect(w.savedSecrets.at(-1)).toEqual({ other: 'x', 'p.apiKey': 'typed-PLACEHOLDER' });
    w.host().set('logLevel', 'debug');
    w.emit.secrets?.({ other: 'x', 'p.apiKey': 'typed-PLACEHOLDER', added: 'y' });
    expect(w.store.get('logLevel')).toBe('debug');
    expect(w.store.getPluginConfig('p')).toEqual({ apiKey: { $secret: 'p.apiKey' }, model: 'm1' });
  });

  it('运行中把引用改成明文：写进原来那个键（同 WebUI 替换），旧值不留在 secrets.yaml', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' }, model: 'm1' } } }, { k: 'old-PLACEHOLDER' });
    const p = probe('p');
    const discovery = createPluginDiscovery(w.app, loaderOf([p.definition]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);

    w.emit.config?.({ logLevel: 'error', plugins: { p: { apiKey: 'new-PLACEHOLDER', model: 'm1' } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(w.store.getPluginConfig('p')).toEqual({ apiKey: { $secret: 'k' }, model: 'm1' });
    expect(w.savedSecrets.at(-1)).toEqual({ k: 'new-PLACEHOLDER' });
    expect(w.savedConfigs.at(-1)?.plugins.p).toEqual({ apiKey: { $secret: 'k' }, model: 'm1' });
    expect(p.seen.at(-1)?.apiKey).toBe('new-PLACEHOLDER');
    expect(w.lines).toContain('info 配置同步：已把 p 的 apiKey 移进 密钥存储（键 k）');
  });

  it('主实例已卸载、后缀实例还在册：文件里新加的后缀实例在同一轮热重载里补默认值、明文移进密钥存储', async () => {
    const w = world({ plugins: { p: {}, 'p:b': {} } });
    const p = probe('p', { reusable: true });
    const discovery = createPluginDiscovery(
      w.app,
      loaderOf([p.definition]),
      w.store,
      withPluginConfigSync(w.app, w.store),
    );
    await discovery.loadAll();
    await w.app.plugins.unload('p');
    installConfigHotReload(w.app, w.store, discovery);

    w.emit.config?.({ logLevel: 'error', plugins: { 'p:b': {}, 'p:c': { apiKey: 'sk-PLACEHOLDER-C' } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(w.store.getPluginConfig('p:c')).toEqual({ apiKey: { $secret: 'p:c.apiKey' }, model: 'm1' });
    expect(w.app.plugins.getPlugin('p:c')?.state).toBe('active');
    // 同一轮里 p:b 也因补了默认值而重载，两个实例谁先激活不定：只认 p:c 这一次激活拿到的值
    expect(p.seen).toContainEqual(expect.objectContaining({ apiKey: 'sk-PLACEHOLDER-C', model: 'm1' }));
  });

  it('配置会落盘、密钥存储却不能保存时拒绝组装', () => {
    expect(() => createConfigStore({}, { save: () => {} }, { values: {} })).toThrow('the secret store cannot save');
    expect(() => createConfigStore({}, undefined, { values: {} })).not.toThrow();
  });

  it('成环的密钥值同成环的配置文档：组装时拒收；外部变更读入时抛给文件层，存着的值不动', () => {
    const looped = () => {
      const rows: unknown[] = [1];
      rows.push(rows);
      return { k: { rows } };
    };
    expect(() => createConfigStore({}, undefined, { values: looped() })).toThrow('circular reference');

    const schema = { env: { type: 'map', label: 'E', secret: true } } satisfies ConfigSchema;
    const w = world({ plugins: { p: { env: { $secret: 'k' } } } }, { k: { A: '1' } });
    w.store.watch(() => {});
    expect(() => w.emit.secrets?.(looped())).toThrow('circular reference');
    expect(w.store.resolvePluginConfig('p', schema).config).toEqual({ env: { A: '1' } });
  });

  it('secrets.yaml 外部变更：只重载解析结果变了的实例', async () => {
    const w = world(
      // 文档里已有默认值：热重载的同步不回填，只看密钥的变化
      { plugins: { a: { apiKey: { $secret: 'ka' }, model: 'm1' }, b: { apiKey: { $secret: 'kb' }, model: 'm1' } } },
      { ka: 'a1', kb: 'b1' },
    );
    const a = probe('a');
    const b = probe('b');
    const discovery = createPluginDiscovery(w.app, loaderOf([a.definition, b.definition]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    w.emit.secrets?.({ ka: 'a2', kb: 'b1' });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(a.seen.map(c => c.apiKey)).toEqual(['a1', 'a2']);
    expect(b.seen.map(c => c.apiKey)).toEqual(['b1']);
  });

  it('密钥存储里的值与配置文档同一个口径：组装时给的与外部变更读入的，值里各层的 __proto__ 等键都进不了交给插件的配置', async () => {
    const schema = { env: { type: 'map', label: 'E', secret: true } } satisfies ConfigSchema;
    const stored = (a: string) =>
      JSON.parse(`{"k":{"__proto__":{"x":1},"constructor":"c","A":"${a}","deep":[{"prototype":2,"B":"2"}]}}`);
    const w = world({ plugins: { p: { env: { $secret: 'k' } } } }, stored('1'));
    const seen: unknown[] = [];
    const p = definePlugin({
      name: 'p',
      configSchema: schema,
      uses: { config },
      apply: ({ config: own }) => void seen.push(own.use),
    });
    const discovery = createPluginDiscovery(w.app, loaderOf([p]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    expect(seen.map(c => JSON.stringify(c))).toEqual(['{"env":{"A":"1","deep":[{"B":"2"}]}}']);

    w.emit.secrets?.(stored('2'));
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(JSON.stringify(seen.at(-1))).toBe('{"env":{"A":"2","deep":[{"B":"2"}]}}');
    expect(JSON.stringify(w.app.plugins.getPlugin('p')?.config)).toBe('{"env":{"A":"2","deep":[{"B":"2"}]}}');
  });

  it('密钥存储里名字是 __proto__ 的那一条不收：引用它的字段算悬空', () => {
    const schema = { env: { type: 'map', label: 'E', secret: true } } satisfies ConfigSchema;
    const w = world({ plugins: { p: { env: { $secret: '__proto__' } } } }, JSON.parse('{"__proto__":{"A":"1"}}'));
    expect(w.store.resolvePluginConfig('p', schema).dangling).toEqual([{ path: 'env', key: '__proto__' }]);
  });
});

describe('同一轮里几处往同一个键写不同的值', () => {
  const TWO = {
    primary: { type: 'string', label: 'P', secret: true },
    backup: { type: 'string', label: 'B', secret: true },
  } satisfies ConfigSchema;
  const ONE = { apiKey: { type: 'string', label: 'K', secret: true } } satisfies ConfigSchema;
  const reader = (name: string, schema: ConfigSchema) => {
    const seen: Record<string, unknown>[] = [];
    const definition = definePlugin({
      name,
      configSchema: schema,
      uses: { config },
      apply: ({ config: raw }) => void seen.push(parseConfig(schema, raw.use) as Record<string, unknown>),
    });
    return { definition, seen };
  };
  const sharedByTwoFields = () =>
    world(
      { plugins: { p: { primary: { $secret: 'shared' }, backup: { $secret: 'shared' } } } },
      { shared: 'old-PLACEHOLDER' },
    );

  it('applyPluginConfig：两个字段共用一个键、这次各填不同的值：先一处写进原键，后一处另取新键，各拿到各自填的', async () => {
    const w = sharedByTwoFields();
    const p = reader('p', TWO);
    await registerFromDoc(w.app, w.store, p.definition);
    const result = await w.host().applyPluginConfig('p', { primary: 'a-PLACEHOLDER', backup: 'b-PLACEHOLDER' });
    expect(result.status).toBe('applied');
    await pluginsSettled(w.app);
    expect(p.seen.at(-1)).toEqual({ primary: 'a-PLACEHOLDER', backup: 'b-PLACEHOLDER' });
    expect(w.store.getPluginConfig('p')).toEqual({ primary: { $secret: 'shared' }, backup: { $secret: 'p.backup' } });
    expect(w.savedSecrets.at(-1)).toEqual({ shared: 'a-PLACEHOLDER', 'p.backup': 'b-PLACEHOLDER' });
  });

  it('applyPluginConfig：两处填的是同一个值：都写进原键，照旧共用', async () => {
    const w = sharedByTwoFields();
    const p = reader('p', TWO);
    await registerFromDoc(w.app, w.store, p.definition);
    await w.host().applyPluginConfig('p', { primary: 'c-PLACEHOLDER', backup: 'c-PLACEHOLDER' });
    await pluginsSettled(w.app);
    expect(p.seen.at(-1)).toEqual({ primary: 'c-PLACEHOLDER', backup: 'c-PLACEHOLDER' });
    expect(w.store.getPluginConfig('p')).toEqual({ primary: { $secret: 'shared' }, backup: { $secret: 'shared' } });
    expect(w.savedSecrets.at(-1)).toEqual({ shared: 'c-PLACEHOLDER' });
  });

  it('热重载：手改配置文件把这两处引用各改成不同的明文，同样各拿到各自写的', async () => {
    const w = sharedByTwoFields();
    const p = reader('p', TWO);
    const discovery = createPluginDiscovery(w.app, loaderOf([p.definition]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    w.emit.config?.({ logLevel: 'error', plugins: { p: { primary: 'a-PLACEHOLDER', backup: 'b-PLACEHOLDER' } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(p.seen.at(-1)).toEqual({ primary: 'a-PLACEHOLDER', backup: 'b-PLACEHOLDER' });
    expect(w.store.getPluginConfig('p')).toEqual({ primary: { $secret: 'shared' }, backup: { $secret: 'p.backup' } });
  });

  it('热重载：两个实例共用一个键，文件里给两边各写了不同的明文：先处理的写进原键，后处理的另取新键', async () => {
    const w = world(
      { plugins: { a: { apiKey: { $secret: 'shared' } }, b: { apiKey: { $secret: 'shared' } } } },
      { shared: 'old-PLACEHOLDER' },
    );
    const a = reader('a', ONE);
    const b = reader('b', ONE);
    const discovery = createPluginDiscovery(w.app, loaderOf([a.definition, b.definition]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    w.emit.config?.({
      logLevel: 'error',
      plugins: { a: { apiKey: 'a-PLACEHOLDER' }, b: { apiKey: 'b-PLACEHOLDER' } },
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect([a.seen.at(-1), b.seen.at(-1)]).toEqual([{ apiKey: 'a-PLACEHOLDER' }, { apiKey: 'b-PLACEHOLDER' }]);
    expect(w.store.get('plugins')).toEqual({
      a: { apiKey: { $secret: 'shared' } },
      b: { apiKey: { $secret: 'b.apiKey' } },
    });
  });

  /** a 引用 k、b 引用 k2，两个实例在跑并接上热重载 */
  async function twoKeys(doc: Partial<ConfigDocument>, secrets: Record<string, unknown>) {
    const w = world(doc, secrets);
    const a = reader('a', ONE);
    const b = reader('b', ONE);
    const discovery = createPluginDiscovery(w.app, loaderOf([a.definition, b.definition]), w.store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    const settled = async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      await pluginsSettled(w.app);
    };
    return { w, a, b, settled };
  }

  it('热重载：内存里的文档领先于配置文件（上一次保存没写成）时，手改的明文写进配置文件上原来引用的键，不写进没写成的那次改动才引用的键', async () => {
    const { w, a, b, settled } = await twoKeys(
      { plugins: { a: { apiKey: { $secret: 'k' } }, b: { apiKey: { $secret: 'k2' } } } },
      { k: 'a-PLACEHOLDER', k2: 'b-PLACEHOLDER' },
    );
    // a 改指向 k2：运行态受理、落盘失败，配置文件上 a 引用的还是 k
    w.failConfigSave.on = true;
    expect(await w.host().applyPluginConfig('a', { apiKey: { $secret: 'k2' } })).toHaveProperty('saveError');
    w.failConfigSave.on = false;
    w.emit.config?.({
      logLevel: 'error',
      plugins: { a: { apiKey: 'new-PLACEHOLDER' }, b: { apiKey: { $secret: 'k2' } } },
    });
    await settled();
    expect([a.seen.at(-1), b.seen.at(-1)]).toEqual([{ apiKey: 'new-PLACEHOLDER' }, { apiKey: 'b-PLACEHOLDER' }]);
    expect(w.store.get('plugins')).toEqual({ a: { apiKey: { $secret: 'k' } }, b: { apiKey: { $secret: 'k2' } } });
    expect(w.savedSecrets.at(-1)).toEqual({ k: 'new-PLACEHOLDER', k2: 'b-PLACEHOLDER' });
  });

  it('配置不落盘的宿主：保存不动「配置文件上的那一份」，手改的明文照旧按上一次读到的内容取键', async () => {
    let emit!: (next: ConfigDocument) => void;
    const { app, store } = hostedApp(
      { plugins: { a: { apiKey: { $secret: 'k' } }, b: { apiKey: { $secret: 'k2' } } } },
      {
        provider: {
          watch: cb => {
            emit = cb;
            return () => {};
          },
        },
        secrets: { values: { k: 'a-PLACEHOLDER', k2: 'b-PLACEHOLDER' } },
      },
    );
    apps.push(app);
    const a = reader('a', ONE);
    const b = reader('b', ONE);
    const discovery = createPluginDiscovery(app, loaderOf([a.definition, b.definition]), store, NO_CONFIG_SYNC);
    await discovery.loadAll();
    installConfigHotReload(app, store, discovery);
    // a 改指向 k2：只在内存里，这个宿主没有地方写
    const applied = await app.bind({ hostConfig }).hostConfig.use.applyPluginConfig('a', { apiKey: { $secret: 'k2' } });
    expect(applied).toMatchObject({ status: 'applied' });
    emit({ logLevel: 'error', plugins: { a: { apiKey: 'new-PLACEHOLDER' }, b: { apiKey: { $secret: 'k2' } } } });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(app);
    expect([a.seen.at(-1), b.seen.at(-1)]).toEqual([{ apiKey: 'new-PLACEHOLDER' }, { apiKey: 'b-PLACEHOLDER' }]);
    expect(store.get('plugins')).toEqual({ a: { apiKey: { $secret: 'k' } }, b: { apiKey: { $secret: 'k2' } } });
  });

  it('密钥文件拒写之后按文件核对、文档退回配置文件上那一份：那一份里的明文不写进作废的改动才引用的键', async () => {
    const { w, b, settled } = await twoKeys(
      { plugins: { a: {}, b: { apiKey: { $secret: 'k2' } } } },
      { k2: 'b-PLACEHOLDER' },
    );
    // 手改给 a 填了明文：同步移进密钥存储时密钥文件拒写，配置文件上留着明文
    w.failSecretsSave.times = 2;
    w.emit.config?.({
      logLevel: 'error',
      plugins: { a: { apiKey: 'new-PLACEHOLDER' }, b: { apiKey: { $secret: 'k2' } } },
    });
    await settled();
    // a 又改指向 k2：运行态受理，密钥文件照旧拒写
    expect(await w.host().applyPluginConfig('a', { apiKey: { $secret: 'k2' } })).toHaveProperty('saveError');
    w.emit.secrets?.({ k2: 'b-PLACEHOLDER' });
    await settled();
    expect(b.seen.at(-1)).toEqual({ apiKey: 'b-PLACEHOLDER' });
    expect(w.store.get('plugins')).toEqual({
      a: { apiKey: { $secret: 'a.apiKey' } },
      b: { apiKey: { $secret: 'k2' } },
    });
    expect(w.savedSecrets.at(-1)).toEqual({ k2: 'b-PLACEHOLDER', 'a.apiKey': 'new-PLACEHOLDER' });
  });

  describe('a 的引用先换成了 b 的键 k2，之后手改成明文：写进 k2，不写进更早引用的 k', () => {
    const start = () =>
      twoKeys(
        { plugins: { a: { apiKey: { $secret: 'k' } }, b: { apiKey: { $secret: 'k2' } } } },
        { k: 'a-PLACEHOLDER', k2: 'b-PLACEHOLDER' },
      );
    const afterPlain = async ({ w, a, b, settled }: Awaited<ReturnType<typeof start>>) => {
      w.emit.config?.({
        logLevel: 'error',
        plugins: { a: { apiKey: 'new-PLACEHOLDER' }, b: { apiKey: { $secret: 'k2' } } },
      });
      await settled();
      expect([a.seen.at(-1), b.seen.at(-1)]).toEqual([{ apiKey: 'new-PLACEHOLDER' }, { apiKey: 'new-PLACEHOLDER' }]);
      expect(w.store.get('plugins')).toEqual({ a: { apiKey: { $secret: 'k2' } }, b: { apiKey: { $secret: 'k2' } } });
    };

    it('换键的是手改', async () => {
      const ctx = await start();
      ctx.w.emit.config?.({
        logLevel: 'error',
        plugins: { a: { apiKey: { $secret: 'k2' } }, b: { apiKey: { $secret: 'k2' } } },
      });
      await ctx.settled();
      await afterPlain(ctx);
    });

    it('换键的是宿主落了盘的写入', async () => {
      const ctx = await start();
      expect(await ctx.w.host().applyPluginConfig('a', { apiKey: { $secret: 'k2' } })).toMatchObject({
        status: 'applied',
      });
      await ctx.settled();
      await afterPlain(ctx);
    });
  });

  /** a、b 共用 k；手改把 a 的引用换成明文 */
  const sharedByTwo = () =>
    twoKeys(
      { plugins: { a: { apiKey: { $secret: 'k' } }, b: { apiKey: { $secret: 'k' } } } },
      { k: 'old-PLACEHOLDER' },
    );
  const plainInA = (logLevel: string): ConfigDocument => ({
    logLevel,
    plugins: { a: { apiKey: 'new-PLACEHOLDER' }, b: { apiKey: { $secret: 'k' } } },
  });

  it('密钥文件拒写之后按文件核对：配置文件上留着的明文仍写进它改成明文之前引用的键，共用这个键的实例一并换上', async () => {
    const { w, a, b, settled } = await sharedByTwo();
    // 两个文件先后被改，主配置的变更先读进来：同步把明文写进 k，写密钥文件时被拒
    w.failSecretsSave.times = 1;
    w.emit.config?.(plainInA('error'));
    await settled();
    w.emit.secrets?.({ k: 'old-PLACEHOLDER', other: 'o-PLACEHOLDER' });
    await settled();
    expect([a.seen.at(-1), b.seen.at(-1)]).toEqual([{ apiKey: 'new-PLACEHOLDER' }, { apiKey: 'new-PLACEHOLDER' }]);
    expect(w.store.get('plugins')).toEqual({ a: { apiKey: { $secret: 'k' } }, b: { apiKey: { $secret: 'k' } } });
    expect(w.savedSecrets.at(-1)).toEqual({ k: 'new-PLACEHOLDER', other: 'o-PLACEHOLDER' });
  });

  it('同步落盘时密钥文件写失败、配置文件上留着明文：主配置再被改时，那处明文仍写进它改成明文之前引用的键', async () => {
    const { w, a, b, settled } = await sharedByTwo();
    w.failSecretsSave.times = 1;
    w.failSecretsSave.refused = false;
    w.emit.config?.(plainInA('error'));
    await settled();
    w.emit.config?.(plainInA('warn'));
    await settled();
    expect([a.seen.at(-1), b.seen.at(-1)]).toEqual([{ apiKey: 'new-PLACEHOLDER' }, { apiKey: 'new-PLACEHOLDER' }]);
    expect(w.store.get('plugins')).toEqual({ a: { apiKey: { $secret: 'k' } }, b: { apiKey: { $secret: 'k' } } });
    expect(w.savedSecrets.at(-1)).toEqual({ k: 'new-PLACEHOLDER' });
  });
});

describe('只换了密钥文件的那一轮热重载', () => {
  it('同步在这一轮里改了文档（补上默认值）：通知 host-config 的 watch', async () => {
    const w = world({ plugins: { p: { apiKey: { $secret: 'k' }, model: 'm1' } } }, { k: 'v1-PLACEHOLDER' });
    const p = probe('p');
    const discovery = createPluginDiscovery(
      w.app,
      {
        discover: async () => [{ name: 'p', source: 'p' }],
        load: async () => p.definition,
      },
      w.store,
      NO_CONFIG_SYNC,
    );
    await discovery.loadAll();
    installConfigHotReload(w.app, w.store, discovery);
    // 插件经 host-config 只写文档、不经同步：段里少了 model
    w.host().setPluginConfig('p', { apiKey: { $secret: 'k' } });
    await macrotask();
    let calls = 0;
    w.host().watch(() => void calls++);
    w.emit.secrets?.({ k: 'v2-PLACEHOLDER' });
    await new Promise(resolve => setTimeout(resolve, 10));
    await pluginsSettled(w.app);
    expect(w.store.getPluginConfig('p')).toMatchObject({ apiKey: { $secret: 'k' }, model: 'm1' });
    expect(calls).toBe(1);
  });
});

describe('新键名与没有密钥存储的宿主', () => {
  it('密钥存储里已有同名、没人引用的键：新键名避开它（加 -2），已有的值不动', async () => {
    const { app, store } = hostedApp(
      { plugins: { p: { model: 'm1' } } },
      { secrets: { values: { 'p.apiKey': 'old-PLACEHOLDER' } } },
    );
    apps.push(app);
    await registerFromDoc(app, store, probe('p').definition);
    const host = app.bind({ hostConfig }).hostConfig.use;
    await host.applyPluginConfig('p', { model: 'm1', apiKey: 'new-PLACEHOLDER' });
    expect(store.getPluginConfig('p').apiKey).toEqual({ $secret: 'p.apiKey-2' });
    expect(host.unreferencedSecrets()).toEqual(['p.apiKey']);
    expect(store.resolvePluginConfig('p', SCHEMA, { apiKey: { $secret: 'p.apiKey' } }).config.apiKey).toBe(
      'old-PLACEHOLDER',
    );
  });

  it.each([
    'setPluginConfig',
    'applyPluginConfig',
  ] as const)('宿主没有密钥存储：%s 照收密钥字段上的明文（密钥本来就以明文留在文档里）', async method => {
    const { app, store } = hostedApp({ plugins: { p: { model: 'm1' } } });
    apps.push(app);
    await registerFromDoc(app, store, probe('p').definition);
    await app.bind({ hostConfig }).hostConfig.use[method]('p', { model: 'm1', apiKey: 'plain-PLACEHOLDER' });
    expect(store.getPluginConfig('p')).toEqual({ model: 'm1', apiKey: 'plain-PLACEHOLDER' });
  });
});

describe('配置不落盘的宿主', () => {
  it('密钥存储落盘：removeSecret 之后 save()，键从密钥存储里删掉，写出的密钥文件里没有它', async () => {
    const saved: Record<string, unknown>[] = [];
    const { app } = hostedApp(
      { plugins: {} },
      {
        secrets: { values: { orphan: 'x-PLACEHOLDER' }, provider: { save: values => void saved.push({ ...values }) } },
      },
    );
    apps.push(app);
    const host = app.bind({ hostConfig }).hostConfig.use;
    host.removeSecret('orphan');
    await host.save();
    expect(host.unreferencedSecrets()).toEqual([]);
    expect(saved).toEqual([{}]);
  });

  it('密钥存储也只在内存里：removeSecret 之后 save()，键同样删掉', async () => {
    const { app } = hostedApp({ plugins: {} }, { secrets: { values: { orphan: 'x-PLACEHOLDER' } } });
    apps.push(app);
    const host = app.bind({ hostConfig }).hostConfig.use;
    host.removeSecret('orphan');
    await host.save();
    expect(host.unreferencedSecrets()).toEqual([]);
  });

  it('密钥存储也只在内存里：提交的密钥明文、同步移进密钥存储的明文都不记「密钥存储」（没有写盘）', async () => {
    const { logger, lines } = recorder();
    const { app, store } = hostedApp(
      { plugins: { p: { model: 'm1' }, q: { apiKey: 'x-PLACEHOLDER' } } },
      { logger, secrets: { values: {} } },
    );
    apps.push(app);
    await registerFromDoc(app, store, probe('p').definition);
    const host = app.bind({ hostConfig }).hostConfig.use;
    expect((await host.applyPluginConfig('p', { model: 'm1', apiKey: 'x-PLACEHOLDER' })).status).toBe('applied');
    const q = probe('q').definition;
    const loader: PluginLoader = { discover: async () => [{ name: 'q', source: 'q' }], load: async () => q };
    await createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store)).loadAll();
    await macrotask();
    expect(store.getPluginConfig('q').apiKey).toEqual({ $secret: 'q.apiKey' });
    expect(lines.filter(line => line.includes('密钥存储'))).toEqual([]);
  });

  it('密钥存储落盘：提交的密钥明文写成之后照记「写进 密钥存储」', async () => {
    const { logger, lines } = recorder();
    const { app, store } = hostedApp(
      { plugins: { p: { model: 'm1' } } },
      { logger, secrets: { values: {}, provider: { save: () => {} } } },
    );
    apps.push(app);
    await registerFromDoc(app, store, probe('p').definition);
    const host = app.bind({ hostConfig }).hostConfig.use;
    await host.applyPluginConfig('p', { model: 'm1', apiKey: 'x-PLACEHOLDER' });
    expect(lines).toContain('info 已把 p 的 apiKey 写进 密钥存储（键 p.apiKey）');
    expect(lines).not.toContain('info 配置已保存');
  });
});

describe('密钥存储的称呼', () => {
  // 报错、日志与配置说明里说到密钥存储时用宿主交来的称呼（Node 宿主是文件名），没给时是「密钥存储」
  it('宿主给了称呼：拒收悬空引用的报错、写进与移进的日志都用它', async () => {
    const { logger, lines } = recorder();
    const { app, store } = hostedApp(
      { plugins: { p: { model: 'm1' }, q: { apiKey: 'x-PLACEHOLDER' } } },
      { logger, secrets: { values: {}, provider: { save: () => {} }, label: 'vault.yaml' } },
    );
    apps.push(app);
    expect(store.secretsLabel).toBe('vault.yaml');
    await registerFromDoc(app, store, probe('p').definition);
    const host = app.bind({ hostConfig }).hostConfig.use;
    await expect(host.applyPluginConfig('p', { apiKey: { $secret: 'gone' } })).rejects.toThrow(
      'p 引用的密钥不在 vault.yaml 里，或在里面但值是空的：apiKey（键 gone）；重新填写值，或先在 vault.yaml 里补上这些键',
    );
    await host.applyPluginConfig('p', { model: 'm1', apiKey: 'x-PLACEHOLDER' });
    expect(lines).toContain('info 已把 p 的 apiKey 写进 vault.yaml（键 p.apiKey）');
    const q = probe('q').definition;
    const loader: PluginLoader = { discover: async () => [{ name: 'q', source: 'q' }], load: async () => q };
    await createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store)).loadAll();
    await macrotask();
    expect(lines).toContain('info 配置同步：已把 q 的 apiKey 移进 vault.yaml（键 q.apiKey）');
  });

  it('登记时引用悬空：点名的那条 error 用宿主给的称呼', async () => {
    const { logger, lines } = recorder();
    const { app, store } = hostedApp(
      { plugins: { p: { apiKey: { $secret: 'gone' } } } },
      { logger, secrets: { values: {}, provider: { save: () => {} }, label: 'vault.yaml' } },
    );
    apps.push(app);
    const p = probe('p').definition;
    const loader: PluginLoader = { discover: async () => [{ name: 'p', source: 'p' }], load: async () => p };
    await createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store)).loadAll();
    expect(lines.filter(line => line.startsWith('error') && line.includes('vault.yaml'))).toEqual([
      'error p 引用的密钥不在 vault.yaml 里，或在里面但值是空的：apiKey（键 gone）；用 parseConfig 读配置的插件会激活失败，重新填写或在 vault.yaml 里补上这些键',
    ]);
  });

  it('提交时原样带回的悬空引用、热重载读到的悬空引用：记的 error 同样用宿主给的称呼', async () => {
    const { logger, lines } = recorder();
    let emit: ((next: ConfigDocument) => void) | undefined;
    const { app, store } = hostedApp(
      { plugins: { p: { model: 'm1', apiKey: { $secret: 'gone' } } } },
      {
        logger,
        provider: {
          save: () => {},
          watch: cb => {
            emit = cb;
            return () => {};
          },
        },
        secrets: { values: {}, provider: { save: () => {} }, label: 'vault.yaml' },
      },
    );
    apps.push(app);
    const p = probe('p').definition;
    const loader: PluginLoader = { discover: async () => [{ name: 'p', source: 'p' }], load: async () => p };
    const discovery = createPluginDiscovery(app, loader, store, withPluginConfigSync(app, store));
    await discovery.loadAll();
    installConfigHotReload(app, store, discovery);
    const dangling = () => lines.splice(0).filter(line => line.startsWith('error p 引用的密钥'));
    const DANGLING =
      'error p 引用的密钥不在 vault.yaml 里，或在里面但值是空的：apiKey（键 gone）；用 parseConfig 读配置的插件会激活失败，重新填写或在 vault.yaml 里补上这些键';
    dangling();
    await app.bind({ hostConfig }).hostConfig.use.applyPluginConfig('p', { model: 'm2', apiKey: { $secret: 'gone' } });
    expect(dangling(), '提交时原样带回').toEqual([DANGLING]);
    emit?.({ logLevel: 'error', plugins: { p: { model: 'm3', apiKey: { $secret: 'gone' } } } });
    await macrotask();
    expect(dangling(), '热重载').toEqual([DANGLING]);
  });

  it('称呼是文字对象：报错按读者的语言渲染它，日志取它的原文', async () => {
    const named = defineTexts({
      ns: 'zz-secret-store',
      language: 'zh-CN',
      source: { vault: '保险箱' },
      locales: { en: { vault: 'the vault' } },
    });
    const { logger, lines } = recorder();
    const { app, store } = hostedApp(
      { plugins: { p: { model: 'm1' } } },
      { logger, secrets: { values: {}, provider: { save: () => {} }, label: named('vault') } },
    );
    apps.push(app);
    await registerFromDoc(app, store, probe('p').definition);
    const host = app.bind({ hostConfig }).hostConfig.use;
    const refused = await host.applyPluginConfig('p', { apiKey: { $secret: 'gone' } }).catch((err: unknown) => err);
    expect(resolveText(textOf(refused) as TextRef, ['en'])).toBe(
      'p references secrets that are missing from the vault or empty there: apiKey (key gone); enter the values again, or add these keys to the vault first',
    );
    await host.applyPluginConfig('p', { model: 'm1', apiKey: 'x-PLACEHOLDER' });
    expect(lines).toContain('info 已把 p 的 apiKey 写进 保险箱（键 p.apiKey）');
  });

  it('删密钥被拒的报错、没人引用的键没删成的那条 warn 同样用宿主给的称呼', async () => {
    const { logger, lines } = recorder();
    let writes = 0;
    const { app } = hostedApp(
      { plugins: { p: { apiKey: { $secret: 'used' } }, gone: { apiKey: { $secret: 'k' } } } },
      {
        logger,
        provider: { save: () => {} },
        secrets: {
          values: { used: 'x-PLACEHOLDER', k: 'x-PLACEHOLDER' },
          provider: {
            save: () => {
              if (writes++ > 0) throw new Error('写盘失败');
            },
          },
          label: 'vault.yaml',
        },
      },
    );
    apps.push(app);
    const host = app.bind({ hostConfig }).hostConfig.use;
    expect(() => host.removeSecret('used')).toThrow('密钥 used 不在 vault.yaml 里，或还被配置引用着，不能删');
    host.removePluginConfig('gone');
    writes = 1;
    await host.save();
    expect(lines).toContain('warn vault.yaml 里没人引用的键没删成，留到下次保存再删：k Error: 写盘失败');
  });

  it('密钥存储交来的内容收不下：报错点名它，键名不会被当成主配置里的路径', () => {
    const made = (values: Record<string, unknown>, label?: string) => () =>
      createConfigStore({ plugins: {} }, undefined, { values, label });
    expect(made({ 'p.apiKey': Number.POSITIVE_INFINITY }, 'vault.yaml')).toThrow(
      'vault.yaml 里的内容收不下：The config value at "p.apiKey" is not plain data: Infinity',
    );
    expect(made([] as never, 'vault.yaml')).toThrow('vault.yaml 里的内容收不下：A config must be a plain object');
    expect(made({ 'p.apiKey': Number.POSITIVE_INFINITY })).toThrow('密钥存储 里的内容收不下：');
  });

  it('运行中密钥存储换成收不下的内容：抛给密钥存储的监听方的报错同样点名它', () => {
    let push: ((next: Record<string, unknown>) => void) | undefined;
    const store = createConfigStore({ plugins: {} }, undefined, {
      values: {},
      provider: {
        watch: onChange => {
          push = onChange;
          return () => {};
        },
      },
      label: 'vault.yaml',
    });
    store.watch(() => {});
    expect(() => push?.({ 'p.apiKey': Number.POSITIVE_INFINITY })).toThrow(
      'vault.yaml 里的内容收不下：The config value at "p.apiKey" is not plain data: Infinity',
    );
  });

  it('没给称呼：是「密钥存储」', () => {
    const { app, store } = hostedApp({ plugins: {} }, { secrets: { values: {} } });
    apps.push(app);
    expect(resolveSource(store.secretsLabel as TextRef)).toBe('密钥存储');
    expect(resolveText(store.secretsLabel as TextRef, ['en'])).toBe('the secret store');
  });
});

describe('文档写成之后删没人引用的键，那一次写密钥文件失败', () => {
  const failing = (calls: { n: number }) => ({
    save: () => {
      if (calls.n++ > 0) throw new Error('写盘失败');
    },
  });

  it('save() 照常兑现、记「配置已保存」，另记一条 warn 点名没删成的键；键留在密钥存储里，下次保存删掉', async () => {
    const { logger, lines } = recorder();
    const calls = { n: 1 };
    const { app } = hostedApp(
      { plugins: { gone: { apiKey: { $secret: 'k' } } } },
      { logger, provider: { save: () => {} }, secrets: { values: { k: 'x-PLACEHOLDER' }, provider: failing(calls) } },
    );
    apps.push(app);
    const host = app.bind({ hostConfig }).hostConfig.use;
    host.removePluginConfig('gone');
    await expect(host.save()).resolves.toBeUndefined();
    expect(host.unreferencedSecrets()).toEqual(['k']);
    expect(lines).toEqual([
      'info 配置已保存',
      'warn 密钥存储 里没人引用的键没删成，留到下次保存再删：k Error: 写盘失败',
    ]);
    calls.n = 0;
    lines.length = 0;
    await host.save();
    expect(host.unreferencedSecrets()).toEqual([]);
    expect(lines).toEqual(['info 配置已保存']);
  });

  it('配置同步的落盘遇到同一种失败：同样记那一条 warn', async () => {
    const { logger, lines } = recorder();
    const calls = { n: 1 };
    const { app, store } = hostedApp(
      { plugins: { gone: { apiKey: { $secret: 'k' } } } },
      { logger, provider: { save: () => {} }, secrets: { values: { k: 'x-PLACEHOLDER' }, provider: failing(calls) } },
    );
    apps.push(app);
    app.bind({ hostConfig }).hostConfig.use.removePluginConfig('gone');
    alignConfigFile(app, store);
    await macrotask();
    expect(lines).toEqual(['warn 密钥存储 里没人引用的键没删成，留到下次保存再删：k Error: 写盘失败']);
  });
});
