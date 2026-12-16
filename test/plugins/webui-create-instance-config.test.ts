import type { Logger } from '@aalis/core';
import { afterEach, describe, expect, it } from 'vitest';
import { type App, config, definePlugin, hostConfig, pluginsService } from '../../packages/core/src/index.js';
import { registerPluginRoutes } from '../../packages/plugin-webui-server/src/routes/plugins.js';
import { hostedApp } from '../fixtures/app.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';

// POST /api/plugins/:name/instances 的 config 与 PUT 插件配置同一套：按默认值深合并（只提交半块的分组不能把
// 默认子键整块顶掉）、按 schema 裁剪并告警、校验 invalid 拒绝。新实例没有存量配置，invalid 一律拦下。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const grouped = definePlugin({
  name: 'grouped',
  reusable: true,
  configSchema: {
    timeoutMs: { type: 'number', label: '超时', default: 30 },
    retry: {
      label: '重试',
      fields: {
        delayMs: { type: 'number', label: '间隔', default: 100 },
        maxTries: { type: 'number', label: '次数', default: 3 },
      },
    },
  },
  uses: { config },
  apply() {},
});

/** `register`：登记在册的插件，缺省只登记主实例 grouped */
async function setup(register: (app: App) => false | Promise<unknown> = app => app.plugins.register(grouped)) {
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (msg: string) => {
      warnings.push(msg);
    },
    error() {},
    child: () => logger,
  };
  const saves: number[] = [];
  // 裁剪的告警由宿主记：宿主与路由用同一个日志器
  const { app, store } = hostedApp({}, { logger, provider: { save: () => void saves.push(1) } });
  apps.push(app);
  await register(app);
  const bound = app.bind({ plugins: pluginsService, hostConfig });
  const { expressApp, invoke } = captureRoutes();
  registerPluginRoutes(expressApp, {
    restart: { use: { restart() {} } },
    source: ref(),
    plugins: fixedRef(bound.plugins.use),
    hostConfig: fixedRef(bound.hostConfig.use),
    tools: ref(),
    commands: ref(),
    services: { names: () => [], preferred: () => undefined, inspect: () => [], get: () => undefined },
    self: 'zz-webui',
    versions: () => () => undefined,
    logger,
  });
  const create = (body: unknown) =>
    invoke('POST /api/plugins/:name/instances', { params: { name: 'grouped' }, body, headers: {} });
  return { app, store, create, warnings, saves };
}

