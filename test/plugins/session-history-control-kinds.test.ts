import { afterEach, describe, expect, it, vi } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionHistory } from '../../packages/api-session-history/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import sessionTools from '../../packages/plugin-tool-session/src/index.js';
import { type Message, WellKnownKinds, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 读会话历史给模型（session-history 服务，session_get_history 与 onebot_get_session_history 都经它）：事件标记
// （CONTROL_KINDS，如压缩分隔线、指令的回复）不是对话内容，不交给模型；按条数读与按时间区间读都一样。按条数读时多读一段
// 再去掉它们，取最后 limit 条；还是没凑满、又确实略去了记录时，结果写明略去了几条。她的回复是结构化输出的信封时交可见正文，
// 每条截断按可见正文算；交回的时刻写成本地时间，与历史里每句话前的时间标注同一种写法。
// ════════════════════════════════════════════════════════════

const SESSION = 'onebot:10000:group:20001';
const marker = (timestamp: number): Message => ({
  role: 'system',
  kind: WellKnownKinds.EventMarker,
  content: '指令列表',
  metadata: { source: 'command' },
  timestamp,
});
const STORED: Message[] = [
  { role: 'user', content: '/help', timestamp: 1 },
  marker(2),
  { role: 'assistant', content: '在', timestamp: 3 },
];

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 存档里活跃的是 stored、已归档的是 archived（都按时间升序，归档的在前），按条数读取最后 limit 条；返回 session_get_history
 * 的结果
 */
async function readHistory(
  args: Record<string, unknown>,
  stored = STORED,
  archived: Message[] = [],
  config: Record<string, unknown> = {},
) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide });
  const handlers = new Map<string, RegisteredTool['handler']>();
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  host.provide.use(memory, {
    getHistory: async (_sessionId: string, limit: number) => stored.slice(-limit),
    getFullHistory: async (_sessionId: string, limit: number) => [...archived, ...stored].slice(-limit),
    readEntries: async (_sessionId: string, { after = 0 }: { after?: number }) =>
      [...archived, ...stored]
        .filter(({ timestamp }) => (timestamp ?? Infinity) > after)
        .map(message => ({ message, archived: false })),
  } as never);
  await app.plugins.register(sessionTools, config);
  const handler = handlers.get('session_get_history');
  if (!handler) throw new Error('session_get_history 未注册');
  return JSON.parse(
    (await handler({ sessionId: SESSION, ...args }, toolContext({ sessionId: SESSION, platform: 'onebot' }))) as string,
  );
}

const said = (result: { messages: { role: string; content: string }[] }) =>
  result.messages.map(message => [message.role, message.content]);

describe('session-history：事件标记不交给模型', () => {
  it.each([
    ['按条数', {}],
    ['按时间区间', { since: 0 }],
  ])('%s读：只有提问与回复', async (_label, args) => {
    expect(said(await readHistory(args))).toEqual([
      ['user', '/help'],
      ['assistant', '在'],
    ]);
  });

  it('按条数读：最近 limit 条里有事件标记时多读一段，凑满 limit 条对话', async () => {
    const stored: Message[] = [
      { role: 'user', content: '早', timestamp: 1 },
      { role: 'assistant', content: '早上好', timestamp: 2 },
      { role: 'user', content: '/help', timestamp: 3 },
      marker(4),
      { role: 'assistant', content: '在', timestamp: 5 },
    ];
    const result = await readHistory({ limit: 3 }, stored);
    expect(said(result)).toEqual([
      ['assistant', '早上好'],
      ['user', '/help'],
      ['assistant', '在'],
    ]);
    expect(result).toMatchObject({ count: 3, limit: 3 });
    expect(result).not.toHaveProperty('omittedNonConversation');
  });

  it('按条数读：多读也凑不满、又略去了事件标记时，结果写明略去的条数；没略去的不写', async () => {
    const stored: Message[] = [{ role: 'user', content: '/help', timestamp: 1 }, marker(2), marker(3)];
    expect(await readHistory({ limit: 5 }, stored)).toMatchObject({ count: 1, omittedNonConversation: 2 });
    expect(await readHistory({ limit: 5 }, stored.slice(0, 1))).not.toHaveProperty('omittedNonConversation');
  });
});

