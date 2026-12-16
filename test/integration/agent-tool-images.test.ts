import { describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { memory as memoryService } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工具结果携图（analyze_image 直通分支的原语）在 agent 工具循环里的接线：
//   1. images 随本回合的 tool 消息送进下一次 LLM 请求（出口编码由 prepareLLMMessages 负责，
//      mock provider 不走它，故这里看到的是原始 tool 消息）；上一轮工具的图在下一轮前剥掉，不累积；
//   2. agent:tool:after 与工具时间线只看到文本 content（hook/事件契约不变）；
//   3. 落库的 tool 消息不带 images——在 archive.saveMessage 的实参处断言（两个内置后端都白名单
//      落字段，只查 getHistory 会恒真）；
//   4. acceptsImages 按这一轮的模型登记的视觉能力填，工具上下文与 agent:llm:before 同一个值（能出图的工具据此
//      决定交图还是出文字）；不能看图时工具硬塞的图不挂到 tool 消息上。
// ════════════════════════════════════════════════════════════

const IMG = 'data:image/png;base64,iVBORw0KGgo=';
const SESSION = 'test:tool-images';

async function runTurn(vision: boolean) {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({
    tools,
    hooks,
    agent: agentService,
    memory: memoryService,
    messageArchive,
  });
  const recorder: ChatModelRequest[] = [];
  const toolCall = (id: string): ChatResponse => ({
    content: null,
    toolCalls: [{ id, type: 'function', function: { name: 'probe_img', arguments: '{}' } }],
  });
  await app.plugins.register(
    createMockLLMPlugin({ responses: [toolCall('call-1'), toolCall('call-2'), { content: 'done' }], recorder, vision }),
  );
  await app.plugins.register(toolsPlugin, {});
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

  let seenCtx: ToolCallContext | undefined;
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'probe_img', description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async (_args, callCtx) => {
      seenCtx = callCtx;
      return { content: '{"ok":true}', images: [IMG] };
    },
    policy: { level: 0, confirm: false },
  });
  const saved: Message[] = [];
  // 改提供者交出的实例本身：业务句柄是转发句柄，在它上面改方法落不到提供者
  const archive = app.bind({ services }).services.use.get(messageArchive)!;
  const origSave = archive.saveMessage.bind(archive);
  archive.saveMessage = async (sid, msg) => {
    saved.push(msg);
    return origSave(sid, msg);
  };
  let hookResult: string | undefined;
  host.hooks.use.middleware('agent:tool:after', async (data, next) => {
    hookResult = data.result;
    return next();
  });
  const llmAccepts: boolean[] = [];
  host.hooks.use.middleware('agent:llm:before', async (data, next) => {
    llmAccepts.push(data.acceptsImages);
    return next();
  });

  await host.agent.use.handleMessage({
    content: '看图',
    attachments: [{ kind: 'image', data: IMG }],
    sessionId: SESSION,
    platform: 'test',
    userId: 'u1',
    sessionType: 'private',
  });
  const history = (await host.memory.use.getHistory(SESSION, 50)) ?? [];
  await host.agent.use.followUp(SESSION, {
    purpose: '摘要',
    compose: () => ({ prompt: '概括', maxTokens: 100 }),
  });
  await app.stop();
  return { recorder, hookResult, history, saved, seenCtx, llmAccepts };
}

describe('工具结果携图：agent 工具循环接线', () => {
  it('能看图的模型：images 随 tool 消息进入下一次请求且不跨轮累积；hook 只见文本；落库实参不带 images；acceptsImages 为 true', async () => {
    const { recorder, hookResult, history, saved, seenCtx, llmAccepts } = await runTurn(true);
    expect(recorder, '模型依次执行两轮工具调用、收尾和追问').toHaveLength(4);
    // 第二次请求：call-1 的 tool 消息带图
    const r1 = recorder[1].messages.find(m => m.role === 'tool' && m.toolCallId === 'call-1');
    expect(r1?.content).toBe('{"ok":true}');
    expect(r1?.images).toEqual([IMG]);
    // 第三次请求：上一轮（call-1）的图已剥掉，只有本轮（call-2）带图
    const r2a = recorder[2].messages.find(m => m.role === 'tool' && m.toolCallId === 'call-1');
    const r2b = recorder[2].messages.find(m => m.role === 'tool' && m.toolCallId === 'call-2');
    expect(r2a?.images).toBeUndefined();
    expect(r2b?.images).toEqual([IMG]);
    const followUp = recorder[3].messages.filter(m => m.role === 'tool');
    expect(followUp.map(m => m.toolCallId)).toEqual(['call-1', 'call-2']);
    expect(followUp.every(m => !m.images)).toBe(true);
    expect(recorder[3].messages.find(m => m.role === 'user')?.images).toEqual([IMG]);

    expect(hookResult).toBe('{"ok":true}');
    expect(seenCtx?.acceptsImages).toBe(true);
    expect(llmAccepts).toEqual([true, true, true]);

    const savedTools = saved.filter(m => m.role === 'tool');
    expect(savedTools.length, 'tool 消息应经 archive.saveMessage 落库').toBeGreaterThanOrEqual(2);
    expect(savedTools.every(m => !('images' in m))).toBe(true);
    expect(history.filter(m => m.role === 'tool').every(m => m.images === undefined)).toBe(true);
  });

  it('模型没登记视觉能力：工具上下文与 agent:llm:before 的 acceptsImages 都为 false，工具硬塞的图不交给模型', async () => {
    const { recorder, seenCtx, llmAccepts } = await runTurn(false);
    expect(seenCtx?.acceptsImages).toBe(false);
    expect(llmAccepts).toEqual([false, false, false]);
    const toolMessages = recorder.flatMap(r => r.messages.filter(m => m.role === 'tool'));
    expect(toolMessages.length).toBeGreaterThanOrEqual(2);
    for (const m of toolMessages) {
      expect(m.content).toBe('{"ok":true}');
      expect(m.images).toBeUndefined();
    }
  });
});
