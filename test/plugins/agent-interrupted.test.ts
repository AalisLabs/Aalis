import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import {
  type ChatModelRequest,
  type ChatStreamChunk,
  LLMCapabilities,
  type LLMModel,
  llm,
  metered,
  retrying,
  TransientError,
} from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, type Logger, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { TextRef } from '../../packages/schema-i18n/src/index.js';
import {
  type IncomingMessage,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin, type MockLLMOptions } from '../fixtures/mock-llm.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 被打断的一轮：处理消息的插件停下时还在跑的一轮（停机、重载、停用），与模型请求瞬时失败（重试用尽，或流式交出一块之后断开）的
// 一轮，结局记成 interrupted，带一句原因；被人停下的照旧是 aborted，别的错误照旧是 error。历史里已有这一轮的输入或工具调用时
// 落一条被打断标记（kind 同停下标记，给下一轮的模型看）；断网的往会话发「[被打断] 原因」，停机的不发，reportOnly 的不发。
// 模型层重试等待期间被停下或停机，按请求的中止信号当场收尾，不等满重试的间隔
// ════════════════════════════════════════════════════════════

type TurnAfter = HookContextMap['agent:turn:after'];

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const text = (source: string): TextRef => ({ i18n: 'test', key: 'k', source });

async function boot(
  llmPlugin = createMockLLMPlugin({ responses: [{ content: '回复' }] }),
  logger: Logger = silentLogger(),
) {
  const app = new App({ logger });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(llmPlugin);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  expect(app.plugins.getPlugin(agentPlugin.name)?.state).toBe('active');
  const host = app.bind({ events, hooks, agent: agentService, memory });
  const ended: TurnAfter[] = [];
  host.hooks.use.middleware('agent:turn:after', async (data, next) => {
    ended.push({ ...data });
    await next();
  });
  const said: string[] = [];
  host.events.use.on('outbound:message', message => void said.push(String(message.content)));
  const history = (sessionId: string) => host.memory.use.getHistory(sessionId, 50);
  return { app, host, ended, said, history };
}

const ask = (sessionId: string, extra: Partial<IncomingMessage> = {}): IncomingMessage => ({
  content: '你好',
  sessionId,
  platform: 'webui',
  userId: 'u1',
  sessionType: 'private',
  ...extra,
});

/** 带停顿的模型：请求进来时 entered 落定，之后照常慢慢回 */
function slowModel(options: MockLLMOptions = {}) {
  const entered = deferred<void>();
  const plugin = createMockLLMPlugin({
    latencyMs: 200,
    responses: [{ content: '不该落下的回复' }],
    ...options,
    hold: () => {
      entered.resolve();
      return undefined;
    },
  });
  return { plugin, entered: entered.promise };
}

