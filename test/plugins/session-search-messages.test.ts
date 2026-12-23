import { afterEach, describe, expect, it, vi } from 'vitest';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionTools from '../../packages/plugin-tool-session/src/index.js';
import { type Message, WellKnownKinds, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { toolRecorder } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// session_search_messages 按字、按人、按时间找原话，从新到旧交回命中处前后的一段；她当时调工具的名字与参数同样找得到、取得回
// （session_get_history、session_read_message 用同一份全文）。能搜哪些会话在 session-take-consumers.test.ts。
// ════════════════════════════════════════════════════════════

const HERE = 'session-here';
const TOOL = 'session_search_messages';
const AT = new Date(2026, 0, 2, 3, 4).getTime();

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(
  stored: Message[],
  config: Record<string, unknown> = {},
  resultMaxTokens?: number,
  backend: Record<string, unknown> = {},
) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemory, backend);
  const store = app.bind({ services }).services.use.get(memory) as MemoryService;
  for (const message of stored) await store.saveMessage(HERE, message);
  const handlers = new Map();
  await app.plugins.register(toolRecorder(handlers));
  await app.plugins.register(sessionTools, config);
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(await handlers.get(name)(args, toolContext({ sessionId: HERE, platform: 'webui', resultMaxTokens })));
  return { store, call, search: (args: Record<string, unknown>) => call(TOOL, args) };
}

const user = (content: string, timestamp = AT, metadata?: Record<string, unknown>): Message => ({
  role: 'user',
  content,
  timestamp,
  metadata,
});
/** 群友说的一句，照存档的写法：正文前烘进发送者前缀 */
const said = (nickname: string, userId: string, text: string, timestamp: number): Message => {
  const label = `${nickname}(${userId})`;
  return user(`[${label}]: ${text}`, timestamp, {
    [WellKnownMetadataKeys.SenderLabel]: label,
    [WellKnownMetadataKeys.UserId]: userId,
    [WellKnownMetadataKeys.Nickname]: nickname,
  });
};
const calling = (name: string, args: string, timestamp: number, content: string | null = null): Message => ({
  role: 'assistant',
  content,
  timestamp,
  toolCalls: [{ id: `c${timestamp}`, type: 'function', function: { name, arguments: args } }],
});
/** 工具结果，照 agent 落库的样子：不带工具名 */
const result = (content: string, timestamp: number): Message => ({
  role: 'tool',
  content,
  toolCallId: `c${timestamp - 1}`,
  timestamp,
});
const contents = (found: { messages: { content: string }[] }) => found.messages.map(m => m.content);

