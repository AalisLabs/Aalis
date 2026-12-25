import { afterEach, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { persona } from '../../packages/api-persona/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import openaiPlugin from '../../packages/plugin-llm-openai/src/index.js';
import memoryHistoryPlugin from '../../packages/plugin-memory-history/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { seedRooms } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 两轮之间，服务商存下的前缀接得上：这一轮的输入发出去的那一条，与下一轮它在历史里的那一条逐字节相同；每轮都变的材料排在输入
// 之后，到输入为止的那一段（开头、历史、输入）在下一次请求里原样排在最前面。
// 在发往服务商的那一层比：真的 OpenAI 插件，桩 fetch 记下每次请求体，逐条比 messages 的 JSON（内容、角色、name）。每次请求的材料都
// 不同：召回（真的跨会话近期消息，两轮之间别的群又说了话）、时间（易变块带次数）、平台提示（贴着这一轮的提示带次数）、群里的
// 「对谁说的」。带图的见 agent-input-images.test.ts。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const OTHER_GROUP = 'onebot:10000:group:20002';
const PRIVATE = 'onebot:10000:private:30001';
const PROBE = 'zz_probe';

interface Wire {
  role: string;
  content: string | null;
  name?: string;
  tool_calls?: unknown[];
}

const apps: App[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  globalThis.fetch = realFetch;
});

async function boot() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await registerNetwork(app);
  const sent: Wire[][] = [];
  /** 接下来几次请求各先调一次探针工具 */
  let toolCalls = 0;
  /** 第几次请求、答它之前做的事 */
  const answering = new Map<number, () => Promise<void>>();
  /** 工具执行着的时候做的事 */
  let duringTool = async () => {};
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: Wire[] };
    const n = sent.push(messages);
    await answering.get(n)?.();
    const delta =
      toolCalls > 0
        ? { tool_calls: [{ index: 0, id: `call-${n}`, function: { name: PROBE, arguments: '{}' } }] }
        : { content: `回答 ${n}` };
    if (toolCalls > 0) toolCalls--;
    const frames = [`data: ${JSON.stringify({ choices: [{ delta }] })}`, 'data: [DONE]'];
    return new Response(frames.join('\n\n'), { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;

  await app.plugins.register(memoryInMemoryPlugin);
  const store: MemoryService = app.bind({ memory }).memory.use;
  await seedRooms(store, { [GROUP]: '一群', [OTHER_GROUP]: '二群', [PRIVATE]: '甲' });
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(memoryHistoryPlugin, { maxAgeMinutes: 0, headerText: '召回' });
  await app.plugins.register(toolsPlugin);
  await app.plugins.register(openaiPlugin, {
    apiKey: 'zz-key',
    baseUrl: 'https://llm.invalid/v1',
    customModels: 'zz-m',
    discoverModels: false,
  });
  const host = app.bind({ agent, contributions, provide, tools });
  let builds = 0;
  host.provide.use(persona, {
    getSystemPrompt: () => '人设',
    getVolatilePrompt: () => `当前时间：第 ${++builds} 刻`,
    getPersonaName: () => '她',
  });
  host.contributions.use.contribute('agent:prompt', {
    id: 'hint',
    anchor: 'turn-hint',
    build: () => `平台提示 ${++builds}`,
  });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: PROBE, description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => {
      await duringTool();
      return 'ok';
    },
    policy: { level: 0, confirm: false },
  });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  for (const { name } of [openaiPlugin, memoryHistoryPlugin, agentPlugin]) {
    expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  }

  const say = async (sessionId: string, content: string, extra: Partial<IncomingMessage> = {}) => {
    const group = sessionId !== PRIVATE;
    await host.agent.use.handleMessage({
      sessionId,
      platform: 'onebot',
      selfId: '10000',
      userId: '30001',
      nickname: '甲',
      content,
      triggerType: 'immediate',
      ...(group ? { sessionType: 'group', groupId: sessionId.split(':').at(-1) } : { sessionType: 'private' }),
      ...extra,
    });
  };
  return {
    say,
    sent,
    /** 接下来这一轮先调 n 次工具；during 在每次执行时跑 */
    useTools: (n: number, during = async () => {}) => {
      toolCalls = n;
      duringTool = during;
    },
    /** 模型答第 n 次请求之前先做 during */
    whileAnswering: (n: number, during: () => Promise<void>) => void answering.set(n, during),
    /** 别的群里又有人说话：下一轮的召回随之变 */
    heardElsewhere: (content: string) =>
      store.saveMessage(OTHER_GROUP, {
        role: 'user',
        content,
        timestamp: Date.now(),
        metadata: { platform: 'onebot', userId: '30009' },
      }),
  };
}

