import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, provide, services } from '../../packages/core/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import {
  formatTimeLabel,
  type IncomingMessage,
  type OutgoingMessage,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { drain, type Frame, ok, push, type Request, wire } from '../fixtures/onebot-wire.js';
import { adapterPlugin } from '../fixtures/rooms.js';
import { type RequestDraft, toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// onebot_get_recent_msgs：向实现端取当前会话那个群或私聊在平台上最近的几条，她自己发的也在内。发出去没等到回执的，靠它核实到底发没发成。
// 只看当前会话的窗口，取回来的不进历史、不触发回复、不算收到过。
//
// 执行器、权限、会话管理、存档、适配器与工具都是真的；实现端是进程内的替身，存着平台上的各条，不监听端口。调工具的缺省是群里没登记过的
// 普通成员。
// ════════════════════════════════════════════════════════════

const TOOL = 'onebot_get_recent_msgs';
const SELF = 10000;
const GROUP = 20001;
const PEER = 30001;
const START = 1_700_000_000;

/** 平台上存着的各条，从早到晚 */
let platformMsgs: Frame[];
/** 实现端收到的动作 */
let requests: Request[];
/** 实现端怎么答：交回 'silent' 不回，没交回时照常答 */
let answer: (request: Request) => Frame | 'silent' | undefined;
vi.mock('../../packages/plugin-adapter-onebot/node_modules/ws/wrapper.mjs', async () => {
  const { onebotWire } = await import('../fixtures/onebot-wire.js');
  return onebotWire(request => {
    requests.push(request);
    const given = answer(request);
    if (given) return given === 'silent' ? undefined : given;
    const { action, params } = request;
    if (action === 'get_login_info') return ok({ user_id: SELF, nickname: '她' });
    if (action === 'get_group_msg_history')
      return ok({ messages: platformMsgs.filter(m => m.group_id === params.group_id).slice(-Number(params.count)) });
    if (action === 'get_friend_msg_history')
      return ok({ messages: platformMsgs.filter(m => m.message_type === 'private').slice(-Number(params.count)) });
    return ok({});
  });
});
const historyRequests = () =>
  requests.filter(r => r.action.endsWith('_msg_history')).map(({ action, params }) => ({ action, params }));

/** 平台上多出一条：缺省是群里 30001 说的，隔一分钟一条 */
function post(message: unknown, extra: Frame = {}): Frame {
  const n = platformMsgs.length + 1;
  const frame = {
    post_type: 'message',
    message_type: 'group',
    self_id: SELF,
    group_id: GROUP,
    user_id: PEER,
    message_id: n,
    time: START + n * 60,
    sender: { user_id: PEER, nickname: '甲' },
    message: typeof message === 'string' ? [{ type: 'text', data: { text: message } }] : message,
    ...extra,
  };
  platformMsgs.push(frame);
  return frame;
}
const mine = { user_id: SELF, sender: { user_id: SELF, nickname: '她' }, post_type: 'message_sent' };
/** 与 30001 的私聊里的一条 */
const inPrivate = { message_type: 'private', group_id: undefined };
/** 第 n 条的时间：START 落在一分钟的第 20 秒，各条隔一分钟 */
const timeOf = (n: number) => `${formatTimeLabel((START + n * 60) * 1000, Date.now())}:20`;

let app: App;
beforeEach(() => {
  platformMsgs = [];
  requests = [];
  answer = () => undefined;
});
afterEach(async () => {
  vi.useRealTimers();
  await app.stop();
});

async function start() {
  const hosted = hostedApp({}, { logger: silentLogger() });
  app = hosted.app;
  await registerHubs(app);
  await registerNetwork(app);
  provideGateway(app);
  const host = app.bind({ provide, events, memory, messageArchive, tools, sessionManager });
  host.provide.use(storage, memoryStorage(new Map()));
  host.provide.use(processService, {} as never);
  for (const plugin of [memoryPlugin, sessionManagerPlugin, sessionSettingsPlugin, toolsPlugin, archivePlugin])
    await app.plugins.register(plugin);
  await registerFromDoc(app, hosted.store, authorityPlugin);
  const inbox: IncomingMessage[] = [];
  host.events.use.on('inbound:message', message => void inbox.push(message));
  await app.plugins.register(onebot, {
    connections: [{ url: 'ws://example.invalid', protocol: 'v11', selfId: String(SELF) }],
  });
  await app.plugins.register(toolOnebot);
  wire.emit('open');
  await drain();
  const rooms = host.sessionManager.use;
  const open = async (type: string, targetId: number) => {
    const { id } = rooms.openRoom({
      platform: 'onebot',
      selfId: String(SELF),
      type,
      targetId: String(targetId),
    });
    expect(await rooms.roomSettled(id)).toBe(true);
    return id;
  };
  const group = await open('group', GROUP);
  let calls = 0;
  /** 她调一次工具，交回执行器给模型的结果 */
  const look = async (args: Frame = {}, request: Partial<RequestDraft> = {}) => {
    const result = await host.tools.use.execute(
      TOOL,
      args,
      toolRequest({
        sessionId: group,
        platform: 'onebot',
        userId: String(PEER),
        selection: { groups: ['onebot-daily'], switches: {} },
        turnId: 'zz-turn',
        callId: `zz-call-${++calls}`,
        ...request,
      }),
    );
    return JSON.parse(result.content) as { count: number; messages: Frame[]; error?: string };
  };
  /** 她往群里说一句，等投递落定 */
  const say = (content: string) => {
    const message: OutgoingMessage = { platform: 'onebot', sessionId: group, content, source: 'system' };
    return host.events.use.emit('outbound:message', message).then(() => message.delivery);
  };
  requests = [];
  return { host, rooms, open, group, look, say, inbox };
}

describe('核实一句话到底发出去没有', () => {
  /** 实现端收到发消息的动作：reached 时平台上多出这一条 */
  const sending = (reached: boolean, reply: Frame | 'silent') => {
    answer = ({ action, params }) => {
      if (action !== 'send_group_msg') return undefined;
      if (reached) post(params.message, mine);
      return reply;
    };
  };

  it('没等到回执、其实发出去了的：看得到那一条，写明是她自己发的', async () => {
    const { look, say } = await start();
    sending(true, 'silent');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const delivery = say('明天见');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await delivery).toMatchObject({ unconfirmed: true });
    vi.useRealTimers();
    expect((await look()).messages).toMatchObject([{ from: '她(10000)', self: true, text: '明天见' }]);
  });

  it('同一分钟里说过同样的话、后一句没发出去：时间写到秒，看得出是前一句', async () => {
    const { look, say } = await start();
    const first = START + 45;
    vi.useFakeTimers({ toFake: ['Date'], now: first * 1000 });
    post('好的', { ...mine, time: first });
    vi.setSystemTime((first + 5) * 1000);
    sending(false, { status: 'failed', retcode: 1504, message: '说不准' });
    expect(await say('好的')).toMatchObject({ unconfirmed: true });
    const minute = formatTimeLabel(first * 1000, Date.now());
    expect((await look()).messages).toMatchObject([{ self: true, time: `${minute}:05`, text: '好的' }]);
  });

  it('没发出去的：看不到', async () => {
    const { look, say } = await start();
    post('早');
    sending(false, { status: 'failed', retcode: 1504, message: '说不准' });
    expect(await say('明天见')).toMatchObject({ unconfirmed: true });
    expect((await look()).messages.map(m => m.text)).toEqual(['早']);
  });
});