describe('停下 agent 时在跑的一轮记成被打断', () => {
  it('停机：结局 interrupted、带原因，不往会话发东西', async () => {
    const model = slowModel();
    const { app, host, ended, said } = await boot(model.plugin);
    const turn = host.agent.use.handleMessage(ask('zz:shutdown'));
    await model.entered;
    await app.stop();
    await turn;

    expect(ended.map(data => data.outcome)).toEqual(['interrupted']);
    expect(ended[0].error).toMatchObject({ i18n: '@aalis/plugin-agent' });
    expect(said).toEqual([]);
  });

  it('只停 agent：同样是 interrupted；历史里落被打断标记，不是停下标记', async () => {
    const model = slowModel();
    const { app, host, ended, said, history } = await boot(model.plugin);
    const sessionId = 'zz:unload';
    const turn = host.agent.use.handleMessage(ask(sessionId));
    await model.entered;
    await app.plugins.unload(agentPlugin.name);
    await turn;

    expect(ended.map(data => data.outcome)).toEqual(['interrupted']);
    expect(said).toEqual([]);
    const notes = (await history(sessionId)).filter(m => m.kind === WellKnownKinds.TurnStopped);
    expect(notes.map(m => String(m.content).slice(0, 5))).toEqual(['[被打断]']);
  });

  it('逐条处理期间停下 agent：同样是 interrupted', async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const { app, host, ended } = await boot();
    host.hooks.use.middleware('agent:input:before', async (_data, next) => {
      entered.resolve();
      await gate.promise;
      await next();
    });
    const turn = host.agent.use.handleMessage(ask('zz:preparing'));
    await entered.promise;
    const unloading = app.plugins.unload(agentPlugin.name);
    gate.resolve();
    await turn;
    await unloading;

    expect(ended.map(data => data.outcome)).toEqual(['interrupted']);
  });

  it('被人停下的照旧是 aborted，写的是停下标记', async () => {
    const model = slowModel();
    const { host, ended, history } = await boot(model.plugin);
    const sessionId = 'zz:stopped';
    const turn = host.agent.use.handleMessage(ask(sessionId));
    await model.entered;
    host.agent.use.abort(sessionId);
    await turn;

    expect(ended.map(data => data.outcome)).toEqual(['aborted']);
    expect(ended[0]).not.toHaveProperty('error');
    const notes = (await history(sessionId)).filter(m => m.kind === WellKnownKinds.TurnStopped);
    expect(notes.map(m => String(m.content).slice(0, 5))).toEqual(['[已停下]']);
  });

  it.each([
    ['agent 停下', (app: App) => app.plugins.unload(agentPlugin.name), [undefined, true]],
    [
      '有人叫停',
      async (app: App, sessionId: string) => app.bind({ agent: agentService }).agent.use.abort(sessionId),
      [undefined, undefined],
    ],
  ] as const)('%s时还在跑的工具：随 agent 停下一起中止的那一次，结果带 AgentStopped', async (_, stop, marks) => {
    const calls = ['quick', 'slow'].map(name => ({
      id: name,
      type: 'function' as const,
      function: { name, arguments: '{}' },
    }));
    const { app, host, history } = await boot(
      createMockLLMPlugin({ responses: [{ content: '', toolCalls: calls }, { content: '好了' }] }),
    );
    await app.plugins.register(sessionSettingsPlugin);
    await app.plugins.register(toolsPlugin);
    const running = deferred<void>();
    const handlers = {
      quick: async () => '做完了',
      slow: async (_args: Record<string, unknown>, { signal }: ToolCallContext) => {
        running.resolve();
        await new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }));
        return '中止了';
      },
    };
    for (const [name, handler] of Object.entries(handlers))
      app.bind({ tools }).tools.use.register({
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object', properties: {} } },
        },
        policy: { level: 0, confirm: false },
        handler,
      });
    const quickDone = deferred<void>();
    host.events.use.on('tool:execute', ({ toolName, phase }) => {
      if (toolName === 'quick' && phase === 'end') quickDone.resolve();
    });
    const sessionId = 'zz:tools';
    const turn = host.agent.use.handleMessage(ask(sessionId));
    await Promise.all([running.promise, quickDone.promise]);
    await stop(app, sessionId);
    await turn;

    const results = (await history(sessionId)).filter(({ role }) => role === 'tool');
    expect(results.map(({ metadata }) => metadata?.[WellKnownMetadataKeys.AgentStopped])).toEqual(marks);
  });
});

