import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatResponse } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import { buildMcpServer } from '../../packages/plugin-mcp-server/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { FromTurn, IncomingMessage, Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工具调用的回合来源（ToolCallContext.inbound）：只由 agent 工具循环填写，source 取本回合入站消息的 source。
// 需要「真人发起」判据的工具据此正向判断：inbound 存在且 source 为 undefined 才是真人消息驱动的回合；
// 定时任务等内部注入带着注入方标识；workflow 节点与 mcp-server 自造的上下文没有 inbound。
// ════════════════════════════════════════════════════════════

const SESSION = 'test:tool-inbound';
const PROBE = 'zz_inbound_probe';
/** 探针工具的权限声明：人人可调、不要确认 */
const OPEN = { level: 0, confirm: false } as const;
const probeDefinition = {
  type: 'function' as const,
  function: { name: PROBE, description: '探针', parameters: { type: 'object' as const, properties: {} } },
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 启动一个 agent，模型先调探针工具再收尾，返回探针收到的调用上下文 */
async function agentTurn(incoming: IncomingMessage): Promise<ToolCallContext | undefined> {
  return (await observedAgentTurn(incoming)).ctx;
}

/** 同 agentTurn，另记下 agent:llm:before 看到的入站身份、中止信号与本会话归档的消息 */
async function observedAgentTurn(incoming: IncomingMessage) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ tools, agent: agentService, hooks, memory });
  const callProbe: ChatResponse = {
    content: null,
    toolCalls: [{ id: 'call-1', type: 'function', function: { name: PROBE, arguments: '{}' } }],
  };
  await app.plugins.register(createMockLLMPlugin({ responses: [callProbe, { content: 'done' }] }));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  for (const name of [toolsPlugin.name, agentPlugin.name]) {
    expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  }

  let seen: ToolCallContext | undefined;
  host.tools.use.register({
    definition: probeDefinition,
    handler: async (_args, ctx) => {
      seen = ctx;
      return 'ok';
    },
    policy: OPEN,
  });
  const llmBeforeSources: Array<string | undefined> = [];
  const llmBeforeSignals: Array<AbortSignal | undefined> = [];
  host.hooks.use.middleware('agent:llm:before', async (data, next) => {
    llmBeforeSources.push(data.source);
    llmBeforeSignals.push(data.signal);
    await next();
  });
  await host.agent.use.handleMessage(incoming);
  expect(seen, '探针工具应在本回合被调用').toBeDefined();
  const history = (await host.memory.use.getHistory(incoming.sessionId, 20)) as Message[];
  expect(seen?.selection).toEqual(host.tools.use.selectionOf(incoming.sessionId, incoming.platform));
  return { ctx: seen, llmBeforeSources, llmBeforeSignals, history };
}

describe('ToolCallContext.inbound：agent 工具循环填写本回合的入站来源', () => {
  it('真人消息回合：inbound 存在，source 为 undefined，messageId 为入站消息的平台消息 id', async () => {
    const { ctx, llmBeforeSources } = await observedAgentTurn({
      content: '帮我查一下',
      sessionId: SESSION,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
      messageId: 'zz-msg-1',
    });
    expect(ctx?.inbound).toBeDefined();
    expect(ctx?.inbound?.source).toBeUndefined();
    expect(ctx?.inbound?.messageId, '后台任务的结束通知据它引用发起它的那条消息').toBe('zz-msg-1');
    expect(llmBeforeSources).toEqual([undefined, undefined]);
  });

  it('定时任务注入回合：inbound.source 为 scheduler（名单不空也分得出来）', async () => {
    const ctx = await agentTurn({
      content: '定时提醒',
      sessionId: SESSION,
      platform: 'test',
      source: 'scheduler',
      people: [{ platform: 'test', userId: 'u1' }],
    });
    expect(ctx?.inbound?.source).toBe('scheduler');
    expect(ctx?.people).toEqual([{ platform: 'test', userId: 'u1' }]);
  });
});