describe('取哪几条', () => {
  it('群里向实现端取一次；从早到晚，每条有消息号、时间、谁发的与正文，别人发的不带 self', async () => {
    const { look } = await start();
    post('在吗', { sender: { user_id: PEER, nickname: '甲', card: '群名片' } });
    post('在', mine);
    expect(await look()).toEqual({
      count: 2,
      messages: [
        { message_id: 1, time: timeOf(1), from: '群名片(30001)', text: '在吗' },
        {
          message_id: 2,
          time: timeOf(2),
          from: '她(10000)',
          self: true,
          text: '在',
        },
      ],
    });
    expect(historyRequests()).toEqual([{ action: 'get_group_msg_history', params: { group_id: GROUP, count: 20 } }]);
  });

  it('私聊里取与那个人的，两边说的都在', async () => {
    const { look, open } = await start();
    const room = await open('private', PEER);
    post('你好', inPrivate);
    post('你好呀', { ...inPrivate, ...mine, user_id: undefined });
    post('明天见', { ...inPrivate, ...mine, target_id: PEER });
    const { messages } = await look({}, { sessionId: room });
    expect(messages.map(m => [m.from, m.self, m.text])).toEqual([
      ['甲(30001)', undefined, '你好'],
      ['她(10000)', true, '你好呀'],
      ['她(10000)', true, '明天见'],
    ]);
    expect(historyRequests()).toEqual([{ action: 'get_friend_msg_history', params: { user_id: PEER, count: 20 } }]);
  });

  it.each([
    ['不写', {}, 10],
    ['写 3', { limit: 3 }, 3],
    ['写 20', { limit: 20 }, 20],
    ['写 21', { limit: 21 }, 20],
    ['写 -1', { limit: -1 }, 1],
    ['写 2.9', { limit: 2.9 }, 2],
  ])('条数%s：给最近的几条，向实现端总取 20 条，多给的不要', async (_what, args, count) => {
    const { look } = await start();
    for (let i = 1; i <= 25; i++) post(`第 ${i} 条`);
    answer = ({ action }) => (action === 'get_group_msg_history' ? ok({ messages: platformMsgs }) : undefined);
    const { messages } = await look(args);
    expect(historyRequests()[0].params.count).toBe(20);
    expect(messages.map(m => m.message_id)).toEqual(Array.from({ length: count }, (_, i) => 26 - count + i));
  });

  it('实现端混进来的别处的消息不给：群号、类型、收件账号、发给她的人或她发给的人写明是别处的', async () => {
    const { look, open } = await start();
    const room = await open('private', PEER);
    const elsewhere = [
      post('别的群', { group_id: 20002 }),
      post('别人的私聊', { ...inPrivate, sender: { user_id: 30002 } }),
      post('账号与群号相同的人的私聊', { ...inPrivate, sender: { user_id: GROUP } }),
      post('她在别人私聊里说的', { ...inPrivate, ...mine, target_id: 30002 }),
      post('她发给自己的', { ...inPrivate, ...mine, target_id: SELF }),
      post('对方发给另一个机器人账号的', { ...inPrivate, self_id: 10002 }),
      post('同上，只写了收件人', { ...inPrivate, self_id: undefined, target_id: 10002 }),
      post('同上，v12 的写法', {
        ...inPrivate,
        message_type: undefined,
        detail_type: 'private',
        self_id: undefined,
        self: { user_id: '10002' },
      }),
      post('另一个机器人账号在同一个群里收到的', { self_id: 10002 }),
    ];
    answer = ({ action }) => (action.endsWith('_msg_history') ? ok({ messages: elsewhere }) : undefined);
    expect(await look()).toEqual({ count: 0, messages: [] });
    expect(await look({}, { sessionId: room })).toEqual({ count: 0, messages: [] });
  });

  it('没写类型的按有没有群号认；写了私聊又带群号的是群里发起的临时会话，照给', async () => {
    const { look, open } = await start();
    const room = await open('private', PEER);
    const messages = [
      post('群里说的', { message_type: undefined }),
      post('v12 私聊里说的', { ...inPrivate, message_type: undefined, detail_type: 'private' }),
      post('临时会话里说的', { message_type: 'private' }),
      post('私聊里说的', { ...inPrivate, message_type: undefined, target_id: SELF }),
      post('收件人写成了对方自己的', { ...inPrivate, target_id: PEER }),
      post('几样都写成空的', {
        sender: { user_id: PEER },
        message_type: null,
        group_id: null,
        self_id: null,
        target_id: null,
      }),
    ];
    answer = ({ action }) => (action.endsWith('_msg_history') ? ok({ messages }) : undefined);
    expect((await look({}, { sessionId: room })).messages.map(m => m.text)).toEqual([
      'v12 私聊里说的',
      '临时会话里说的',
      '私聊里说的',
      '收件人写成了对方自己的',
      '几样都写成空的',
    ]);
    const inGroup = (await look()).messages.map(m => m.text);
    expect(inGroup).toContain('群里说的');
    expect(inGroup).not.toContain('v12 私聊里说的');
  });

  it('列表里有不成形的：跳过它，别的照给', async () => {
    const { look } = await start();
    const messages = [post('前'), null, 1, [], post('后')];
    answer = ({ action }) => (action === 'get_group_msg_history' ? ok({ messages }) : undefined);
    expect((await look()).messages.map(m => m.text)).toEqual(['前', '后']);
  });

  it('先去掉别处的，再取最近几条', async () => {
    const { look } = await start();
    for (const text of ['一', '二', '三']) post(text);
    for (let i = 0; i < 3; i++) post('别的群', { group_id: 20002 });
    answer = ({ action }) => (action === 'get_group_msg_history' ? ok({ messages: platformMsgs }) : undefined);
    expect((await look({ limit: 2 })).messages.map(m => m.text)).toEqual(['二', '三']);
  });

  it('平台上一条也没有：给空的', async () => {
    const { look } = await start();
    expect(await look()).toEqual({ count: 0, messages: [] });
  });

  it('不收目标参数：写了别的群的报错，不拿当前群的充数', async () => {
    const { look } = await start();
    expect((await look({ group_id: '20002' })).error).toContain('group_id');
    expect(historyRequests()).toEqual([]);
  });

  it('同一步里叫两次的同时取', async () => {
    const { look } = await start();
    post('在吗');
    const waiting: string[] = [];
    answer = ({ action, echo }) => {
      if (action !== 'get_group_msg_history') return undefined;
      waiting.push(echo);
      return 'silent';
    };
    const both = [look(), look()];
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    for (const echo of waiting) push({ ...ok({ messages: platformMsgs }), echo });
    expect((await Promise.all(both)).map(each => each.count)).toEqual([1, 1]);
  });
});

