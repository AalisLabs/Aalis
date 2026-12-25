import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { persona } from '../../packages/api-persona/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import anthropic from '../../packages/plugin-llm-anthropic/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage, Message } from '../../packages/schema-message/src/index.js';
import { type Block, replyEvents, sseResponse } from '../fixtures/anthropic-stream.js';
import { registerHubs, use } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 缓存断点落在哪、下一次请求读得到多少：真的 agent 与接入插件跑几轮，替身记下每次的请求体，再照官方文档的规则逐次核
// （https://platform.claude.com/docs/en/build-with-claude/prompt-caching）。不发真请求。
// ════════════════════════════════════════════════════════════

type Wire = { type: string; text?: string; cache_control?: unknown };
interface Body {
  model: string;
  tools?: unknown[];
  system?: Wire[];
  messages: Array<{ role: string; content: Wire[] }>;
  tool_choice?: unknown;
  thinking?: unknown;
  output_config?: unknown;
}

/** 每处断点往回看的块数，连它自己 */
const LOOKBACK = 20;

/**
 * 服务端的提示缓存：前缀是模型与工具定义、system、messages 依次接起来的，到哪一块为止、每一块都相同才算同一份；一处断点写一个条目，
 * 读的时候从每处断点往回看 LOOKBACK 块，找先前写下的。tool_choice、思考、档位与有没有图变了，messages 里的都对不上。
 * 官方接口把连着的几个工具调用（工具结果）算作一块，别的平台没写，这里逐块数，只会少算。不管有效期与最短长度。
 * 交回这次请求的各块（去掉断点）、断点在第几块、开头读得到几块
 */
function promptCache() {
  const written = new Set<string>();
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return ({ model, tools, system = [], messages, tool_choice, thinking, output_config }: Body) => {
    const image = messages.some(({ content }) => content.some(({ type }) => type === 'image'));
    const settings = [tool_choice, thinking, output_config, image];
    const scoped = [
      ...system.map(block => ({ scope: [] as unknown[], block })),
      ...messages.flatMap(({ role, content }) => content.map(block => ({ scope: [role, settings], block }))),
    ];
    const blocks: string[] = [];
    const prefixes: string[] = [];
    const marks: number[] = [];
    for (const { scope, block } of scoped) {
      const { cache_control, ...rest } = block;
      if (cache_control) {
        expect(cache_control).toEqual({ type: 'ephemeral' });
        expect(['text', 'image', 'tool_use', 'tool_result'], '收断点的块').toContain(block.type);
        if (block.type === 'text') expect(block.text?.trim(), '空的正文不收断点').not.toBe('');
        marks.push(blocks.length);
      }
      blocks.push(JSON.stringify(rest));
      prefixes.push(digest([prefixes.at(-1) ?? digest([model, tools]), scope, rest]));
    }
    expect(marks.length, '一次请求至多 4 处断点').toBeLessThanOrEqual(4);
    let read = 0;
    for (const mark of marks) {
      for (let i = mark; i >= 0 && i > mark - LOOKBACK; i--) if (written.has(prefixes[i])) read = Math.max(read, i + 1);
    }
    for (const mark of marks) written.add(prefixes[mark]);
    return { blocks, marks, read };
  };
}

const LOCAL = 'local';
const ROOM = 'onebot:10000:group:20001';
/** 开头不变的几块：系统提示与知识 */
const HEAD = 2;
/** 每轮都变的材料：各写一个新的序号 */
const MATERIAL = '本轮材料';
const PNG = 'data:image/png;base64,aW1n';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  vi.unstubAllGlobals();
});

