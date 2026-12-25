import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashedName, type OperationPolicy } from '../../packages/api-authority/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import {
  type App,
  definePlugin,
  type HostConfig,
  hostConfig,
  type Logger,
  provide,
  services,
} from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { BackgroundTasks, DEFAULT_LIMITS } from '../../packages/plugin-tools/src/background.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { NO_MEMORY } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// 交给模型的声明按此刻的生效声明补申请参数 `_approval`：owner 调高了门槛或改成要确认的工具，严格模式下（`strict: true`、参数表
// `additionalProperties: false`，服务商按参数表约束模型的输出）模型也写得出它、出得了卡；撤掉覆盖之后又不带。生效声明按权限服务的
// policies 查，权限服务不在时按插件的声明。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const OPEN: OperationPolicy = { level: 0, confirm: false };

/** 照 web_search 的写法：0 级、不确认、严格模式 */
const strictTool = (policy: OperationPolicy = OPEN): Omit<RegisteredTool, 'pluginName'> => ({
  policy,
  definition: {
    type: 'function',
    function: {
      name: 'web_search',
      strict: true,
      description: 'search',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  handler: async () => 'ran',
});

const ALIAS = `tool:${hashedName('web_search', '@test/strict')}`;

/** 直接构造的注册表，生效声明按 overrides（能力串 → 覆盖）叠在插件的声明上 */
function registry(overrides: Record<string, Partial<OperationPolicy>>, logger: Logger = silent) {
  const tasks = new BackgroundTasks({
    logger: silent,
    events: { emit: async () => {} },
    limits: () => DEFAULT_LIMITS,
    signal: new AbortController().signal,
    gateway: { present: true },
    memory: NO_MEMORY,
  });
  const seen: Array<[string, string]> = [];
  const registry = new ToolRegistry(
    logger,
    tasks,
    () => ({ groups: [], switches: {} }),
    () => ({ clear() {} }),
    () => undefined,
    () => {},
    () => (capability, declared, alias) => {
      seen.push([capability, alias]);
      return { ...declared, ...overrides[capability], ...overrides[alias] };
    },
  );
  return { registry, seen };
}

const paramsOf = (r: ToolRegistry) =>
  r.getDefinitions().find(d => d.function.name === 'web_search')?.function.parameters.properties;

describe('注册表：按此刻的生效声明补 `_approval`', () => {
  it('严格模式的工具：调高门槛、改成要确认之后参数表里有它，撤掉覆盖之后又没有；生效声明按名字与 alias 问', () => {
    const overrides: Record<string, Partial<OperationPolicy>> = {};
    const { registry: r, seen } = registry(overrides);
    r.register(strictTool(), '@test/strict', '@test/strict');
    expect(paramsOf(r)).not.toHaveProperty('_approval');
    expect(seen).toContainEqual(['tool:web_search', ALIAS]);

    overrides[ALIAS] = { level: 1 };
    const raised = r.getDefinitions()[0].function;
    expect(raised.strict).toBe(true);
    expect(raised.parameters.additionalProperties).toBe(false);
    expect(raised.parameters.properties).toHaveProperty('_approval');

    overrides[ALIAS] = { confirm: true };
    expect(paramsOf(r)).toHaveProperty('_approval');

    delete overrides[ALIAS];
    expect(paramsOf(r)).not.toHaveProperty('_approval');
  });

  it('补了申请参数的照样写露出的名字；起命令的与声明了 touches 的登记时已补上，不问生效声明', () => {
    const { registry: r, seen } = registry({});
    r.register(strictTool({ level: 1, confirm: false }), '@test/a', '@test/a');
    r.register(strictTool({ level: 1, confirm: false }), '@test/b', '@test/b');
    const defs = r.getDefinitions();
    expect(defs.map(d => d.function.name)).toEqual(['web_search', hashedName('web_search', '@test/b')]);
    for (const d of defs) expect(d.function.parameters.properties).toHaveProperty('_approval');
    expect(seen).toHaveLength(2);

    const fixed = registry({});
    fixed.registry.register({ ...strictTool(), touches: ['local:read'] }, '@test/a', '@test/a');
    fixed.registry.register({ ...strictTool(), sandboxed: true }, '@test/b', '@test/b');
    const [touching, sandboxed] = fixed.registry.getDefinitions().map(d => d.function.parameters.properties);
    expect(touching).toHaveProperty('_approval');
    expect(sandboxed).toHaveProperty('_approval.properties.request');
    expect(fixed.seen).toEqual([]);
  });

  it('声明要人批的：没有覆盖时带，owner 调低到 0 级、不确认之后不带', () => {
    const plain = registry({});
    plain.registry.register(strictTool({ level: 1, confirm: true }), '@test/strict', '@test/strict');
    expect(paramsOf(plain.registry)).toHaveProperty('_approval');
    const lowered = registry({ 'tool:web_search': { level: 0, confirm: false } });
    lowered.registry.register(strictTool({ level: 1, confirm: true }), '@test/strict', '@test/strict');
    expect(paramsOf(lowered.registry)).not.toHaveProperty('_approval');
  });

  /** 执行一次，交回这次记的「受限工具执行」 */
  async function restricted(
    declared: OperationPolicy,
    overrides: Record<string, Partial<OperationPolicy>> = {},
    query = 'q',
  ) {
    const infos: string[] = [];
    const record: Logger = { ...silent, info: (...args: unknown[]) => void infos.push(args.join(' ')) };
    record.child = () => record;
    const { registry: r } = registry(overrides, record);
    r.setExecutionGuard(async () => ({ ok: true }));
    r.register(strictTool(declared), '@test/strict', '@test/strict');
    expect((await r.execute('web_search', { query }, toolRequest({ sessionId: 's' }))).content).toBe('ran');
    return infos.filter(line => line.includes('受限工具执行'));
  }

  it('「受限工具执行」的日志按此刻的生效声明记：owner 调高到 1 级的记，把 1 级调低到 0 级的不记', async () => {
    expect(await restricted(OPEN, { [ALIAS]: { level: 1 } })).toHaveLength(1);
    expect(await restricted({ level: 1, confirm: false }, { 'tool:web_search': { level: 0 } })).toEqual([]);
  });

  it('「受限工具执行」的日志里参数至多写 2000 字，超出的截掉、写明一共多少字', async () => {
    const [whole] = await restricted({ level: 1, confirm: false }, {}, '字'.repeat(1988));
    expect(whole).toMatch(/ args=\{"query":"字{1988}"\}$/);
    const [cut] = await restricted({ level: 1, confirm: false }, {}, '字'.repeat(3000));
    expect(cut).toMatch(/ args=\{"query":"字{1990}…（共 3012 字）$/);
  });
});

// ── 装上真插件：权限服务后上线、先下线时声明照插件的声明算 ──

const running: App[] = [];
afterEach(async () => {
  for (const app of running.splice(0)) await app.stop();
});

const strictPlugin = definePlugin({
  name: '@test/strict',
  uses: { tools },
  apply({ tools }) {
    tools.use.register(strictTool());
  },
});

/** 告警与错误里除去夹具的存储没有插件数据根、后台任务登记读不出的那一条 */
const unexpected = (logs: string[]) => logs.filter(line => !line.includes('background-tasks.json'));

async function boot(order: 'authority-first' | 'tools-first') {
  const logs: string[] = [];
  const record: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void logs.push(`warn ${args.map(String).join(' ')}`),
    error: (...args: unknown[]) => void logs.push(`error ${args.map(String).join(' ')}`),
    child: () => record,
  };
  const { app } = hostedApp({ authorityOverrides: { [ALIAS]: { level: 1 } } }, { logger: record });
  running.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, tools, hostConfig });
  host.provide.use(webuiServer, pageHost().service);
  host.provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(sessionValuesPlugin({}), {});
  if (order === 'authority-first') await app.plugins.register(authorityPlugin, {});
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(strictPlugin, {});
  const params = () =>
    host.tools.use.getDefinitions().find(d => d.function.name === 'web_search')?.function.parameters.properties;
  return {
    app,
    params,
    logs,
    config: host.hostConfig.use,
    raw: host.services.use.get(hostConfig) as HostConfig,
    tools: host.tools.use,
  };
}

describe('与权限插件一起装', () => {
  it('权限插件先上：页上调高的门槛即刻反映在声明里；停用权限插件后照插件的声明，再启用又按覆盖；整个停机不出错', async () => {
    const { app, params, logs, config } = await boot('authority-first');
    expect(params()).toHaveProperty('_approval');
    config.set('authorityOverrides', {});
    expect(params()).not.toHaveProperty('_approval');
    config.set('authorityOverrides', { [ALIAS]: { confirm: true } });
    expect(params()).toHaveProperty('_approval');
    await app.plugins.disable('@aalis/plugin-authority');
    expect(params()).not.toHaveProperty('_approval');
    await app.plugins.enable('@aalis/plugin-authority');
    expect(params()).toHaveProperty('_approval');
    expect(app.plugins.getPlugin('@aalis/plugin-tools')?.state).toBe('active');
    await app.stop();
    expect(unexpected(logs)).toEqual([]);
  });

  it('一次取声明只读一次覆盖，不随登记条数涨', async () => {
    const { app, raw, tools: registry } = await boot('authority-first');
    await app.plugins.register(
      definePlugin({
        name: '@test/more',
        uses: { tools },
        apply({ tools }) {
          for (const name of ['zz_a', 'zz_b', 'zz_c']) {
            const tool = strictTool();
            tools.use.register({
              ...tool,
              definition: { ...tool.definition, function: { ...tool.definition.function, name } },
            });
          }
        },
      }),
      {},
    );
    const get = vi.spyOn(raw, 'get');
    expect(registry.getDefinitions()).toHaveLength(4);
    expect(get.mock.calls.filter(([key]) => key === 'authorityOverrides')).toHaveLength(1);
  });

  it('工具插件先上、权限插件后上：上线前照插件的声明，上线后按覆盖；先关权限插件再关工具插件不出错', async () => {
    const { app, params, logs } = await boot('tools-first');
    expect(params()).not.toHaveProperty('_approval');
    await app.plugins.register(authorityPlugin, {});
    expect(params()).toHaveProperty('_approval');
    await app.plugins.unload('@aalis/plugin-authority');
    expect(params()).not.toHaveProperty('_approval');
    await app.plugins.unload('@aalis/plugin-tools');
    expect(unexpected(logs)).toEqual([]);
  });
});
