import { describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import {
  type ChatModelRequest,
  type ChatStreamChunk,
  LLMCapabilities,
  type LLMModel,
  llm,
} from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, type Logger, lifecycle, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 第一方插件之间常有一边必需、另一边可选的依赖（agent 必需 session-manager 记下每一轮的结局，session-manager 以 optional
// 用 agent 中止回合）。关闭的先后只看 required：使用方先关完，提供方才开始关；只有 optional 的一边不排先后，也不该在每次
// 正常停机时告警；告警留给 required 依赖互相等的情形。agent 必需模型服务：停机时模型插件等 agent 关完才开始关，agent 手上
// 等模型输出的那一轮记成被打断，不被模型插件先停下掐断成出错。

/**
 * 挂住的模型替身：请求进来之后不作答，直到这次调用被中止（AbortError，agent 停下时按被打断收尾）或本插件停下（与第一方服务商一样
 * 报插件已停用或重载、这次请求中途停下）。entered 在请求进来时落定
 */
function hangingModel() {
  const entered = deferred<void>();
  let activation: AbortSignal | undefined;
  async function* chatStream(request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
    entered.resolve();
    const stopped = activation;
    if (!stopped) throw new Error('模型插件没有激活');
    await new Promise<void>(resolve => {
      request.signal?.addEventListener('abort', () => resolve(), { once: true });
      stopped.addEventListener('abort', () => resolve(), { once: true });
    });
    if (request.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    throw new Error('LLM 插件已停用或重载，这次请求中途停下');
  }
  const model: LLMModel = {
    id: 'hanging',
    providerId: '@test/hanging-llm',
    contextLength: 8192,
    maxOutputTokens: 1024,
    capabilities: [LLMCapabilities.Chat, LLMCapabilities.Streaming],
    chat: async () => {
      throw new Error('agent 走流式');
    },
    chatStream,
  };
  const plugin = definePlugin({
    name: model.providerId,
    uses: { provide, lifecycle },
    apply: caps => {
      activation = caps.lifecycle.use.signal;
      caps.provide.use(llm, model, { entryId: `${model.providerId}/${model.id}` });
    },
  });
  return { plugin, entered: entered.promise };
}

function recordingLogger(lines: string[]): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void lines.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => void lines.push(args.map(String).join(' ')),
    child: () => logger,
  };
  return logger;
}

describe('标准第一方组合的关停', () => {
  it('一边必需、另一边可选的第一方插件正常停机，不报依赖互相等', async () => {
    const lines: string[] = [];
    const app = new App({ logger: recordingLogger(lines) });
    await registerHubs(app);
    await app.plugins.register(createMockLLMPlugin({ responses: [{ content: 'ok' }] }));
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(gatewayPlugin, {});
    await app.plugins.register(commandsPlugin, {});
    await app.plugins.register(sessionManagerPlugin, {});
    await app.plugins.register(agentPlugin, { systemPrompt: 'test bot', preferredModel: '' });
    await pluginsSettled(app);
    for (const id of ['@aalis/plugin-agent', '@aalis/plugin-session-manager', '@aalis/plugin-gateway']) {
      expect(app.plugins.getPlugin(id)?.state, id).toBe('active');
    }

    await app.stop();

    expect(lines.filter(line => line.includes('互相等'))).toEqual([]);
  });

  it('停机时还在进行的一轮以 interrupted 落定，停机等到它', async () => {
    const lines: string[] = [];
    const app = new App({ logger: recordingLogger(lines) });
    await registerHubs(app);
    await app.plugins.register(createMockLLMPlugin({ latencyMs: 180, responses: [{ content: 'should-not-land' }] }));
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(gatewayPlugin, {});
    await app.plugins.register(commandsPlugin, {});
    await app.plugins.register(agentPlugin, { systemPrompt: 'test bot', preferredModel: '' });
    await app.plugins.register(sessionManagerPlugin, {});
    await pluginsSettled(app);
    for (const id of ['@aalis/plugin-agent', '@aalis/plugin-session-manager']) {
      expect(app.plugins.getPlugin(id)?.state, id).toBe('active');
    }

    const host = app.bind({ hooks, agent: agentService });
    const outcomes: string[] = [];
    host.hooks.use.middleware('agent:turn:after', async (data, next) => {
      await next();
      outcomes.push(data.outcome);
    });

    const turn = host.agent.use.handleMessage({
      content: 'in-flight',
      sessionId: 'fp:stop-abort',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await new Promise<void>(r => setTimeout(r, 40));
    await app.stop();
    const atStop = [...outcomes];
    await turn;

    expect(lines.filter(line => line.includes('互相等'))).toEqual([]);
    expect(atStop, '停机返回时这一轮已经落定').toEqual(['interrupted']);
    expect(outcomes).toEqual(['interrupted']);
  });
  it('停机打断的一轮，会话管理记下的结局是 interrupted、带这一轮的事实并落盘：agent 先停下回合、通知到会话管理，会话管理才关', async () => {
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const mem = fakeMemory();
    app.bind({ provide }).provide.use(memory, mem as never);
    await app.plugins.register(createMockLLMPlugin({ latencyMs: 150, responses: [{ content: 'first' }] }));
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(agentPlugin, { systemPrompt: 'test bot', preferredModel: '' });
    await app.plugins.register(sessionManagerPlugin, {});
    await pluginsSettled(app);
    const host = app.bind({ agent: agentService, sessionManager });
    const { id } = await host.sessionManager.use.createSession({ name: '子会话' });
    const turn = host.agent.use.handleMessage({
      content: '一',
      sessionId: id,
      platform: 'webui',
      userId: 'u1',
      sessionType: 'private',
    });
    await new Promise<void>(r => setTimeout(r, 40));
    await app.stop();
    await turn;
    expect(mem.meta.get(id)?.lastTurn).toMatchObject({
      outcome: 'interrupted',
      origin: { platform: 'webui', userId: 'u1', people: [{ platform: 'webui', userId: 'u1' }] },
    });
  });

  it.each([
    ['模型插件装在 agent 之前', true],
    ['模型插件装在 agent 之后', false],
  ])('停机时 agent 在等模型输出（%s）：这一轮记成被打断，会话里不多一句出错', async (_, modelFirst) => {
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const model = hangingModel();
    if (modelFirst) await app.plugins.register(model.plugin);
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(sessionManagerPlugin, {});
    await app.plugins.register(agentPlugin, { systemPrompt: 'test bot', preferredModel: '' });
    if (!modelFirst) await app.plugins.register(model.plugin);
    await pluginsSettled(app);
    const host = app.bind({ hooks, events, agent: agentService });
    const outcomes: string[] = [];
    host.hooks.use.middleware('agent:turn:after', async (data, next) => {
      await next();
      outcomes.push(data.outcome);
    });
    const said: string[] = [];
    host.events.use.on('outbound:message', message => void said.push(String(message.content)));

    const turn = host.agent.use.handleMessage({
      content: '一',
      sessionId: 'fp:model-stop',
      platform: 'webui',
      userId: 'u1',
      sessionType: 'private',
    });
    await model.entered;
    await app.stop();
    await turn;

    expect(outcomes).toEqual(['interrupted']);
    expect(said).toEqual([]);
  });
});