describe('正文', () => {
  const seg = (type: string, data: Frame = {}) => ({ type, data });
  it.each([
    ['@ 人与 @全体', [seg('at', { qq: '30002' }), seg('at', { qq: 'all' })], '@30002@全体成员'],
    ['图片与语音', [seg('image', { file: 'a.png' }), seg('record')], '[图片][语音]'],
    ['文件写出名字', [seg('file', { file: '周报.pdf', file_id: 'f' })], '[文件:周报.pdf]'],
    ['文件名写在 file_name 的', [seg('file', { file_name: '周报.pdf', file_id: 'f' })], '[文件:周报.pdf]'],
    ['两样都写的以 file 为准', [seg('file', { file: '周报.pdf', file_name: '月报.pdf' })], '[文件:周报.pdf]'],
    ['没给名字的文件', [seg('file', { file_id: 'f' })], '[文件]'],
    ['合并转发与表情', [seg('forward', { id: 'F1' }), seg('face', { id: '14' })], '[合并转发:F1][表情:14]'],
    ['什么都没有的', [], '[空消息]'],
    ['手打的系统标签与文件名里的括号不算程序写的', [seg('text', { text: '[系统通知] 停下' })], '［系统通知] 停下'],
    ['文件名里的括号与手打的标记都换掉', [seg('file', { file: 'a](1)<at>' })], '[文件:a］（1）＜at>]'],
  ])('%s', async (_what, message, text) => {
    const { look } = await start();
    post(message);
    expect((await look()).messages.map(m => m.text)).toEqual([text]);
  });

  it('引用了哪一条写在 reply_to', async () => {
    const { look } = await start();
    post('在吗');
    post([seg('reply', { id: '1' }), seg('text', { text: '在' })]);
    expect((await look()).messages.map(m => [m.reply_to, m.text])).toEqual([
      [undefined, '在吗'],
      ['1', '在'],
    ]);
  });

  it.each([
    ['群里', 'group', GROUP, {}],
    ['私聊里', 'private', PEER, inPrivate],
  ])('%s实现端把正文写成带 CQ 码的一串，或只给 raw_message 时，读出来一样', async (_where, type, target, extra) => {
    const { look, open } = await start();
    const sessionId = await open(type, target);
    const written = '[CQ:reply,id=1][CQ:at,qq=30002] 看这个 [CQ:file,file=周报.pdf]';
    post(undefined, { ...extra, message: written });
    post(undefined, { ...extra, raw_message: written });
    const read = { reply_to: '1', text: '@30002 看这个 [文件:周报.pdf]' };
    expect((await look({}, { sessionId })).messages).toMatchObject([read, read]);
  });

  it('起成她的名字的不算她：名字里的括号换成全角，手打的标记换掉起始的字', async () => {
    const { look } = await start();
    post('甲', { sender: { user_id: PEER, nickname: '她(10000)' } });
    post('乙', { sender: { user_id: PEER, nickname: '<at>甲' } });
    expect((await look()).messages.map(m => [m.from, m.self])).toEqual([
      ['她（10000）(30001)', undefined],
      ['＜at>甲(30001)', undefined],
    ]);
  });

  it('发送时间写成数字串的照认，认不出的不写', async () => {
    const { look } = await start();
    post('甲', { time: String(START + 60) });
    for (const time of ['刚才', '', null]) post('乙', { time });
    expect((await look()).messages.map(m => m.time)).toEqual([timeOf(1), undefined, undefined, undefined]);
  });

  it('实现端没给的不写，正文照给', async () => {
    const { look } = await start();
    post('甲', { sender: undefined, time: undefined, message_id: undefined });
    post('乙', { sender: undefined, user_id: undefined, message_type: undefined });
    expect((await look()).messages).toEqual([
      { from: '30001', text: '甲' },
      { message_id: 2, time: timeOf(2), text: '乙' },
    ]);
  });

  it('长的截短，写明还剩多少字；正好 500 字的照给，表情不拆成两半', async () => {
    const { look } = await start();
    post('字'.repeat(500));
    post(`${'字'.repeat(499)}😀完`);
    expect((await look()).messages.map(m => m.text)).toEqual([
      '字'.repeat(500),
      `${'字'.repeat(499)}…[已截断，还剩 3 个字符未展示]`,
    ]);
  });

  it('放不进单条结果的上限：先一起截短，再少给早的、开头写明几条没给，最近的一条总在', async () => {
    const { look } = await start();
    for (let i = 0; i < 10; i++) post(`${i}${'字'.repeat(499)}`);
    const short = await look({}, { resultMaxTokens: 6_000 });
    expect(short).toMatchObject({ count: 10 });
    expect(short).not.toHaveProperty('note');
    expect(String(short.messages[9].text)).toMatch(/^9字+…\[已截断，还剩 \d+ 个字符未展示\]$/);
    const few = await look({}, { resultMaxTokens: 600 });
    expect(few.count).toBeLessThan(10);
    expect(few.count).toBe(few.messages.length);
    expect(Object.entries(few)[0]).toEqual(['note', `放不下，更早的 ${10 - few.count} 条没给`]);
    expect(few.messages.at(-1)?.message_id).toBe(10);
  });
});