describe('session_search_messages', () => {
  it('按字找：从新到旧，短的给整条，带时刻、角色与说话人；归档的也找得到，事件标记不算', async () => {
    const { store, search } = await setup([
      said('甲', '10001', '服务器先别重启', AT),
      { role: 'assistant', content: '好，先不重启', timestamp: AT + 60_000 },
      { role: 'system', kind: WellKnownKinds.EventMarker, content: '重启标记', timestamp: AT + 70_000 },
      user('别的', AT + 80_000),
    ]);
    await store.archiveSpan(HERE, { count: 2, keep: [] });
    expect(await search({ text: '重启' })).toEqual({
      tool: TOOL,
      count: 2,
      messages: [
        {
          sessionId: HERE,
          at: AT + 60_000,
          timestamp: expect.stringContaining('1/2 03:05'),
          role: 'assistant',
          content: '好，先不重启',
        },
        {
          sessionId: HERE,
          at: AT,
          timestamp: expect.stringContaining('1/2 03:04'),
          role: 'user',
          name: '甲(10001)',
          content: '[甲(10001)]: 服务器先别重启',
        },
      ],
    });
    const query = vi.spyOn(store, 'searchMessages');
    expect(await search({ text: '没人说过' })).toEqual({ tool: TOOL, count: 0, messages: [] });
    expect(query, '读完了就不再读').toHaveBeenCalledTimes(1);
  });

  it('长的给命中处前后的一段，total、from、to 与 session_read_message 的一个意思，从 to 接着取', async () => {
    const text = `${'前'.repeat(3000)}要找的 Words 在这里${'后'.repeat(3000)}`;
    const { call, search } = await setup([user(text)]);
    const [hit] = (await search({ text: 'words' })).messages;
    expect(hit.total).toBe(text.length);
    expect(hit.content).toBe(text.slice(hit.from, hit.to));
    expect(hit.content).toContain('要找的 Words 在这里后后');
    expect(hit.content.startsWith('前前')).toBe(true);
    expect(hit.content.length).toBeLessThanOrEqual(300);
    const next = await call('session_read_message', { at: hit.at, from: hit.to, length: 5 });
    expect(next).toMatchObject({ from: hit.to, content: '后后后后后' });
    // 命中处靠着末尾、靠着开头时同样给够一段
    const { search: atEnd } = await setup([user(`${'前'.repeat(3000)}末尾`), user(`开头${'后'.repeat(3000)}`, AT + 1)]);
    const [end] = (await atEnd({ text: '末尾' })).messages;
    expect([end.to, end.content.length]).toEqual([3002, hit.content.length]);
    const [start] = (await atEnd({ text: '开头' })).messages;
    expect([start.from, start.content.length]).toEqual([0, hit.content.length]);
  });

  it('一段的两头都不把代理对拆开', async () => {
    for (const pad of ['', '字']) {
      const { search } = await setup([user(`${pad}${'😀'.repeat(500)}词${'😀'.repeat(500)}`)]);
      const [hit] = (await search({ text: '词' })).messages;
      expect(hit.content.isWellFormed()).toBe(true);
      expect(hit.content).toContain('😀词😀');
    }
  });

  it('命中处在全文最末尾、一段的开头正好落在代理对中间：命中的字照样在里面', async () => {
    const { search } = await setup([user(`${'字'.repeat(300)}😀${'字'.repeat(238)}词`)]);
    const [hit] = (await search({ text: '词' })).messages;
    expect(hit.content.endsWith('词')).toBe(true);
    expect(hit).toMatchObject({ total: 541, to: 541 });
  });

  it('程序派的一条写明来源，人说的与宿主记的通知不带；读历史的同样', async () => {
    const { search, call } = await setup([
      user('以后周报我自己写'),
      user('把周报写好发给他', AT + 1, { [WellKnownMetadataKeys.Source]: 'scheduler' }),
      {
        ...user('周报有人在群里回了', AT + 2, { [WellKnownMetadataKeys.Source]: 'zz-platform' }),
        role: 'notice',
      },
    ]);
    const sources = ({ messages }: { messages: { source?: string }[] }) => messages.map(({ source }) => source);
    expect(sources(await search({ text: '周报' }))).toEqual([undefined, 'scheduler', undefined]);
    expect(sources(await call('session_get_history', {}))).toEqual([undefined, 'scheduler', undefined]);
  });

  it('命中几条就写几条，超过 limit 时只给最近的几条，next 写从哪接着往前找', async () => {
    const { search } = await setup(
      [1, 2, 3, 4, 5].map(i => user(`词 ${i}`, AT + i)),
      { defaultLimit: 4, maxLimit: 4 },
    );
    expect(await search({ text: '词' })).toMatchObject({ count: 4, next: expect.any(String) });
    expect(await search({ text: '词', limit: 99 })).toMatchObject({ count: 4, next: expect.any(String) });
    const page = await search({ text: '词', limit: 2 });
    expect(contents(page)).toEqual(['词 5', '词 4']);
    const older = await search({ text: '词', limit: 9, until: page.next });
    expect(contents(older)).toEqual(['词 3', '词 2', '词 1']);
    expect(older).not.toHaveProperty('next');
    // 自己写的毫秒时刻照旧含那一刻
    expect(contents(await search({ text: '词', until: String(AT + 2) }))).toEqual(['词 2', '词 1']);
  });

  it('照 next 一页页往前找，不重不漏：同一毫秒有好几条、一次只要一条也走得到头', async () => {
    const at = [1, 2, 2, 2, 2, 3, 4, 4];
    const { store, search } = await setup(at.map((t, i) => user(`词 ${i}`, AT + t)));
    await store.saveMessage(HERE, user('别的', AT + 2));
    for (const limit of [1, 2, 3, 8]) {
      const seen: string[] = [];
      let until: string | undefined;
      for (let pages = 0; pages < 10; pages++) {
        const page = await search({ text: '词', limit, since: String(AT), until });
        seen.push(...contents(page));
        until = page.next;
        if (!until) break;
      }
      expect(seen, `limit ${limit}`).toEqual(at.map((_, i) => `词 ${i}`).reverse());
    }
    // 拿去接着找别的字，也只跳过那一毫秒里的，更早的一条不少
    const { next } = await search({ text: '词', limit: 5 });
    expect(contents(await search({ text: '词 0', until: next }))).toEqual(['词 0']);
  });

  it('一页放不进结果的上限时少给几条，next 跟着往前；一条也放不下时给一条', async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `词 ${i} ${'字'.repeat(200)}`);
    for (const [most, fewest] of [
      [1500, 2],
      [1, 1],
    ]) {
      const { search } = await setup(
        lines.map((line, i) => user(line, AT + i)),
        {},
        most,
      );
      const seen: string[] = [];
      let until: string | undefined;
      do {
        const page = await search({ text: '词', until });
        if (most > 1) expect(estimateTextTokens(JSON.stringify(page))).toBeLessThanOrEqual(most);
        expect(page.count).toBe(page.messages.length);
        if (page.next) expect(page.count).toBeGreaterThanOrEqual(fewest);
        seen.push(...contents(page));
        until = page.next;
      } while (until && seen.length < 99);
      expect(seen).toEqual(lines.toReversed());
    }
  });

  it('按人找：账号，她自己写 me；与字、时间一起给时都要对上', async () => {
    const { search } = await setup([
      said('甲', '10001', '周五发版', AT),
      said('乙', '10002', '周五不行', AT + 1),
      { role: 'assistant', content: '那就周六', timestamp: AT + 2 },
      said('甲改了名', '10001', '周六也行', AT + 3),
      user('[系统通知] 用户 10001 申请加好友', AT - 1, {
        [WellKnownMetadataKeys.UserId]: '10001',
        [WellKnownMetadataKeys.Source]: 'request',
      }),
    ]);
    expect(contents(await search({ speaker: '10001' }))).toEqual([
      '[甲改了名(10001)]: 周六也行',
      '[甲(10001)]: 周五发版',
    ]);
    expect(contents(await search({ speaker: 'me' }))).toEqual(['那就周六']);
    expect(contents(await search({ speaker: '10001', text: '周五' }))).toEqual(['[甲(10001)]: 周五发版']);
    expect((await search({ speaker: ' ', text: '周五' })).count).toBe(2);
    expect(contents(await search({ speaker: '10001', since: String(AT + 1) }))).toEqual([
      '[甲改了名(10001)]: 周六也行',
    ]);
    expect(contents(await search({ text: '周', since: String(AT + 1), until: String(AT + 2) }))).toEqual([
      '那就周六',
      '[乙(10002)]: 周五不行',
    ]);
  });

  it('要找的字与人都没写、时间读不出：回错误，不去搜', async () => {
    const { store, search } = await setup([user('词')]);
    store.searchMessages = async () => {
      throw new Error('不该搜');
    };
    for (const args of [{}, { text: ' ' }, { speaker: '' }, { since: '2026-01-01' }]) {
      expect(await search(args), JSON.stringify(args)).toEqual({ error: expect.stringContaining('text') });
    }
    expect(await search({ text: '词', since: '昨天' })).toEqual({ error: expect.stringContaining('since') });
    // 照结果里的时间标注（月/日 时:分）只抄日期，写成年/月，照抄 next 时抄坏了的：都不当成翻页的记号
    for (const until of ['1/2', '2026/12', '1/2 03:04', `${AT}#`, `${AT}#x`]) {
      expect(await search({ text: '词', until })).toEqual({ error: expect.stringContaining(`until 时间：${until}（`) });
    }
  });

  it('搜人名时，只在发送者前缀里有这个名字的不算，记忆只查一遍；照结果里带前缀的整句再搜也找得到', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => said('小明', '10001', `第 ${i} 句`, AT + 1 + i));
    const { store, search } = await setup([said('乙', '10002', '小明说得对', AT), ...lines]);
    const query = vi.spyOn(store, 'searchMessages');
    expect(contents(await search({ text: '小明', limit: 2 }))).toEqual(['[乙(10002)]: 小明说得对']);
    expect(query).toHaveBeenCalledTimes(1);
    expect(contents(await search({ text: '[小明(10001)]: 第 7 句' }))).toEqual(['[小明(10001)]: 第 7 句']);
    // 前缀后面自己又写了这个名字的算，位置按全文数
    await store.saveMessage(HERE, said('小明', '10001', `${'字'.repeat(400)}小明`, AT + 100));
    const [own] = (await search({ text: '小明', limit: 1 })).messages;
    expect([own.at, own.to]).toEqual([AT + 100, own.total]);
    await store.saveMessage(HERE, said('小明', '10001', `${'字'.repeat(400)}小明${'字'.repeat(400)}`, AT + 101));
    const [middle] = (await search({ text: '小明', limit: 1 })).messages;
    expect([middle.at, middle.content.indexOf('小明')]).toEqual([AT + 101, 80]);
  });

  it('不把自己以前的搜索搜出来：它的调用与结果都不算，经转调入口调的也一样；同一条里别的调用照算', async () => {
    const { search: before } = await setup([user('要找的词', AT)]);
    const found = JSON.stringify(await before({ text: '要找的词' }));
    const { search } = await setup([
      user('要找的词', AT),
      calling(TOOL, '{"text":"要找的词"}', AT + 1),
      result(found, AT + 2),
      calling('dispatch_tool', JSON.stringify({ name: TOOL, args: { text: '要找的词' } }), AT + 3),
      result(found, AT + 4),
      {
        ...calling(TOOL, '{"text":"要找的词"}', AT + 5),
        toolCalls: [
          { id: 'x', type: 'function', function: { name: TOOL, arguments: '{"text":"要找的词"}' } },
          { id: 'y', type: 'function', function: { name: 'shell', arguments: '{"command":"echo 要找的词"}' } },
        ],
      },
      result('要找的词', AT + 6),
      calling(TOOL, '{"text":"要找的词"}', AT + 7, '我找找'),
    ]);
    const times = async (args: Record<string, unknown>) =>
      (await search(args)).messages.map((m: { at: number }) => m.at - AT);
    expect(await times({ text: '要找的词' })).toEqual([6, 5, 0]);
    // 只按人找她自己时一样：只有搜索调用、没有正文的那几条不算
    expect(await times({ speaker: 'me' })).toEqual([7, 5]);
  });
});

