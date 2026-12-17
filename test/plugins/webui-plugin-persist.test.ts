import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ConfigProvider, createConfigStore } from '../../packages/core/src/config-store.js';
import { installConfigHotReload } from '../../packages/core/src/config-sync.js';
import {
  App,
  type ConfigDocument,
  ConfigSaveRefusedError,
  config,
  definePlugin,
  defineService,
  hostConfig,
  hostRestart,
  lifecycle,
  optional,
  type PluginDefinition,
  pluginsService,
  services,
} from '../../packages/core/src/index.js';
import { createPluginDiscovery } from '../../packages/core/src/plugin-discovery.js';
import { registerPluginRoutes } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import { hostedApp, NO_CONFIG_SYNC, panelBoot, registerFromDoc } from '../fixtures/app.js';
import { ref } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 启停由路由在受理时登记并保存，改配置与新建实例由宿主的 applyPluginConfig 写文档并落盘。
// 这里用真实 App 与真实路由：按落盘的文档重建 App，状态要与重启前一致。
// 路由挂在一个插件的激活上（与 webui-server 同样经 uses 取服务）；它经自己的路由停用不了自己，见 webui-plugin-area。
// 登记一律按文档取配置与禁用标记（与发现驱动的登记同一口径），core 不读文档。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const SAVE_REJECTED = '配置文件有尚未生效的外部修改，为免覆盖已拒绝本次保存';
const SAVE_FAILED = 'EACCES: permission denied';

const target = definePlugin({
  name: 'target',
  configSchema: { v: { type: 'number', label: 'V', default: 0 } },
  apply() {},
});

/**
 * 落盘像写文件一样隔一个宏任务才落定：插件按新配置重建得比落盘快的，回执时已经落定。
 * `provideDoc: false`：宿主持有文档、照它登记，但不把它作为 host-config 交给插件。
 * `rejectSave`：落盘一律被拒（同 runtime 在配置文件有尚未生效的外部修改时拒写）。
 * `failSave`：落盘一律写入失败（权限、磁盘写满等，文件不变）。两个故障开关经返回的 `faults` 可中途改。
 * `faults.duringSave` 设了时，落盘先等它做完：路由落盘之后、调下一个管理动作之前，别处做了的事。
 * 返回的 `external(next)` 模拟配置文件被外部改成 `next`（provider 的 watch 回调），装了热重载才有反应。
 */
function world(config: Partial<ConfigDocument>, { provideDoc = true, rejectSave = false, failSave = false } = {}) {
  const saved: ConfigDocument[] = [];
  const faults: { rejectSave: boolean; failSave: boolean; duringSave?: () => Promise<void> } = { rejectSave, failSave };
  let onExternal: ((next: ConfigDocument) => void) | undefined;
  const provider: ConfigProvider = {
    save: async snapshot => {
      const copy = structuredClone(snapshot);
      await macrotask();
      if (faults.rejectSave) throw new ConfigSaveRefusedError(SAVE_REJECTED);
      if (faults.failSave) throw new Error(SAVE_FAILED);
      saved.push(copy);
      await faults.duringSave?.();
    },
    watch: cb => {
      onExternal = cb;
      return () => {
        onExternal = undefined;
      };
    },
  };
  const { app, store } = provideDoc
    ? hostedApp(config, { provider })
    : {
        app: new App({ logger: silentLogger() }),
        store: createConfigStore({ logLevel: 'error', plugins: {}, ...config }, provider),
      };
  apps.push(app);
  const { expressApp, invoke } = captureRoutes();
  const panel = definePlugin({
    name: 'console',
    uses: {
      restart: optional(hostRestart),
      plugins: optional(pluginsService),
      hostConfig: optional(hostConfig),
      services,
    },
    apply(caps) {
      registerPluginRoutes(expressApp, {
        ...caps,
        services: caps.services.use,
        source: ref(),
        tools: ref(),
        commands: ref(),
        self: 'console',
        versions: () => () => undefined,
        logger: silentLogger(),
      });
    },
  });
  const call = (key: string, params: Record<string, string>, body: unknown = {}) =>
    invoke(key, { params, body, headers: {} });
  return {
    app,
    store,
    saved,
    faults,
    external: (next: ConfigDocument) => onExternal?.(next),
    boot: panelBoot(app, store, panel),
    enable: (name: string) => call('POST /api/plugins/:name/enable', { name }),
    disable: (name: string) => call('POST /api/plugins/:name/disable', { name }),
    reload: (name: string) => call('POST /api/plugins/:name/reload', { name }),
    put: (name: string, config: unknown) => call('PUT /api/plugins/:name/config', { name }, { config }),
    createInstance: (name: string, suffix: string, config: unknown) =>
      call('POST /api/plugins/:name/instances', { name }, { suffix, config }),
    deleteInstance: (instanceId: string) => call('DELETE /api/plugins/:instanceId/instance', { instanceId }),
    putGlobal: (updates: unknown) => call('PUT /api/config', {}, updates),
  };
}

const multi = definePlugin({
  name: 'multi',
  reusable: true,
  configSchema: { v: { type: 'number', label: 'V', default: 0 } },
  apply() {},
});

