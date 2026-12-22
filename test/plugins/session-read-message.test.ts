import { afterEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { ACCESS_UNKNOWN } from '../../packages/api-session-manager/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionTools from '../../packages/plugin-tool-session/src/index.js';
import { type Message, WellKnownKinds, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { toolRecorder } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// session_read_message 按字数取一条消息里的一段：一条很长的消息（摘要只读了开头的、历史里截断了的）分几次读完。时刻用毫秒，摘要与
// session_get_history 里给；含归档的。读别的会话与 session_get_history 同一条规则。
// ════════════════════════════════════════════════════════════

const HERE = 'session-here';
const AT = new Date(2026, 0, 2, 3, 4).getTime();

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(stored: Message[], config: Record<string, unknown> = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemory);
  const store = app.bind({ services }).services.use.get(memory);
  if (!store) throw new Error('memory 服务未就绪');
  for (const message of stored) await store.saveMessage(HERE, message);
  const handlers = new Map();
  await app.plugins.register(toolRecorder(handlers));
  await app.plugins.register(sessionTools, config);
  const judged: Array<readonly Judgment[]> = [];
  const text = async (name: string, args: Record<string, unknown>, resultMaxTokens?: number): Promise<string> => {
    const ctx = toolContext({ sessionId: HERE, platform: 'webui', resultMaxTokens });
    const approveFor: typeof ctx.approveFor = take => {
      judged.push(take);
      return ctx.approveFor(take);
    };
    return handlers.get(name)(args, { ...ctx, approveFor });
  };
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(await text(name, args));
  return {
    app,
    store,
    text,
    call,
    judged,
    read: (args: Record<string, unknown>) => call('session_read_message', args),
  };
}

const user = (content: string, timestamp = AT): Message => ({ role: 'user', content, timestamp });

describe('session_read_message', () => {
  it('从 from 起取至多 length 个字，写明取到哪里、一共多长；接着从 to 取能拼回整条', async () => {
    const text = Array.from({ length: 2500 }, (_, i) => `第${i}句。`).join('');
    const { read } = await setup([user(text)]);
    expect(await read({ at: AT, from: 100, length: 50 })).toEqual({
      ok: true,
      sessionId: HERE,
      role: 'user',
      timestamp: expect.stringContaining('1/2 03:04'),
      total: text.length,
      from: 100,
      to: 150,
      content: text.slice(100, 150),
    });
    let whole = '';
    for (let from = 0; from < text.length; ) {
      const part = await read({ at: AT, from });
      expect(part.content.length).toBeGreaterThan(0);
      expect(part.content.length).toBeLessThanOrEqual(4000);
      whole += part.content;
      from = part.to;
    }
    expect(whole).toBe(text);
  });

  it('一次至多取 10000 个字；代理对不拆开', async () => {
    const { read } = await setup([user('😀'.repeat(20_000))]);
    expect(await read({ at: AT, length: 1_000_000 })).toMatchObject({ from: 0, to: 10_000 });
    for (const length of [3, 1, 0]) expect(await read({ at: AT, length })).toMatchObject({ to: 2, content: '😀' });
    expect(await read({ at: AT, from: -5, length: 2 })).toMatchObject({ from: 0, content: '😀' });
  });

  it.each([
    ['中文', '第一句话，说得很长。'],
    ['要转义的', '"引号"\\反斜杠\n换行\t'],
    ['先中文后英文', undefined],
  ])('调用方写明结果至多多少时，一段短到整个结果放得下，写的 to 就是给到的地方（%s）', async (_, unit) => {
    const whole = unit?.repeat(1500) ?? `${'字'.repeat(8000)}${'plain words '.repeat(3000)}`;
    const { text } = await setup([user(whole)]);
    for (const limit of [300, 614, 4915]) {
      let read = '';
      for (let from = 0; from < whole.length; ) {
        const result = await text('session_read_message', { at: AT, from, length: 10_000 }, limit);
        expect(estimateTextTokens(result)).toBeLessThanOrEqual(limit);
        const part = JSON.parse(result);
        expect(part).toMatchObject({ from, to: from + part.content.length, total: whole.length });
        // 放得下的最长一段：没到一次的封顶时，再多一个字就超过了
        if (part.to < whole.length && part.content.length < 10_000) {
          const longer = await text('session_read_message', { at: AT, from, length: part.content.length + 1 });
          expect(estimateTextTokens(longer)).toBeGreaterThan(limit);
        }
        read += part.content;
        from = part.to;
      }
      expect(read === whole, `上限 ${limit}`).toBe(true);
    }
  });

  it('上限小到连结果的壳都放不下：仍给得出一两个字，接着取总能往前走', async () => {
    const { text } = await setup([user('😀一二三')]);
    expect(JSON.parse(await text('session_read_message', { at: AT }, 1))).toMatchObject({ to: 2, content: '😀' });
  });

  it('起点落在代理对中间：从这一对的开头取', async () => {
    const { read } = await setup([user('a😀b')]);
    expect(await read({ at: AT, from: 2 })).toMatchObject({ from: 1, content: '😀b' });
  });

  it('归档了的也取得到；她的结构化回复取可见正文；同一毫秒有几条时取最长的，不取事件标记', async () => {
    const envelope: Message = {
      role: 'assistant',
      content: '{"reply":"说出去的话"}',
      timestamp: AT + 1,
      metadata: { [WellKnownMetadataKeys.VisibleContent]: '说出去的话' },
    };
    const marker: Message = {
      role: 'system',
      kind: WellKnownKinds.EventMarker,
      content: '指令的回复，很长很长很长',
      timestamp: AT,
    };
    const { store, read } = await setup([user('短'), user('长一些的'), marker, envelope]);
    await store.archiveSpan(HERE, { count: 4, keep: [] }, () => {});
    expect(await read({ at: AT })).toMatchObject({ content: '长一些的', total: 4, to: 4 });
    expect(await read({ at: AT + 1 })).toMatchObject({ role: 'assistant', content: '说出去的话' });
  });

  it('没有这一刻的消息、起点超出全文：回错误', async () => {
    const { read } = await setup([user('三个字')]);
    expect(await read({ at: AT + 5 })).toEqual({ error: expect.stringContaining('没有') });
    expect(await read({ at: AT, from: 3 })).toEqual({ error: expect.stringContaining('3 个字') });
  });

  it('不写 sessionId 是本会话；读哪个会话都先交它的判定，过不了回原因、不交正文', async () => {
    const { read, judged } = await setup([user('正文')]);
    await read({ at: AT });
    await read({ sessionId: HERE, at: AT });
    const refused = await read({ sessionId: 'session-other', at: AT });
    expect(judged).toEqual([
      [{ ok: true, inRange: true, passive: true }],
      [{ ok: true, inRange: true, passive: true }],
      [{ ok: false, reason: ACCESS_UNKNOWN }],
    ]);
    expect(refused).toEqual({ error: expect.any(String) });
  });

  it('session_get_history 里截断了的那条带毫秒时刻 at、全文几个字与给到第几个字，拿它们接着取；短的不带', async () => {
    const { call, read } = await setup([user('短'), user('一二三四五六七八', AT + 1)], { perMessageMaxChars: 3 });
    const { messages } = await call('session_get_history', { sessionId: HERE });
    expect(messages[0]).not.toHaveProperty('at');
    expect(messages[1]).toMatchObject({ content: expect.stringContaining('一二三…'), at: AT + 1, total: 8, to: 3 });
    const { at, to: from } = messages[1];
    expect(await read({ at, from })).toMatchObject({ content: '四五六七八' });
  });

  it('整个结果太长、尾部没到她手里时，看得到的 to 都是真给到了的：写在正文后面', async () => {
    const { text } = await setup([user('一二三四五六七八')], { perMessageMaxChars: 3 });
    const history = await text('session_get_history', { sessionId: HERE });
    expect(history.indexOf('"to":3')).toBeGreaterThan(history.indexOf('未展示]'));
    // 一批取好几段、合起来放不进窗口时，每段的结果也会再截短
    const part = await text('session_read_message', { at: AT, length: 3 });
    expect(part.indexOf('"to":3')).toBeGreaterThan(part.indexOf('一二三'));
  });

  it('session_get_history 里很长的一条带 at 与 total，写在正文前面：整个结果太长、尾部没到她手里时也看得到', async () => {
    const { text } = await setup([user('短'.repeat(4000)), user('字'.repeat(4001), AT + 1)]);
    const seen = (await text('session_get_history', { sessionId: HERE })).split('字字')[0];
    expect(seen).toContain(`"at":${AT + 1},"total":4001`);
    expect(seen.match(/"at":/g)).toHaveLength(1);
  });
});