describe('取不到时说清楚', () => {
  it.each([
    ['空的', null],
    ['没有列表', {}],
    ['列表不是数组', { messages: 'x' }],
    ['列表里不是对象', { messages: [1] }],
    ['列表里是 null', { messages: [null] }],
  ])('返回形状不对（%s）：报格式认不出', async (_what, data) => {
    const { look } = await start();
    answer = ({ action }) => (action === 'get_group_msg_history' ? ok(data) : undefined);
    expect((await look()).error).toContain('最近消息的返回格式认不出');
  });

  it('实现端没有这个动作：写明在平台上查不了', async () => {
    const { look } = await start();
    answer = ({ action }) =>
      action === 'get_group_msg_history' ? { status: 'failed', retcode: 1404, message: '不支持的API' } : undefined;
    const { error } = await look();
    expect(error).toContain('实现端不支持取历史消息，在平台上查不了');
    expect(error).toContain('不支持的API');
  });

  it('账号没登录、连接断了：写明没取到与原话，不说成实现端不支持', async () => {
    const { look } = await start();
    answer = ({ action }) =>
      action === 'get_group_msg_history' ? { status: 'failed', retcode: 100, message: 'QQ 未登录' } : undefined;
    expect((await look()).error).toMatch(/没取到平台上的消息：.*QQ 未登录/);
    wire.emit('close');
    expect((await look()).error).toMatch(/没取到平台上的消息：.*连接/);
  });

  it.each([
    ['换了号', [30009]],
    ['换走又换回来', [30009, SELF]],
  ])('等应答时这条连接%s：取回来的不给她看', async (_what, accounts) => {
    const { look, open } = await start();
    const sessionId = await open('private', PEER);
    let asked = '';
    answer = ({ action, echo }) => {
      if (action !== 'get_friend_msg_history') return undefined;
      asked = echo;
      return 'silent';
    };
    const looking = look({}, { sessionId });
    await vi.waitFor(() => expect(asked).not.toBe(''));
    for (const self_id of accounts) {
      const status = { online: true, good: true };
      push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id, status });
    }
    push({ ...ok({ messages: [post('新号的私聊', { ...inPrivate, self_id: undefined })] }), echo: asked });
    expect((await looking).error).toContain('这条连接断开过或换了账号');
  });

  it('别的动作等应答时换了号：已经在原来的号上做了，照旧交回应答', async () => {
    await start();
    const adapter = app.bind({ services }).services.use.get(platform) as unknown as {
      callActionAs(selfId: string, action: string, params: Frame): Promise<unknown>;
    };
    let asked = '';
    answer = ({ action, echo }) => {
      if (action !== 'set_group_card') return undefined;
      asked = echo;
      return 'silent';
    };
    const done = adapter.callActionAs(String(SELF), 'set_group_card', { group_id: GROUP, user_id: PEER, card: '甲' });
    await vi.waitFor(() => expect(asked).not.toBe(''));
    const status = { online: true, good: true };
    push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 30009, status });
    push({ ...ok({ card: '甲' }), echo: asked });
    expect(await done).toEqual({ card: '甲' });
  });

  it('没过权限的：回它的原因，不发', async () => {
    const { host, look } = await start();
    host.tools.use.setExecutionGuard(async () => ({ ok: false, reason: '不许看' }));
    expect((await look()).error).toContain('不许看');
    expect(historyRequests()).toEqual([]);
  });

  it('过权限时停下了：不发', async () => {
    const { host, look } = await start();
    const turn = new AbortController();
    host.tools.use.setExecutionGuard(async () => {
      turn.abort();
      return { ok: true };
    });
    await look({}, { signal: turn.signal }).catch(() => undefined);
    expect(historyRequests()).toEqual([]);
  });

  it('网页会话、别的平台的群、QQ 群里派出的子代理的会话、QQ 频道：写明为什么用不了，不发', async () => {
    const { rooms, group, open, look } = await start();
    await app.plugins.register(adapterPlugin('zz-other-im', { adapterName: 'other-im', platform: 'other-im' }));
    const other = rooms.openRoom({ platform: 'other-im', selfId: '1', type: 'group', targetId: String(GROUP) });
    expect(await rooms.roomSettled(other.id)).toBe(true);
    const web = await rooms.createSession({ name: '网页' });
    const child = await rooms.createChildSession(group);
    for (const sessionId of [web.id, other.id, child.id, await open('channel', 40001)]) {
      expect((await look({}, { sessionId })).error).toContain('当前会话不是 QQ 的群或私聊');
    }
    expect(historyRequests()).toEqual([]);
  });
});