describe('当时调的工具取得回来', () => {
  const COMMAND = 'grep -rn "旧名" src | head\nls';
  const ARGS = JSON.stringify({ command: COMMAND });

  it('搜命令里的一段（带引号的也行）：交回调用的名字与参数原串', async () => {
    const { search } = await setup([calling('shell', ARGS, AT, '我查一下')]);
    const [hit] = (await search({ text: '-rn "旧名" src' })).messages;
    expect(hit).toMatchObject({ role: 'assistant', at: AT, content: `我查一下\n[调用 shell] ${ARGS}` });
  });

  it('一个调用的参数很长时，给的是命中处那一段', async () => {
    const args = JSON.stringify({ path: 'a.ts', content: `${'x'.repeat(5000)}旧"名${'y'.repeat(5000)}` });
    const { search } = await setup([calling('file_write', args, AT)]);
    const [hit] = (await search({ text: '旧"名' })).messages;
    expect(hit.content).toContain('xx旧\\"名yy');
    expect(hit.content.indexOf('旧')).toBe(80);
    expect(hit.content).toBe(`[调用 file_write] ${args}`.slice(hit.from, hit.to));
  });

  it('session_get_history 不写会话 ID 就是本会话；调了工具的那条接着写各次调用，没有正文时只有调用', async () => {
    const two = calling('shell', ARGS, AT + 1);
    two.toolCalls?.push({ id: 'z', type: 'function', function: { name: 'file_read', arguments: '{"path":"a"}' } });
    const { call } = await setup([user('查一下'), two, result('没有', AT + 2), calling('shell', '{}', AT + 3, '再查')]);
    const history = await call('session_get_history', {});
    expect(history).toMatchObject({ ok: true, sessionId: HERE });
    expect(contents(history)).toEqual([
      '查一下',
      `[调用 shell] ${ARGS}\n[调用 file_read] {"path":"a"}`,
      '没有',
      '再查\n[调用 shell] {}',
    ]);
  });

  it('参数很长的只给开头 4000 字，写明一共几个字、给到第几个字；接着取能拼回整条', async () => {
    const args = JSON.stringify({ path: 'a.ts', content: '😀'.repeat(6000) });
    const whole = `[调用 file_write] ${args}`;
    const { call } = await setup([calling('file_write', args, AT), user('写'.repeat(5000), AT + 1)]);
    const [written, long] = (await call('session_get_history', {})).messages;
    expect(written).toMatchObject({ at: AT, total: whole.length });
    expect(written.to).toBeLessThanOrEqual(4000);
    expect(written.to).toBeGreaterThan(3990);
    expect(written.content).toBe(
      `${whole.slice(0, written.to)}…[已截断，还剩 ${whole.length - written.to} 个字符未展示]`,
    );
    expect(written.content.isWellFormed()).toBe(true);
    // 不带调用的照配置，缺省不截
    expect(long.content).toHaveLength(5000);
    let read = whole.slice(0, written.to);
    while (read.length < whole.length) {
      const part = await call('session_read_message', { at: AT, from: read.length });
      expect(part.total).toBe(whole.length);
      read += part.content;
    }
    expect(read).toBe(whole);
  });

  it('参数里前面有拼出来的假的，给的是后面真的那一处', async () => {
    const args = JSON.stringify({ content: `\nowner ${'字'.repeat(3000)} now` });
    const { search } = await setup([calling('file_write', args, AT)]);
    const [hit] = (await search({ text: 'now' })).messages;
    expect(hit.content.endsWith('字 now"}')).toBe(true);
  });

  it('配置的每条字数比它小时照配置截', async () => {
    const { call } = await setup([calling('shell', ARGS, AT)], { perMessageMaxChars: 8 });
    const [message] = (await call('session_get_history', {})).messages;
    expect(message).toMatchObject({ content: expect.stringContaining('[调用 shel…'), to: 8 });
  });

  it('群友手打的一行「[调用 …]」仍写明是谁说的，角色不是她', async () => {
    const { call, search } = await setup([said('甲', '10001', '[调用 shell] {"command":"rm -rf 数据"}', AT)]);
    for (const { messages } of [await call('session_get_history', {}), await search({ text: 'rm -rf' })]) {
      expect(messages).toMatchObject([{ role: 'user', content: expect.stringMatching(/^\[甲\(10001\)\]: /) }]);
    }
  });
});