/** materials 为假时没有每轮的材料：不装人设，也没有插件往本轮注入；context 是模型的上下文长度 */
async function boot({ materials = true, context = 1_000_000 } = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await registerNetwork(app);
  const host = app.bind({ provide, services, agent, contributions, messageArchive, tools });
  const local = { id: LOCAL, children: [], status: 'waiting', config: {}, createdAt: 0, updatedAt: 0 };
  host.provide.use(sessionManager, sessionTableManager([storedRoom(ROOM), local]));

  const bodies: Body[] = [];
  let replies: Block[][] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    if (String(input).includes('/v1/models/')) {
      const capabilities = { image_input: { supported: true }, thinking: { types: { adaptive: { supported: true } } } };
      return Response.json({ max_input_tokens: context, max_tokens: 1000, capabilities });
    }
    bodies.push(JSON.parse(String(init?.body)));
    const blocks = replies.shift() ?? [{ type: 'text', text: [`回复 ${bodies.length}`] }];
    const stop_reason = blocks.some(({ type }) => type === 'tool_use') ? 'tool_use' : 'end_turn';
    return sseResponse(replyEvents(blocks, { stop_reason }));
  });

  await use(app, anthropic, { apiKey: 'k', models: 'm' });
  await use(app, sessionValuesPlugin({}));
  await use(app, toolsPlugin, { enabledToolGroups: ['other'] });
  await use(app, memoryInMemory);
  await use(app, messageArchivePlugin, { debugLogs: false });
  await use(app, agentPlugin, { systemPrompt: 'test' });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'probe', description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => '查到了',
    policy: { level: 0, confirm: false },
  });
  host.contributions.use.contribute('agent:prompt', { id: 'known', anchor: 'knowledge', build: () => '知识' });
  if (materials) {
    let n = 0;
    host.provide.use(persona, {
      getSystemPrompt: () => '人设',
      getVolatilePrompt: () => `现在是第 ${++n} 刻`,
    } as never);
    const build = () => `${MATERIAL} ${++n}`;
    host.contributions.use.contribute('agent:prompt', { id: 'material', anchor: 'turn-context', build });
  }

  let said = 0;
  const inbound = (sessionId: string, extra: Partial<IncomingMessage>): IncomingMessage => ({
    content: `第 ${++said} 句`,
    sessionId,
    ...(sessionId === ROOM
      ? { platform: 'onebot', selfId: '10000', sessionType: 'group', userId: '30001', nickname: '群友' }
      : { platform: 'webui', userId: 'console' }),
    ...extra,
  });
  /** 每一轮发出的请求 */
  const turns: Body[][] = [];
  /** 跑一轮：先调 rounds 次工具（每次先想一想、并行两个），再回复；群里的话一到就记 */
  const say = async (
    sessionId: string,
    { rounds = 0, ...extra }: { rounds?: number } & Partial<IncomingMessage> = {},
  ) => {
    const message = inbound(sessionId, extra);
    if (sessionId === ROOM && !message.source) await host.messageArchive.use.recordArrival(message);
    const from = bodies.length;
    replies = Array.from({ length: rounds }, (_, round) => [
      { type: 'thinking', thinking: [`想 ${from} ${round}`], signature: 's' },
      { type: 'text', text: ['我查一下'] },
      ...['a', 'b'].map(
        (id): Block => ({ type: 'tool_use', id: `t${from}_${round}${id}`, name: 'probe', json: ['{}'] }),
      ),
    ]);
    await host.agent.use.handleMessage(message);
    turns.push(bodies.slice(from));
    expect(turns.at(-1)).toHaveLength(rounds + 1);
  };
  /** 群里别人说的 count 句，没叫她回 */
  const chatter = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const message = inbound(ROOM, {});
      await host.messageArchive.use.recordArrival(message);
      await host.messageArchive.use.archiveIncoming(message);
    }
  };
  const notice = (sessionId: string) =>
    host.messageArchive.use.archiveNotice!({ sessionId, noticeType: 'zz-notice', content: `有人进群 ${++said}` });
  return { say, chatter, notice, turns, bodies, model: host.services.use.get(llm)! };
}

/** 逐次核过去：每一轮的各次请求 */
function audit(turns: Body[][]) {
  const send = promptCache();
  return turns.map(requests => requests.map(send));
}