describe('agent:llm:before 带这一轮的中止信号', () => {
  it('工具调用之后再跑的那次带同一个信号', async () => {
    const { llmBeforeSignals } = await observedAgentTurn({
      content: '帮我查一下',
      sessionId: SESSION,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    expect(llmBeforeSignals).toHaveLength(2);
    expect(llmBeforeSignals[0]).toBeInstanceOf(AbortSignal);
    expect(llmBeforeSignals[1]).toBe(llmBeforeSignals[0]);
  });
});

describe('续做：工具调用上下文取发起它的那一轮（通知的 fromTurn）', () => {
  const QQ = '10001';
  const from = { platform: 'onebot', userId: QQ, people: [{ platform: 'onebot', userId: QQ }] };
  const notice = (fromTurn?: FromTurn): IncomingMessage => ({
    content: '后台任务 bg_0a1b2c_1（exec）失败：退出码 1，用时 3 秒。结果与输出用 background_output 查看。',
    sessionId: SESSION,
    platform: 'onebot',
    source: 'bg:bg_0a1b2c_1',
    ...(fromTurn ? { fromTurn } : { people: [] }),
    hostNotice: { kind: 'background-task', id: 'bg_0a1b2c_1' },
  });

  it('安全：带 fromTurn：探针上下文的 userId 取它的发言者、这一轮的人取它的 people，inbound 带着它；归档不认它', async () => {
    const { ctx, llmBeforeSources, history } = await observedAgentTurn(notice(from));
    expect(ctx?.userId).toBe(QQ);
    expect(ctx?.people).toEqual([{ platform: 'onebot', userId: QQ }]);
    expect(ctx?.inbound).toEqual({ source: 'bg:bg_0a1b2c_1', fromTurn: from });
    expect(ctx?.platform).toBe('onebot');
    expect(llmBeforeSources).toEqual(['bg:bg_0a1b2c_1', 'bg:bg_0a1b2c_1']);
    const archived = history.find(m => m.role === 'notice');
    expect(archived, '通知应归档为 notice').toBeDefined();
    expect(archived?.name).toBeUndefined();
    expect(archived?.metadata?.userId).toBeUndefined();
  });

  it('安全：不延续调用的宿主通知：探针上下文的 userId 为 undefined，这一轮的人是空名单', async () => {
    const { ctx } = await observedAgentTurn(notice());
    expect(ctx?.userId).toBeUndefined();
    expect(ctx?.people).toEqual([]);
    expect(ctx?.inbound).toEqual({ source: 'bg:bg_0a1b2c_1' });
  });
});

describe('ToolCallContext.inbound：其他调用方不填写', () => {
  it('workflow 的 tool 节点（由一次带 inbound 的调用触发的 run）：inbound 为 undefined', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    await app.plugins.register(toolsPlugin, {});
    // 工具注册表必需会话设置：替身，各会话没有自己的值
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(cronEnginePlugin, {});
    // tool 节点在编排的锚会话里调：要会话管理
    await app.plugins.register(memoryInMemoryPlugin, {});
    await app.plugins.register(sessionManagerPlugin, {});
    const host = app.bind({ tools, provide });
    host.provide.use(storage, { ...memoryStorage(new Map()), resolveLocalPath: async (uri: string) => `/zz/${uri}` });
    host.provide.use(reach, { forCall: async () => ({ require: async () => ({ allowed: true }) }) } as never);
    let seen: ToolCallContext | undefined;
    host.tools.use.register({
      definition: probeDefinition,
      handler: async (_args, ctx) => {
        seen = ctx;
        return 'ok';
      },
      policy: OPEN,
    });
    await app.plugins.register(subagentPlugin, {});
    await pluginsSettled(app);
    for (const name of [toolsPlugin.name, cronEnginePlugin.name, sessionManagerPlugin.name, subagentPlugin.name]) {
      expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
    }
    // 没装权限插件：放行这些调用（只看上下文，不看权限）
    host.tools.use.setExecutionGuard(async () => ({ ok: true }));
    const caller = { ...toolRequest({ sessionId: SESSION, platform: 'test', userId: 'u1' }), inbound: {} };
    const yaml = `id: zz-inbound\ntrigger:\n  type: manual\nnodes:\n  - id: a\n    type: tool\n    tool: ${PROBE}\n`;
    await host.tools.use.execute('workflow_define', { yaml, persist: false }, caller);
    const run = JSON.parse((await host.tools.use.execute('workflow_run', { id: 'zz-inbound' }, caller)).content);
    expect(run.status).toBe('success');
    expect(seen, '探针工具应被 tool 节点调用').toBeDefined();
    expect(seen?.inbound).toBeUndefined();
  });

  it('mcp-server 的 CallTool：inbound 为 undefined', async () => {
    let seen: ToolCallContext | undefined;
    const stub = {
      getAll: () => [{ name: PROBE, exposed: PROBE, description: '探针', pluginName: 'test', policy: OPEN }],
      getDefinitions: () => [probeDefinition],
      execute: async (_name: string, _args: Record<string, unknown>, ctx: ToolCallContext) => {
        seen = ctx;
        return { content: 'ok' };
      },
    };
    const server = buildMcpServer(
      stub as never,
      {
        toolGroups: [],
        maxLevel: 0,
      },
      'aalis',
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.1' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({ name: PROBE, arguments: {} });
      expect(res.isError ?? false).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
    expect(seen, '探针工具应经 CallTool 被调用').toBeDefined();
    expect(seen?.inbound).toBeUndefined();
  });
});
