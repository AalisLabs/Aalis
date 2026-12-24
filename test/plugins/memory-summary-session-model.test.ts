import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent, type FollowUpAsk, type FollowUpReply } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import {
  DeniedError,
  estimateMsgTokens,
  estimateTextTokens,
  llm,
  TransientError,
} from '../../packages/api-llm/src/index.js';
import { compression, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive as archive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { todoList } from '../../packages/api-todo-list/src/index.js';
import { type App, type Logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memorySummary from '../../packages/plugin-memory-summary/src/index.js';
import messageArchive from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { BASE_TIMESTAMP, fakeSummaryLLM, shortening, sizedSummary, userLine } from '../fixtures/memory-summary.js';
import { holdStep } from '../helpers/hold-step.js';
import { settledFlag } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 「用会话的模型压缩」（按会话字段 compressWithSessionModel，缺省关）：开着且 agent 在场时，压缩请 agent 接着这个会话最近一次
// 请求问一句（followUp），末尾那条用户消息由 compose 写：在上文里的单位列成目录（编号、约多少 token、谁、时间、开头 30 字），
// 更早的照文字稿写在后面。更早的排在在上文里的之后、在上文里的一个都没有、或这条消息装不下时，这一次照原来的做法压，模型用
// compose 收到的会话的模型。agent 用替身：请求里有的存档消息缺省是活跃历史的后 4 条，会话的模型是另一个假模型。
// ════════════════════════════════════════════════════════════

const ID = memorySummary.name;
const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

/** 一条超过 30 字的正文 */
const long = (i: number) => `第 ${i} 条消息：${'内容'.repeat(20)}`;
/** seed 写下的各条的日期，目录里照跨年的写法 */
const DAY = '2001/1/2';
/** 时间戳写成本地时间的 HH:mm */
const clock = (ts: number | undefined) => {
  const d = new Date(ts ?? 0);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const shape = (m: Message) => ({ role: m.role, content: m.content });
const MARKER = { role: 'system', content: '对话已压缩' };

async function setup({
  config = {},
  withAgent = true,
}: {
  config?: Record<string, unknown>;
  withAgent?: boolean;
} = {}) {
  const infos: string[] = [];
  const logger: Logger = {
    debug() {},
    info: (...args: unknown[]) => void infos.push(args.map(String).join(' ')),
    warn() {},
    error() {},
    child: () => logger,
  };
  const { app, store } = hostedApp({ plugins: { [ID]: { summaryBudgetRatio: 0.5, ...config } } }, { logger });
  apps.push(app);
  await registerHubs(app);
  const summaryLLM = fakeSummaryLLM();
  const sessionLLM = fakeSummaryLLM({
    contextLength: 64_000,
    maxOutputTokens: 2000,
    reply: request => stub.direct(shortening(request)),
  });
  const host = app.bind({
    provide,
    events,
    hooks,
    memory,
    compression,
    sessionManager,
    sessionSettings,
    archive,
    services,
  });
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(messageArchive, { debugLogs: false });
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  host.provide.use(llm, summaryLLM.model);

  const asks: FollowUpAsk[] = [];
  const composed: Array<{ prompt: string; maxTokens: number }> = [];
  const stub = {
    /** 请求里有的存档消息 */
    inRequest: (history: Message[]): Message[] | Promise<Message[]> => history.slice(-4),
    room: 1_000_000,
    density: 1,
    reply: async (): Promise<FollowUpReply> => ({ content: '【保留原文】无\n【目标】ZZ 摘要', finishReason: 'stop' }),
    /** 会话的模型答本插件自己发的请求；shorten 为真时是缩短摘要的 */
    direct: async (_shorten: boolean) => 'SUMMARY-TEXT',
  };
  if (withAgent) {
    host.provide.use(agent, {
      async followUp(sessionId: string, ask: FollowUpAsk) {
        asks.push(ask);
        const history = await stub.inRequest(await host.memory.use.getHistory(sessionId, Infinity));
        composed.push(ask.compose({ history, model: sessionLLM.model, room: stub.room, density: stub.density }));
        return stub.reply();
      },
    } as never);
  }
  await registerFromDoc(app, store, memorySummary);
  if (app.plugins.getPlugin(ID)?.state !== 'active') throw new Error('plugin-memory-summary 未激活');

  const session = await host.sessionManager.use.createSession({ name: '本机会话' });
  const statuses: string[] = [];
  host.events.use.on('session:step', info => void statuses.push(info.status));
  /** 各条隔一分钟（存档写下的时间戳各不相同，直接写记忆时要自己给） */
  const seed = async (messages: Message[]) => {
    for (const [i, message] of messages.entries())
      await host.memory.use.saveMessage(session.id, { ...message, timestamp: BASE_TIMESTAMP + i * 60_000 });
    return host.memory.use.getHistory(session.id, Infinity);
  };
  const conversation = (count: number) =>
    seed(Array.from({ length: count }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: long(i) })));
  const active = () => host.memory.use.getHistory(session.id, Infinity);
  const summaryOf = async () => (await host.memory.use.getMetadata('summary', session.id))?.summary;
  return {
    host,
    session,
    summaryLLM,
    sessionLLM,
    asks,
    composed,
    stub,
    statuses,
    infos,
    seed,
    conversation,
    active,
    summaryOf,
    compress: (sessionId = session.id) => host.compression.use.compress(sessionId, { reason: 'manual' }),
    clear: () => host.hooks.use.run('memory:clear', { scope: 'session', sessionId: session.id, results: [] }),
  };
}

describe('plugin-memory-summary：用会话的模型压缩', () => {
  it('按会话字段：布尔，缺省关，高级，与自动压缩线同一档', () => {
    expect(memorySummary.configSchema?.compressWithSessionModel).toMatchObject({
      type: 'boolean',
      default: false,
      session: { prominence: 'advanced' },
    });
  });

  it('开关关着：不接着问，照原来的做法用 llm 服务挑的模型压', async () => {
    const s = await setup();
    await s.conversation(4);
    await s.compress();
    expect(s.asks).toEqual([]);
    expect(s.summaryLLM.requests).toHaveLength(1);
    expect((await s.active()).map(shape)).toEqual([MARKER]);
  });

  it('开关开着、agent 不在：照原来的做法压', async () => {
    const s = await setup({ config: { compressWithSessionModel: true }, withAgent: false });
    await s.conversation(4);
    await s.compress();
    expect(s.summaryLLM.requests).toHaveLength(1);
  });

  it('开关开着：接着问；在上文里的列成目录、不贴全文，更早的写成文字稿，挑中的编号原样留下，压成后归档、写分隔标记', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const history = await s.conversation(6);
    s.stub.reply = async () => ({ content: '【保留原文】#2 #5\n【目标】ZZ 摘要', finishReason: 'stop' });

    await s.compress();

    expect(s.summaryLLM.requests).toEqual([]);
    expect(s.sessionLLM.requests).toEqual([]);
    expect(s.asks).toHaveLength(1);
    expect(s.asks[0].purpose).toBe('摘要');
    expect(s.asks[0].signal?.aborted).toBe(false);
    const [{ prompt, maxTokens }] = s.composed;
    expect(maxTokens).toBe(2000);
    const toc = history
      .slice(2)
      .map(
        (m, i) =>
          `#${i + 3}〔约 ${estimateMsgTokens(m)} token〕${m.role === 'user' ? '用户' : '助手'} ${DAY} ${clock(m.timestamp)}：` +
          `${String(m.content).slice(0, 30)}…`,
      );
    const lines = prompt.split('\n');
    expect(lines.slice(lines.indexOf('目录：') + 1, lines.indexOf('目录：') + 5)).toEqual(toc);
    for (const m of history.slice(2)) expect(prompt).not.toContain(String(m.content));
    const earlier = prompt.slice(prompt.indexOf('以下是更早的对话（上文里没有）：'));
    expect(earlier).toContain(`#1〔约 ${estimateMsgTokens(history[0])} token〕${userLine(long(0))}`);
    expect(earlier).toContain(`#2〔约 ${estimateMsgTokens(history[1])} token〕助手: ${long(1)}`);
    expect(prompt.indexOf('目录：')).toBeLessThan(prompt.indexOf('以下是更早的对话'));
    expect(prompt).not.toContain('之前的摘要');

    expect(await s.summaryOf()).toBe('【目标】ZZ 摘要');
    expect((await s.active()).map(shape)).toEqual([shape(history[1]), shape(history[4]), MARKER]);
    expect(s.statuses).toEqual(['start', 'done']);
  });

  it('已有摘要：全文写在末尾那条消息里（上文开头的系统提示里那一份可能被裁掉），要求在它的同名小节上合并', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.host.memory.use.saveMetadata('summary', s.session.id, { summary: '<旧摘要的全文>' });
    await s.conversation(4);
    await s.compress();
    const [{ prompt }] = s.composed;
    expect(prompt).toContain('以下是之前的对话摘要：\n<旧摘要的全文>');
    expect(prompt).toContain('在之前摘要的同名小节上合并更新，旧内容里仍然成立的不要丢');
  });

  describe('末尾这条消息与输出至多能占的不够时', () => {
    /** 六条都在上文里。先不限地组一次，量出整条消息与目录各行多大 */
    const measured = async () => {
      const s = await setup({ config: { compressWithSessionModel: true } });
      s.stub.inRequest = history => history;
      await s.conversation(6);
      s.stub.reply = async () => {
        throw new TransientError({ i18n: 'test', key: 'k', source: '先不压' });
      };
      await s.compress().catch(() => {});
      const { prompt } = s.composed.pop()!;
      const lines = prompt.split('\n');
      const toc = lines.slice(lines.indexOf('目录：') + 1).filter(line => line.startsWith('#'));
      expect(toc).toHaveLength(6);
      const cost = (rows: string[]) => rows.reduce((sum, row) => sum + estimateTextTokens(row) + 1, 0);
      const sizeOf = (rest: string[]) => estimateMsgTokens({ role: 'user', content: rest.join('\n') });
      const others = lines.filter(line => line !== '目录：' && !toc.includes(line));
      /** 不列目录的整条消息，与只有目录标题的 */
      const [bare, titled] = [sizeOf(others), sizeOf([...others, '目录：', ''])];
      s.stub.reply = async () => ({ content: '【保留原文】#2 #5 #6\n【目标】ZZ 摘要', finishReason: 'stop' });
      const budget = Number(prompt.match(/摘要与保留的原文合计约 (\d+) tokens/)?.[1]);
      return { s, bare, titled, toc, cost, budget };
    };

    it.each([
      ['正好装得下两条', 0, 2],
      ['差一个 token，目录标题也占地方：少列一条', 1, 1],
    ])('目录只列装得下的最近几条，没列的不能保留：%s', async (_name, less, listed) => {
      const { s, titled, toc, cost } = await measured();
      s.stub.room = titled + 2000 + cost(toc.slice(-2)) - less;
      await s.compress();
      const [{ prompt, maxTokens }] = s.composed;
      expect(maxTokens).toBe(2000);
      expect(toc.filter(line => prompt.includes(line))).toEqual(toc.slice(-listed));
      expect((await s.active()).filter(m => m.role !== 'system')).toHaveLength(listed);
    });

    it('实占比估算多的，末尾这条照代理给的倍数算：同样的余量列得少', async () => {
      const { s, titled, toc, cost } = await measured();
      s.stub.room = titled * 2 + 2000 + cost(toc);
      s.stub.density = 2;
      await s.compress();
      const [{ prompt, maxTokens }] = s.composed;
      const listed = toc.filter(line => prompt.includes(line));
      expect(listed.length).toBeGreaterThan(0);
      expect((titled + cost(listed)) * 2 + maxTokens).toBeLessThanOrEqual(s.stub.room + 2);
    });

    it('再不够时一条不列，输出上限取余下的；余下的装不下摘要预算的一倍半才照原来的做法压', async () => {
      const { s, bare, budget } = await measured();
      const least = Math.ceil(budget * 1.5);
      s.stub.room = bare + least;
      await s.compress();
      const [{ prompt, maxTokens }] = s.composed;
      expect(maxTokens).toBe(least);
      expect(prompt).not.toContain('目录：');
      expect(s.sessionLLM.requests).toEqual([]);

      const short = await measured();
      short.s.stub.room = bare + least - 1;
      await short.s.compress();
      expect(short.s.composed).toEqual([]);
      expect(short.s.sessionLLM.requests).toHaveLength(1);
    });
  });

  it('目录里的「谁」：工具调用写工具名、正文是参数，通知写通知；正文的空白并成一个空格', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    s.stub.inRequest = history => history;
    const call = { id: 'c1', type: 'function' as const, function: { name: 'probe_x', arguments: '{"q":"天气"}' } };
    const history = await s.seed([
      { role: 'user', content: '在吗' },
      { role: 'assistant', content: null, toolCalls: [call] },
      { role: 'tool', toolCallId: 'c1', content: '晴' },
      { role: 'notice', content: '有人\n进群' },
      {
        role: 'assistant',
        content: '{"reply":"在的"}',
        metadata: { [WellKnownMetadataKeys.VisibleContent]: '在的' },
      },
      { role: 'assistant', content: `好的。${'说明'.repeat(60)}` },
    ]);

    await s.compress();

    const [{ prompt }] = s.composed;
    const group = estimateMsgTokens(history[1]) + estimateMsgTokens(history[2]);
    expect(prompt).toContain(`〔约 ${group} token〕probe_x ${DAY} ${clock(history[1].timestamp)}：{"q":"天气"}`);
    expect(prompt).toContain(
      `〔约 ${estimateMsgTokens(history[3])} token〕通知 ${DAY} ${clock(history[3].timestamp)}：有人 进群`,
    );
    expect(prompt).toContain(`助手 ${DAY} ${clock(history[4].timestamp)}：在的`);
    expect(prompt).not.toContain('以下是更早的对话');
  });

  it('目录的时间带日期：同年写月日与时分，跨几天的分得出哪天', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 22, 13, 0) });
    const s = await setup({ config: { compressWithSessionModel: true } });
    for (const [day, content] of [
      [20, '前天'],
      [22, '今天'],
    ] as const) {
      const timestamp = new Date(2026, 11, day, 12, 30).getTime();
      await s.host.memory.use.saveMessage(s.session.id, { role: 'user', content, timestamp });
    }
    await s.compress();
    const [{ prompt }] = s.composed;
    expect(prompt).toContain('用户 12/20 12:30：前天');
    expect(prompt).toContain('用户 12/22 12:30：今天');
  });

  it('待办那一段写在最后，与全部单位的文字稿一起算进保留上限', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    s.host.provide.use(todoList, {
      get: async () => [{ id: 1, title: '写文档', status: 'in-progress' as const }],
      clear: async () => {},
    });
    const todo = '当前任务列表状态：\n- [in-progress] 写文档';
    const history = await s.conversation(6);
    await s.compress();
    const [{ prompt }] = s.composed;
    expect(prompt.endsWith(todo)).toBe(true);
    const added = history.reduce((sum, m) => {
      const line = m.role === 'user' ? userLine(m.content, clock(m.timestamp)) : `助手: ${m.content}`;
      return sum + estimateTextTokens(line);
    }, estimateTextTokens(todo));
    expect(prompt).toContain(`其中保留的原文合计不超过 ${Math.floor(0.5 * added)} tokens`);
  });

  it.each([1, 2])('上文含切分点后的第 %i 条消息时，只用会话模型普通压缩切分点之前的对话', async index => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const history = await s.seed([
      { role: 'user', content: '问题' },
      { role: 'user', content: '等待下一轮', metadata: { arrived: true } },
      { role: 'assistant', content: '切分点后的答复' },
    ]);
    s.stub.inRequest = () => [history[0], history[index]];
    await s.compress();
    expect(s.composed).toHaveLength(0);
    expect(s.sessionLLM.text()).toContain('问题');
    expect(s.sessionLLM.text()).not.toContain('切分点后的答复');
    expect(s.sessionLLM.text()).not.toContain('等待下一轮');
    expect(await s.summaryOf()).toBe('SUMMARY-TEXT');
    expect((await s.active()).map(shape)).toEqual([...history.slice(1).map(shape), MARKER]);
  });

  it.each([
    { same: false, count: 2 },
    { same: true, count: 2 },
    { same: true, count: 1 },
  ])('同毫秒两条消息逐条匹配，上文有 $count 条，正文相同为 $same', async ({ same, count }) => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const first = { role: 'user' as const, timestamp: BASE_TIMESTAMP, content: `${'前文'.repeat(20)}第一条的末尾` };
    const second = same ? first : { role: 'assistant' as const, timestamp: BASE_TIMESTAMP, content: '回答' };
    await s.host.memory.use.appendEntries(
      s.session.id,
      [first, second].map(message => ({ message, archived: false })),
    );
    s.stub.inRequest = history => history.slice(-count);
    await s.compress();
    expect(s.composed).toHaveLength(1);
    expect(s.composed[0].prompt.match(/第一条的末尾/g) ?? []).toHaveLength(2 - count);
  });

  it.each([1, 2])('切分点两侧有同毫秒同正文的消息，上文含 %i 条时按条数识别越界', async count => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const msg = { role: 'user' as const, content: '问', timestamp: BASE_TIMESTAMP };
    await s.host.memory.use.saveMessage(s.session.id, msg);
    await s.host.memory.use.saveMessage(s.session.id, { ...msg, metadata: { arrived: true } });
    s.stub.inRequest = history => history.slice(0, count);
    await s.compress();
    expect(await s.summaryOf()).toBe(count === 1 ? '【目标】ZZ 摘要' : 'SUMMARY-TEXT');
    expect((await s.active()).map(shape)).toEqual([shape(msg), MARKER]);
  });

  it.each([false, true])('上文含保留原文前后已归档的消息时仍可续问（有待处理输入 %s）', async waiting => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const history = await s.seed([
      { role: 'user', content: '已归档的问题' },
      { role: 'assistant', content: '保留的答复' },
      { role: 'user', content: '已归档的追问' },
      ...(waiting ? [{ role: 'user' as const, content: '等待下一轮', metadata: { arrived: true } }] : []),
    ]);
    await s.host.memory.use.archiveSpan(s.session.id, { count: 3, keep: [1] });
    s.stub.inRequest = () => history.slice(0, 3);
    await s.compress();
    expect(s.composed).toHaveLength(1);
    expect(await s.summaryOf()).toBe('【目标】ZZ 摘要');
  });

  it('同毫秒多出的消息已归档，切分点在更晚的位置时照常续问', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const msg = { role: 'user' as const, content: '问', timestamp: BASE_TIMESTAMP };
    await s.host.memory.use.saveMessage(s.session.id, msg);
    await s.host.memory.use.saveMessage(s.session.id, msg);
    const history = await s.active();
    await s.host.memory.use.archiveSpan(s.session.id, { count: 1, keep: [] });
    s.stub.inRequest = () => history;
    await s.compress();
    expect(await s.summaryOf()).toBe('【目标】ZZ 摘要');
  });

  async function withBackfill(content: string, offset: number) {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.seed([{ role: 'user', content: '第一条' }]);
    s.stub.inRequest = async () => {
      await s.host.archive.use.backfillIncoming!(s.session.id, [
        { message: { sessionId: s.session.id, platform: 'webui', content }, at: BASE_TIMESTAMP + offset },
      ]);
      return s.active();
    };
    return s;
  }

  it('快照全部入选后补记的消息早于压缩开始时间，续问上文含它时只普通压缩快照', async () => {
    const s = await withBackfill('后来补入', 1);
    await s.compress();
    expect(s.composed).toHaveLength(0);
    expect(s.sessionLLM.text()).toContain('第一条');
    expect(s.sessionLLM.text()).not.toContain('后来补入');
    expect(await s.summaryOf()).toBe('SUMMARY-TEXT');
    expect((await s.active()).map(m => m.content)).toEqual(['后来补入', MARKER.content]);
  });

  it('补记插入快照前部时，普通压缩只看快照，归档核对发现错位就回滚', async () => {
    const s = await withBackfill('补记', -1);
    await expect(s.compress()).rejects.toThrow('历史被改动');
    expect(s.composed).toHaveLength(0);
    expect(s.sessionLLM.text()).toContain('第一条');
    expect(s.sessionLLM.text()).not.toContain('补记');
    expect(await s.summaryOf()).toBeUndefined();
    expect((await s.active()).map(m => m.content)).toEqual(['补记', '第一条']);
  });

  it('快照末条所在的同一毫秒追加消息时，续问上文超出快照条数就走普通压缩', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const [msg] = await s.seed([{ role: 'user', content: '同毫秒' }]);
    s.stub.inRequest = async () => {
      await s.host.memory.use.saveMessage(s.session.id, msg);
      return s.active();
    };
    await s.compress();
    expect(s.composed).toHaveLength(0);
    expect(await s.summaryOf()).toBe('SUMMARY-TEXT');
    expect((await s.active()).map(shape)).toEqual([shape(msg), MARKER]);
  });

  it('快照之后写入的消息出现在续问上文时只压快照里的对话', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(2);
    s.stub.inRequest = async () => {
      await s.host.memory.use.saveMessage(s.session.id, { role: 'assistant', content: '稍后到达的答复' });
      return s.active();
    };
    await s.compress();
    expect(s.composed).toHaveLength(0);
    expect(s.sessionLLM.text()).not.toContain('稍后到达的答复');
    expect(await s.summaryOf()).toBe('SUMMARY-TEXT');
    expect((await s.active()).map(m => m.content)).toContain('稍后到达的答复');
  });

  const fallbacks: Array<[string, (s: Awaited<ReturnType<typeof setup>>) => void, string]> = [
    [
      '更早的排在在上文里的之后',
      s => {
        s.stub.inRequest = history => history.slice(0, 4);
      },
      '请求之后还有要压的对话',
    ],
    [
      '在上文里的一个都没有',
      s => {
        s.stub.inRequest = () => [];
      },
      '请求里没有要压的对话',
    ],
    [
      '末尾这条消息装不下',
      s => {
        s.stub.room = 10;
      },
      '请求里装不下压缩的要求',
    ],
  ];

  it.each(fallbacks)('%s：这一次照原来的做法压，模型用会话的模型，日志写明原因', async (_name, arrange, reason) => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(6);
    arrange(s);

    await s.compress();

    expect(s.asks).toHaveLength(1);
    expect(s.summaryLLM.requests).toEqual([]);
    expect(s.sessionLLM.requests).toHaveLength(1);
    expect(String(s.sessionLLM.requests[0].messages[0].content)).toMatch(/^你是对话摘要助手/);
    expect(await s.summaryOf()).toBe('SUMMARY-TEXT');
    expect((await s.active()).map(shape)).toEqual([MARKER]);
    expect(s.infos.filter(line => line.includes('接着会话的上下文没压成'))).toEqual([
      expect.stringContaining(`（${reason}）`),
    ]);
  });

  it('读取待办时清空会话，不再向会话模型续问', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(4);
    s.host.provide.use(todoList, {
      async get() {
        await s.clear();
        return [];
      },
      async clear() {},
    });
    await expect(s.compress()).rejects.toThrow('清空');
    expect(s.asks).toHaveLength(0);
  });

  it('清理等待续问的边界读取，读取完成后不发起续问', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(2);
    const store = s.host.services.use.get(memory)!;
    const gate = holdStep();
    const read = store.readEntries.bind(store);
    store.readEntries = async (...args) => {
      await gate.wait();
      return read(...args);
    };
    const pending = expect(s.compress()).rejects.toThrow('清空');
    await gate.entered;
    const clearing = s.clear();
    const cleared = settledFlag(clearing);
    await new Promise(resolve => setTimeout(resolve, 0));
    const early = cleared();
    gate.release();
    await Promise.all([pending, clearing]);
    expect(early).toBe(false);
    expect(s.asks).toHaveLength(0);
  });

  it('续问组装上文时清空会话，不再把压缩请求交给模型', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(4);
    s.stub.inRequest = async messages => {
      await s.clear();
      return messages;
    };
    await expect(s.compress()).rejects.toThrow(/^压缩期间会话被清空或回滚$/);
    expect(s.asks).toHaveLength(1);
    expect(s.composed).toHaveLength(0);
  });

  it('请求期间会话被清空：没压成，不写摘要', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(4);
    s.stub.reply = async () => {
      await s.clear();
      return { content: '已截断', finishReason: 'length' };
    };
    await expect(s.compress()).rejects.toThrow('压缩期间会话被清空或回滚');
    expect(await s.summaryOf()).toBeUndefined();
    expect(s.statuses).toEqual(['start', 'error']);
  });

  it('接着问的请求模型服务没收下（如比算的长）：这一次照原来的做法用会话的模型压', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(4);
    s.stub.reply = async () => {
      throw new Error('ZZ-TOO-LONG');
    };
    await s.compress();
    expect(await s.summaryOf()).toBeDefined();
    expect(s.sessionLLM.requests).toHaveLength(1);
    expect(s.summaryLLM.requests).toEqual([]);
    expect(s.statuses).toEqual(['start', 'done']);
  });

  it('接着问写完的摘要太长：用会话的模型另发一次请求缩短，存短的那一份', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(4);
    s.stub.reply = async () => ({ content: `${sizedSummary(3000, '写好的')}\n【保留原文】#4`, finishReason: 'stop' });
    s.stub.direct = async () => sizedSummary(500, '短的');

    await s.compress();

    expect(s.sessionLLM.requests.map(shortening)).toEqual([true]);
    expect(s.sessionLLM.text()).toContain('写好的');
    expect(s.summaryLLM.requests).toEqual([]);
    expect(await s.summaryOf()).toBe(sizedSummary(500, '短的'));
    expect((await s.active()).map(m => m.content)).toEqual([long(3), MARKER.content]);
  });

  it('已有的摘要太长：不接着问，用会话的模型先缩短它、再照原来的做法合并', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(4);
    await s.host.memory.use.saveMetadata('summary', s.session.id, { summary: sizedSummary(3000, '旧的') });
    s.stub.direct = async shorten => (shorten ? sizedSummary(500, '短的') : '【目标】ZZ-MERGED\n【保留原文】无');

    await s.compress();

    expect(s.composed).toEqual([]);
    expect(s.sessionLLM.requests.map(shortening)).toEqual([true, false]);
    expect(s.sessionLLM.text()).toContain(`以下是之前的对话摘要：\n${sizedSummary(500, '短的')}`);
    expect(s.summaryLLM.requests).toEqual([]);
    expect(await s.summaryOf()).toBe('【目标】ZZ-MERGED');
  });

  it('缩短接着问写完的摘要途中会话被清空：没压成，不写摘要', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    await s.conversation(4);
    s.stub.reply = async () => ({ content: sizedSummary(3000, '写好的'), finishReason: 'stop' });
    s.stub.direct = async () => {
      await s.clear();
      return sizedSummary(500, '短的');
    };
    await expect(s.compress()).rejects.toThrow('压缩期间会话被清空或回滚');
    expect(await s.summaryOf()).toBeUndefined();
  });

  it('接着问时一时的失败（限速、断开）：没压成，什么都不动，报 error', async () => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const history = await s.conversation(4);
    s.stub.reply = async () => {
      throw new Failure({ i18n: 'test', key: 'k', source: 'ZZ-DOWN' });
    };
    await expect(s.compress()).rejects.toThrow('摘要模型调用失败：ZZ-DOWN');
    expect(s.sessionLLM.requests).toEqual([]);
    expect(await s.summaryOf()).toBeUndefined();
    expect(await s.active()).toEqual(history);
    expect(s.statuses).toEqual(['start', 'error']);
  });

  it.each([
    [
      '在输出上限处停下',
      { content: '【保留原文】无\n【目标】半截', finishReason: 'length' as const },
      '输出上限处停下',
    ],
    ['要求调用工具', { content: '我先查一下', finishReason: 'tool_calls' as const }, '空内容'],
    ['摘要为空', { content: '【保留原文】无', finishReason: 'stop' as const }, '空内容'],
  ])('%s：没压成，什么都不动', async (_name, reply, reason) => {
    const s = await setup({ config: { compressWithSessionModel: true } });
    const history = await s.conversation(4);
    s.stub.reply = async () => reply;
    await expect(s.compress()).rejects.toThrow(reason);
    expect(await s.summaryOf()).toBeUndefined();
    expect(await s.active()).toEqual(history);
  });

  it('按会话覆盖：全局关、这个会话开时接着问，别的会话照原来的做法', async () => {
    const s = await setup();
    await s.host.sessionSettings.use.update(
      { sessionId: s.session.id },
      { plugin: ID, key: 'compressWithSessionModel', value: true },
    );
    await s.conversation(4);
    await s.compress();
    expect(s.asks).toHaveLength(1);
    expect(s.summaryLLM.requests).toEqual([]);

    const other = await s.host.sessionManager.use.createSession({ name: '别的会话' });
    await s.host.memory.use.saveMessage(other.id, { role: 'user', content: '别的' });
    await s.compress(other.id);
    expect(s.asks).toHaveLength(1);
    expect(s.summaryLLM.requests).toHaveLength(1);
  });
});