const lines = (messages: Wire[]) => messages.map(m => JSON.stringify(m));
/** 到这次请求里最后一条输入为止的那一段：开头、历史、输入（材料都是 system，工具调用与结果不是 user） */
const kept = (messages: Wire[]) => lines(messages.slice(0, messages.findLastIndex(m => m.role === 'user') + 1));

it('群聊、带工具、有召回的几轮：每次请求到输入为止的那一段，是下一次请求的前缀', async () => {
  const s = await boot();
  await s.heardElsewhere('二群一');
  await s.say(GROUP, '你怎么看');
  await s.heardElsewhere('二群二');
  s.useTools(2);
  await s.say(GROUP, '查一下', { userId: '30002', nickname: '乙' });
  await s.heardElsewhere('二群三');
  await s.say(GROUP, '还有呢', { userId: '30002', nickname: '乙' });
  await s.say(GROUP, '<at id="30002">乙</at> 好了', { triggerType: 'interval' });

  expect(s.sent).toHaveLength(6);
  for (const [i, messages] of s.sent.entries()) {
    const text = JSON.stringify(messages);
    // 比得出东西：每次请求里四样材料都在，都在输入之后
    for (const block of ['二群一', '当前时间：', '【对谁说的】', '平台提示']) {
      const at = messages.findIndex(m => m.role === 'system' && m.content?.includes(block));
      expect(at, `第 ${i + 1} 次请求的「${block}」`).toBeGreaterThan(messages.findLastIndex(m => m.role === 'user'));
    }
    expect(text.includes('二群三')).toBe(i >= 4);
    const next = s.sent[i + 1];
    if (next) expect(lines(next).slice(0, kept(messages).length), `第 ${i + 2} 次请求`).toEqual(kept(messages));
  }
});

const quoted: Partial<IncomingMessage> = {
  replyTo: { messageId: '5', userId: '30002', nickname: '乙', content: '晚上吃什么' },
};
const withFile: Partial<IncomingMessage> = {
  attachments: [{ kind: 'file', name: 'a.txt', data: 'attachments:/x/a.txt' }],
  _attachmentDescriptions: ['[文件: a.txt (1 KB) | ref:attachments:/x/a.txt]\n说明：正文没有放进上下文'],
};

/** 一次请求里系统提示以后的各条是什么：材料按开头的字认，真人的话取尖括号记号 */
const MARKS: ReadonlyArray<readonly [string, string]> = [
  ['召回', '召回'],
  ['用户消息中包含系统预处理的附件描述', '附件说明'],
  ['当前时间', '时间'],
  ['上面最后几条是你上一轮进行期间到的。', '上一轮期间到的'],
  ['上面最后几条是你这一轮进行期间到的。', '这一轮期间到的'],
  ['【对谁说的】', '对谁说的'],
  ['平台提示', '平台提示'],
  ['[宿主通知]', '宿主通知'],
  ['[跨会话委派', '委派'],
];
const layout = (messages: Wire[]) =>
  messages.slice(1).map(({ role, content, tool_calls }) => {
    const text = content ?? '';
    if (role === 'system') return MARKS.find(([start]) => text.startsWith(start))?.[1] ?? text;
    if (role === 'user') return text.match(/<[^<>\s]+>/)?.[0] ?? text;
    return role === 'tool' ? '结果' : tool_calls ? '调用' : text;
  });

it('带附件描述的群里一轮，先后调两次工具：材料只在输入之后放一次，工具调用排在材料之后，每次请求以上一次整个为前缀', async () => {
  const s = await boot();
  await s.heardElsewhere('二群一');
  await s.say(GROUP, '<一>');
  s.useTools(2);
  await s.say(GROUP, '<二>', withFile);

  const first = ['<一>', '回答 1', '<二>', '召回', '附件说明', '时间', '对谁说的', '平台提示'];
  expect(s.sent.slice(1).map(layout)).toEqual([
    first,
    [...first, '调用', '结果'],
    [...first, '调用', '结果', '调用', '结果'],
  ]);
  for (const n of [1, 2]) expect(lines(s.sent[n + 1]).slice(0, s.sent[n].length)).toEqual(lines(s.sent[n]));
});

