import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest, ChatResponse } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, definePlugin } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import personaPlugin from '../../packages/plugin-persona/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import {
  type IncomingMessage,
  type Message,
  type OutgoingMessage,
  type StreamChunkMessage,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// agent 定稿、外发与落库（真 fs 角色卡 + mock LLM + 真 persona 钩子）：
//   1. 上游吐空流：persona 判不合格请求重试，agent 曾因「原始输出为空」直接不进重试循环，
//      回合静默、被 @ 也不回。现在空输出同样重试，只是不回放空的 assistant 消息。
//   2. 落库口径：content 存整串 JSON 信封（存档原文），解码后的可见正文另写进
//      assistant 消息 metadata 的 VisibleContent 键；客户端渲染模式下外发的是整串 JSON，
//      可见正文照样是回复字段。没有信封时不写这个键。交给模型的历史里她的回复照存的原文（信封），
//      不论这一轮的人设有没有结构化输出；token:request 的快照与真实回合同一个读法。
//   3. 外发与落库的分工：外发的回复只带正文与这条回复的模型和 token，思考与时间线只落库
//      （客户端经会话协议拿思考，IM 适配器只发正文）。
//   4. 同一会话连着两轮回同一句话，两句都外发、都落库。
//   5. 回复的正文只剥漏出的协议标记：表格分隔行不改写，落库的时间线与正文同一份净化。
//   6. 空闲开话题的提示是宿主写给模型的指令：以 system 指令块交出，照常带易变块；提示词贡献的落点同普通轮，
//      历史为空时也不落到提示之后。
//   7. 不合格的一版：时间线在它之后记一段 rejected（带 persona 写的原因），同时推一条流式消息；名额用完仍不合格的丢掉正文、
//      这一轮静默，回合记录的标记带上这一轮的时间线。重试合格就停，不把名额用完；只转述宿主结果的一轮回空照样重试，
//      不推流式消息，落库的回复不带时间线。
//   8. 停在输出上限（结束原因为 length）、被服务商的内容审查拦下（content_filter）：没有正文的按出错收尾、在会话里说明，纯文本写到
//      一半的在末尾标明；信封写全了的照正常结束的办，回复字段为空的照旧静默。
// ════════════════════════════════════════════════════════════

const AGENT_CONFIG = {
  systemPrompt: 'test',
  toolResultMaxRatio: 0.15,
  trimThresholdRatio: 1.0,
};

const RAW_JSON = '{\n  "mood": "平静",\n  "message": "你好呀"\n}';
const SESSION = 'test:envelope';
/** 一条历史回复：落库的是信封，可见正文另记在元数据里 */
const ENVELOPE_REPLY: Message = {
  role: 'assistant',
  content: JSON.stringify({ mood: '平静', message: '你好呀' }),
  timestamp: 1000,
  metadata: { [WellKnownMetadataKeys.VisibleContent]: '你好呀' },
};
/** 去掉系统消息之后的角色与正文 */
const dialogue = (messages: readonly Message[]) =>
  messages.filter(m => m.role !== 'system').map(m => ({ role: m.role, content: m.content }));
const FW = '｜';

const fmtCard = (clientSide: boolean): string =>
  [
    'name: zz-fmt',
    'description: 结构化输出人设',
    'prompt: 按 JSON 输出。',
    `clientSideJsonRendering: ${clientSide}`,
    'outputFormat:',
    '  mood:',
    '    description: 心情',
    '  message:',
    '    description: 回复正文',
    '    reply: true',
    '',
  ].join('\n');

const plainCard = 'name: zz-plain\ndescription: 纯文本人设\nprompt: 正常说话。\n';

/** 各用例用的卡：boot 把选中的那张写成主卡 default.yaml */
const CARDS: Record<string, string> = {
  'zz-fmt': fmtCard(false),
  'zz-client': fmtCard(true).replace('name: zz-fmt', 'name: zz-client'),
  'zz-fmt2': `${fmtCard(false).replace('name: zz-fmt', 'name: zz-fmt2')}outputFormatRetries: 2\n`,
  'zz-plain': plainCard,
};