it('上文只含同一时间戳的初稿时，普通压缩收到补写后的正文', async () => {
  const s = await setup({ config: { compressWithSessionModel: true, summaryBudgetRatio: 0 } });
  const history = await s.seed([{ role: 'assistant', content: '图片' }]);
  s.stub.inRequest = () => history;
  await s.host.memory.use.replaceMessageAt(s.session.id, BASE_TIMESTAMP, '图片，识别内容为青铜器', {});
  await s.compress();
  expect(s.composed).toHaveLength(0);
  expect(s.sessionLLM.text()).toContain('青铜器');
  expect(await s.active()).toEqual([expect.objectContaining(MARKER)]);
});

it('请求正文带时间标注时，未改写的用户消息仍在上文里', async () => {
  const s = await setup({ config: { compressWithSessionModel: true } });
  await s.conversation(1);
  s.stub.inRequest = ([m]) => [{ ...m, content: `(2001/1/2 03:04) ${m.content}` }];
  await s.compress();
  expect(s.composed).toHaveLength(1);
});

it('上文里工具调用相同但结果已改写时，整个工具回合交给普通压缩', async () => {
  const s = await setup({ config: { compressWithSessionModel: true } });
  const history = await s.seed([
    {
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'c', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
    },
    { role: 'tool', toolCallId: 'c', content: '改写后结果' },
  ]);
  s.stub.inRequest = () => [history[0], { ...history[1], content: '初稿' }];
  await s.compress();
  expect(s.composed).toEqual([]);
  expect(s.sessionLLM.text()).toContain('改写后结果');
});
