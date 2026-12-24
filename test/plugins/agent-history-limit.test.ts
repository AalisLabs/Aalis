import { afterEach, describe, expect, it } from 'vitest';
import { agent as agentService, type TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatModelRequest, type ChatResponse, estimateMsgTokens } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import {
  isSessionSettingsError,
  type SessionSettingsLayer,
  sessionSettings,
} from '../../packages/api-session-settings/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { LogHub } from '../../packages/schema-log/src/index.js';
import {
  formatTimeLabel,
  type Message,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { callTool } from '../fixtures/step-llm.js';

// ════════════════════════════════════════════════════════════
// 条数线 historyLimit 是 agent 的按会话字段：发给模型的会话历史不超过这么多条，超过时一次丢掉最早的半条线，之后照常
// 累积到线再丢一段（起点只由活跃条数与条数线算出），也是摘要插件按条数压缩的线；0 或哪一层都没设时发全部活跃历史。
// 条数只数对话消息：事件标记（回合记录、压缩分隔线等 CONTROL_KINDS）不发给模型，也不占条数。
// 真实回合与 token:request 的快照都按会话取、按同一个起点切。用量事件的 historyMessages 是这一轮开头会话的活跃条数
// （含当前这条消息与没发给模型的部分）加本回合追加的工具调用与结果，快照只有活跃条数。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_history_probe';
const callProbe = callTool(PROBE, {}, 'call-1');
/** 旧消息的正文是「zz-old 序号」 */
const OLD = /zz-old \d+/;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function boot(responses: ChatResponse[] = [{ content: '好' }]) {
  const logs: string[] = [];
  const logHub = new LogHub();
  logHub.onEntry(entry => void logs.push(entry.message));
  const { app } = hostedApp({ logLevel: 'warn' }, { logHub });
  apps.push(app);
  await registerHubs(app);
  const recorder: ChatModelRequest[] = [];
  await app.plugins.register(createMockLLMPlugin({ contextLength: 1_000_000, responses, recorder }));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  for (const name of [toolsPlugin.name, sessionManagerPlugin.name, sessionSettingsPlugin.name, agentPlugin.name]) {
    expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  }
  const host = app.bind({ agent: agentService, tools, events, memory, sessionManager, sessionSettings });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => 'ok',
  });
  const usages: TokenUsageEvent[] = [];
  host.events.use.on('token:usage', event => void usages.push(event));
  let asked = 0;
  const ask = (sessionId: string, platform = 'webui') =>
    host.agent.use.handleMessage({ content: `在吗 ${++asked}`, sessionId, platform, userId: 'u1' });
  /** 存 n 条旧消息，时间早于这一轮 */
  const seed = async (sessionId: string, n: number) => {
    const store = host.memory.use;
    for (let i = 0; i < n; i++) {
      await store.saveMessage(sessionId, {
        role: i % 2 ? 'assistant' : 'user',
        content: `zz-old ${i}`,
        timestamp: 1000 + i,
      });
    }
  };
  /** 一次模型请求里的旧消息（用户消息带着时间标注，只取标记） */
  const oldIn = (request: ChatModelRequest | undefined) =>
    (request?.messages ?? []).flatMap(m => String(m.content ?? '').match(OLD) ?? []);
  /** 一次模型请求里发出的历史：去掉系统消息与当前这条 */
  const historyIn = (request: ChatModelRequest | undefined) =>
    (request?.messages ?? []).filter(m => m.role !== 'system').slice(0, -1);
  /** 写条数线：会话（不在表里先建档）或一层 */
  const limit = async (at: string | SessionSettingsLayer, value: number) => {
    if (typeof at === 'string') await host.sessionManager.use.ensureSession(at);
    const target = typeof at === 'string' ? { sessionId: at } : { layer: at };
    await host.sessionSettings.use.update(target, { plugin: agentPlugin.name, key: 'historyLimit', value });
  };
  return { host, sm: host.sessionManager.use, recorder, usages, logs, ask, seed, oldIn, historyIn, limit };
}