describe('session-history：含不含归档', () => {
  const archived: Message[] = [{ role: 'user', content: '归档的', timestamp: 0 }];

  it('按条数读：include_archived 为真时读含归档的历史，为假时只读活跃的；回显的 includeArchived 就是请求的值', async () => {
    const full = await readHistory({ include_archived: true }, STORED, archived);
    expect(said(full)).toEqual([
      ['user', '归档的'],
      ['user', '/help'],
      ['assistant', '在'],
    ]);
    expect(full.includeArchived).toBe(true);

    const active = await readHistory({ include_archived: false }, STORED, archived);
    expect(said(active)).toEqual([
      ['user', '/help'],
      ['assistant', '在'],
    ]);
    expect(active.includeArchived).toBe(false);
  });

  it('按时间区间读：区间查询含归档，回显 includeArchived 为真', async () => {
    const result = await readHistory({ since: 0, include_archived: false }, STORED, archived);
    expect(said(result)).toEqual([
      ['user', '归档的'],
      ['user', '/help'],
      ['assistant', '在'],
    ]);
    expect(result.includeArchived).toBe(true);
  });
});

it('每条的 timestamp 是本地时间：同年写月日与时分，跨年带年份；没有时刻的为 null', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 22, 13, 0) });
  const stored: Message[] = [
    { role: 'user', content: '去年', timestamp: new Date(2025, 11, 31, 23, 5).getTime() },
    { role: 'user', content: '今天', timestamp: new Date(2026, 11, 22, 12, 30).getTime() },
    { role: 'assistant', content: '没记时刻' },
  ];
  for (const args of [{}, { since: 0 }]) {
    const { messages } = await readHistory(args, stored);
    expect(messages.map((message: { timestamp: unknown }) => message.timestamp)).toEqual([
      '2025/12/31 23:05',
      '12/22 12:30',
      null,
    ]);
  }
});

it('时刻由服务写成本地时间：别的工具经服务读到的同样是', async () => {
  const stored: Message[] = [{ role: 'user', content: '以前', timestamp: new Date(2020, 0, 2, 3, 4).getTime() }];
  await readHistory({}, stored);
  const { use } = apps[0].bind({ sessionHistory }).sessionHistory;
  const result = await use.getHistory({ sessionId: SESSION }, toolContext({ sessionId: SESSION, platform: 'onebot' }));
  expect(result).toMatchObject({ messages: [{ timestamp: '2020/1/2 03:04' }] });
});

it('按时间区间读时，结果写明读的是哪一段，写成本地时间；没给起点的不写起点', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 22, 13, 0) });
  const [since, until] = [new Date(2026, 11, 22, 8, 0), new Date(2026, 11, 22, 9, 30)].map(at => at.toISOString());
  expect((await readHistory({ since, until })).range).toEqual({ from: '12/22 08:00', to: '12/22 09:30' });
  expect((await readHistory({ until })).range).toEqual({ to: '12/22 09:30' });
  expect((await readHistory({ since: '2026-12-22', until: '2026-12-22' })).range).toEqual({
    from: '12/22 00:00',
    to: '12/22 23:59',
  });
  expect(await readHistory({})).not.toHaveProperty('range');
});

it('她的回复是结构化输出的信封时交可见正文，每条截断按可见正文算', async () => {
  const stored: Message[] = [
    {
      role: 'assistant',
      content: '{"message":"晚安，明天见","mood":"困"}',
      timestamp: 1,
      metadata: { [WellKnownMetadataKeys.VisibleContent]: '晚安，明天见' },
    },
    { role: 'assistant', content: '在', timestamp: 2 },
  ];
  expect(said(await readHistory({}, stored))).toEqual([
    ['assistant', '晚安，明天见'],
    ['assistant', '在'],
  ]);
  expect(said(await readHistory({}, stored, [], { perMessageMaxChars: 2 }))).toEqual([
    ['assistant', '晚安…[已截断，还剩 4 个字符未展示]'],
    ['assistant', '在'],
  ]);
});
