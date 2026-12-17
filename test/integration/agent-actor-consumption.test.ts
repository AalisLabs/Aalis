import { describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 名单的消费端（agent → ToolCallContext）。
//
// 只钉「生产端写没写」的话消费端零覆盖：变异实测把 plugin-agent 把名单折进 toolCtx 的逻辑整个删掉，
// 1570 用例零转红。本测试经真实 agent 工具循环端到端断言三件事：
//   1. incoming.people 原样成为工具 handler 的 callCtx 的 people（可达守卫）；
//   2. callCtx.platform / userId 保持**会话/物理**语义，不被名单覆盖
//      ——跨平台委派曾因覆盖把定时任务归属/平台档继承/记忆平台域/确认的分流
//      全部路由到发起者平台；
//   3. 不带 people 时这一轮的人就是物理发言者（匿名不发明身份）。
// 同一条工具循环另钉分组闸执行面：会话没配工具分组、工具注册表配置里也没开时
// callCtx.selection 里只有默认开的几组，模型按名直调别的分组里的工具也不执行；单独关掉的工具同样不下发、不执行。
// ════════════════════════════════════════════════════════════

async function runTurn(
  incoming: IncomingMessage,
  probe: { groups?: string[]; recorder?: ChatModelRequest[]; toolsConfig?: Record<string, unknown> } = {},
): Promise<ToolCallContext | undefined> {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({ tools, agent: agentService });
  const toolCallResponse: ChatResponse = {
    content: null,
    toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'probe_ctx', arguments: '{}' } }],
  };
  await app.plugins.register(
    createMockLLMPlugin({ responses: [toolCallResponse, { content: 'done' }], recorder: probe.recorder }),
  );
  await app.plugins.register(toolsPlugin, probe.toolsConfig ?? {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, {
    systemPrompt: 'test',
    toolResultMaxRatio: 0.15,
    trimThresholdRatio: 1.0,
    preferredModel: '',
  });
  await pluginsSettled(app);

  let captured: ToolCallContext | undefined;
  host.tools.use.register({
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: { name: 'probe_ctx', description: '探针', parameters: { type: 'object', properties: {} } },
    },
    groups: probe.groups,
    handler: async (_args, callCtx) => {
      captured = callCtx;
      return 'ok';
    },
  });

  await host.agent.use.handleMessage(incoming);
  await app.stop();
  return captured;
}

describe('名单的消费端：agent 把 incoming.people 折进 ToolCallContext', () => {
  it('带 people 的第三方 proactive 代发消息：这一轮的人是这份名单，platform/userId 保持会话语义', async () => {
    const callCtx = await runTurn({
      content: '执行任务',
      sessionId: 'onebot:1:group:2',
      platform: 'onebot',
      source: 'third-party:x',
      triggerType: 'proactive',
      people: [{ platform: 'webui', userId: 'console' }],
    });
    expect(callCtx, '工具未被调用——mock LLM 的 toolCalls 回合没走通').toBeDefined();
    expect(callCtx?.people).toEqual([{ platform: 'webui', userId: 'console' }]);
    expect(callCtx?.platform, 'platform 必须保持会话平台，不被名单覆盖').toBe('onebot');
    expect(callCtx?.userId, 'userId 保持物理来源（代发消息无发言者）').toBeUndefined();
  });

  it('不带 people 的普通消息：这一轮的人即物理来源', async () => {
    const callCtx = await runTurn({
      content: 'hi',
      sessionId: 's1',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    expect(callCtx).toBeDefined();
    expect(callCtx?.people).toEqual([{ platform: 'test', userId: 'u1' }]);
    expect(callCtx?.platform).toBe('test');
    expect(callCtx?.userId).toBe('u1');
  });
});

describe('分组闸：平台档没配分组时执行面仍按默认开的几组拦', () => {
  it('会话没设分组、工具注册表配置里也没开分组时，模型按名叫出不在默认开的几组里的工具也不执行', async () => {
    const recorder: ChatModelRequest[] = [];
    const callCtx = await runTurn(
      { content: 'hi', sessionId: 'onebot:1:group:2', platform: 'onebot', userId: 'u1', sessionType: 'group' },
      { groups: ['system'], recorder },
    );
    expect(callCtx, '这个工具不在下发列表里，按名直调必须被执行面分组闸挡下').toBeUndefined();
    const toolMsg = recorder[1]?.messages.find(m => m.role === 'tool');
    expect(toolMsg, '工具回合须真的走到执行面并回灌结果').toBeDefined();
    expect(String(toolMsg?.content)).toContain('未找到');
  });
});

describe('单个工具的开关：开轮时按会话的开关给清单，执行面同一份', () => {
  it('单独关掉的工具不在下发的清单里，模型按名叫出也不执行', async () => {
    const recorder: ChatModelRequest[] = [];
    const callCtx = await runTurn(
      { content: 'hi', sessionId: 's1', platform: 'test', userId: 'u1', sessionType: 'private' },
      { recorder, toolsConfig: { toolSwitches: { probe_ctx: 'off' } } },
    );
    expect(callCtx).toBeUndefined();
    expect(recorder[0]?.tools?.map(tool => tool.function.name) ?? []).not.toContain('probe_ctx');
    expect(String(recorder[1]?.messages.find(m => m.role === 'tool')?.content)).toContain('未找到');
  });
});