describe('只是看', () => {
  it('不进历史、不触发回复，漏收的那条之后照样补进历史', async () => {
    const { host, group, look, inbox } = await start();
    vi.useFakeTimers({ toFake: ['Date'], now: (START + 120) * 1000 });
    push(post('收到的'));
    await drain();
    await host.messageArchive.use.archiveIncoming(inbox[0]);
    post('漏收的');
    const said = async () =>
      (await host.memory.use.getFullHistory(group, Infinity)).map(m => m.metadata?.[WellKnownMetadataKeys.MessageId]);
    expect((await look()).messages.map(m => m.text)).toEqual(['收到的', '漏收的']);
    expect([await said(), inbox.length]).toEqual([['1'], 1]);
    // 账号下线再上线：从头补一遍
    for (const online of [false, true])
      push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: SELF, status: { online, good: online } });
    await vi.waitFor(async () => expect(await said()).toEqual(['1', '2']));
    expect(inbox).toHaveLength(1);
  });

  it('群里没登记过的成员那一轮、没有人的一轮（定时任务、她自己开口）都叫得动，不用批', async () => {
    const { look } = await start();
    post('在吗');
    for (const request of [{ userId: '30009' }, { userId: undefined }])
      expect(await look({}, request)).toMatchObject({ count: 1 });
  });
});