describe('模型请求瞬时失败的一轮记成被打断', () => {
  it('TransientError：结局 interrupted、带它的原因，往会话发「[被打断] 原因」，历史里落被打断标记', async () => {
    const reason = text('与模型服务的连接中途断开');
    const { host, ended, said, history } = await boot(createMockLLMPlugin({ throwOnce: new TransientError(reason) }));
    const sessionId = 'zz:transient';
    await host.agent.use.handleMessage(ask(sessionId));

    expect(ended.map(data => [data.outcome, data.error])).toEqual([['interrupted', reason]]);
    expect(said).toEqual(['[被打断] 与模型服务的连接中途断开']);
    const notes = (await history(sessionId)).filter(m => m.kind === WellKnownKinds.TurnStopped);
    expect(notes.map(m => String(m.content))).toEqual([expect.stringMatching(/^\[被打断\].*与模型服务的连接中途断开/)]);
  });

  it('别的错误照旧是 error，发「[错误] 原因」，不落标记', async () => {
    const { host, ended, said, history } = await boot(
      createMockLLMPlugin({
        responses: () => {
          throw new Error('别的错误');
        },
      }),
    );
    const sessionId = 'zz:error';
    await host.agent.use.handleMessage(ask(sessionId));

    expect(ended.map(data => [data.outcome, data.error])).toEqual([['error', '别的错误']]);
    expect(said).toEqual(['[错误] 别的错误']);
    expect((await history(sessionId)).filter(m => m.kind === WellKnownKinds.TurnStopped)).toEqual([]);
  });

  it('断网的记一条 warn，别的错误记 error', async () => {
    for (const [thrown, level, line] of [
      [new TransientError(text('断了')), 'warn', '这一轮被打断: 断了'],
      [new Error('坏了'), 'error', '处理消息失败: 坏了'],
    ] as const) {
      const lines: Array<[string, string]> = [];
      const log = (level: string) => (message: string) => void lines.push([level, message]);
      const logger: Logger = {
        debug: log('debug'),
        info: log('info'),
        warn: log('warn'),
        error: log('error'),
        child: () => logger,
      };
      const { host } = await boot(
        createMockLLMPlugin({
          responses: () => {
            throw thrown;
          },
        }),
        logger,
      );
      await host.agent.use.handleMessage(ask(`zz:log-${level}`));
      expect(lines.filter(([, message]) => message === line)).toEqual([[level, line]]);
    }
  });

  it('只转述的宿主通知那一轮遇到 TransientError：interrupted，不往会话发', async () => {
    const { host, ended, said } = await boot(createMockLLMPlugin({ throwOnce: new TransientError(text('断了')) }));
    await host.agent.use.handleMessage({
      content: '结果',
      sessionId: 'zz:report-only',
      platform: 'webui',
      source: 'zz:probe',
      people: [],
      hostNotice: { kind: 'zz-probe', reportOnly: true },
    });

    expect(ended.map(data => data.outcome)).toEqual(['interrupted']);
    expect(said).toEqual([]);
  });
});

describe('模型层重试等待期间被停下：按中止信号当场收尾', () => {
  /** 经 retrying 登记、每次都瞬时失败的模型；第一次重试开始等时 waiting 落定 */
  function failingModel() {
    const waiting = deferred<void>();
    const model: LLMModel = {
      id: 'failing',
      providerId: '@zz/failing-llm',
      contextLength: 8192,
      maxOutputTokens: 1024,
      capabilities: [LLMCapabilities.Chat, LLMCapabilities.Streaming],
      chat: async () => {
        throw new TransientError(text('连不上'));
      },
      // biome-ignore lint/correctness/useYield: 每次都在交出任何一块之前失败
      async *chatStream(_request: ChatModelRequest): AsyncIterable<ChatStreamChunk> {
        throw new TransientError(text('连不上'));
      },
    };
    const plugin = definePlugin({
      name: model.providerId,
      uses: { provide, events },
      apply: caps => {
        caps.events.use.on('session:step', step => {
          if (step.kind === 'llm-retry' && step.status === 'start') waiting.resolve();
        });
        caps.provide.use(llm, metered(retrying(model, caps.events.use), caps.events.use), {
          entryId: `${model.providerId}/${model.id}`,
        });
      },
    });
    return { plugin, waiting: waiting.promise };
  }

  it.each([
    [
      '停止键',
      'aborted',
      (app: App, sessionId: string) => app.bind({ agent: agentService }).agent.use.abort(sessionId),
    ],
    ['停机', 'interrupted', (app: App) => app.stop()],
  ] as const)('%s：不等满重试的间隔，结局 %s', async (_, outcome, stop) => {
    const model = failingModel();
    const { app, host, ended } = await boot(model.plugin);
    const sessionId = 'zz:retry-wait';
    const turn = host.agent.use.handleMessage(ask(sessionId));
    await model.waiting;
    const startedAt = Date.now();
    await stop(app, sessionId);
    await turn;

    expect(Date.now() - startedAt, '等满了重试的间隔').toBeLessThan(1_500);
    expect(ended.map(data => data.outcome)).toEqual([outcome]);
  });
});