describe('POST /api/plugins/:name/instances 的配置与改配置同一套', () => {
  it.each([
    { suffix: 'x' },
    { suffix: 'x', config: null },
  ])('创建实例时配置缺省或为 null，使用默认配置 %j', async body => {
    const w = await setup();
    expect((await w.create(body)).status).toBe(200);
    expect(w.store.getPluginConfig('grouped:x')).toEqual({ timeoutMs: 30, retry: { delayMs: 100, maxTries: 3 } });
  });

  it('只提交半块分组：其余默认子键补齐；值为 null 的顶层键按默认值处理', async () => {
    const w = await setup();
    const reply = await w.create({ suffix: 'x', config: { retry: { maxTries: 5 }, timeoutMs: null } });
    expect(reply.body).toEqual({ ok: true, instanceId: 'grouped:x', message: '已创建实例 grouped:x', ignored: [] });
    const expected = { timeoutMs: 30, retry: { maxTries: 5, delayMs: 100 } };
    expect(w.store.getPluginConfig('grouped:x'), '顶层浅合并会把 retry.delayMs 整块顶掉').toEqual(expected);
    expect(w.app.plugins.getPlugin('grouped:x')?.config).toEqual(expected);
    expect(w.saves).toHaveLength(1);
  });

  it('未声明的字段裁掉：回执在 ignored 与 message 里点名，日志告警', async () => {
    const w = await setup();
    const reply = await w.create({ suffix: 'x', config: { timeoutMs: 60, typo: 1, retry: { extra: true } } });
    expect(reply.body).toEqual({
      ok: true,
      instanceId: 'grouped:x',
      message: '已创建实例 grouped:x（已忽略未声明的配置字段：typo, retry.extra）',
      ignored: ['typo', 'retry.extra'],
    });
    expect(w.store.getPluginConfig('grouped:x')).toEqual({ timeoutMs: 60, retry: { delayMs: 100, maxTries: 3 } });
    const hit = w.warnings.find(m => m.includes('裁掉 schema 外字段'));
    expect(hit).toContain('grouped:x');
    expect(hit).toContain('typo');
  });

  it('类型不符的值拒绝创建：400 点名，不登记、不写文档、不落盘', async () => {
    const w = await setup();
    const reply = await w.create({ suffix: 'x', config: { timeoutMs: 'slow', retry: { maxTries: 'three' } } });
    expect(reply.status).toBe(400);
    expect((reply.body as { error: string }).error).toBe(
      '配置校验未通过：timeoutMs: 期望有限数值，得到 string；retry.maxTries: 期望有限数值，得到 string',
    );
    expect(w.app.plugins.getPlugin('grouped:x')).toBeUndefined();
    expect(Object.hasOwn(w.store.getAll().plugins, 'grouped:x')).toBe(false);
    expect(w.saves).toHaveLength(0);
  });

  it('同模块在册的定义不止一份：取主实例的，与宿主登记新实例所用的是同一份', async () => {
    // 先登记的后缀实例用的是旧定义（timeoutMs 默认 10、没有 retry 分组），主实例后登记、用新定义。
    // 按注册表顺序取第一份会拿到旧定义：合并出 timeoutMs 10、补不出 retry，宿主却按主实例的定义登记
    const older = definePlugin({
      name: 'grouped',
      reusable: true,
      configSchema: { timeoutMs: { type: 'number', label: '超时', default: 10 } },
      uses: { config },
      apply() {},
    });
    const w = await setup(async app => {
      await app.plugins.register(older, { timeoutMs: 10 }, 'grouped:early');
      await app.plugins.register(grouped);
    });
    const reply = await w.create({ suffix: 'x', config: {} });
    expect(reply.body).toEqual({ ok: true, instanceId: 'grouped:x', message: '已创建实例 grouped:x', ignored: [] });
    expect(w.store.getPluginConfig('grouped:x')).toEqual({ timeoutMs: 30, retry: { delayMs: 100, maxTries: 3 } });
  });

  it('新实例的 apply 不返回：照常写进配置文档、落盘并回 200，回执写尚未激活', async () => {
    const gate = deferred();
    const hanging = definePlugin({
      name: 'grouped',
      reusable: true,
      configSchema: grouped.configSchema,
      uses: { config },
      apply: ({ config: raw }) => (raw.use.timeoutMs === 60 ? gate.promise : undefined),
    });
    const w = await setup(app => app.plugins.register(hanging));
    try {
      const reply = await within(w.create({ suffix: 'x', config: { timeoutMs: 60 } }), 1000);
      expect(reply.body).toEqual({
        ok: true,
        instanceId: 'grouped:x',
        message: '已创建实例 grouped:x；尚未激活，结果以插件列表为准',
        ignored: [],
      });
      expect(w.store.getPluginConfig('grouped:x')).toMatchObject({ timeoutMs: 60 });
      expect(w.saves).toHaveLength(1);
      expect(w.app.plugins.getPlugin('grouped:x')?.state).toBe('activating');
    } finally {
      gate.resolve();
    }
  });

  it('主实例不在册、只有后缀实例在：取在册实例的定义照常创建', async () => {
    const w = await setup(app => app.plugins.register(grouped, {}, 'grouped:early'));
    expect(w.app.plugins.getPlugin('grouped')).toBeUndefined();
    const reply = await w.create({ suffix: 'x', config: {} });
    expect(reply.body).toEqual({ ok: true, instanceId: 'grouped:x', message: '已创建实例 grouped:x', ignored: [] });
    expect(w.store.getPluginConfig('grouped:x')).toEqual({ timeoutMs: 30, retry: { delayMs: 100, maxTries: 3 } });
  });

  it('config 不是对象（字符串、数组）：400，不登记；否则会被展开成逐个字符、逐个下标的键', async () => {
    const w = await setup();
    for (const config of ['timeoutMs=60', [{ timeoutMs: 5 }]]) {
      const reply = await w.create({ suffix: 'x', config });
      expect(reply).toEqual({ status: 400, body: { error: 'config 字段必须是对象' } });
    }
    expect(w.app.plugins.getPlugin('grouped:x')).toBeUndefined();
    expect(Object.hasOwn(w.store.getAll().plugins, 'grouped:x')).toBe(false);
  });
});