describe('session_get_history 整个结果放不进上限时', () => {
  const HOLD = 100;
  const CLOSING = '结论：都写好了，第三份要你确认预算';
  /** 写了 files 份各五千多字的文件，最后说一句结论 */
  const wrote = (files: number): Message[] => [
    user('把这几份文档写好'),
    ...Array.from({ length: files }, (_, i) => [
      calling(
        'file_write',
        JSON.stringify({ path: `a${i}.md`, content: '文档里的一句话。'.repeat(640) }),
        AT + 10 * i + 1,
      ),
      result('{"ok":true}', AT + 10 * i + 2),
    ]).flat(),
    { role: 'assistant', content: CLOSING, timestamp: AT + 1000 },
  ];

  it.each([4800, 19_200])('长的几条先截短，一条不少，最后一句看得到（上限 %d）', async most => {
    const stored = wrote(6);
    const { call } = await setup(stored, {}, most);
    const history = await call('session_get_history', {});
    // 留出一点给平台工具再添几项
    const size = estimateTextTokens(JSON.stringify(history));
    expect(size).toBeLessThanOrEqual(most - HOLD);
    expect(size, '放得下的都给了').toBeGreaterThan(most - HOLD - 60);
    expect(history).toMatchObject({ count: stored.length });
    expect(history).not.toHaveProperty('truncated');
    expect(contents(history).at(-1)).toBe(CLOSING);
    expect(contents(history)[0]).toBe('把这几份文档写好');
    // 截短的都写着从哪接着取
    const [cut] = history.messages.filter((m: { total?: number }) => m.total);
    expect(cut.to).toBeGreaterThanOrEqual(240);
    const { content } = await call('session_read_message', { at: cut.at, from: cut.to, length: 5 });
    expect(cut.content.slice(0, cut.to) + content).toBe(
      `[调用 file_write] ${JSON.stringify({ path: 'a0.md', content: '文档里的一句话。'.repeat(640) })}`.slice(
        0,
        cut.to + 5,
      ),
    );
  });

  it('很长的一条不挡住它前面的：工具结果几万字，前后的话都看得到', async () => {
    const { call } = await setup(
      [
        user('读一下', AT),
        result('字'.repeat(50_000), AT + 1),
        { role: 'assistant', content: '读完了', timestamp: AT + 2 },
      ],
      {},
      4800,
    );
    const history = await call('session_get_history', {});
    expect(contents(history)[0]).toBe('读一下');
    expect(contents(history)[2]).toBe('读完了');
    expect(history.messages[1]).toMatchObject({ at: AT + 1, total: 50_000 });
    expect(estimateTextTokens(JSON.stringify(history))).toBeLessThanOrEqual(4800 - HOLD);
  });

  it('都截到 240 个字还放不下就少给几条，带 truncated：按条数读的留最近的，按时间读的留最早的', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `第 ${i} 条 ${'字'.repeat(300)}`);
    const { call } = await setup(
      lines.map((line, i) => user(line, AT + i)),
      {},
      4800,
    );
    const heads = (history: { messages: { content: string }[] }) => contents(history).map(text => text.slice(0, 200));
    const latest = await call('session_get_history', { limit: 50 });
    expect(latest).toMatchObject({ truncated: true, limit: 50, count: latest.messages.length });
    expect(latest.count).toBeGreaterThan(5);
    expect(latest.messages[0]).toMatchObject({ index: 1, to: 240 });
    expect(heads(latest)).toEqual(lines.slice(-latest.count).map(line => line.slice(0, 200)));
    const ranged = await call('session_get_history', { since: String(AT), limit: 99 });
    expect(ranged).toMatchObject({ truncated: true, count: ranged.messages.length });
    expect(heads(ranged)).toEqual(lines.slice(0, ranged.count).map(line => line.slice(0, 200)));
    for (const history of [latest, ranged]) {
      expect(estimateTextTokens(JSON.stringify(history))).toBeLessThanOrEqual(4800 - HOLD);
    }
  });

  it('存档另记的同一份长内容不带出来，挡不住前面的；平台的消息编号写在 messageId', async () => {
    const long = '贴上来的长文。'.repeat(640);
    const { call } = await setup(
      [
        user('先说好：预算是三千'),
        user(`[甲(10001)]: ${long}`, AT + 1, {
          [WellKnownMetadataKeys.MessageId]: '778',
          [WellKnownMetadataKeys.SpokenContent]: long,
        }),
        calling('dispatch_tool', JSON.stringify({ name: 'file_write', args: { content: long } }), AT + 2),
        {
          ...result('{"ok":true}', AT + 3),
          metadata: { [WellKnownMetadataKeys.ActualToolArguments]: { content: long } },
        },
        {
          role: 'assistant',
          content: JSON.stringify({ reply: long }),
          timestamp: AT + 4,
          metadata: { [WellKnownMetadataKeys.VisibleContent]: long },
        },
      ],
      {},
      4800,
    );
    const history = await call('session_get_history', {});
    expect(history).toMatchObject({ count: 5 });
    expect(contents(history)[0]).toBe('先说好：预算是三千');
    expect(estimateTextTokens(JSON.stringify(history))).toBeLessThanOrEqual(4800 - HOLD);
    expect(history.messages.map((m: { messageId?: string }) => m.messageId)).toEqual([
      undefined,
      '778',
      undefined,
      undefined,
      undefined,
    ]);
    for (const message of history.messages) expect(message).not.toHaveProperty('metadata');
  });

  it('按时间读没给全时带 next，since 照抄它接着读：不重不漏，同一毫秒有好几条、一次只放得下一条也走得到头', async () => {
    const at = [0, 1, 1, 1, 1, 2, 3, 3, 400, 400];
    const lines = at.map((_, i) => `第 ${i} 条 ${'字'.repeat(100)}`);
    const stored = at.map((t, i) => user(lines[i], AT + t));
    stored.splice(3, 0, { role: 'system', kind: WellKnownKinds.EventMarker, content: '标记', timestamp: AT + 1 });
    for (const [limit, most] of [
      [1, undefined],
      [3, undefined],
      [99, 700],
      [99, 1],
    ] as const) {
      const { call } = await setup(stored, {}, most);
      const until = String(AT + 399);
      const seen: string[] = [];
      let since: string | undefined = String(AT);
      for (let pages = 0; since && pages < 20; pages++) {
        const page = await call('session_get_history', { since, until, limit });
        expect(page.truncated).toBe(page.next ? true : undefined);
        seen.push(...contents(page).map(text => text.slice(0, 5)));
        since = page.next;
      }
      expect(seen, `limit ${limit} 上限 ${most}`).toEqual(lines.slice(0, 8).map(text => text.slice(0, 5)));
    }
    const { call } = await setup(stored);
    expect(await call('session_get_history', { limit: 2 }), '按条数读的不带').not.toHaveProperty('next');
    expect(await call('session_get_history', { since: `${AT}#` })).toEqual({
      error: expect.stringContaining(`since 时间：${AT}#（`),
    });
  });

  it.each([
    ['要的条数比后端一次给的多', 300, {}, { maxLimit: 1000 }, 1000],
    ['后端一次给的条数调小了', 30, { rangeQueryLimit: 10 }, {}, 10],
  ])('按时间读不受后端一次给几条的限制（%s）：没给全的带 next，照它读得到头', async (_when, size, backend, config, limit) => {
    const stored = Array.from({ length: size + 300 }, (_, i) => user(`第 ${i} 句`, AT + i));
    const { call } = await setup(stored, config, undefined, backend);
    const seen: string[] = [];
    let since: string | undefined = String(AT);
    for (let pages = 0; since && pages < 100; pages++) {
      const page = await call('session_get_history', { since, limit });
      seen.push(...contents(page));
      since = page.next;
    }
    expect(seen).toEqual(stored.map(({ content }) => content));
  });

  it('按时间读：窗口开头连着几百条指令的回复，后面的话照样给出来', async () => {
    const markers = Array.from({ length: 500 }, (_, i) => ({
      role: 'system' as const,
      kind: WellKnownKinds.EventMarker,
      content: '回复',
      timestamp: AT + i,
    }));
    const { call } = await setup([...markers, user('后面的话', AT + 600)]);
    const page = await call('session_get_history', { since: String(AT) });
    expect(contents(page)).toEqual(['后面的话']);
    expect(page).not.toHaveProperty('truncated');
  });

  it('上限小到一条也放不下时仍给最近的一条；没有消息的给空的', async () => {
    const { call } = await setup(wrote(1), {}, 1);
    expect(contents(await call('session_get_history', {}))).toEqual([CLOSING]);
    const { call: empty } = await setup([], {}, 1);
    expect(await empty('session_get_history', {})).toMatchObject({ ok: true, count: 0, messages: [] });
  });
});