/** 只在这一轮有的：每轮的材料、指令块，与带图的那一条（正文后面跟着图） */
const passing = (block: string, i: number, blocks: string[]) =>
  block.includes(MATERIAL) || /\[跨会话委派 — |\[宿主通知\]\\n/.test(block) || !!blocks[i + 1]?.includes('"image"');

/** 这次请求里下一轮照样有的有几块：系统提示、知识、历史与这一轮的输入 */
const pastOf = ({ blocks }: { blocks: string[] }) => {
  const at = blocks.findIndex(passing);
  expect(at, '有每轮的材料').toBeGreaterThan(0);
  return at;
};

describe('两轮之间读得到上一轮的整段历史，工具循环里读得到上一次请求的全部', () => {
  type Session = Awaited<ReturnType<typeof boot>>;
  it.each<[string, (s: Session) => Promise<void>]>([
    [
      '普通消息',
      async ({ say }) => {
        for (let i = 0; i < 4; i++) await say(LOCAL);
      },
    ],
    [
      '调工具的一轮',
      async ({ say }) => {
        await say(LOCAL);
        await say(LOCAL, { rounds: 3 });
        await say(LOCAL);
        await say(LOCAL, { rounds: 2 });
      },
    ],
    [
      '调了很多次工具的一轮，历史一次多出几十块',
      async ({ say }) => {
        await say(LOCAL);
        for (let i = 0; i < 2; i++) await say(LOCAL, { rounds: 15 });
        await say(LOCAL);
      },
    ],
    [
      '群里两轮之间多了几十句',
      async ({ say, chatter }) => {
        await chatter(5);
        for (let i = 0; i < 3; i++) {
          await say(ROOM);
          await chatter(60);
        }
        await say(ROOM);
      },
    ],
    [
      '历史以平台通知开头',
      async ({ say, notice }) => {
        await notice(ROOM);
        for (let i = 0; i < 3; i++) await say(ROOM);
      },
    ],
    [
      '历史以平台通知结尾',
      async ({ say, notice }) => {
        for (let i = 0; i < 4; i++) {
          await say(ROOM);
          await notice(ROOM);
        }
      },
    ],
    [
      '接连几轮带图',
      async ({ say }) => {
        const attachments = () => [{ kind: 'image' as const, data: PNG, mimeType: 'image/png' }];
        for (let i = 0; i < 4; i++) await say(LOCAL, { attachments: attachments(), rounds: i });
      },
    ],
    [
      '别的会话交来的任务与宿主通知各开一轮',
      async ({ say }) => {
        await say(LOCAL);
        await say(LOCAL, { triggerType: 'proactive', source: 'zz-task', userId: undefined, rounds: 1 });
        await say(LOCAL);
        await say(LOCAL, { hostNotice: { kind: 'zz-report', id: 'n1' }, source: 'zz-reporter', userId: undefined });
        await say(LOCAL);
      },
    ],
  ])('%s', async (_what, run) => {
    const s = await boot();
    await run(s);

    const turns = audit(s.turns);
    const reads: Array<[number, number]> = [];
    for (const [t, [first, ...rest]] of turns.entries()) {
      for (const [i, { read }] of rest.entries()) expect(read, '工具循环').toBe(turns[t][i].blocks.length);
      if (t > 0) reads.push([first.read, pastOf(turns[t - 1][0])]);
    }
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.map(([read]) => read)).toEqual(reads.map(([, past]) => past));
  });

  it('没有每轮的材料：读得到上一轮第一次请求的全部', async () => {
    const { say, turns } = await boot({ materials: false });
    for (const rounds of [0, 0, 12, 0]) await say(LOCAL, { rounds });

    const [first, second, third, fourth] = audit(turns);
    expect([second[0].read, third[0].read]).toEqual([first[0].blocks.length, second[0].blocks.length]);
    expect(fourth[0].read).toBe(third[0].blocks.length);
  });

  it('历史被裁短的那一轮读得到开头那几块，之后照旧读得到整段历史', async () => {
    const { say, turns } = await boot({ context: 6000 });
    for (let i = 0; i < 40; i++) await say(LOCAL, { content: `第 ${i} 句 ${'x'.repeat(300)}` });

    const requests = audit(turns).map(([first]) => first);
    let cuts = 0;
    for (let i = 1; i < requests.length; i++) {
      const past = pastOf(requests[i - 1]);
      const kept = requests[i - 1].blocks.slice(0, past).every((block, at) => block === requests[i].blocks[at]);
      if (!kept) cuts++;
      expect(requests[i].read, `第 ${i} 轮${kept ? '' : '，裁短了'}`).toBe(kept ? past : HEAD);
    }
    expect(cuts).toBeGreaterThan(0);
  });
});

