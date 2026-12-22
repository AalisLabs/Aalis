import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { flowControl } from '../../packages/api-flow-control/src/index.js';
import { INBOUND_PHASE } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import type { WorkflowRun } from '../../packages/plugin-subagent/src/workflow/spec.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工作流写了 sessionId 的 agent 节点经网关送达（真的网关、流控、agent 与子代理插件，模型是能阻塞某一次调用的替身）：节点的指令在
// 目标会话里排在在跑的一轮之后单独成一轮，节点按送达认出它开的那一轮，不认同一会话里别的回合；同一工作流两次运行的同名节点各认
// 各的。指向调用这次运行的会话（那一轮在等这次运行）、指令在网关相位被吞或被放掉没开轮时立即失败，不等满节点超时。
// 权限服务与触及判定是一律放行的替身，工具经放行一切的执行守卫调：这里只看接线，不看权限。
// ════════════════════════════════════════════════════════════

const WORKFLOW = 'zz-flow';
const RUNS = 'pluginData:/subagent/workflow-runs.json';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 让排着的微任务与 I/O 回调执行完毕 */
const settle = () => new Promise(resolve => setImmediate(resolve));

const allowAll = { forCall: async () => ({ require: async () => ({ allowed: true }) }) } as unknown as ReachService;

async function boot() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const model = new StepModel((_request, n) => ({ content: `回${n}` }));
  for (const plugin of [
    stepModelPlugin(model),
    toolsPlugin,
    memoryInMemoryPlugin,
    sessionManagerPlugin,
    sessionSettingsPlugin,
    gatewayPlugin,
    agentPlugin,
  ]) {
    await app.plugins.register(plugin, {});
  }
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  const files: MemoryFiles = new Map();
  const root = app.bind({ provide }).provide;
  root.use(storage, { ...memoryStorage(files), resolveLocalPath: async (uri: string) => `/zz/${uri}` });
  root.use(authority, {
    authorize: () => null,
    meetsLevel: () => true,
    policies: () => (_capability: string, declared: unknown) => declared,
  } as never);
  root.use(reach, allowAll);
  await app.plugins.register(flowControlPlugin, {});
  await app.plugins.register(cronEnginePlugin, {});
  await app.plugins.register(subagentPlugin, {});
  await pluginsSettled(app);
  for (const plugin of [gatewayPlugin, agentPlugin, flowControlPlugin, subagentPlugin]) {
    expect(app.plugins.getPlugin(plugin.name)?.state, plugin.name).toBe('active');
  }
  const host = app.bind({ tools, hooks, agent, flowControl, sessionManager });
  host.tools.use.setExecutionGuard(async () => ({ ok: true }));
  const call = async (name: string, args: Record<string, unknown>, sessionId = 'zz-console') =>
    JSON.parse(
      (await host.tools.use.execute(name, args, toolRequest({ sessionId, platform: 'webui', userId: 'console' })))
        .content,
    );
  /** 在内存中定义单个 agent 节点，指令发往目标会话 */
  const define = async (target: string, timeoutSeconds = 60) => {
    await host.sessionManager.use.ensureSession(target);
    const yaml = [
      `id: ${WORKFLOW}`,
      'trigger:',
      '  type: manual',
      'nodes:',
      '  - id: a',
      '    type: agent',
      '    instruction: <指令>',
      `    sessionId: ${target}`,
      `    timeoutSeconds: ${timeoutSeconds}`,
      '    out: r',
    ].join('\n');
    expect(await call('workflow_define', { yaml, persist: false })).toMatchObject({ ok: true });
  };
  /** caller 是调用 workflow_run 的会话 */
  const run = (caller?: string): Promise<{ runId: string; status: string; nodes: Array<{ error?: string }> }> =>
    call('workflow_run', { id: WORKFLOW }, caller);
  /** 运行历史里这次运行的节点输出 */
  const outputOf = (runId: string) =>
    (JSON.parse(String(files.get(RUNS) ?? '{"runs":[]}')) as { runs: WorkflowRun[] }).runs.find(r => r.runId === runId)
      ?.nodes[0].output;
  const human = (sessionId: string) =>
    host.agent.use.handleMessage({ content: '<真人>', sessionId, platform: 'webui', userId: 'console' });
  return { host, model, define, run, outputOf, human };
}

describe('工作流的 agent 节点经网关送达', () => {
  it('指向一个有真人回合在跑的会话：排在它之后，捕获的是节点自己那一轮', async () => {
    const s = await boot();
    await s.define('zz-busy');
    const first = s.model.hold(1);
    const second = s.model.hold(2);
    const human = s.human('zz-busy');
    await first.entered;
    const running = s.run();
    await settle();
    first.release();
    await human;
    await second.entered;
    second.release();
    const result = await running;
    expect(result.status).toBe('success');
    await expect.poll(() => s.outputOf(result.runId)).toBe('回2');
  });

  it('同一工作流两次运行的同名节点各认各的', async () => {
    const s = await boot();
    await s.define('zz-twice');
    const results = await Promise.all([s.run(), s.run()]);
    expect(results.map(r => r.status)).toEqual(['success', 'success']);
    await expect.poll(() => results.map(r => s.outputOf(r.runId)).sort()).toEqual(['回1', '回2']);
  });

  it('经 workflow_run 调用、agent 节点指向调用者所在的会话：立即失败，不送达', async () => {
    const s = await boot();
    await s.define('zz-caller');
    const out = await s.run('zz-caller');
    expect(out.status).toBe('failed');
    expect(out.nodes[0].error).toContain('发起这次运行的会话');
    expect(s.model.requests).toEqual([]);
  });

  it('指令在网关相位被吞：立即失败，不等满节点超时', async () => {
    const s = await boot();
    await s.define('zz-swallowed', 5);
    s.host.hooks.use.middleware(INBOUND_PHASE.FLOW, async (data, next) => {
      if (data.message.source === 'subagent:message') return;
      await next();
    });
    const started = Date.now();
    const result = await s.run();
    expect(result.status).toBe('failed');
    expect(result.nodes[0].error).toContain('没开轮');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('排着的指令被禁言放掉：立即失败，不等满节点超时', async () => {
    const s = await boot();
    await s.define('zz-muted', 5);
    const first = s.model.hold(1);
    const human = s.human('zz-muted');
    await first.entered;
    const started = Date.now();
    const running = s.run();
    await settle();
    s.host.flowControl.use.setMuted('zz-muted', 60, 'webui');
    await human;
    const result = await running;
    expect(result.status).toBe('failed');
    expect(result.nodes[0].error).toContain('没开轮');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