/** 清理一直不返回、直到放行的插件；reusable 时可以另建实例 */
function stuckOnDispose(reusable = false) {
  const cleanup = deferred();
  const definition = definePlugin({
    name: 'stuck',
    reusable,
    uses: { lifecycle },
    apply({ lifecycle }) {
      lifecycle.use.onDispose(() => cleanup.promise);
    },
  });
  return { definition, release: () => cleanup.resolve() };
}

/** 按最后一次落盘的文档重建 App，登记同一份定义，返回它重启后的条目 */
async function restartFrom(saved: ConfigDocument[], definition: PluginDefinition) {
  const snapshot = saved.at(-1);
  if (!snapshot) throw new Error('从未落盘');
  const { app, store } = hostedApp(structuredClone(snapshot));
  apps.push(app);
  await registerFromDoc(app, store, definition);
  return app.plugins.getPlugin(definition.name);
}

describe('管理动作落盘后，重启前后状态一致', () => {
  it('缺少插件管理服务时列表为空，管理请求回 500', async () => {
    const { expressApp, invoke } = captureRoutes();
    registerPluginRoutes(expressApp, { plugins: ref() } as never);
    expect((await invoke('GET /api/plugins')).body).toMatchObject({ plugins: [] });
    for (const action of ['enable', 'disable', 'reload']) {
      const reply = await invoke(`POST /api/plugins/:name/${action}`, { params: { name: 'multi' } });
      expect(reply).toEqual({ status: 500, body: { error: '插件管理服务不可用' } });
    }
  });

  it('禁用、启用、改配置各落盘一次，按落盘文档重建的 App 恢复同一状态', async () => {
    const w = world({ logLevel: 'error', plugins: { target: { v: 1 } } });
    await w.boot(target);

    // 回执按受理那一刻的状态说：在跑的停用要先关，停着的启用要先初始化，清理与初始化只绕微任务也一样
    expect(await w.disable('target')).toEqual({ status: 200, body: { ok: true, message: '插件 target 正在停用' } });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('target')?.state).toBe('disabled');
    expect(w.store.isPluginDisabled('target')).toBe(true);
    expect(w.saved).toHaveLength(1);
    expect((await restartFrom(w.saved, target))?.state).toBe('disabled');

    expect(await w.enable('target')).toEqual({ status: 200, body: { ok: true, message: '插件 target 正在启用' } });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('target')?.state).toBe('active');
    expect(w.store.isPluginDisabled('target')).toBe(false);
    expect(w.saved).toHaveLength(2);
    expect((await restartFrom(w.saved, target))?.state).toBe('active');

    expect((await w.put('target', { v: 5 })).status).toBe(200);
    expect(w.app.plugins.getPlugin('target')?.config).toEqual({ v: 5 });
    expect(w.store.getPluginConfig('target')).toEqual({ v: 5 });
    expect(w.saved).toHaveLength(3);
    expect((await restartFrom(w.saved, target))?.config).toEqual({ v: 5 });
  });

  it('PUT 到已禁用的插件：换上新配置、保持禁用，写入文档并落盘，启用时按新配置激活', async () => {
    const w = world({ logLevel: 'error', plugins: { target: { v: 1 } } });
    const applied: unknown[] = [];
    await w.boot(
      definePlugin({
        name: 'target',
        configSchema: { v: { type: 'number', label: 'V', default: 0 } },
        uses: { config },
        apply({ config }) {
          applied.push(config.use.v);
        },
      }),
    );
    expect((await w.disable('target')).status).toBe(200);

    const reply = await w.put('target', { v: 9 });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      ok: true,
      message: '插件 target 配置已更新；插件已禁用，启用时按新配置激活',
      ignored: [],
      removed: [],
    });
    expect(w.app.plugins.getPlugin('target')?.state).toBe('disabled');
    expect(w.store.getPluginConfig('target')).toEqual({ v: 9 });
    expect(w.saved).toHaveLength(2);
    expect((await restartFrom(w.saved, target))?.config).toEqual({ v: 9 });

    expect((await w.enable('target')).status).toBe(200);
    expect(applied, '启用后按新配置激活').toEqual([1, 9]);
  });

  /** 配置里没有 apiKey 就激活失败的插件（同 llm-openai 连官方 API 却清空了 apiKey） */
  const keyed = definePlugin({
    name: 'keyed',
    configSchema: { apiKey: { type: 'string', label: 'API Key' } },
    uses: { config },
    apply({ config }) {
      if (!config.use.apiKey) throw new Error('需要配置 apiKey');
    },
  });

  it('启用后激活失败、以 error 收场：回执不等初始化，写进了配置文件就回 200「正在启用」；文档记为启用并落盘', async () => {
    const w = world({ logLevel: 'error', plugins: { keyed: {} }, disabledPlugins: ['keyed'] });
    await w.boot(keyed);
    expect(w.app.plugins.getPlugin('keyed')?.state).toBe('disabled');

    const reply = await w.enable('keyed');
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('keyed')?.state).toBe('error');
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: true, message: '插件 keyed 正在启用' });
    expect(w.store.isPluginDisabled('keyed')).toBe(false);
    expect(w.saved).toHaveLength(1);
  });

  it('改配置后重新激活失败、以 error 收场：配置写进了文件就回 200，message 按实际状态说明；新配置写入文档并落盘', async () => {
    const w = world({ logLevel: 'error', plugins: { keyed: { apiKey: 'sk-PLACEHOLDER' } } });
    await w.boot(keyed);
    expect(w.app.plugins.getPlugin('keyed')?.state).toBe('active');

    const reply = await w.put('keyed', { apiKey: '' });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('keyed')?.state).toBe('error');
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      ok: true,
      message: '插件 keyed 按新配置重新激活失败，已转为 error 态（需要配置 apiKey）；配置已写入配置文件',
      ignored: [],
      removed: [],
    });
    expect(w.store.getPluginConfig('keyed')).toEqual({ apiKey: '' });
    expect(w.saved).toHaveLength(1);
  });

  /** 配置 bad 为真就激活失败的多实例插件 */
  const fragile = definePlugin({
    name: 'fragile',
    reusable: true,
    configSchema: { bad: { type: 'boolean', label: 'Bad', default: false } },
    uses: { config, lifecycle },
    apply({ config, lifecycle }) {
      if (config.use.bad) {
        lifecycle.use.onDispose(macrotask);
        throw new Error('坏配置');
      }
    },
  });

  it('建实例后激活失败、以 error 收场：写进了配置文件就回 200，message 按实际状态说明；实例与配置写入文档并落盘', async () => {
    const w = world({ logLevel: 'error', plugins: {} });
    await w.boot(fragile);

    const reply = await w.createInstance('fragile', 'x', { bad: true });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('fragile:x')?.state).toBe('error');
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      ok: true,
      instanceId: 'fragile:x',
      message: '已创建实例 fragile:x，但激活失败，已转为 error 态（坏配置）；配置已写入配置文件',
      ignored: [],
    });
    expect(w.store.getPluginConfig('fragile:x')).toEqual({ bad: true });
    expect(w.saved).toHaveLength(1);
  });

  it('落盘被拒：回 409 + applied；建实例的回执先说明激活失败，启用的不等初始化、只说未写入文件', async () => {
    const w = world({ logLevel: 'error', plugins: { keyed: {} }, disabledPlugins: ['keyed'] }, { rejectSave: true });
    await w.boot(keyed, fragile);

    const enabled = await w.enable('keyed');
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('keyed')?.state).toBe('error');
    expect(enabled.status).toBe(409);
    expect(enabled.body).toEqual({
      error: `已在运行态生效，但未写入配置文件（${SAVE_REJECTED}）；修好该文件后，重启时以文件内容为准`,
      applied: true,
    });

    const created = await w.createInstance('fragile', 'x', { bad: true });
    expect(w.app.plugins.getPlugin('fragile:x')?.state, '回滚清理尚未结束，回执优先说明激活失败').toBe('deactivating');
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('fragile:x')?.state).toBe('error');
    expect(created.status).toBe(409);
    expect(created.body).toEqual({
      error: `已创建实例 fragile:x，但激活失败，已转为 error 态（坏配置）；已在运行态生效，但未写入配置文件（${SAVE_REJECTED}）；修好该文件后会按文件内容重载`,
      applied: true,
    });
    expect(w.saved).toHaveLength(0);
  });

  it('重新激活失败且写入失败：回 500 + applied，回执先说明插件状态，再说明写入失败', async () => {
    const w = world({ logLevel: 'error', plugins: { keyed: { apiKey: 'sk-PLACEHOLDER' } } }, { failSave: true });
    await w.boot(keyed);
    const kept =
      '改动保留在文档里，下次保存成功时一并写入；在那之前该文件被外部修改的，以文件内容为准，这次改动不再写入（已经写进密钥存储的密钥值除外）';

    const put = await w.put('keyed', { apiKey: '' });
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('keyed')?.state).toBe('error');
    expect(put.status).toBe(500);
    expect(put.body).toEqual({
      error: `插件 keyed 按新配置重新激活失败，已转为 error 态（需要配置 apiKey）；已在运行态生效，但写入配置文件失败（${SAVE_FAILED}）；${kept}`,
      applied: true,
    });
    expect(w.saved).toHaveLength(0);
  });

  /** required 服务没有提供者，启用后停在 pending */
  const needy = definePlugin({ name: 'needy', uses: { s: defineService<object>('zz-absent') }, apply() {} });

  /**
   * 先让另一个插件停在 apply 里，再发请求：管理动作只等它自己这一件，回执不等那个插件。等了的话 5 秒后放行它，
   * 回执到时它就不在 activating。回执不等它时用不到这个时限，留得宽是为了机器忙时请求本身的耗时不会先到
   */
  async function replyWhileOtherInitializing(
    app: App,
    holder: string,
    request: () => Promise<{ status: number; body?: unknown }>,
  ) {
    const entered = deferred();
    const gate = deferred();
    const registering = app.plugins.register(
      definePlugin({
        name: holder,
        async apply() {
          entered.resolve();
          await gate.promise;
        },
      }),
      {},
    );
    await entered.promise;
    const timer = setTimeout(() => gate.resolve(), 5000);
    try {
      const reply = await request();
      expect(app.plugins.getPlugin(holder)?.state, '回执不等别的插件').toBe('activating');
      return reply;
    } finally {
      clearTimeout(timer);
      gate.resolve();
      await registering;
    }
  }

  it('改配置、建实例时另有插件在初始化：回执不等它，按这一条自己的初始化落定后的状态报出激活失败', async () => {
    const w = world({ logLevel: 'error', plugins: { keyed: { apiKey: 'sk-PLACEHOLDER' } } });
    await w.boot(keyed, fragile);

    expect(await replyWhileOtherInitializing(w.app, 'zz-hold-put', () => w.put('keyed', { apiKey: '' }))).toEqual({
      status: 200,
      body: {
        ok: true,
        message: '插件 keyed 按新配置重新激活失败，已转为 error 态（需要配置 apiKey）；配置已写入配置文件',
        ignored: [],
        removed: [],
      },
    });
    expect(
      await replyWhileOtherInitializing(w.app, 'zz-hold-create', () => w.createInstance('fragile', 'x', { bad: true })),
    ).toEqual({
      status: 200,
      body: {
        ok: true,
        instanceId: 'fragile:x',
        message: '已创建实例 fragile:x，但激活失败，已转为 error 态（坏配置）；配置已写入配置文件',
        ignored: [],
      },
    });
  });

  it('启用与新建实例缺 required 依赖时回 200，说明尚未激活和缺少的服务', async () => {
    const w = world({ logLevel: 'error', plugins: {}, disabledPlugins: ['needy'] });
    await w.boot({ ...needy, reusable: true });
    const missing = '尚未激活：缺少服务 zz-absent（没有已装的插件提供）';
    expect(await w.enable('needy')).toEqual({
      status: 200,
      body: { ok: true, message: `插件 needy 正在启用；${missing}` },
    });
    expect(await w.createInstance('needy', 'x', {})).toMatchObject({
      status: 200,
      body: { ok: true, message: `已创建实例 needy:x；${missing}` },
    });
  });

  it('另有别的插件也缺依赖：回执写的是被启用的这一个缺什么', async () => {
    const other = definePlugin({ name: 'needy-b', uses: { s: defineService<object>('zz-absent-b') }, apply() {} });
    const w = world({ logLevel: 'error', plugins: {}, disabledPlugins: ['needy-b'] });
    await w.boot(needy, other);
    expect(await w.enable('needy-b')).toEqual({
      status: 200,
      body: { ok: true, message: '插件 needy-b 正在启用；尚未激活：缺少服务 zz-absent-b（没有已装的插件提供）' },
    });
  });

  it('已在目标态的启停：回执说已启用、已禁用，照样记进文档并落盘', async () => {
    const w = world({ logLevel: 'error', plugins: { target: { v: 1 }, needy: {} }, disabledPlugins: ['needy'] });
    await w.boot(target, needy);
    expect(await w.enable('target')).toEqual({ status: 200, body: { ok: true, message: '插件 target 已启用' } });
    expect(await w.disable('needy')).toEqual({ status: 200, body: { ok: true, message: '插件 needy 已禁用' } });
    // 没起来的（缺 required 依赖、留在 pending）停用时没有激活要关，受理那一刻就停下了
    expect(await w.enable('needy')).toMatchObject({ status: 200 });
    expect(await w.disable('needy')).toEqual({ status: 200, body: { ok: true, message: '插件 needy 已禁用' } });
    expect(w.saved).toHaveLength(4);
    expect(w.store.isPluginDisabled('needy')).toBe(true);
  });

  it('动作之后没有进入预期状态、写入又失败：回执开头先说明状态，再说明写入失败', async () => {
    const w = world(
      { logLevel: 'error', plugins: { target: { v: 1 } }, disabledPlugins: ['target', 'needy', 'multi:x'] },
      { failSave: true },
    );
    await w.boot(target, needy, multi);
    const failed = (lead: string) => ({
      status: 500,
      body: {
        error: `${lead}；已在运行态生效，但写入配置文件失败（${SAVE_FAILED}）；改动保留在文档里，下次保存成功时一并写入；在那之前该文件被外部修改的，以文件内容为准，这次改动不再写入（已经写进密钥存储的密钥值除外）`,
        applied: true,
      },
    });

    expect(await w.put('target', { v: 5 })).toEqual(failed('插件已禁用，启用时按新配置激活'));
    expect(await w.enable('needy')).toEqual(failed('尚未激活：缺少服务 zz-absent（没有已装的插件提供）'));
    expect(await w.createInstance('multi', 'x', { v: 3 })).toEqual(
      failed('配置文件的 disabledPlugins 里有它，已按禁用态登记，启用后激活'),
    );
  });

  it('宿主没提供 host-config：启停与改配置路由 503，运行态与文档都不动', async () => {
    const w = world({ plugins: { target: { v: 1 } } }, { provideDoc: false });
    await w.boot(target);
    expect(w.app.plugins.getPlugin('target')?.state).toBe('active');

    expect((await w.disable('target')).status).toBe(503);
    expect(w.app.plugins.getPlugin('target')?.state, '缺文档时不得先动运行态').toBe('active');
    expect((await w.put('target', { v: 5 })).status).toBe(503);
    expect(w.app.plugins.getPlugin('target')?.config).toEqual({ v: 1 });
    expect(w.store.isPluginDisabled('target')).toBe(false);
    expect(w.saved).toHaveLength(0);
  });

  it('建实例沿用文档里残留的禁用标记并写入配置落盘，删实例移除文档键并落盘', async () => {
    // 文档里残留一条实例的禁用标记（手改配置文件留下的）
    const w = world({ logLevel: 'error', plugins: {}, disabledPlugins: ['multi:x'] });
    await w.boot(multi);

    const created = await w.createInstance('multi', 'x', { v: 3 });
    expect(created.status).toBe(200);
    expect(created.body, '回执说明它按禁用态登记，不只说「已创建」').toEqual({
      ok: true,
      instanceId: 'multi:x',
      message: '已创建实例 multi:x；配置文件的 disabledPlugins 里有它，已按禁用态登记，启用后激活',
      ignored: [],
    });
    expect(w.app.plugins.getPlugin('multi:x')?.state, '残留的禁用标记要随登记生效').toBe('disabled');
    expect(w.store.getPluginConfig('multi:x')).toEqual({ v: 3 });
    expect(w.saved).toHaveLength(1);
    expect(w.saved[0].plugins['multi:x']).toEqual({ v: 3 });

    expect((await w.deleteInstance('multi:x')).status).toBe(200);
    expect(w.app.plugins.getPlugin('multi:x')).toBeUndefined();
    expect(Object.hasOwn(w.store.getAll().plugins, 'multi:x')).toBe(false);
    expect(w.saved).toHaveLength(2);
    expect(Object.hasOwn(w.saved[1].plugins, 'multi:x')).toBe(false);
  });

  it.each(['停用', '卸载'])('重载清理期间被%s，回执与最终状态一致', async action => {
    const w = world({});
    const stuck = stuckOnDispose();
    const starts = vi.spyOn(stuck.definition, 'apply');
    await w.boot(stuck.definition);
    const pending = w.reload('stuck');
    try {
      expect(w.app.plugins.getPlugin('stuck')?.state).toBe('deactivating');
      if (action === '停用') expect((await w.disable('stuck')).status).toBe(200);
      else expect(w.app.plugins.unload('stuck')).not.toBe(false);
    } finally {
      stuck.release();
    }
    const reply = await pending;
    expect(starts).toHaveBeenCalledTimes(1);
    if (action === '停用') {
      expect(w.app.plugins.getPlugin('stuck')?.state).toBe('disabled');
      expect(reply).toEqual({ status: 409, body: { error: '插件 stuck 已停用，启用后才能重载' } });
    } else {
      expect(w.app.plugins.getPlugin('stuck')).toBeUndefined();
      expect(reply).toEqual({ status: 404, body: { error: '插件 stuck 不存在' } });
    }
  });

  it.each([true, false])('后缀实例有配置段时重载生效，宿主提供配置服务为 %s', async provideDoc => {
    const id = 'multi:x';
    const w = world({ plugins: { [id]: {} } }, { provideDoc });
    await w.boot();
    const apply = vi.fn();
    await registerFromDoc(w.app, w.store, { ...multi, apply }, id);
    expect((await w.reload(id)).status).toBe(200);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(w.saved).toHaveLength(0);
  });

  it.each([
    ['disable', '禁用'],
    ['enable', '启用'],
    ['reload', '重载'],
  ] as const)('后缀实例删除落盘期间拒绝 %s，不再激活或写停用标记', async (action, label) => {
    const id = 'multi:x';
    const w = world({ plugins: { [id]: { v: 1 } } });
    await w.boot(multi);
    const apply = vi.fn();
    await registerFromDoc(w.app, w.store, { ...multi, apply }, id);
    let pending: ReturnType<typeof w.enable> | undefined;
    w.faults.duringSave = async () => {
      expect(Object.hasOwn(w.store.get('plugins'), id)).toBe(false);
      pending = w[action](id);
    };
    expect((await w.deleteInstance(id)).status).toBe(200);
    expect(await pending).toEqual({
      status: 409,
      body: {
        error: `插件 multi:x 当前不接受${label}（停机中或正在卸载），配置未更改`,
      },
    });
    await pluginsSettled(w.app);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(w.app.plugins.getPlugin(id)).toBeUndefined();
    expect(w.store.getAll().plugins[id]).toBeUndefined();
    expect(w.store.isPluginDisabled(id)).toBe(false);
    expect(w.saved).toHaveLength(1);
  });

  it('停用过的实例删除后同名重建：删除时清掉禁用标记，重建以启用态登记', async () => {
    const w = world({ logLevel: 'error', plugins: {} });
    await w.boot(multi);
    expect((await w.createInstance('multi', 'x', { v: 3 })).status).toBe(200);
    expect((await w.disable('multi:x')).status).toBe(200);
    expect(w.store.isPluginDisabled('multi:x')).toBe(true);

    expect((await w.deleteInstance('multi:x')).status).toBe(200);
    expect(w.store.isPluginDisabled('multi:x'), '删除实例要一并清掉它的禁用标记').toBe(false);

    const recreated = await w.createInstance('multi', 'x', { v: 4 });
    expect(recreated.body).toMatchObject({ ok: true, instanceId: 'multi:x' });
    expect(w.app.plugins.getPlugin('multi:x')?.state).toBe('active');
  });

  it('停机进行中建实例：内核拒绝登记，回 409，配置不写入文档也不落盘', async () => {
    const w = world({ logLevel: 'error', plugins: {} });
    await w.boot(multi);
    const stopping = w.app.stop();
    try {
      const reply = await w.createInstance('multi', 'x', { v: 3 });
      expect(reply.status).toBe(409);
      expect(reply.body).toEqual({ error: '实例 multi:x 未登记（停机中或被拒，见日志），配置未写入' });
      expect(Object.hasOwn(w.store.getAll().plugins, 'multi:x'), '下次启动不得按文件登记这个实例').toBe(false);
      expect(w.saved).toHaveLength(0);
    } finally {
      await stopping;
    }
  });

  it('落盘被拒：启停、改配置、建实例都回 409 + applied，说明已在运行态生效、未写入文件', async () => {
    const w = world({ logLevel: 'error', plugins: { target: { v: 1 } } }, { rejectSave: true });
    await w.boot(target, multi);
    const expectApplied = (reply: { status: number; body?: unknown }, reconcile: string) => {
      expect(reply.status).toBe(409);
      expect(reply.body).toEqual({
        error: expect.stringContaining(`已在运行态生效，但未写入配置文件（${SAVE_REJECTED}）；`),
        applied: true,
      });
      expect((reply.body as { error: string }).error).toContain(reconcile);
    };

    expectApplied(await w.disable('target'), '重启时以文件内容为准');
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('target')?.state).toBe('disabled');
    expectApplied(await w.enable('target'), '重启时以文件内容为准');
    await pluginsSettled(w.app);
    expect(w.app.plugins.getPlugin('target')?.state).toBe('active');
    expectApplied(await w.put('target', { v: 5 }), '按文件内容重载');
    expect(w.app.plugins.getPlugin('target')?.config).toEqual({ v: 5 });
    expectApplied(await w.createInstance('multi', 'x', { v: 3 }), '按文件内容重载');
    expect(w.app.plugins.getPlugin('multi:x')).toBeDefined();
    expect(w.saved).toHaveLength(0);
  });

  it('落盘写入失败（非拒写）：回 500 + applied，改动留在文档里，下一次成功保存时一并写入', async () => {
    const w = world({ logLevel: 'error', plugins: { target: { v: 1 } } }, { failSave: true });
    await w.boot(target, multi);
    const expectKept = (reply: { status: number; body?: unknown }) => {
      expect(reply.status).toBe(500);
      expect(reply.body).toEqual({
        error: `已在运行态生效，但写入配置文件失败（${SAVE_FAILED}）；改动保留在文档里，下次保存成功时一并写入；在那之前该文件被外部修改的，以文件内容为准，这次改动不再写入（已经写进密钥存储的密钥值除外）`,
        applied: true,
      });
    };

    expectKept(await w.disable('target'));
    expect(w.store.isPluginDisabled('target')).toBe(true);
    expectKept(await w.enable('target'));
    expect(w.store.isPluginDisabled('target')).toBe(false);
    expectKept(await w.put('target', { v: 5 }));
    expect(w.app.plugins.getPlugin('target')?.config).toEqual({ v: 5 });
    expect(w.store.getPluginConfig('target'), '文档保留这次改动').toEqual({ v: 5 });
    expectKept(await w.createInstance('multi', 'x', { v: 3 }));
    expect(w.store.getPluginConfig('multi:x')).toEqual({ v: 3 });
    expect(w.saved).toHaveLength(0);
  });

  it('并发删除停用实例只落盘一次，拒写后保留配置段和停用标记', async () => {
    const id = 'multi:x';
    const w = world({ plugins: { [id]: { v: 3 } }, disabledPlugins: [id] }, { rejectSave: true });
    await w.boot(multi);
    await registerFromDoc(w.app, w.store, multi, id);
    const persist = vi.spyOn(w.store, 'persist');
    const [first, second] = await Promise.all([w.deleteInstance(id), w.deleteInstance(id)]);
    expect(first).toEqual({ status: 409, body: { error: `未删除实例 ${id}：未写入配置文件（${SAVE_REJECTED}）` } });
    expect(second).toEqual({
      status: 409,
      body: { error: `插件 ${id} 当前不接受配置更新（停机中或正在卸载），配置未更改` },
    });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(w.saved).toEqual([]);
    expect(w.store.getPluginConfig(id)).toEqual({ v: 3 });
    expect(w.store.isPluginDisabled(id)).toBe(true);
    expect(w.app.plugins.getPlugin(id)?.state).toBe('disabled');
  });

  it.each([{}, { v: 3 }])('删实例被拒回 409、写入失败回 500，都不卸载并还原配置段 %j 与禁用标记', async section => {
    const w = world({ logLevel: 'error', plugins: { 'multi:x': section }, disabledPlugins: ['multi:x'] });
    await w.boot(multi);
    await registerFromDoc(w.app, w.store, multi, 'multi:x');
    expect(w.app.plugins.getPlugin('multi:x')?.state).toBe('disabled');

    for (const [fault, status, reason] of [
      ['rejectSave', 409, SAVE_REJECTED],
      ['failSave', 500, SAVE_FAILED],
    ] as const) {
      w.faults.rejectSave = fault === 'rejectSave';
      w.faults.failSave = fault === 'failSave';
      const reply = await w.deleteInstance('multi:x');
      expect(reply.status).toBe(status);
      expect(reply.body).toEqual({ error: `未删除实例 multi:x：未写入配置文件（${reason}）` });
      expect(w.app.plugins.getPlugin('multi:x')?.state, '没写进文件就不卸载').toBe('disabled');
      expect(w.store.get('plugins')['multi:x']).toEqual(section);
      expect(w.store.isPluginDisabled('multi:x')).toBe(true);
    }

    // 后缀实例没有配置段时按等待卸载处理，直接拒绝删除
    expect(await w.app.plugins.register(multi, { v: 4 }, 'multi:y')).toBe(true);
    expect((await w.deleteInstance('multi:y')).status).toBe(409);
    expect(w.app.plugins.getPlugin('multi:y')).toBeDefined();
    expect(Object.hasOwn(w.store.getAll().plugins, 'multi:y')).toBe(false);
    expect(w.saved).toHaveLength(0);
  });

  it.each([
    ['启用', false],
    ['停用', true],
  ])('删%s的实例落盘期间，配置文档的别的持有者写进了它的段，随后写入失败：留着写进来的段，停用标记照删之前的放回', async (_, disabled) => {
    const w = world(
      { logLevel: 'error', plugins: { 'multi:x': { v: 3 } }, disabledPlugins: disabled ? ['multi:x'] : [] },
      { failSave: true },
    );
    await w.boot(multi);
    await registerFromDoc(w.app, w.store, multi, 'multi:x');
    const removing = w.deleteInstance('multi:x');
    w.app.bind({ hostConfig }).hostConfig.use.setPluginConfig('multi:x', { v: 5 });
    expect((await removing).status).toBe(500);
    expect(w.store.getPluginConfig('multi:x')).toEqual({ v: 5 });
    expect(w.store.isPluginDisabled('multi:x')).toBe(disabled);
    expect(w.app.plugins.getPlugin('multi:x')?.state, '没写进文件就不卸载').toBe(disabled ? 'disabled' : 'active');
  });

  it('删实例时实例已被别处卸掉（内核返回 false、条目已不在）：照常回已删除，不说停机中', async () => {
    const w = world({ logLevel: 'error', plugins: { 'multi:x': { v: 3 } } });
    await w.boot(multi);
    await registerFromDoc(w.app, w.store, multi, 'multi:x');
    w.faults.duringSave = async () => {
      await w.app.plugins.unload('multi:x');
    };
    expect(await w.deleteInstance('multi:x')).toEqual({
      status: 200,
      body: { ok: true, message: '已删除实例 multi:x' },
    });
    expect(w.app.plugins.getPlugin('multi:x')).toBeUndefined();
  });

  it('停机进行中删实例：内核拒绝卸载，配置段照样从文件删掉，回 200 并注明没卸载运行中的实例', async () => {
    const w = world({ logLevel: 'error', plugins: { 'multi:x': { v: 3 } } });
    await w.boot(multi);
    await registerFromDoc(w.app, w.store, multi, 'multi:x');
    const stopping = w.app.stop();
    try {
      expect(await w.deleteInstance('multi:x')).toEqual({
        status: 200,
        body: { ok: true, message: '已从配置文件删除实例 multi:x；停机中，未卸载运行中的实例' },
      });
      expect(w.saved).toHaveLength(1);
      expect(Object.hasOwn(w.saved[0].plugins, 'multi:x'), '配置段已从文件删掉').toBe(false);
    } finally {
      await stopping;
    }
  });

  it('删实例不等卸载做完：清理卡住时配置段照样删掉并落盘，回执说正在卸载，清理做完后离开注册表', async () => {
    const w = world({ logLevel: 'error', plugins: { 'stuck:x': {} } });
    const stuck = stuckOnDispose(true);
    await w.boot(stuck.definition);
    await registerFromDoc(w.app, w.store, stuck.definition, 'stuck:x');
    try {
      expect(await w.deleteInstance('stuck:x')).toEqual({
        status: 200,
        body: { ok: true, message: '已从配置文件删除实例 stuck:x，正在卸载' },
      });
      expect(w.app.plugins.getPlugin('stuck:x')?.state).toBe('deactivating');
      expect(w.saved).toHaveLength(1);
      expect(Object.hasOwn(w.saved[0].plugins, 'stuck:x'), '配置段已从文件删掉').toBe(false);
    } finally {
      stuck.release();
    }
    await vi.waitFor(() => expect(w.app.plugins.getPlugin('stuck:x')).toBeUndefined());
  });

  it('删实例回执之后实例还在关，外部改了配置文件：热重载不会把它按文件重新登记成文件里没有的在跑实例', async () => {
    const w = world({ logLevel: 'error', plugins: { 'stuck:x': {} } });
    const stuck = stuckOnDispose(true);
    await w.boot(stuck.definition);
    await registerFromDoc(w.app, w.store, stuck.definition, 'stuck:x');
    const discovery = createPluginDiscovery(
      w.app,
      { discover: async () => [], load: async () => null },
      w.store,
      NO_CONFIG_SYNC,
    );
    const reloaded = deferred();
    installConfigHotReload(w.app, w.store, {
      async registerConfiguredInstances() {
        await discovery.registerConfiguredInstances();
        reloaded.resolve();
      },
    });

    try {
      expect((await w.deleteInstance('stuck:x')).status).toBe(200);
      expect(w.app.plugins.getPlugin('stuck:x')?.state, '前提：回执之后还在关').toBe('deactivating');
      // 外部改了配置文件的别处：盘上是刚落盘的内容
      w.external({ ...structuredClone(w.saved.at(-1) as ConfigDocument), logLevel: 'warn' });
      await reloaded.promise;
    } finally {
      stuck.release();
    }
    await pluginsSettled(w.app);

    expect(w.store.get('logLevel'), '前提：热重载已按外部改动换了文档').toBe('warn');
    expect({
      registered: w.app.plugins.getPlugin('stuck:x') !== undefined,
      inDoc: Object.hasOwn(w.store.getAll().plugins, 'stuck:x'),
      inFile: Object.hasOwn(w.saved.at(-1)?.plugins ?? {}, 'stuck:x'),
    }).toEqual({ registered: false, inDoc: false, inFile: false });
  });

  it('写入失败后原样重试插件配置：不再重建插件，但补写进文件，重启后仍是新配置', async () => {
    const w = world({ logLevel: 'error', plugins: { target: { v: 1 } } }, { failSave: true });
    let applies = 0;
    const counted = definePlugin({
      name: 'target',
      configSchema: { v: { type: 'number', label: 'V', default: 0 } },
      apply() {
        applies++;
      },
    });
    await w.boot(counted);

    expect((await w.put('target', { v: 5 })).status).toBe(500);
    expect(applies).toBe(2);
    expect(w.saved).toHaveLength(0);

    // 磁盘恢复后用户原样再点一次保存：运行态与文档都已是 {v:5}，文件里还是 {v:1}
    w.faults.failSave = false;
    const retry = await w.put('target', { v: 5 });
    expect(retry.status).toBe(200);
    expect(retry.body, '回复说明这次写了盘，不让人以为什么都没保存').toEqual({
      ok: true,
      message: '插件 target 配置无改动，已写回配置文件',
      ignored: [],
      removed: [],
    });
    expect(applies, '配置没变，不该再重建').toBe(2);
    expect(w.saved, '这次必须补写进文件，否则重启就丢').toHaveLength(1);
    expect((await restartFrom(w.saved, target))?.config).toEqual({ v: 5 });
  });

  it('全局配置落盘被拒：返回 409 并撤回文档里的改动，免得下一次保存把它写进文件', async () => {
    const w = world({ logLevel: 'error', plugins: {} }, { rejectSave: true });
    await w.boot();
    const reply = await w.putGlobal({ logLevel: 'debug' });
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({ error: `未写入配置文件（${SAVE_REJECTED}），本次修改已撤回` });
    expect(w.store.get('logLevel'), '被拒的改动留在文档里').toBe('error');
    expect(w.saved).toHaveLength(0);
  });

  it('全局配置落盘写入失败：返回 500，同样撤回文档里的改动', async () => {
    const w = world({ logLevel: 'error', plugins: {} }, { failSave: true });
    await w.boot();
    const reply = await w.putGlobal({ logLevel: 'debug' });
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({ error: `未写入配置文件（${SAVE_FAILED}），本次修改已撤回` });
    expect(w.store.get('logLevel')).toBe('error');
    expect(w.saved).toHaveLength(0);
  });
});