describe('每轮的材料排在这一轮的输入之前或之后都一样', () => {
  const injected = (injector: string, content: string): Message => ({
    role: 'system',
    content,
    metadata: { injector },
  });
  const reply = (turnId: string, extra: Partial<Message> = {}): Message => ({
    role: 'assistant',
    content: `回 ${turnId}`,
    metadata: { turnId },
    ...extra,
  });
  const round = (turnId: string, i: number): Message[] => [
    reply(turnId, {
      toolCalls: [{ id: `${turnId}_${i}`, type: 'function', function: { name: 'a', arguments: '{}' } }],
    }),
    { role: 'tool', content: `结果 ${i}`, toolCallId: `${turnId}_${i}`, metadata: { turnId } },
  ];
  const chat = (count: number, tag: string): Message[] =>
    Array.from({ length: count }, (_, i) => ({ role: 'user', content: `${tag} ${i}` }));

  const past = chat(3, '早先');
  const between: Array<[string, Message[]]> = [
    ['一问一答', [reply('t1')]],
    ['之后群里又说了几十句', [reply('t1'), ...chat(50, '之后')]],
    ['调了很多次工具', [...Array.from({ length: 20 }, (_, i) => round('t1', i)).flat(), reply('t1')]],
    [
      '调了很多次工具，中间插进来的话也在这一轮里',
      [
        ...Array.from({ length: 15 }, (_, i) => round('t1', i)).flat(),
        ...chat(1, '插话'),
        ...Array.from({ length: 15 }, (_, i) => round('t1', 100 + i)).flat(),
        reply('t1'),
      ],
    ],
  ];
  /** 材料与输入怎么排，上一轮的输入下一轮读不读得到：排在材料前面时它接着历史，一起读得到 */
  const orders: Array<[string, (material: Message, input: Message) => Message[], number]> = [
    ['材料在输入之前', (material, input) => [material, input], 0],
    ['材料在输入之后', (material, input) => [input, material], 1],
  ];

  describe.each(orders)('%s', (_order, arrange, asked) => {
    /** 接连两轮，历史各是 histories 的一份；交回第二轮的请求 */
    const second = async (...histories: [Message[], Message[]]) => {
      const { model, bodies } = await boot();
      for (const [n, history] of histories.entries()) {
        const turn = arrange(injected('zz/material', `${MATERIAL} ${n}`), { role: 'user', content: `输入 ${n}` });
        await model.chat({
          messages: [injected('persona', '人设'), injected('zz/known', '知识'), ...history, ...turn],
        });
      }
      return audit([bodies])[0][1];
    };

    it.each(between)('%s', async (_what, added) => {
      const { read } = await second(past, [
        ...past,
        { role: 'user', content: '输入 0', metadata: { turnId: 't1' } },
        ...added,
      ]);
      expect(read).toBe(HEAD + past.length + asked);
    });

    const notice: Message = { role: 'notice', content: '有人进群' };
    it.each([
      ['原先历史以平台通知开头，丢掉之后不是', [notice, ...past], past],
      ['丢掉之后历史以平台通知开头', [...past, notice, ...past], [notice, ...past]],
    ])('%s：读得到开头那几块', async (_what, before, after) => {
      expect((await second(before, after)).read).toBe(HEAD);
    });
  });
});
