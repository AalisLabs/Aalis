import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import {
  type ChatModelRequest,
  type ChatResponse,
  LLMCapabilities,
  type LLMCapability,
} from '../../packages/api-llm/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { Message, StreamChunkMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { callTool, stepModelPlugin } from '../fixtures/step-llm.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// agent 按模型的能力发请求：能力里没有 tool_calling 的模型，请求与用量快照里都没有工具定义；没有 streaming 的模型走整段请求，
// 思考、正文、工具调用、用量与结束原因照样进这一轮，思考与正文各推一段。两项各管各的，都写了的照旧带工具、走流式。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_capability_probe';
const SESSION = 'test:model-capabilities';
const { Chat, ToolCalling, Streaming } = LLMCapabilities;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 两条路径都能走的模型：记下每次走哪条路径、带了哪些工具，按脚本逐次作答，用完重复最后一段 */
async function start(capabilities: LLMCapability[], replies: ChatResponse[]) {
  const calls: Array<{ path: 'chat' | 'stream'; tools: string[] | undefined }> = [];
  const answer = (path: 'chat' | 'stream', request: ChatModelRequest) => {
    calls.push({ path, tools: request.tools?.map(tool => tool.function.name) });
    return replies[Math.min(calls.length, replies.length) - 1];
  };
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(
    stepModelPlugin({
      id: 'zz-capable',
      providerId: '@aalis/test-fixture-capable-llm',
      contextLength: 32_768,
      maxOutputTokens: 1024,
      capabilities,
      chat: async request => answer('chat', request),
      async *chatStream(request) {
        const { content, reasoningContent, ...rest } = answer('stream', request);
        if (reasoningContent) yield { reasoningDelta: reasoningContent };
        if (content) yield { contentDelta: content };
        yield { ...rest, done: true };
      },
    }),
  );
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  await pluginsSettled(app);
  const host = app.bind({ agent: agentService, contributions, events, tools });
  let executed = 0;
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => {
      executed++;
      return 'ok';
    },
    policy: { level: 0, confirm: false },
  });
  const streams: StreamChunkMessage[] = [];
  const archived: Message[] = [];
  const usages: Array<{ used: number; tools: number }> = [];
  host.events.use.on('outbound:stream', chunk => void streams.push(chunk));
  host.events.use.on('assistant:message:archived', ({ message }) => void archived.push(message));
  host.events.use.on('token:usage', ({ used, breakdown }) => void usages.push({ used, tools: breakdown.toolDefs }));
  const say = () =>
    host.agent.use.handleMessage({
      content: '帮我查一下',
      sessionId: SESSION,
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
  /** 各次组装提示时贡献看到的工具里有没有探针工具 */
  const seen: boolean[] = [];
  host.contributions.use.contribute('agent:prompt', {
    id: 'zz-seen',
    anchor: 'context',
    build: view => {
      seen.push(view.tools.has(PROBE));
      return null;
    },
  });
  return { calls, streams, archived, usages, seen, say, host, executed: () => executed };
}

const ANSWER: ChatResponse = {
  content: '查好了',
  reasoningContent: '先想想',
  usage: { promptTokens: 321, completionTokens: 9, totalTokens: 330, reasoningTokens: 4 },
  finishReason: 'stop',
};

describe('agent 按模型的能力发请求', () => {
  it('没有 tool_calling：请求不带工具定义，用量与现组的快照里工具都占 0，提示的贡献看到的也是没有工具', async () => {
    const { calls, usages, seen, say, host } = await start([Chat, Streaming], [ANSWER]);
    await say();
    expect(calls).toEqual([{ path: 'stream', tools: undefined }]);
    await host.events.use.emit('token:request', { sessionId: SESSION, platform: 'test' });
    expect(usages.map(usage => usage.tools)).toEqual([0, 0]);
    expect(seen).toEqual([false, false]);
  });

  it('没有 streaming：走整段请求，工具照带照执行，思考、正文与用量照样进这一轮，各推一段', async () => {
    const { calls, streams, archived, usages, say, executed } = await start(
      [Chat, ToolCalling],
      [callTool(PROBE), ANSWER],
    );
    await say();
    expect(calls.map(call => call.path)).toEqual(['chat', 'chat']);
    expect(calls[0].tools).toContain(PROBE);
    expect(executed()).toBe(1);
    expect(streams.flatMap(chunk => chunk.contentDelta ?? [])).toEqual(['查好了']);
    expect(streams.flatMap(chunk => chunk.reasoningDelta ?? [])).toEqual(['先想想']);
    expect(archived.at(-1)).toMatchObject({ content: '查好了', reasoningContent: '先想想' });
    expect(usages.at(-1)?.used).toBe(321);
  });

  it('两项都有：带工具、走流式；只转述通知的一轮不带工具，提示的贡献看得到', async () => {
    const { calls, archived, seen, say, host } = await start([Chat, ToolCalling, Streaming], [ANSWER]);
    await say();
    expect(calls).toEqual([{ path: 'stream', tools: expect.arrayContaining([PROBE]) }]);
    expect(archived.at(-1)).toMatchObject({ content: '查好了', reasoningContent: '先想想' });
    await host.agent.use.handleMessage({
      content: '后台任务做完了',
      sessionId: SESSION,
      platform: 'test',
      source: 'zz-report',
      hostNotice: { kind: 'zz-report', reportOnly: true },
    });
    expect(calls.at(-1)?.tools).toBeUndefined();
    expect(seen).toEqual([true, false]);
  });
});