it('途中插进来两条、最后回复时又来两条：每一段都是先列话，再写说明、对谁说的与平台提示；先前的一个字不动', async () => {
  const s = await boot();
  await s.heardElsewhere('二群一');
  const later: Promise<void>[] = [];
  const say = (content: string) => void later.push(s.say(GROUP, content, { userId: '30002', nickname: '乙' }));
  const arrived = () => new Promise(resolve => setTimeout(resolve, 50));
  s.useTools(1, async () => {
    say('<插一>');
    say('<插二>');
    await arrived();
  });
  s.whileAnswering(2, async () => {
    say('<排一>');
    say('<排二>');
    await arrived();
  });
  await s.say(GROUP, '<开>');
  await Promise.all(later);

  const opened = ['<开>', '召回', '时间', '对谁说的', '平台提示'];
  const joined = ['调用', '结果', '<插一>', '<插二>', '这一轮期间到的', '对谁说的', '平台提示'];
  expect(s.sent.map(layout)).toEqual([
    opened,
    [...opened, ...joined],
    [
      ...['<开>', '调用', '结果', '<插一>', '<插二>', '回答 2'],
      ...['<排一>', '<排二>', '召回', '时间', '上一轮期间到的', '对谁说的', '平台提示'],
    ],
  ]);
  expect(lines(s.sent[1]).slice(0, s.sent[0].length)).toEqual(lines(s.sent[0]));
  // 下一轮的开头接得上到开轮那句为止的一段，三句话进了历史逐字节不变
  expect(lines(s.sent[2]).slice(0, 2)).toEqual(lines(s.sent[0]).slice(0, 2));
  const said = (messages: Wire[]) => lines(messages.filter(m => m.role === 'user'));
  expect(said(s.sent[2]).slice(0, 3)).toEqual(said(s.sent[1]));
});

it.each<[string, Partial<IncomingMessage>, string[]]>([
  [
    '宿主通知',
    { userId: undefined, source: 'zz-task', people: [], hostNotice: { kind: 'zz-task', id: '1' } },
    ['宿主通知', '召回', '平台提示'],
  ],
  ['委派任务', { userId: undefined, source: 'subtask', triggerType: 'proactive' }, ['委派', '召回', '平台提示']],
  [
    '空闲开话题',
    { userId: undefined, source: 'zz-idle', triggerType: 'idle' },
    [expect.stringMatching(/<事>$/), '召回', '时间', '平台提示'],
  ],
])('没有真人的话的一轮（%s）：指令块就是这一轮的输入，材料排在它之后，再往后是工具调用', async (_name, extra, opened) => {
  const s = await boot();
  await s.heardElsewhere('二群一');
  await s.say(GROUP, '<一>');
  s.useTools(1);
  await s.say(GROUP, '<事>', extra);

  const past = ['<一>', '回答 1'];
  expect(s.sent.slice(1).map(layout)).toEqual([
    [...past, ...opened],
    [...past, ...opened, '调用', '结果'],
  ]);
  expect(lines(s.sent[2]).slice(0, s.sent[1].length)).toEqual(lines(s.sent[1]));
});

it.each<[string, string, Partial<IncomingMessage>]>([
  ['私聊', PRIVATE, {}],
  ['群聊', GROUP, {}],
  ['群里带引用', GROUP, quoted],
  ['带文件说明', PRIVATE, withFile],
  ['戳一戳', GROUP, { noticeType: 'poke', noticeTargetIsSelf: true }],
])('%s', async (_name, sessionId, extra) => {
  const s = await boot();
  await s.say(sessionId, '看看这个', extra);
  await s.say(sessionId, '嗯', { userId: '30002', nickname: '乙' });

  const inputs = s.sent.map(messages => messages.filter(m => m.role === 'user').map(m => JSON.stringify(m)));
  expect(inputs.map(each => each.length)).toEqual([1, 2]);
  expect(inputs[0][0]).toContain('看看这个');
  expect(inputs[0][0]).toContain('"name":"30001"');
  expect(inputs[1][0]).toBe(inputs[0][0]);
});