describe('按会话字段 historyLimit', () => {
  it('写 0 与 300 写得进，写 -1 与 1.5 被拒', async () => {
    const { sm, limit } = await boot();
    const owner = await sm.createSession({ name: '本机会话' });
    for (const value of [0, 300]) {
      await limit({ scope: 'global' }, value);
      await limit(owner.id, value);
    }
    for (const value of [-1, 1.5]) {
      for (const at of [{ scope: 'global' } as const, owner.id]) {
        const err = await limit(at, value).catch((e: unknown) => e);
        expect(isSessionSettingsError(err), String(value)).toBe(true);
      }
    }
  });
});

describe('按会话的条数线读历史', () => {
  it('模型请求里只有补回的用户消息标注漏收，存档正文不变', async () => {
    const { host, recorder, ask, historyIn } = await boot();
    const sessionId = 'zz-ctx-backfill';
    const timestamp = new Date(2001, 11, 7, 21, 56).getTime();
    await host.memory.use.saveMessage(sessionId, {
      role: 'user',
      content: '漏收的提问',
      timestamp,
      metadata: { [WellKnownMetadataKeys.Backfilled]: true },
    });
    await host.memory.use.saveMessage(sessionId, { role: 'user', content: '普通提问', timestamp: timestamp + 60_000 });
    const labeled = '(2001/12/7 21:58) 已有标注';
    await host.memory.use.saveMessage(sessionId, { role: 'user', content: labeled, timestamp: timestamp + 120_000 });

    await ask(sessionId);

    const history = historyIn(recorder[0]);
    expect(history.map(m => m.content)).toEqual([
      '(2001/12/7 21:56 漏收) 漏收的提问',
      '(2001/12/7 21:57) 普通提问',
      labeled,
    ]);
    const stored = await host.memory.use.getHistory(sessionId, Infinity);
    expect(stored[0].content).toBe('漏收的提问');
    expect(history[2]).toEqual(stored[2]);
    expect(history[2]).not.toBe(stored[2]);
  });

  it('设为 N：超过时按半条线成段丢弃；historyMessages 是活跃条数（含当前这条），再加本回合追加的工具调用与结果', async () => {
    const { recorder, usages, ask, seed, oldIn, limit } = await boot([callProbe, { content: '查好了' }]);
    await seed('zz-ctx-five', 30);
    await limit('zz-ctx-five', 5);
    await ask('zz-ctx-five');

    // 活跃 31 条，条数线 5、半条线 3：从第 27 条发起
    expect(oldIn(recorder[0])).toEqual([27, 28, 29].map(i => `zz-old ${i}`));
    expect(usages.map(u => u.historyMessages)).toEqual([31, 33]);
  });

  it('只数对话消息：条数线 50、活跃历史里夹着 20 条回合记录，发给模型的仍是 50 条对话消息，快照同一口径', async () => {
    const { host, recorder, usages, ask, oldIn, historyIn, limit } = await boot();
    const SESSION = 'zz-ctx-markers';
    // 49 条旧消息，前 40 条每两条之后跟一条没有回复的一轮留下的回合记录
    for (let i = 0; i < 49; i++) {
      await host.memory.use.saveMessage(SESSION, {
        role: i % 2 ? 'assistant' : 'user',
        content: `zz-old ${i}`,
        timestamp: 1000 + 2 * i,
      });
      if (i < 40 && i % 2) {
        await host.memory.use.saveMessage(SESSION, {
          role: 'system',
          kind: WellKnownKinds.EventMarker,
          content: '',
          timestamp: 1001 + 2 * i,
        });
      }
    }
    await limit(SESSION, 50);

    await host.events.use.emit('token:request', { sessionId: SESSION });
    expect(usages.at(-1)?.historyMessages).toBe(49);

    // 加上这一轮的输入共 50 条对话消息，到线不超线：一条不丢
    await ask(SESSION);
    expect(oldIn(recorder[0])).toHaveLength(49);
    expect(historyIn(recorder[0])).toHaveLength(49);
    expect(usages.at(-1)?.historyMessages).toBe(50);
  });

  it('全局层、平台档与会话自己的设置按层生效；没有出生平台的会话按入口平台选平台档', async () => {
    const { sm, recorder, ask, seed, historyIn, limit } = await boot();
    const owner = await sm.createSession({ name: '本机会话' });
    await seed(owner.id, 30);
    const sentOn = async (platform: string) => {
      await ask(owner.id, platform);
      return historyIn(recorder.at(-1)).length;
    };

    // 每轮落两条，四轮开头的活跃条数是 31、33、35、37
    await limit({ scope: 'global' }, 20);
    expect(await sentOn('webui')).toBe(10);

    await limit({ scope: 'platform', platform: 'webui' }, 10);
    expect([await sentOn('webui'), await sentOn('cli')]).toEqual([7, 14]);

    await limit(owner.id, 5);
    expect(await sentOn('webui')).toBe(3);
  });

  it('起点落在工具调用组中间：组首连同结果一起丢，不告警', async () => {
    const { host, recorder, logs, ask, oldIn, historyIn, limit } = await boot();
    const SESSION = 'zz-ctx-tool-edge';
    const call = { id: 'call-old', type: 'function' as const, function: { name: PROBE, arguments: '{}' } };
    for (let i = 0; i < 9; i++) {
      const timestamp = 1000 + i;
      await host.memory.use.saveMessage(
        SESSION,
        i === 5
          ? { role: 'assistant', content: null, toolCalls: [call], timestamp }
          : i === 6
            ? { role: 'tool', content: 'ok', toolCallId: call.id, timestamp }
            : { role: i % 2 ? 'assistant' : 'user', content: `zz-old ${i}`, timestamp },
      );
    }
    await limit(SESSION, 6);
    await ask(SESSION);

    // 加上这一轮的入站共 10 条，条数线 6、半条线 3：起点 6 正是第 5 条调用的结果
    expect(oldIn(recorder[0])).toEqual(['zz-old 7', 'zz-old 8']);
    expect(historyIn(recorder[0]).some(m => m.role === 'tool' || m.toolCalls)).toBe(false);
    expect(logs.filter(message => message.includes('对不上调用的工具结果'))).toEqual([]);
  });

  it('起点对齐只丢切开的那一组留下的结果：之后不在任何组里的结果与起点无关，照旧由清洗跳过，只在真实回合告警', async () => {
    const { host, recorder, logs, ask, historyIn, limit } = await boot();
    const SESSION = 'zz-ctx-tool-loose';
    const call = (id: string) => ({ id, type: 'function' as const, function: { name: PROBE, arguments: '{}' } });
    const stored = Array.from(
      { length: 12 },
      (_, i): Message => ({
        role: i % 2 ? 'assistant' : 'user',
        content: `zz-old ${i}`,
        timestamp: 1000 + i,
      }),
    );
    stored[5] = { role: 'assistant', content: null, toolCalls: [call('call-5')], timestamp: 1005 };
    stored[6] = { role: 'tool', content: 'zz-result 6', toolCallId: 'call-5', timestamp: 1006 };
    stored[8] = { role: 'assistant', content: null, toolCalls: [call('call-8')], timestamp: 1008 };
    stored[9] = { role: 'tool', content: 'zz-result 9', toolCallId: 'call-8', timestamp: 1009 };
    stored[10] = { role: 'tool', content: 'zz-result 10', toolCallId: 'call-gone', timestamp: 1010 };
    for (const message of stored) await host.memory.use.saveMessage(SESSION, message);
    await limit(SESSION, 12);
    // 快照同一个读法、同样跳过，但不记日志：WebUI 订阅、重连、压缩完成都会要一份快照
    await host.events.use.emit('token:request', { sessionId: SESSION });
    await ask(SESSION);

    // 加上这一轮的入站共 13 条，条数线 12、半条线 6：起点 6 是第 5 条调用的结果，第 10 条是组外的结果
    expect(
      historyIn(recorder[0]).map(m => (m.toolCalls ? 'call' : String(m.content).match(/zz-\w+ \d+/)?.[0])),
    ).toEqual(['zz-old 7', 'call', 'zz-result 9', 'zz-old 11']);
    expect(logs.filter(message => message.includes('对不上调用的工具结果'))).toEqual([
      expect.stringContaining('已跳过 1 条'),
    ]);
  });

  it('执行当中进程退出、没写下结果的调用照样在上文里：有结果的带结果，没有的写明可能执行过，她不当没做过再做一遍', async () => {
    const { host, recorder, logs, ask, historyIn } = await boot();
    const SESSION = 'zz-ctx-tool-partial';
    const call = (id: string) => ({ id, type: 'function' as const, function: { name: PROBE, arguments: '{"n":1}' } });
    const stored: Message[] = [
      { role: 'user', content: 'zz-old 0', timestamp: 1000 },
      { role: 'assistant', content: '这就发', toolCalls: [call('call-1')], timestamp: 1001 },
      { role: 'user', content: 'zz-old 2', timestamp: 1002 },
      { role: 'assistant', content: null, toolCalls: [call('call-3'), call('call-4')], timestamp: 1003 },
      { role: 'tool', content: 'zz-result 4', toolCallId: 'call-4', timestamp: 1004 },
      { role: 'user', content: 'zz-old 5', timestamp: 1005 },
    ];
    for (const message of stored) await host.memory.use.saveMessage(SESSION, message);
    await ask(SESSION);

    const unknown = expect.stringContaining('可能已经执行');
    expect(historyIn(recorder[0])).toEqual([
      expect.objectContaining({ content: expect.stringContaining('zz-old 0') }),
      expect.objectContaining({ content: '这就发', toolCalls: [call('call-1')] }),
      { role: 'tool', toolCallId: 'call-1', content: unknown },
      expect.objectContaining({ content: expect.stringContaining('zz-old 2') }),
      expect.objectContaining({ toolCalls: [call('call-3'), call('call-4')] }),
      expect.objectContaining({ role: 'tool', toolCallId: 'call-4', content: 'zz-result 4' }),
      { role: 'tool', toolCallId: 'call-3', content: unknown },
      expect.objectContaining({ content: expect.stringContaining('zz-old 5') }),
    ]);
    expect(logs.filter(message => message.includes('历史'))).toEqual([]);
  });

  it('没设或设为 0 时读全部活跃历史：600 条全进上下文，快照同样', async () => {
    const { host, recorder, usages, ask, seed, oldIn, limit } = await boot();
    await seed('zz-ctx-all', 600);

    await host.events.use.emit('token:request', { sessionId: 'zz-ctx-all' });
    expect(usages.at(-1)?.historyMessages).toBe(600);

    await ask('zz-ctx-all');
    expect(oldIn(recorder.at(-1))).toHaveLength(600);
    expect(usages.at(-1)?.historyMessages).toBe(601);

    await limit('zz-ctx-all', 0);
    await ask('zz-ctx-all');
    expect(oldIn(recorder.at(-1))).toHaveLength(600);
  });

  it('快照按同一个起点切，historyMessages 是活跃条数，不带 turnId', async () => {
    const { host, usages, seed, limit } = await boot();
    await seed('zz-ctx-snapshot', 30);
    await limit('zz-ctx-snapshot', 5);
    await host.events.use.emit('token:request', { sessionId: 'zz-ctx-snapshot' });

    // 活跃 30 条，条数线 5、半条线 3：从第 27 条发起；与真实回合同一个读法，用户消息带时间标注
    const sent = (await host.memory.use.getHistory('zz-ctx-snapshot', Infinity))
      .slice(27)
      .map(m =>
        m.role === 'user' ? { ...m, content: `(${formatTimeLabel(m.timestamp ?? 0, Date.now())}) ${m.content}` } : m,
      );
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({
      historyMessages: 30,
      breakdown: { history: sent.reduce((sum, m) => sum + estimateMsgTokens(m), 0) },
    });
    expect(usages[0].turnId).toBeUndefined();
  });
});