describe('agent 定稿：空流重试与可见正文落库（outputFormat 人设）', () => {
  let base: string;
  let app: App;

  const boot = async (card: string, responses: ChatResponse[]) => {
    writeFileSync(join(base, 'self', 'persona', 'default.yaml'), CARDS[card]);
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    const recorder: ChatModelRequest[] = [];
    await app.plugins.register(createMockLLMPlugin({ responses, recorder }));
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(sessionManagerPlugin);
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await app.plugins.register(personaPlugin, {});
    await app.plugins.register(agentPlugin, AGENT_CONFIG);
    // 依赖没凑齐的插件停在 pending 而不报错，会让「钩子根本没跑」伪装成绿
    for (const id of [storageLocalPlugin.name, personaPlugin.name, agentPlugin.name, messageArchivePlugin.name]) {
      const state = app.plugins.getPlugin(id)?.state;
      if (state !== 'active') throw new Error(`插件 ${id} 未激活（state=${state}）`);
    }
    const host = app.bind({ events, agent: agentService, memory, hooks });
    const sent: OutgoingMessage[] = [];
    const archived: Message[] = [];
    const streams: StreamChunkMessage[] = [];
    host.events.use.on('outbound:message', msg => {
      sent.push(msg);
    });
    host.events.use.on('outbound:stream', chunk => {
      streams.push(chunk);
    });
    host.events.use.on('assistant:message:archived', ({ message }) => {
      archived.push(message);
    });
    /** 说一句；extra 换掉这条输入的字段 */
    const say = (extra: Partial<IncomingMessage> = {}) =>
      host.agent.use.handleMessage({
        content: '你好',
        sessionId: SESSION,
        platform: 'test',
        userId: 'u1',
        sessionType: 'private',
        ...extra,
      });
    /** token:request 的快照交给 agent:llm:before 的消息 */
    const snapshot = async (): Promise<Message[]> => {
      let seen: Message[] = [];
      const off = host.hooks.use.middleware('agent:llm:before', async (data, next) => {
        if (data.dryRun) seen = [...data.messages];
        await next();
      });
      await host.events.use.emit('token:request', { sessionId: SESSION });
      off();
      return seen;
    };
    return { host, recorder, sent, archived, streams, say, snapshot };
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-reply-envelope-'));
    mkdirSync(join(base, 'self', 'persona'), { recursive: true });
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('上游吐空流：按 persona 的要求重试一次，第二次合格即外发', async () => {
    const { recorder, sent, say } = await boot('zz-fmt', [{ content: '' }, { content: RAW_JSON }]);
    await say();

    expect(recorder.length, '空流后应再请求一次').toBe(2);
    expect(sent.map(m => m.content)).toEqual(['你好呀']);
    // 重试请求末尾是系统反馈；没有可回放的失败输出，不追加空的 assistant 消息（首轮无历史，故一条 assistant 都不该有）
    const retry = recorder[1].messages;
    const feedback = retry[retry.length - 1];
    expect(feedback.role).toBe('system');
    expect(String(feedback.content)).toContain('JSON');
    expect(retry.filter(m => m.role === 'assistant')).toEqual([]);
  });

  /** 时间线里不合格的标记：原因换成渲染好的原文，便于比较 */
  const readable = (segments: Message['segments']) =>
    segments?.map(s => (s.type === 'rejected' ? { type: s.type, reason: toSource(s.reason as TextRef) } : s));

  it('不合格的一版：时间线在它之后记 rejected 与原因，同时推一条流式消息；重试合格的照常外发', async () => {
    const { sent, archived, streams, say } = await boot('zz-fmt', [{ content: '不是 JSON' }, { content: RAW_JSON }]);
    await say();

    expect(sent.map(m => m.content)).toEqual(['你好呀']);
    const reason = expect.stringContaining('JSON 解析失败');
    expect(readable(archived[0].segments)).toEqual([
      { type: 'text', content: '不是 JSON' },
      { type: 'rejected', reason },
      { type: 'text', content: RAW_JSON },
    ]);
    expect(streams.filter(c => c.rejected !== undefined).map(c => toSource(c.rejected as TextRef))).toEqual([reason]);
  });

  it('名额用完仍不合格（重试回空）：丢掉正文、这一轮静默，回合记录的标记带上这一轮的时间线', async () => {
    const { host, sent, archived, say } = await boot('zz-fmt', [{ content: '不是 JSON' }, { content: '' }]);
    await say();

    expect(sent).toEqual([]);
    expect(archived).toEqual([]);
    const stored = await host.memory.use.getHistory(SESSION, Infinity);
    const marker = stored.find(m => m.metadata?.[WellKnownMetadataKeys.TurnRecord] !== undefined);
    expect(marker?.metadata?.[WellKnownMetadataKeys.TurnRecord]).toMatchObject({ outcome: 'silent' });
    const reason = expect.stringContaining('JSON 解析失败');
    expect(readable(marker?.segments)).toEqual([
      { type: 'text', content: '不是 JSON' },
      { type: 'rejected', reason },
      { type: 'rejected', reason },
    ]);
  });

  it('名额用完仍不合格的一版不外发、不落库成回复', async () => {
    const { sent, archived, say } = await boot('zz-fmt', [{ content: '不是 JSON' }, { content: '还不是 JSON' }]);
    await say();

    expect(sent).toEqual([]);
    expect(archived).toEqual([]);
  });

  it('允许重试 2 次、第一次重试就合格：外发它，不再请求', async () => {
    const { recorder, sent, say } = await boot('zz-fmt2', [
      { content: '不是 JSON' },
      { content: RAW_JSON },
      { content: '多出来的一次' },
    ]);
    await say();

    expect(recorder.length).toBe(2);
    expect(sent.map(m => m.content)).toEqual(['你好呀']);
  });

  it('只转述宿主结果的一轮回了空：照样重试，不推「这一版不合格」，落库的回复不带时间线', async () => {
    const { recorder, sent, archived, streams, say } = await boot('zz-plain', [{ content: '' }, { content: '结果' }]);
    await say({
      content: '结果',
      source: 'zz:probe',
      userId: undefined,
      people: [],
      hostNotice: { kind: 'zz-probe', reportOnly: true },
    });

    expect(recorder.length).toBe(2);
    expect(sent.map(m => m.content)).toEqual(['结果']);
    expect(streams.filter(c => c.rejected !== undefined)).toEqual([]);
    const reply = archived.find(m => m.role === 'assistant');
    expect(reply?.content).toBe('结果');
    expect(reply?.segments).toBeUndefined();
  });

  describe.each([
    ['停在输出上限', 'length', '（已在长度上限处截断）', /^\[错误\] 模型写到输出上限，回复还没写完/],
    [
      '被内容审查拦下',
      'content_filter',
      '（已被服务商的内容审查截断）',
      /^\[错误\] 这次回复被模型服务商的内容审查拦下/,
    ],
  ] as const)('%s', (_reason, finishReason, note, failure) => {
    const thoughtAll: ChatResponse = { content: '', reasoningContent: '想啊想', finishReason };
    const halfJson: ChatResponse = { content: '{"mood":"平静","message":"你', finishReason };
    it.each([
      ['纯文本人设，只有思考', 'zz-plain', [thoughtAll]],
      ['结构化输出，重试时只有思考', 'zz-fmt', [halfJson, thoughtAll]],
      ['结构化输出，重试的信封又没写全', 'zz-fmt', [halfJson, halfJson]],
    ])('没有正文（%s）：按出错收尾，在会话里说明原因，不当成她不想说话', async (_, card, responses) => {
      const { host, sent, archived, say } = await boot(card, responses);
      await say();

      expect(sent.map(m => m.content)).toEqual([expect.stringMatching(failure)]);
      expect(archived).toEqual([]);
      const stored = await host.memory.use.getHistory(SESSION, Infinity);
      const marker = stored.find(m => m.metadata?.[WellKnownMetadataKeys.TurnRecord] !== undefined);
      expect(marker?.metadata?.[WellKnownMetadataKeys.TurnRecord]).toMatchObject({ outcome: 'error' });
    });

    it('写到一半：末尾标明，外发、落库、时间线与流式同一份', async () => {
      const { sent, archived, streams, say } = await boot('zz-plain', [{ content: '写到一半', finishReason }]);
      await say();

      const content = `写到一半${note}`;
      expect(sent.map(m => m.content)).toEqual([content]);
      expect(archived).toMatchObject([{ content, segments: [{ type: 'text', content }] }]);
      expect(streams.map(c => c.contentDelta ?? '').join('')).toBe(content);
    });

    it('只转述宿主结果的一轮写到一半：正文末尾标明，落库的回复照旧不带时间线', async () => {
      const { sent, archived, streams, say } = await boot('zz-plain', [{ content: '写到一半', finishReason }]);
      await say({
        content: '结果',
        source: 'zz:probe',
        userId: undefined,
        people: [],
        hostNotice: { kind: 'zz-probe', reportOnly: true },
      });

      const reply = archived.find(m => m.role === 'assistant');
      expect(reply?.content).toBe(`写到一半${note}`);
      expect(reply?.segments).toBeUndefined();
      expect(sent.map(m => m.content)).toEqual([reply?.content]);
      expect(streams.filter(c => c.contentDelta)).toEqual([]);
    });

    it.each([
      ['服务端解码', 'zz-fmt', '你好呀'],
      ['客户端渲染', 'zz-client', RAW_JSON],
    ])('信封写全之后才停下（%s）：正文是完整的，外发、时间线与流式都不标', async (_, card, shown) => {
      const { sent, archived, streams, say } = await boot(card, [{ content: RAW_JSON, finishReason }]);
      await say();

      expect(sent.map(m => m.content)).toEqual([shown]);
      expect(archived).toMatchObject([
        {
          content: JSON.stringify({ mood: '平静', message: '你好呀' }),
          segments: [{ type: 'text', content: RAW_JSON }],
        },
      ]);
      expect(streams.map(c => c.contentDelta ?? '').join('')).toBe(RAW_JSON);
    });

    it('信封写全、回复字段是空字符串，之后才停下：是她不想说话，照旧静默', async () => {
      const content = JSON.stringify({ mood: '平静', message: '' });
      const { host, sent, say } = await boot('zz-fmt', [{ content, finishReason }]);
      await say();

      expect(sent).toEqual([]);
      const stored = await host.memory.use.getHistory(SESSION, Infinity);
      const marker = stored.find(m => m.metadata?.[WellKnownMetadataKeys.TurnRecord] !== undefined);
      expect(marker?.metadata?.[WellKnownMetadataKeys.TurnRecord]).toMatchObject({ outcome: 'silent' });
    });
  });

  it('服务端解码：content 落整串 JSON，metadata 带解码后的可见正文', async () => {
    const { archived, say } = await boot('zz-fmt', [{ content: RAW_JSON }]);
    await say();

    expect(archived.length).toBe(1);
    expect(archived[0].content).toBe(JSON.stringify({ mood: '平静', message: '你好呀' }));
    expect(archived[0].metadata?.[WellKnownMetadataKeys.VisibleContent]).toBe('你好呀');
  });

  it('客户端渲染：外发整串 JSON，落库 metadata 的可见正文仍是回复字段', async () => {
    const { sent, archived, say } = await boot('zz-client', [{ content: RAW_JSON }]);
    await say();

    expect(sent[0].content).toContain('"message"');
    expect(archived.length).toBe(1);
    expect(archived[0].metadata?.[WellKnownMetadataKeys.VisibleContent]).toBe('你好呀');
  });

  it('客户端渲染时回复字段为空，即使信封里有状态也静默，不外发、不保存回复', async () => {
    const { host, sent, streams, say } = await boot('zz-client', [{ content: '{"mood":"平静","message":""}' }]);
    const outcomes: { outcome: string; reply: string; done?: boolean }[] = [];
    host.hooks.use.middleware('agent:turn:after', async ({ outcome, reply }, next) => {
      outcomes.push({ outcome, reply, done: streams.at(-1)?.done });
      await next();
    });
    await say();
    expect(sent).toEqual([]);
    expect((await host.memory.use.getHistory(SESSION)).filter(m => m.role === 'assistant')).toEqual([]);
    expect(outcomes).toEqual([{ outcome: 'silent', reply: '', done: true }]);
  });

  const link = 'https://example.org/report';
  const report = (content: string) => ({
    content,
    source: 'report',
    userId: undefined,
    people: [],
    hostNotice: { kind: 'report', reportOnly: true },
  });
  it.each([
    ['回复字段只有空白', '报告已生成', '  '],
    ['链接只在状态字段里', link, '报告已生成'],
  ])('客户端渲染只转述通知时，%s要重试，只外发和保存合格的信封', async (_, content, message) => {
    const valid = JSON.stringify({ mood: '平静', message: content });
    const { sent, archived, say } = await boot('zz-client', [
      { content: JSON.stringify({ mood: content, message }) },
      { content: valid },
    ]);
    await say(report(content));
    expect(sent.map(m => m.content)).toEqual([valid]);
    expect(archived.map(m => m.content)).toEqual([valid]);
    expect(archived[0].metadata?.[WellKnownMetadataKeys.TurnRecord]).toMatchObject({ outcome: 'replied' });
  });

  it('客户端渲染只转述通知时，重试用尽仍缺链接，即使回复字段非空也静默', async () => {
    const invalid = { content: JSON.stringify({ mood: link, message: '报告已生成' }) };
    const { sent, archived, say } = await boot('zz-client', [invalid, invalid]);
    await say(report(link));
    expect(sent).toEqual([]);
    expect(archived).toEqual([]);
  });

  it('没有信封（纯文本人设）：不写可见正文键', async () => {
    const { archived, say } = await boot('zz-plain', [{ content: '普通回复' }]);
    await say();

    expect(archived.length).toBe(1);
    expect(archived[0].content).toBe('普通回复');
    expect(archived[0].metadata && WellKnownMetadataKeys.VisibleContent in archived[0].metadata).toBe(false);
  });

  it('同一会话连着两轮回同一句话：两句都外发、都落库', async () => {
    const { sent, archived, say } = await boot('zz-plain', [{ content: '好' }]);
    await say();
    await say();

    expect(sent.map(m => m.content)).toEqual(['好', '好']);
    expect(archived.map(m => m.content)).toEqual(['好', '好']);
  });

  it('外发的回复只带正文与这条回复的模型和 token；思考与时间线留在存档里', async () => {
    const usage = { promptTokens: 12, completionTokens: 3, totalTokens: 15 };
    const { sent, archived, say } = await boot('zz-plain', [
      { content: '普通回复', reasoningContent: '想一想', usage },
    ]);
    await say();

    const modelInfo = {
      provider: '@aalis/test-fixture-mock-llm',
      model: 'mock-model',
      promptTokens: 12,
      completionTokens: 3,
    };
    expect(sent.map(m => m.content)).toEqual(['普通回复']);
    // 删掉的字段与存档 Message 上保留的同名，grep 分不开，用编译期用例钉住
    // @ts-expect-error 出站消息不带思考
    expect(sent[0].reasoningContent).toBeUndefined();
    // @ts-expect-error 出站消息不带时间线
    expect(sent[0].segments).toBeUndefined();
    expect(sent[0].modelInfo).toStrictEqual(modelInfo);
    // @ts-expect-error modelInfo 没有总数：总数是两项之和
    expect(sent[0].modelInfo?.totalTokens).toBeUndefined();
    // @ts-expect-error modelInfo 没有用时：要用时由时间线条目的时刻算出
    expect(sent[0].modelInfo?.elapsedMs).toBeUndefined();

    expect(archived).toHaveLength(1);
    expect(archived[0].reasoningContent).toBe('想一想');
    expect(archived[0].segments).toEqual([
      { type: 'reasoning_text', content: '想一想', startTime: expect.any(Number), endTime: expect.any(Number) },
      { type: 'text', content: '普通回复' },
    ]);
    expect(archived[0].metadata?.modelInfo).toStrictEqual(modelInfo);
  });

  it.each(['zz-plain', 'zz-fmt'])('%s：交给模型的历史里她的回复照存的原文，快照里同样；存着的消息不动', async card => {
    const { host, recorder, say, snapshot } = await boot(card, [{ content: RAW_JSON }]);
    await host.memory.use.saveMessage(SESSION, { role: 'user', content: '早', timestamp: 999 });
    await host.memory.use.saveMessage(SESSION, { ...ENVELOPE_REPLY });

    const snapped = await snapshot();
    await say();

    const pastReply = (messages: readonly Message[]) => messages.find(m => m.timestamp === ENVELOPE_REPLY.timestamp);
    expect(pastReply(recorder[0].messages)?.content).toBe(ENVELOPE_REPLY.content);
    expect(pastReply(snapped)?.content).toBe(ENVELOPE_REPLY.content);
    const stored = await host.memory.use.getHistory(SESSION, Infinity);
    expect(
      stored.slice(0, 2).map(m => m.content),
      '时间标注应加在副本上',
    ).toEqual(['早', ENVELOPE_REPLY.content]);
  });

  it('快照与真实回合同一个读法：用户历史带时间标注，断掉的工具调用补一条结果', async () => {
    const { host, recorder, say, snapshot } = await boot('zz-plain', [{ content: '好' }]);
    // 同年的标注是「月/日 时:分」
    const at = new Date(new Date().getFullYear(), 0, 2, 3, 4).getTime();
    await host.memory.use.saveMessage(SESSION, { role: 'user', content: '早', timestamp: at });
    await host.memory.use.saveMessage(SESSION, {
      role: 'assistant',
      content: '',
      timestamp: at + 1,
      toolCalls: [{ id: 'zz-broken', type: 'function', function: { name: 'zz_probe', arguments: '{}' } }],
    });

    const snapped = await snapshot();
    await say();

    const past = [
      { role: 'user', content: '(1/2 03:04) 早' },
      { role: 'assistant', content: '' },
      { role: 'tool', content: expect.stringContaining('可能已经执行') },
    ];
    expect(dialogue(snapped)).toEqual(past);
    expect(dialogue(recorder[0].messages).slice(0, -1)).toEqual(past);
  });

  it('表格分隔行不改写：外发与落库都是模型的原文', async () => {
    const raw = 'A | B\n---\n正文';
    const { sent, archived, say } = await boot('zz-plain', [{ content: raw }]);
    await say();

    expect(sent[0].content).toBe(raw);
    expect(archived[0].content).toBe(raw);
  });

  it('流里漏出的协议标记：落库的正文与时间线都剥掉', async () => {
    const leak = `<${FW}${FW}DSML${FW}${FW}tool_calls><${FW}${FW}DSML${FW}${FW}invoke name="zz">x</${FW}${FW}DSML${FW}${FW}invoke></${FW}${FW}DSML${FW}${FW}tool_calls>`;
    const { archived, say } = await boot('zz-plain', [{ content: `前文${leak}` }]);
    await say();

    expect(archived[0].content).toBe('前文');
    expect(archived[0].segments).toEqual([{ type: 'text', content: '前文' }]);
  });

  /** 四个锚位各挂一个探针贡献（正文是「ZZ-<锚位>」），存好历史后发一条空闲开话题的提示，交出发给模型的消息 */
  const idleTurn = async (history: Message[]): Promise<Message[]> => {
    const { host, recorder } = await boot('zz-plain', [{ content: '好' }]);
    await app.plugins.register(
      definePlugin({
        name: 'zz-anchors',
        uses: { contributions },
        apply(caps) {
          for (const anchor of ['knowledge', 'context', 'turn-context', 'turn-hint'] as const) {
            caps.contributions.use.contribute('agent:prompt', { id: anchor, anchor, build: () => `ZZ-${anchor}` });
          }
        },
      }),
    );
    for (const m of history) await host.memory.use.saveMessage(SESSION, m);
    await host.agent.use.handleMessage({
      content: '开个话题',
      sessionId: SESSION,
      platform: 'test',
      source: 'other-idle',
      triggerType: 'idle',
    });
    return recorder[0].messages;
  };
  /** 每条消息的样子：探针取正文，其余取 injector，没有 injector 的取角色 */
  const layout = (messages: readonly Message[]) =>
    messages.map(m => (String(m.content).startsWith('ZZ-') ? m.content : (m.metadata?.injector ?? m.role)));

  it('空闲开话题：提示以 system 指令块交给模型，前面照常有易变块；材料与提示的落点同普通轮，不插进历史', async () => {
    const messages = await idleTurn([
      { role: 'user', content: '早', timestamp: 1000 },
      { role: 'assistant', content: '早呀', timestamp: 1001 },
    ]);

    expect(layout(messages)).toEqual([
      'persona',
      'ZZ-knowledge',
      'ZZ-context',
      'user',
      'assistant',
      'ZZ-turn-context',
      'persona-volatile',
      'ZZ-turn-hint',
      'idle-prompt',
    ]);
    const prompt = messages[messages.length - 1];
    expect(prompt.role).toBe('system');
    expect(String(prompt.content)).toContain('开个话题');
  });

  it('空闲开话题、历史为空：头部的材料仍在本轮诸块之前，不落到提示之后', async () => {
    const messages = await idleTurn([]);

    expect(layout(messages)).toEqual([
      'persona',
      'ZZ-knowledge',
      'ZZ-context',
      'ZZ-turn-context',
      'persona-volatile',
      'ZZ-turn-hint',
      'idle-prompt',
    ]);
  });
});