describe('清理或初始化卡住的插件：启停当场记进配置，回执不等它', () => {
  it('停用：当场记为停用并落盘，回执「正在停用」；强制退出后按文件重启也是停用的，清理做完后转为 disabled', async () => {
    const w = world({ logLevel: 'error', plugins: { stuck: {} } });
    const stuck = stuckOnDispose();
    await w.boot(stuck.definition);
    try {
      expect(await w.disable('stuck')).toEqual({ status: 200, body: { ok: true, message: '插件 stuck 正在停用' } });
      expect(w.app.plugins.getPlugin('stuck')?.state).toBe('deactivating');
      expect(w.store.isPluginDisabled('stuck')).toBe(true);
      expect(w.saved).toHaveLength(1);
      expect((await restartFrom(w.saved, stuck.definition))?.state).toBe('disabled');
      // 还在关时再点一次停用：同样不等
      expect(await w.disable('stuck')).toEqual({ status: 200, body: { ok: true, message: '插件 stuck 正在停用' } });
    } finally {
      stuck.release();
    }
    await vi.waitFor(() => expect(w.app.plugins.getPlugin('stuck')?.state).toBe('disabled'));
  });

  it('启用：当场记为启用并落盘，回执「正在启用」，初始化还在做', async () => {
    const w = world({ logLevel: 'error', plugins: { slow: {} }, disabledPlugins: ['slow'] });
    const gate = deferred();
    const slow = definePlugin({
      name: 'slow',
      async apply() {
        await gate.promise;
      },
    });
    await w.boot(slow);
    try {
      expect(await w.enable('slow')).toEqual({ status: 200, body: { ok: true, message: '插件 slow 正在启用' } });
      expect(w.app.plugins.getPlugin('slow')?.state).toBe('activating');
      expect(w.store.isPluginDisabled('slow')).toBe(false);
      expect(w.saved).toHaveLength(1);
    } finally {
      gate.resolve();
    }
    await vi.waitFor(() => expect(w.app.plugins.getPlugin('slow')?.state).toBe('active'));
  });

  it('清理卡住的插件正在卸载，内核拒绝启停和重载，回 409，配置不写入文档也不落盘', async () => {
    const w = world({ logLevel: 'error', plugins: { stuck: {} } });
    const stuck = stuckOnDispose();
    await w.boot(stuck.definition);
    const unloading = w.app.plugins.unload('stuck');
    try {
      for (const reply of [await w.disable('stuck'), await w.enable('stuck'), await w.reload('stuck')]) {
        expect(reply.status).toBe(409);
        expect(JSON.stringify(reply.body)).toContain('配置未更改');
      }
      expect(w.store.isPluginDisabled('stuck')).toBe(false);
      expect(w.saved).toHaveLength(0);
    } finally {
      stuck.release();
      await unloading;
    }
  });
});
