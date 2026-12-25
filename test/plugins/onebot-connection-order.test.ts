import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { media, sessionAttachments } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type MessageArchiveService, messageArchive } from '../../packages/api-message-archive/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import { expandForward } from '../../packages/plugin-adapter-onebot/src/forward.js';
import adapter from '../../packages/plugin-adapter-onebot/src/index.js';
import { OneBotV11 } from '../../packages/plugin-adapter-onebot/src/v11.js';
import { OneBotV12 } from '../../packages/plugin-adapter-onebot/src/v12.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archivePlugin from '../../packages/plugin-message-archive/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { recordTools as toolRecorder } from '../fixtures/bound-tools.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { roomsDouble, sessionInfoOf } from '../fixtures/rooms.js';
import { emptyMediaCaps, PNG_BYTES, PNG_DATA_URL, pngMediaRuntime } from '../fixtures/service-ref.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { toolContext } from '../fixtures/tool-call.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 只有事件与回执，不开套接字。取登录信息先不答，方便控制实时入站与补存档的先后。
vi.mock('../../packages/plugin-adapter-onebot/node_modules/ws/wrapper.mjs', () => ({
  default: class extends EventEmitter {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    constructor() {
      super();
      this.on('open', () => {
        this.readyState = 1;
      });
      socket = this;
      sockets.push(this);
    }
    send(frame: string) {
      const req = JSON.parse(frame);
      actions.push({ ...req, connection: sockets.indexOf(this) });
      if (!held.has(req.action)) answer(req.action, replies.get(req.action) ?? { message_id: 17 }, this);
    }
    close() {}
    terminate() {
      this.readyState = 3;
    }
  },
}));

const sockets: EventEmitter[] = [];
let socket: EventEmitter;
type Row = Record<string, unknown>;
const held = new Set<string>();
const actions: { action: string; params: Row; echo: string; connection: number }[] = [];
const replies = new Map<string, unknown>();
const push = (raw: Row, wire = socket) => wire.emit('message', JSON.stringify(raw));
function answer(action: string, data: unknown, wire = socket) {
  const echo = actions.findLast(a => a.action === action)?.echo;
  if (!echo) throw new Error(`未收到动作 ${action}`);
  push({ status: 'ok', retcode: 0, data, echo }, wire);
}
const historyAction = 'get_friend_msg_history';
const heartbeat = (online: boolean) =>
  push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 10000, status: { online, good: online } });
const historyCount = () => actions.filter(a => a.action === historyAction).length;
const tick = () => new Promise(resolve => setImmediate(resolve));
const room = 'onebot:10000:private:20000';
const raw = (id: number, message: unknown = `消息${id}`) => ({
  post_type: 'message',
  message_type: 'private',
  self_id: 10000,
  user_id: 20000,
  message_id: id,
  time: 1700000000 + id,
  message,
});
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  actions.length = 0;
  sockets.length = 0;
  held.clear();
  replies.clear();
  vi.useRealTimers();
});
async function boot(
  protocol = 'v11',
  rooms = [room],
  selfId: string | string[] = '10000',
  maxBytes = 10 * 1024 * 1024,
  expand = true,
) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, memory, messageArchive, platform });
  const files = new Map<string, string | Uint8Array>();
  const store = memoryStorage(files);
  store.readFileRange = async (uri, start, end) => Buffer.from((files.get(uri) as Uint8Array).subarray(start, end));
  const net = { agentFor: () => ({}), fetchUntrusted: async () => new Response(null, { status: 404 }) };
  host.provide.use(storage, store);
  host.provide.use(network, net as never);
  host.provide.use(processService, {} as never);
  const attachments = sessionAttachmentsOver(store);
  host.provide.use(sessionAttachments, attachments);
  const manager = { ...roomsDouble(), listSessions: () => rooms.map(id => sessionInfoOf(id)) };
  host.provide.use(sessionManager, manager as never);
  await app.plugins.register(memoryPlugin);
  await app.plugins.register(archivePlugin);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', async m => {
    inbound.push(m);
    await host.messageArchive.use.recordArrival(m);
  });
  for (const id of rooms)
    await host.memory.use.saveMessage(id, {
      role: 'user',
      content: '起点',
      timestamp: raw(1).time * 1000,
      metadata: { messageId: '1' },
    });
  held.add('get_login_info');
  await app.plugins.register(adapter, {
    forward: { enabled: expand },
    attachmentCache: { maxBytes },
    connections: [selfId]
      .flat()
      .map((id, i) => ({ url: `ws://example.invalid/${i}`, protocol, ...(id ? { selfId: id } : {}) })),
  });
  socket = sockets[0];
  socket.emit('open');
  await tick();
  const history = (id = room) => host.memory.use.getFullHistory(id, Infinity);
  const ids = async (id = room) => (await history(id)).map(m => m.metadata?.messageId);
  const login = async (messages: unknown[]) => {
    replies.set(historyAction, { messages });
    answer('get_login_info', { user_id: 10000, nickname: '甲' });
    await tick();
  };
  const send = async (content: string, options: Partial<OutgoingMessage> = {}) => {
    const out: OutgoingMessage = { sessionId: room, platform: 'onebot', content, ...options };
    await host.events.use.emit('outbound:message', out);
    return out.delivery;
  };
  return { app, host, manager, inbound, history, ids, login, send, net, files, attachments };
}

it('补记从停止点后一毫秒起按平台顺序递增，较晚的发送时间照用', async () => {
  const s = await boot();
  const time = raw(2).time;
  const base = time * 1000;
  await s.host.memory.use.saveMessage(room, {
    role: 'user',
    content: '停止点',
    timestamp: base + 250,
    metadata: { messageId: '2' },
  });
  await s.login([raw(1), raw(2), { ...raw(3), time }, raw(4), { ...raw(5), time }]);
  expect(await s.ids()).toEqual(['1', '2', '3', '4', '5']);
  expect((await s.history()).slice(2).map(m => m.timestamp)).toEqual([base + 251, base + 2000, base + 2001]);
});

it('取完历史没有遇到停止点时，第一条补记用发送时间', async () => {
  const s = await boot();
  await s.login([raw(2), raw(3)]);
  expect((await s.history()).map(m => m.timestamp)).toEqual([1, 2, 3].map(id => raw(id).time * 1000));
});

it('最近一条为通知，补记仍以它之前的入站作为停止点', async () => {
  const s = await boot();
  await s.host.memory.use.saveMessage(room, { role: 'notice', content: '通知', timestamp: raw(1).time * 1000 + 1 });
  await s.login([raw(0), raw(1), raw(2)]);
  expect(await s.ids()).toEqual(['1', undefined, '2']);
});

it('登录查询期间实时消息已入档，之前漏的消息仍要补回', async () => {
  const s = await boot();
  push(raw(3));
  await tick();
  expect(await s.ids()).toEqual(['1', '3']);
  await s.login([raw(1), raw(2), raw(3)]);
  expect(await s.ids()).toEqual(['1', '2', '3']);
});

it.each([
  0, 1,
])('取历史期间入档的实时消息夹在同秒的补记之间，后一条晚一毫秒且交给存档的时间不超出当前时钟（经过 %i 毫秒）', async elapsed => {
  const time = raw(2).time;
  const at = time * 1000 + 800;
  vi.useFakeTimers({ toFake: ['Date'], now: at });
  const s = await boot();
  const archive = s.app.bind({ services }).services.use.get(messageArchive) as Required<MessageArchiveService>;
  const write = vi.spyOn(archive, 'backfillIncoming');
  held.add(historyAction);
  await s.login([]);
  const sameSecond = [2, 3, 4].map(id => ({ ...raw(id), time }));
  push(sameSecond[1]);
  await tick();
  expect((await s.history()).at(-1)?.timestamp).toBe(at);
  vi.setSystemTime(at + elapsed);
  answer(historyAction, { messages: [raw(1), ...sameSecond] });
  await tick();
  expect(await s.ids()).toEqual(['1', '2', '3', '4']);
  expect(write.mock.calls[0][1].map(entry => entry.at)).toEqual([time * 1000, at + elapsed]);
  expect((await s.history()).slice(1).map(m => m.timestamp)).toEqual([time * 1000, at, at + 1]);
});

it('补完之后才收到同一条消息的实时帧，历史只留一条', async () => {
  const s = await boot();
  await s.login([raw(1), raw(2), raw(3)]);
  expect(await s.ids()).toEqual(['1', '2', '3']);
  push(raw(2));
  await tick();
  expect(await s.ids()).toEqual(['1', '2', '3']);
});

it('实时收到的消息不应占用补记的 100 个名额', async () => {
  const s = await boot();
  held.add(historyAction);
  await s.login([]);
  const page = Array.from({ length: 102 }, (_, i) => raw(i + 1));
  push(page[101]);
  await tick();
  for (let i = 102; i > 0; i -= 20) {
    answer(historyAction, { messages: page.slice(Math.max(0, i - 20), i) });
    await tick();
  }
  expect(await s.ids()).toEqual(page.map(m => String(m.message_id)));
});

it('历史里一条缺段数据的消息不影响后一个房间', async () => {
  const s = await boot('v11', [room, other]);
  held.add(historyAction);
  await s.login([]);
  answer(historyAction, { messages: [raw(1), raw(2, [{ type: 'text' }])] });
  await tick();
  if (actions.some(a => a.params.user_id === 30000)) {
    answer(historyAction, {
      messages: [
        { ...raw(1), user_id: 30000 },
        { ...raw(3), user_id: 30000 },
      ],
    });
    await tick();
  }
  expect(await s.ids(other)).toEqual(['1', '3']);
});

it('群、私聊和频道缺少目标号时不交给空目标会话', async () => {
  const s = await boot();
  push({ ...raw(2), message_type: 'group' });
  push({ ...raw(3), user_id: undefined });
  push({ ...raw(4), message_type: 'guild', sub_type: 'channel', guild_id: '4' });
  await tick();
  expect(s.inbound.map(m => m.sessionId)).toEqual([]);
});

it('v11 只有 file_id 的文件也要换地址并落盘', async () => {
  const s = await boot();
  replies.set('get_private_file_url', { url: 'data:text/plain;base64,YWJj' });
  push(raw(2, [{ type: 'file', data: { file_id: 'f1' } }]));
  await vi.waitFor(() => expect(s.inbound).toHaveLength(1));
  expect(s.inbound[0].attachments).toMatchObject([{ kind: 'file', data: expect.stringMatching(/^attachments:\//) }]);
});

it('v12 取引用消息号，保留带文件号的图片和没有地址的视频', () => {
  const event = new OneBotV12().parseMessageEvent(
    {
      type: 'message',
      time: 1,
      detail_type: 'private',
      user_id: '20000',
      message: [
        { type: 'reply', data: { message_id: '42' } },
        { type: 'image', data: { file_id: 'f' } },
        { type: 'image', data: {} },
        { type: 'video', data: {} },
      ],
    },
    '10000',
  );
  expect(event?.replyToMessageId).toBe('42');
  expect(event?.attachments).toMatchObject([{ kind: 'image', segment: { data: { file_id: 'f' } } }, { kind: 'video' }]);
});

it('v12 撤回通知应指回被撤回的消息', async () => {
  const group = 'onebot:10000:group:20000';
  const s = await boot('v12', [group]);
  push({
    type: 'notice',
    detail_type: 'group_message_delete',
    sub_type: 'recall',
    self: { user_id: '10000' },
    user_id: '30000',
    group_id: '20000',
    message_id: '1',
  });
  await tick();
  const log = await s.history(group);
  expect(log).toHaveLength(2);
  expect(log.at(-1)?.metadata?.recalledMessageId).toBe('1');
});

it('v12 私聊消息删除通知按私聊撤回入档，指回被撤回的消息', async () => {
  const friend = 'onebot:10000:private:30000';
  const s = await boot('v12', [friend]);
  push({
    type: 'notice',
    detail_type: 'private_message_delete',
    self: { user_id: '10000' },
    user_id: '30000',
    message_id: '1',
  });
  await tick();
  const log = await s.history(friend);
  expect(log).toHaveLength(2);
  expect(log.at(-1)?.content).toContain('30000 撤回了一条私聊消息');
  expect(log.at(-1)?.metadata?.recalledMessageId).toBe('1');
});

it('频道引用回查应保留超过安全整数的字符串消息号', async () => {
  await boot();
  const id = '9007199254740993';
  push({
    ...raw(2, [
      { type: 'reply', data: { id } },
      { type: 'text', data: { text: '回复' } },
    ]),
    message_type: 'guild',
    sub_type: 'channel',
    guild_id: '8',
    channel_id: '9',
  });
  await tick();
  expect(actions.find(a => a.action === 'get_msg')?.params.message_id).toBe(id);
});

it('纯文字保留开头缩进和末尾换行', async () => {
  const s = await boot();
  await s.login([]);
  await s.send(' \n\t ');
  await s.send('  hello\n');
  expect(actions.find(a => a.action === 'send_private_msg')?.params.message).toEqual([
    { type: 'text', data: { text: '  hello\n' } },
  ]);
});

it('关闭分条时，启用标记解析的正文不会按句号拆开', async () => {
  const s = await boot();
  await s.login([]);
  await s.send('  第一句有标点。第二句保持原样  ', { markup: true });
  expect(actions.filter(a => a.action === 'send_private_msg').map(a => a.params.message)).toEqual([
    [{ type: 'text', data: { text: '第一句有标点。第二句保持原样' } }],
  ]);
});

it('只有 face 标记时去掉整个标记，不发字面标记', async () => {
  const s = await boot();
  await s.send('<face id="1"/>', { markup: true });
  expect(actions.filter(a => a.action === 'send_private_msg')).toHaveLength(0);
});

it.each(['', '30000'])('首条事件已确认账号，迟到的异号登录回执不改变路由或中断在途发送（配置账号 %s）', async id => {
  const s = await boot('v11', [], id);
  push({ ...raw(1), self_id: 30000 });
  await tick();
  expect(s.inbound[0].selfId).toBe('30000');
  held.add('send_private_msg');
  const pending = s.send('发给已确认账号的好友', { sessionId: 'onebot:30000:private:20000' });
  await tick();
  await s.login([]);
  answer('send_private_msg', { message_id: 23 });
  expect((await pending)?.ok).toBe(true);
  held.delete('send_private_msg');
  await s.send('仅发给查询回执所报账号的好友');
  expect(actions.filter(a => a.action === 'send_private_msg')).toHaveLength(1);
  expect(s.host.platform.list()[0].use.getSelfIdentity?.()?.selfId).toBe('30000');
});

it('事件确认账号后，同号的登录应答仍会补齐昵称', async () => {
  const s = await boot('v11', [], '');
  push(raw(1));
  await s.login([]);
  expect(s.host.platform.list()[0].use.getSelfIdentity?.()?.nickname).toBe('甲');
});

it('已确认账号后心跳发起的查询可以确认换号，换号前的查询不能覆盖昵称', async () => {
  const s = await boot('v11', []);
  heartbeat(true);
  await tick();
  const [first, second] = actions.filter(a => a.action === 'get_login_info');
  push({ echo: second.echo, status: 'ok', retcode: 0, data: { user_id: 30000 } });
  await tick();
  const identity = () => s.host.platform.list()[0].use.getSelfIdentity?.();
  expect(identity()?.selfId).toBe('30000');
  push({ echo: first.echo, status: 'ok', retcode: 0, data: { user_id: 30000, nickname: '过期昵称' } });
  await tick();
  expect(identity()?.nickname).toBeUndefined();
});

it('重连后应向实现端重新取账号信息，以当前登录号发送', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const s = await boot();
  await s.login([raw(1)]);
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  socket.emit('open');
  await tick();
  expect((await s.send('未确认账号'))?.ok).not.toBe(true);
  if (actions.filter(a => a.action === 'get_login_info').length === 2) {
    answer('get_login_info', { user_id: 30000, nickname: '甲' });
    await tick();
    expect(s.host.platform.list()[0].use.getSelfIdentity?.()).toMatchObject({ selfId: '30000', nickname: undefined });
    answer('get_login_info', { user_id: 30000, nickname: '乙' });
    await tick();
    expect(s.host.platform.list()[0].use.getSelfIdentity?.()?.nickname).toBe('乙');
  }
  const result = await s.send('仅发给原账号的好友');
  expect({
    logins: actions.filter(a => a.action === 'get_login_info').length,
    ok: result?.ok === true,
    sent: actions.some(a => a.action === 'send_private_msg'),
  }).toEqual({ logins: 3, ok: false, sent: false });
});

it('断线之后，连上时实现端报的账号照旧归这条连接：会话归它，出站由它认领、报连接不可用；别的账号不归它', async () => {
  const s = await boot('v11', [room], '');
  await s.login([]);
  socket.emit('close');
  const adapter = s.host.platform.list()[0].use as PlatformAdapter & {
    callActionAs(selfId: string, action: string, params: Row): Promise<unknown>;
  };
  const delivery = await s.send('断线时发');
  expect({
    owns: await adapter.canHandle?.(room),
    accounts: adapter.getConnections().map(c => c.selfId),
    error: delivery?.ok === false && toSource(delivery.error),
    other: await adapter.callActionAs('99999', 'get_group_list', {}).catch((e: Error) => e.message),
  }).toEqual({
    owns: true,
    accounts: ['10000'],
    error: 'OneBot 连接不可用：selfId=10000 (状态=offline)',
    other: 'OneBot 连接不可用：selfId=99999 (未找到对应连接)',
  });
});

it('配置里写明的账号首次连上时也要等实现端报出，报出之前不经这条连接发', async () => {
  const s = await boot();
  const delivery = await s.send('登录应答之前');
  expect({
    error: delivery?.ok === false && toSource(delivery.error),
    sent: actions.some(a => a.action === 'send_private_msg'),
  }).toEqual({ error: 'OneBot 连接不可用：selfId=10000 (实现端还没在这次连接上报出这个账号)', sent: false });
});

it('配置里写明的账号首次连上、取不到登录信息时不补存档，实现端报出之后再补', async () => {
  const s = await boot();
  replies.set(historyAction, { messages: [raw(1), raw(2)] });
  answer('get_login_info', {});
  await tick();
  const before = await s.ids();
  heartbeat(true);
  await tick();
  expect({ before, after: await s.ids() }).toEqual({ before: ['1'], after: ['1', '2'] });
});

it('重连之后、实现端报出账号之前，发消息（含分块上传的附件）、平台动作、传文件、处理申请与正在输入都不经这条连接', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const s = await boot('v11', [room, group]);
  s.files.set('data:/file.bin', new Uint8Array(10 * 1024 * 1024 + 1));
  push({ post_type: 'request', request_type: 'friend', user_id: 20000, self_id: 10000, flag: 'f' });
  await s.login([]);
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  socket.emit('open');
  await tick();
  const before = actions.length;
  const adapter = s.host.platform.list()[0].use as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const calls = await Promise.allSettled([
    adapter.sendMessage(room, '直发'),
    adapter.callAction(room, 'get_group_list', {}),
    adapter.callActionAs('10000', 'get_group_list', {}),
    adapter.fetchGroupFile('10000', group, { groupId: '88', fileId: 'x', name: 'a.txt' }),
    adapter.handleFriendRequest('10000', '20000', true),
    adapter.handleGroupRequest('10000', 'add', '42', '88', true),
  ]);
  const input = { content: '<占位>', sessionId: room, platform: 'onebot' };
  await s.app
    .bind({ hooks })
    .hooks.use.run('agent:turn:before', { turnId: 't', sessionId: room, inputs: [{ message: input }] }, async () => {});
  const delivery = await s.send('重连后发', { attachments: [{ kind: 'file', data: 'data:/file.bin' }] });
  const upload = await s.send('', {
    attachments: [{ kind: 'file', data: 'data:text/plain;base64,YWJj', name: 'a.txt' }],
  });
  const refused = 'OneBot 连接不可用：selfId=10000 (实现端还没在这次连接上报出这个账号)';
  expect({
    error: delivery?.ok === false && toSource(delivery.error),
    upload: upload?.ok === false && toSource(upload.error),
    calls: calls.map(c => c.status === 'rejected' && (c.reason as Error).message),
    actions: actions.slice(before).map(a => a.action),
  }).toEqual({ error: refused, upload: refused, calls: Array(6).fill(refused), actions: [] });
});

it('重连之后取账号信息没报出账号，不按断线前的账号补存档；在线心跳报出之后再补', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const s = await boot();
  await s.login([]);
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  socket.emit('open');
  await tick();
  replies.set(historyAction, { messages: [raw(1), raw(2)] });
  answer('get_login_info', {});
  await tick();
  const before = await s.ids();
  heartbeat(true);
  await tick();
  expect({ before, after: await s.ids() }).toEqual({ before: ['1'], after: ['1', '2'] });
});

it('首次未登录，在线心跳补齐账号后要启动补存档', async () => {
  const s = await boot('v11', [room], '');
  answer('get_login_info', {});
  await tick();
  replies.set(historyAction, { messages: [raw(1), raw(2)] });
  heartbeat(true);
  await tick();
  if (actions.filter(a => a.action === 'get_login_info').length > 1) {
    answer('get_login_info', { user_id: 10000, nickname: '甲' });
    await tick();
  }
  expect(await s.ids()).toEqual(['1', '2']);
});

it('私聊历史里属于另一人的来信不应写入所查询的会话', async () => {
  const s = await boot();
  await s.login([raw(1), { ...raw(2), user_id: 30000 }, { ...raw(3), message_type: 'group', group_id: 88 }]);
  expect(await s.ids()).toEqual(['1']);
});

it('发送时间缺失、空白或超过安全范围的消息不补入', async () => {
  const s = await boot();
  await s.login([
    raw(1),
    { ...raw(2), time: null },
    { ...raw(3), time: ' ' },
    { ...raw(4), time: 'bad' },
    { ...raw(5), time: Number.MAX_SAFE_INTEGER },
  ]);
  expect(await s.ids()).toEqual(['1']);
});

it('存档应记下平台上传实际使用的名字', async () => {
  const s = await boot();
  await s.login([]);
  const delivery = await s.send('', {
    source: 'agent',
    attachments: [{ kind: 'file', name: 'a/b.txt', data: 'data:text/plain;base64,YWJj' }],
  });
  await tick();
  expect(delivery?.ok).toBe(true);
  const name = actions.find(a => a.action === 'upload_private_file')?.params.name;
  expect(name).toBeTruthy();
  expect((await s.history()).at(-1)?.metadata?.name).toBe(name);
});

it('第二页响应缺 messages 时不写较新的一段，也不登记其中的转发', async () => {
  const s = await boot();
  held.add(historyAction);
  await s.login([]);
  answer(historyAction, { messages: [raw(3, forward())] });
  await tick();
  answer(historyAction, {});
  await tick();
  expect(await s.ids()).toEqual(['1']);
  expect(await s.host.memory.use.getMetadata('onebot:forward', 'f')).toBeUndefined();
});

it('重连握手期间停用适配器应释放握手定时器', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const before = vi.getTimerCount();
  const s = await boot();
  await s.login([raw(1)]);
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  await s.app.stop();
  apps.pop();
  expect(vi.getTimerCount()).toBe(before);
});

const group = 'onebot:10000:group:88';
async function recordTools(app: App) {
  const { handlers, service } = toolRecorder();
  app.bind({ provide }).provide.use(tools, service);
  await app.plugins.register(toolOnebot);
  return async (name: string, args: Row, id = group, signal?: AbortSignal) =>
    handlers.get(name)!(args, toolContext({ sessionId: id, platform: 'onebot', signal }));
}

it.each(['停下调用', '连接换号'])('取加群申请列表期间%s，回包后不应再审批', async what => {
  const s = await boot('v11', [group]);
  await s.login([]);
  const call = await recordTools(s.app);
  held.add('get_group_system_msg');
  const stop = new AbortController();
  const pending = call(
    'onebot_approve_join_request',
    { group_id: '88', user_id: '42', approve: true },
    group,
    stop.signal,
  ).catch(e => e);
  await tick();
  if (what === '停下调用') stop.abort();
  else push({ ...raw(9), self_id: 30000 });
  await tick();
  answer('get_group_system_msg', [{ group_id: 88, requester_uin: 42, target_uin: 42, request_id: 7 }]);
  await pending;
  expect(actions.filter(a => a.action === 'set_group_add_request').map(a => a.params)).toEqual([]);
});

it('对账号的入群邀请不应列为邀请人申请加入该群', async () => {
  const s = await boot('v11', [group]);
  await s.login([]);
  const call = await recordTools(s.app);
  replies.set('get_group_system_msg', [{ group_id: 88, invitor_uin: 42, target_uin: 10000, request_id: 7 }]);
  expect(JSON.parse(String(await call('onebot_get_group_join_requests', {}))).requests).toEqual([]);
});

it('群列表回包格式不对时应报错', async () => {
  const s = await boot('v11', [group]);
  await s.login([]);
  const call = await recordTools(s.app);
  replies.set('get_group_list', { other: true });
  await expect(call('onebot_get_group_list', {})).rejects.toThrow('返回格式认不出');
  replies.set('get_group_list', [[]]);
  await expect(call('onebot_get_group_list', {})).rejects.toThrow('返回格式认不出');
  replies.set('get_group_root_files', { other: true });
  await expect(call('onebot_get_group_files', {})).rejects.toThrow('返回格式认不出');
});

it('指定另一账号时不能取当前账号的发件记录让另一账号撤回', async () => {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide });
  host.provide.use(sessionManager, {
    ...roomsDouble(),
    canAccess: () => ({ ok: true, inRange: true, passive: false }),
  } as never);
  const deletions: unknown[] = [];
  host.provide.use(platform, {
    adapterName: 'onebot',
    platform: 'onebot',
    canHandle: () => true,
    getConnections: () =>
      ['10000', '30000'].map(selfId => ({ id: `onebot:${selfId}`, platform: 'onebot', selfId, status: 'online' })),
    getSentMessages: (id: string) => {
      if (id === room) return [{ messageId: '77', ts: 0, preview: '甲发的' }];
      if (id === 'onebot:30000:private:20000') return [{ messageId: '88', ts: 0, preview: '乙发的' }];
      return [];
    },
    callActionAs: async (selfId: string, action: string, params: Row) => {
      if (action === 'delete_msg') deletions.push([selfId, params.message_id]);
    },
    sendMessage: async () => {},
  } as never);
  const call = await recordTools(app);
  await call('onebot_recall_self', { self_id: '30000' }, room);
  expect(deletions).toEqual([['30000', 88]]);
});

const forward = (content?: unknown[]) => [{ type: 'forward', data: { id: 'f', content } }];
const imageNode = (url = PNG_DATA_URL) => ({ user_id: 3, content: [{ type: 'image', data: { url } }] });
const imageForward = (url?: string) => forward([imageNode(url)]);

it('缓存命中的合并转发也要遵守节点条数上限', async () => {
  const s = await boot();
  const call = await recordTools(s.app);
  push(
    raw(
      2,
      forward([
        { user_id: 3, content: '首条' },
        { user_id: 4, content: '次条' },
      ]),
    ),
  );
  await tick();
  const result = await call('onebot_get_forward_msg', { id: 'f', limit: 1 }, room);
  expect(result).toContain('首条');
  expect(result).not.toContain('次条');
});

const other = 'onebot:10000:private:30000';
it('同一份带图的转发在两个会话里各收到一次：在哪个会话里原样转发，转的是那里收到的那条', async () => {
  const s = await boot('v11', [room, other]);
  const call = await recordTools(s.app);
  push(raw(2, imageForward()));
  push({ ...raw(5, imageForward()), user_id: 30000 });
  await tick();
  for (const id of [room, other]) await call('onebot_forward_single_msg', { forward_id: 'f' }, id);
  expect(actions.filter(a => a.action === 'forward_friend_single_msg').map(a => a.params)).toEqual([
    { message_id: 2, user_id: 20000 },
    { message_id: 5, user_id: 30000 },
  ]);
});

it('两会话同时收到同一条转发，收件记录要同时保留', async () => {
  const s = await boot('v11', [room, other]);
  replies.set('get_forward_msg', { messages: [] });
  push(raw(2, forward()));
  push({ ...raw(3, forward()), user_id: 30000 });
  await tick();
  expect(s.inbound).toHaveLength(2);
  const entry = await s.host.memory.use.getMetadata('onebot:forward', 'f');
  expect(entry?.sessionIds).toEqual(expect.arrayContaining([room, other]));
});

it('第二个会话收到同一条带图转发，不能复用第一会话的附件引用和识别结果', async () => {
  const s = await boot('v11', [room, other]);
  s.host.provide.use(media, {
    recognitionTimeoutMs: 5000,
    describeImage: async (_src: string, opts: { sessionId: string }) => (opts.sessionId === room ? '甲描述' : '乙描述'),
  } as never);
  const f = imageForward();
  push(raw(2, f));
  await vi.waitFor(() => expect(s.inbound).toHaveLength(1));
  push({ ...raw(3, f), user_id: 30000 });
  await vi.waitFor(() => expect(s.inbound).toHaveLength(2));
  expect(s.inbound[0].forwards?.[0].content).toContain('甲描述');
  expect(s.inbound[1].forwards?.[0].content).toContain('乙描述');
  const call = await recordTools(s.app);
  // 两个收件会话都可读时，仍应各取自己的版本。
  s.manager.canAccess = () => ({ ok: true, inRange: true, passive: true });
  const first = await call('onebot_get_forward_msg', { id: 'f' }, room);
  const second = await call('onebot_get_forward_msg', { id: 'f' }, other);
  expect(first).toContain('甲描述');
  expect(second).toContain('乙描述');
  const ref = String(first).match(/attachments:\/[^"\s]+/)?.[0];
  expect(ref).toBeDefined();
  expect(second).toContain('attachments:/');
  expect(second).not.toContain(ref);
});

it('解禁通知到达后，之前发出的状态查询不能恢复旧禁言', async () => {
  const s = await boot('v11', [group]);
  held.add('get_group_member_info');
  push({ ...raw(3), message_type: 'group', group_id: 88 });
  await tick();
  const query = actions.find(a => a.params.no_cache === true)!;
  answer('get_group_member_info', { role: 'member' });
  await tick();
  push({
    post_type: 'notice',
    self_id: 10000,
    notice_type: 'group_ban',
    sub_type: 'lift_ban',
    group_id: 88,
    user_id: 10000,
    duration: 0,
  });
  await tick();
  push({
    echo: query.echo,
    status: 'ok',
    retcode: 0,
    data: { shut_up_timestamp: Math.floor(Date.now() / 1000) + 3600 },
  });
  await tick();
  const adapter = s.host.platform.list()[0].use as unknown as { getSelfMutes(): unknown[] };
  expect(adapter.getSelfMutes()).toEqual([]);
});

it('审批旧好友申请期间收到同人新申请，后一次仍能处理新申请', async () => {
  const s = await boot();
  const call = await recordTools(s.app);
  const request = (flag: string) =>
    push({ post_type: 'request', request_type: 'friend', user_id: 20000, self_id: 10000, flag });
  const approve = () => call('onebot_handle_friend_request', { user_id: '20000', approve: true }, room);
  held.add('set_friend_add_request');
  request('first');
  await tick();
  const pending = approve();
  await tick();
  request('second');
  await tick();
  answer('set_friend_add_request', {});
  await pending;
  held.delete('set_friend_add_request');
  await approve().catch(() => {});
  expect(actions.filter(a => a.action === 'set_friend_add_request').map(a => a.params.flag)).toEqual([
    'first',
    'second',
  ]);
});

it('正文已送达而附件无法发送时，投递回报不能建议整条重发', async () => {
  const s = await boot();
  await s.login([]);
  const delivery = await s.send('收到', {
    source: 'agent',
    attachments: [{ kind: 'image', data: 'data:image/png;base64,YWJj' }],
  });
  await tick();
  expect(actions.filter(a => a.action === 'send_private_msg')).toHaveLength(1);
  const note = (await s.history()).find(m => m.content?.includes('[投递回报]'));
  expect({ delivery, note: note?.content }).toMatchObject({
    delivery: { ok: false, sentPieces: 1 },
    note: expect.stringContaining('不要整条重发'),
  });
});

it('连接换号后甲曾实时收到的消息号不应挡掉乙的补记', async () => {
  const b = 'onebot:30000:private:20000';
  const s = await boot('v11', [room, b]);
  await s.login([raw(1)]);
  push(raw(2));
  await tick();
  push({ ...raw(9), user_id: 40000, self_id: 30000 });
  await tick();
  replies.set(historyAction, { messages: [raw(1), raw(2)].map(m => ({ ...m, self_id: 30000 })) });
  answer('get_login_info', { user_id: 30000, nickname: '乙' });
  await tick();
  expect(historyCount()).toBeGreaterThan(1);
  expect(await s.ids(b)).toEqual(['1', '2']);
});

it('提高附件缓存上限后仍要拒发超过 10 MiB 的网址文件', async () => {
  const s = await boot('v11', [room], '10000', 12 * 1024 * 1024);
  await s.login([]);
  const download = vi.fn(async () => new Response(new Uint8Array(10 * 1024 * 1024 + 1)));
  s.net.fetchUntrusted = download;
  replies.set('upload_file_stream', { file_path: '/virtual/file' });
  const delivery = await s.send('', { attachments: [{ kind: 'file', data: 'https://example.invalid/test.bin' }] });
  expect({ ok: delivery?.ok, chunks: actions.filter(a => a.action === 'upload_file_stream').length }).toEqual({
    ok: false,
    chunks: 0,
  });
  expect(download).toHaveBeenCalledOnce();
});

it('超过适配器落盘上限的内联图片，接入 media 后仍然不落盘', async () => {
  const s = await boot('v11', [room], '10000', 4);
  const writes = pngMediaRuntime();
  const mediaSvc = new MediaServiceImpl(emptyMediaCaps(silentLogger()), {
    recognitionTimeoutMs: 1000,
    vision: { recognizeOnArrival: true, background: true },
    audio: { mode: 'disabled' },
    video: { mode: 'frames-only', maxFrames: 2, framePrefix: '', audioTrackPrefix: '' },
    animatedImage: { maxFrames: 2 },
    contextHistory: { enabled: false, maxMessages: 0 },
  });
  s.host.provide.use(media, mediaSvc);
  push(raw(2, [{ type: 'image', data: { url: `data:image/png;base64,${PNG_BYTES.toString('base64')}` } }]));
  await tick();
  expect(s.inbound).toHaveLength(1);
  await mediaSvc.processMessage(s.inbound[0]);
  expect(writes).toEqual([]);
});

it('同一账号两个群的成员名片不能串用', async () => {
  const s = await boot('v11', [group, 'onebot:10000:group:99']);
  push({ ...raw(2), message_type: 'group', group_id: 88, sender: { card: '甲群名片' } });
  await tick();
  push({ ...raw(3, [{ type: 'at', data: { qq: '20000' } }]), user_id: 40000, message_type: 'group', group_id: 99 });
  await tick();
  expect(s.inbound[1].content).not.toContain('甲群名片');
  push({ ...raw(4, [{ type: 'at', data: { qq: '20000' } }]), user_id: 40000, message_type: 'group', group_id: 88 });
  await tick();
  expect(s.inbound[2].content).toContain('甲群名片');
});

it('工具当场获取的转发图也应按调用会话选择模型并记账', async () => {
  const s = await boot();
  const ids: unknown[] = [];
  s.host.provide.use(media, {
    recognitionTimeoutMs: 5000,
    describeImage: async (_url: string, opts: { sessionId?: string; background?: boolean }) => {
      ids.push([opts.sessionId, opts.background]);
      return '图';
    },
  } as never);
  const call = await recordTools(s.app);
  replies.set('get_forward_msg', { messages: [] });
  push(raw(2, forward()));
  await tick();
  replies.set('get_forward_msg', {
    messages: [{ user_id: 3, content: [{ type: 'image', data: { url: 'https://example.invalid/photo.png' } }] }],
  });
  await call('onebot_get_forward_msg', { id: 'f' }, room);
  expect(ids).toEqual([[room, true]]);
});

it.each([
  '群文件',
  '私聊文件',
  '图片',
  '断线',
  '换号',
])('分块交回的路径只交给接收分块的连接，原连接失效时投递失败（%s）', async kind => {
  const s = await boot('v11', [], ['10000', '10000']);
  const second = await openConnection(1, '甲');
  const bytes = new Uint8Array(10 * 1024 * 1024 + 1);
  bytes.set(PNG_BYTES);
  s.files.set('data:/file.png', bytes);
  held.add('upload_file_stream');
  const delivery = s.send('', {
    sessionId: kind === '私聊文件' ? room : group,
    attachments: [{ kind: kind === '图片' ? 'image' : 'file', data: 'data:/file.png', name: 'file.png' }],
  });
  await tick();
  while (actions.at(-1)?.params.chunk_index !== undefined) {
    answer('upload_file_stream', {}, second);
    await tick();
  }
  expect(actions.at(-1)).toMatchObject({ connection: 1, params: { is_complete: true } });
  const first = actions.find(a => a.connection === 0 && a.action === 'get_login_info')!;
  push({ status: 'ok', retcode: 0, data: { user_id: 10000 }, echo: first.echo });
  await tick();
  answer('upload_file_stream', { file_path: '/second/file.png' }, second);
  if (kind === '断线') second.emit('close');
  if (kind === '换号') push({ ...raw(2), self_id: 30000 }, second);
  const valid = kind !== '断线' && kind !== '换号';
  await expect(delivery).resolves.toMatchObject({ ok: valid });
  const sent = actions.filter(a => ['upload_group_file', 'upload_private_file', 'send_group_msg'].includes(a.action));
  expect(sent.map(a => a.connection)).toEqual(valid ? [1] : []);
});

it('第一块上传成功前换号，不应把旧号的剩余文件块交给新号', async () => {
  const s = await boot();
  await s.login([]);
  s.files.set('data:/file.bin', new Uint8Array(10 * 1024 * 1024 + 1));
  held.add('upload_file_stream');
  const work = s.send('', { attachments: [{ kind: 'file', data: 'data:/file.bin' }] });
  await vi.waitFor(() => expect(actions.some(a => a.action === 'upload_file_stream')).toBe(true));
  push({ ...raw(9), self_id: 30000 });
  await tick();
  replies.set('upload_file_stream', { file_path: '/virtual/file' });
  held.delete('upload_file_stream');
  answer('upload_file_stream', {});
  await work;
  expect(actions.filter(a => a.action === 'upload_file_stream').map(a => a.params.chunk_index)).toEqual([0]);
});

it('同一条嵌套转发先出现在超深处又出现在允许深度，仍要展开一次', async () => {
  const node = (id: string, content: unknown[]) => ({
    user_id: 3,
    content: [{ type: 'forward', data: { id, content } }],
  });
  const c = node('c', [{ user_id: 4, content: '应当能看到的内容' }]);
  const r = await expandForward('a', [node('b', [c]), c], {
    maxDepth: 2,
    maxNodesPerLevel: 5,
    fetchForward: async () => null,
    resolveMedia: async () => new Map(),
  });
  expect(r.fullText).toContain('应当能看到的内容');
});

it('过期好友申请不能再审批，过期加群申请从平台重新取标识', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const s = await boot('v11', [room, group]);
  const call = await recordTools(s.app);
  const req = { post_type: 'request', user_id: 42, self_id: 10000, flag: 'expired' };
  push({ ...req, request_type: 'friend' });
  push({ ...req, request_type: 'group', sub_type: 'add', group_id: 88 });
  await tick();
  vi.advanceTimersByTime(24 * 60 * 60 * 1000);
  replies.set('get_group_system_msg', [{ group_id: 88, requester_uin: 42, target_uin: 42, request_id: 7 }]);
  await call('onebot_handle_friend_request', { user_id: '42', approve: true }, room).catch(() => {});
  await call('onebot_approve_join_request', { group_id: '88', user_id: '42', approve: true });
  expect(actions.filter(a => a.action.endsWith('_add_request')).map(a => a.params.flag)).toEqual(['7']);
});

it('登录期间已收到群消息，登录应答不能让同群重复恢复禁言', async () => {
  const s = await boot('v11', [group]);
  const first = { ...raw(2), message_type: 'group', group_id: 88 };
  push(first);
  await tick();
  await s.login([]);
  push({ ...first, message_id: 3 });
  await tick();
  expect(actions.filter(a => a.params.no_cache === true)).toHaveLength(1);
});

it('登录期间实时消息填满最近 500 条，仍能找到断线前的停止点', async () => {
  const s = await boot();
  for (let i = 3; i <= 503; i++) push(raw(i));
  await tick();
  expect(s.inbound).toHaveLength(501);
  await s.login([raw(1), raw(2)]);
  expect(await s.ids()).toContain('2');
});

it('审批加群申请时同人又发来一次，新申请的标识继续有效', async () => {
  const s = await boot('v11', [group]);
  const call = await recordTools(s.app);
  const req = {
    post_type: 'request',
    request_type: 'group',
    sub_type: 'add',
    group_id: 88,
    user_id: 42,
    self_id: 10000,
  };
  const approve = () => call('onebot_approve_join_request', { group_id: '88', user_id: '42', approve: true });
  held.add('set_group_add_request');
  push({ ...req, flag: 'a' });
  const first = approve();
  await tick();
  push({ ...req, flag: 'b' });
  answer('set_group_add_request', {});
  await first;
  held.clear();
  await approve();
  expect(actions.filter(a => a.action === 'set_group_add_request').map(a => a.params.flag)).toEqual(['a', 'b']);
});

it('补满 100 条后更早的消息已实时收到，不追加截断通知', async () => {
  const s = await boot();
  push(raw(2));
  await tick();
  await s.login(Array.from({ length: 102 }, (_, i) => raw(i + 1)));
  expect(await s.ids()).toHaveLength(102);
});

it('按窗口查询会话时去掉群号首尾空白并拒绝空白目标', async () => {
  const s = await boot('v11', [group]);
  const call = await recordTools(s.app);
  const resolve = (target_type: string, target_id: string) =>
    call('onebot_resolve_session_id', { target_type, target_id });
  expect(JSON.parse(String(await resolve('group', ' 88 '))).sessionId).toBe(group);
  await expect(resolve('group', ' ')).rejects.toThrow('target_id');
});

it('群成员列表先筛选角色，再按关键词统计匹配数', async () => {
  const s = await boot('v11', [group]);
  await s.login([]);
  const call = await recordTools(s.app);
  replies.set('get_group_member_list', [
    { user_id: 1, role: 'admin', nickname: '甲' },
    { user_id: 2, role: 'member', card: '甲' },
    { user_id: 3, role: 'admin', nickname: '乙' },
  ]);
  const result = await call('onebot_get_group_member_list', { role: 'admin', keyword: '甲' });
  expect(JSON.parse(String(result))).toMatchObject({
    groupTotal: 3,
    role: 'admin',
    matched: 1,
    keyword: '甲',
    members: [{ user_id: 1 }],
  });
});

it('按群名筛选后切页，匹配数按全部结果计算', async () => {
  const s = await boot('v11', [group]);
  await s.login([]);
  replies.set(
    'get_group_list',
    ['Aa', 'b', 'aB', 'ac'].map((group_name, group_id) => ({ group_name, group_id })),
  );
  const call = await recordTools(s.app);
  const page = JSON.parse(String(await call('onebot_get_group_list', { keyword: ' A ', offset: 1, limit: 1 })));
  expect(page).toMatchObject({
    accountTotal: 4,
    matched: 3,
    returned: 1,
    has_more: true,
    groups: [{ group_name: 'aB' }],
  });
});

it('发言人与自身各取自己的群角色和头衔，读缓存不延长十分钟期限', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const s = await boot('v11', [group]);
  const post = async (id: number, group_id: number) => {
    push({ ...raw(id), message_type: 'group', group_id, sender: { role: 'admin', title: '甲' } });
    await tick();
    return s.inbound.at(-1);
  };
  replies.set('get_group_info', { group_name: '群一' });
  replies.set('get_group_member_info', { role: 'member', title: '乙' });
  expect(await post(2, 88)).toMatchObject({
    senderRole: 'admin',
    senderTitle: '甲',
    selfRole: 'member',
    selfTitle: '乙',
    groupName: '群一',
  });
  vi.advanceTimersByTime(599000);
  replies.set('get_group_info', { group_name: '群二' });
  replies.set('get_group_member_info', { role: 'owner', title: '丙' });
  expect(await post(3, 88)).toMatchObject({ selfRole: 'member', groupName: '群一' });
  vi.advanceTimersByTime(1000);
  await post(4, 89);
  // 回拨时钟后访问第一个群，验证访问别的群时已经回收了过期项。
  vi.setSystemTime(Date.now() - 1000);
  expect(await post(5, 88)).toMatchObject({ selfRole: 'owner', selfTitle: '丙', groupName: '群二' });
});

it('收到转发时媒体服务缺席，另一会话仍能用自己的服务识别原图', async () => {
  const s = await boot('v11', [room, other]);
  const f = imageForward();
  push(raw(2, f));
  await vi.waitFor(() => expect(s.inbound).toHaveLength(1));
  const text = s.inbound[0].forwards![0].content;
  const ref = text.match(/\[图片 \| ref:(attachments:\/[^\]]+)\]/)?.[1];
  expect(s.files.get(ref!)).toEqual(new Uint8Array(PNG_BYTES));
  s.host.provide.use(media, { recognitionTimeoutMs: 5000, describeImage: async () => '乙描述' } as never);
  push({ ...raw(3, f), user_id: 30000 });
  await vi.waitFor(() => expect(s.inbound).toHaveLength(2));
  expect(s.inbound[1].forwards?.[0].content).toContain('乙描述');
});

it('可缓存的网址附件按原网址存档，不暴露发送时使用的副本地址', async () => {
  const s = await boot();
  await s.login([]);
  s.net.fetchUntrusted = async () => new Response('abc');
  const url = 'https://example.invalid/original.txt';
  const delivery = await s.send('', { source: 'agent', attachments: [{ kind: 'file', data: url }] });
  await tick();
  expect(delivery?.ok).toBe(true);
  expect(JSON.stringify((await s.history()).at(-1)?.metadata)).toContain(url);
});

it('网址附件超过缓存上限但可以内联，只下载一次，按网址记入历史', async () => {
  const s = await boot('v11', [room], '10000', 2);
  await s.login([]);
  const download = vi.fn(async () => new Response('abc'));
  s.net.fetchUntrusted = download;
  const url = 'https://example.invalid/a.txt';
  const delivery = await s.send('', { source: 'agent', attachments: [{ kind: 'file', data: url }] });
  await tick();
  expect(delivery?.ok).toBe(true);
  expect(download).toHaveBeenCalledOnce();
  expect(actions.find(a => a.action === 'upload_private_file')?.params.file).toBe('base64://YWJj');
  expect(JSON.stringify((await s.history()).at(-1)?.metadata)).toContain(url);
});

it('准备出站附件期间账号换走又换回，原发送不经这条连接发出', async () => {
  const s = await boot();
  const gate = deferred<Response>();
  s.net.fetchUntrusted = () => gate.promise;
  const result = s.send('正文', { attachments: [{ kind: 'file', data: 'https://example.invalid/a.txt' }] });
  await tick();
  push({ ...raw(2), self_id: 30000 });
  push(raw(3));
  gate.resolve(new Response('abc'));
  expect((await result)?.ok).toBe(false);
  expect(actions.filter(a => ['send_private_msg', 'upload_private_file'].includes(a.action))).toEqual([]);
});

it('取下一页期间第一页有一条实时到达，把名额留给下一页的漏收消息', async () => {
  const s = await boot();
  held.add(historyAction);
  await s.login([]);
  answer(historyAction, { messages: Array.from({ length: 100 }, (_, i) => raw(i + 3)) });
  await tick();
  push(raw(102));
  answer(historyAction, { messages: [raw(1), raw(2)] });
  await tick();
  expect(await s.ids()).toEqual(Array.from({ length: 102 }, (_, i) => String(i + 1)));
});

it('选满名额之后、落盘期间有一条实时到达：让出的名额往前补，不记截断通知', async () => {
  const s = await boot();
  held.add(historyAction);
  held.add('get_private_file_url');
  await s.login([]);
  const file = [{ type: 'file', data: { file_id: 'f', file: 'f.txt' } }];
  answer(historyAction, {
    messages: Array.from({ length: 100 }, (_, i) => raw(i + 3, i === 47 ? file : undefined)),
  });
  // 消息 50 落盘取地址时 102 实时到达；取下一页与取地址哪个先发都照答
  await Promise.all([
    vi
      .waitFor(() => expect(actions.some(a => a.action === 'get_private_file_url')).toBe(true))
      .then(() => {
        push(raw(102));
        answer('get_private_file_url', { url: 'data:text/plain;base64,YWJj' });
      }),
    vi.waitFor(() => expect(historyCount()).toBe(2)).then(() => answer(historyAction, { messages: [raw(1), raw(2)] })),
  ]);
  await vi.waitFor(async () => expect(await s.ids()).toEqual(Array.from({ length: 102 }, (_, i) => String(i + 1))));
});

it.each([
  [10000, 30000, { messageId: '2' }],
  [10000, 20000, { messageId: '2', userId: '10000', content: '原文' }],
  [10000, undefined, { messageId: '2', userId: '10000', content: '原文' }],
  [20000, 10000, { messageId: '2', userId: '20000', content: '原文' }],
  [30000, 20000, { messageId: '2' }],
])('私聊引用按发送者 %s 和收件人 %s 核对窗口，只在本窗口保留发送者和原文', async (user_id, target_id, expected) => {
  const s = await boot();
  replies.set('get_msg', { message_type: 'private', sender: { user_id }, target_id, message: '原文' });
  push(raw(3, '[CQ:reply,id=2]回话'));
  await tick();
  expect(s.inbound[0].replyTo).toEqual(expected);
});

it('自己的私聊原文明示发给另一人时只保留消息号', async () => {
  const s = await boot();
  replies.set('get_msg', { ...raw(2), user_id: 10000, sender: { user_id: 20000 }, target_id: 30000 });
  push(raw(3, '[CQ:reply,id=2]回话'));
  await tick();
  expect(s.inbound[0].replyTo).toEqual({ messageId: '2' });
});

it('带字符集的内联文件按解码后的字节存入收件会话', async () => {
  const s = await boot();
  push(raw(2, [{ type: 'file', data: { file: 'a.txt', url: 'data:text/plain;charset=utf-8;base64,YQ==' } }]));
  await vi.waitFor(() => expect(s.inbound).toHaveLength(1));
  const ref = s.inbound[0].attachments![0].data;
  expect(ref).toMatch(/^attachments:\//);
  expect(s.files.get(ref)).toEqual(Uint8Array.of(97));
});

it('会话附件写入报错，出站图片照样发出，不登记别名', async () => {
  const s = await boot();
  await s.login([]);
  const write = vi.spyOn(s.attachments, 'write').mockRejectedValue(new Error('会话已删除'));
  const rememberDescriptionAlias = vi.fn();
  s.host.provide.use(media, { rememberDescriptionAlias } as never);
  s.net.fetchUntrusted = async () => new Response(PNG_BYTES);
  const result = await s.send('', {
    source: 'agent',
    attachments: [{ kind: 'image', data: 'https://example.invalid/a.png' }],
  });
  expect(write).toHaveBeenCalledOnce();
  expect(rememberDescriptionAlias).not.toHaveBeenCalled();
  expect(JSON.stringify(actions.filter(a => a.action.startsWith('send_')))).toContain(PNG_BYTES.toString('base64'));
  expect(result?.ok).toBe(true);
});

it('入站图片登记落盘别名，转发节点中的文件不登记图片别名', async () => {
  const s = await boot();
  await s.login([]);
  const rememberDescriptionAlias = vi.fn();
  s.host.provide.use(media, { rememberDescriptionAlias, recognitionTimeoutMs: 1000 } as never);
  s.net.fetchUntrusted = async () => new Response(PNG_BYTES);
  const url = 'https://example.invalid/a.png';
  push(
    raw(2, [
      { type: 'image', data: { url } },
      ...forward([{ content: [{ type: 'file', data: { url: 'https://example.invalid/a.bin' } }] }]),
    ]),
  );
  await vi.waitFor(() => expect(s.inbound).toHaveLength(1));
  expect(s.inbound[0].forwards?.[0].content).toContain('[文件 | ref:');
  expect(rememberDescriptionAlias.mock.calls).toEqual([[url, expect.stringMatching(/^attachments:/)]]);
});

it('同一转发在另一会话使用本次收到的图片地址，原地址过期也能存下', async () => {
  const s = await boot('v11', [room, other]);
  const old = 'https://example.invalid/image?rkey=old';
  const fresh = 'https://example.invalid/image?rkey=new';
  const downloads: string[] = [];
  s.net.fetchUntrusted = async (...args: unknown[]) => {
    const url = String(args[1]);
    downloads.push(url);
    return downloads.length > 1 && url === old ? new Response(null, { status: 404 }) : new Response(PNG_BYTES);
  };
  s.host.provide.use(media, {
    recognitionTimeoutMs: 5000,
    rememberDescriptionAlias: () => {},
    describeImage: async () => '',
  } as never);
  push(raw(2, imageForward(old)));
  await vi.waitFor(() => expect(s.inbound).toHaveLength(1));
  push({ ...raw(3, imageForward(fresh)), user_id: 30000 });
  await vi.waitFor(() => expect(s.inbound).toHaveLength(2));
  expect(downloads).toEqual([old, fresh]);
  for (const msg of s.inbound) expect(msg.forwards?.[0].content).toContain('ref:attachments:/');
  expect(JSON.stringify(await s.host.memory.use.getMetadata('onebot:forward', 'f'))).not.toContain('rkey=');
});

const inner = { type: 'forward', data: { id: 'inner', content: [{ user_id: 8, content: '内层原文' }] } };
const outer = { type: 'node', data: { nickname: '甲', user_id: 7, content: [inner] } };

it('补记的转发保留占位，收件会话能按外层与内层的编号当场取原文', async () => {
  const s = await boot();
  const call = await recordTools(s.app);
  await s.login([raw(1), raw(2, forward([outer]))]);
  expect((await s.history()).at(-1)?.content).toContain('<forward id="f">[合并转发消息]</forward>');
  expect(actions.some(a => a.action === 'get_forward_msg')).toBe(false);
  for (const id of ['f', 'inner']) {
    replies.set('get_forward_msg', { messages: [{ content: `${id}的原文` }] });
    expect(await call('onebot_get_forward_msg', { id }, room)).toContain(`${id}的原文`);
  }
  await call('onebot_forward_single_msg', { forward_id: 'f' }, room);
  expect(actions.find(a => a.action === 'forward_friend_single_msg')?.params).toEqual({
    message_id: 2,
    user_id: 20000,
  });
});

it('一批补到一半，后面一句写不进历史：写进去了的那条带的转发取得到原文，没写进的那条带的还取不到', async () => {
  const s = await boot();
  const call = await recordTools(s.app);
  const store = s.app.bind({ services }).services.use.get(memory) as MemoryService;
  const save = store.saveMessage.bind(store);
  vi.spyOn(store, 'saveMessage').mockImplementation(async (id, message) => {
    if (message.metadata?.messageId === '3') throw new Error('盘满了');
    return save(id, message);
  });
  await s.login([raw(1), raw(2, forward([outer])), raw(3, [{ type: 'forward', data: { id: 'g' } }])]);
  expect(await s.ids()).toEqual(['1', '2']);
  replies.set('get_forward_msg', { messages: [{ content: '转发的原文' }] });
  expect(await call('onebot_get_forward_msg', { id: 'f' }, room)).toContain('转发的原文');
  await expect(call('onebot_get_forward_msg', { id: 'g' }, room)).rejects.toThrow();
});

it('工具即时读取 content 节点列表和内层转发，保留 v12 提及与语音', async () => {
  const s = await boot('v12', [], '10000', undefined, false);
  const call = await recordTools(s.app);
  push({
    type: 'message',
    detail_type: 'private',
    self: { user_id: '10000', platform: 'qq' },
    user_id: '20000',
    message_id: '42',
    message: forward(),
  });
  await tick();
  const content = [
    { type: 'mention', data: { user_id: '30002' } },
    { type: 'mention_all', data: {} },
    { type: 'voice', data: { file_id: 'voice' } },
    { type: 'audio', data: {} },
  ];
  replies.set('get_forward_msg', { messages: [{ content }] });
  expect(await call('onebot_get_forward_msg', { id: 'f' }, room)).toContain('@30002@全体成员[语音][语音]');
  replies.set('get_forward_msg', {
    content: [{ content: [inner, { type: 'image', data: { url: 'https://example.org/a' } }] }],
  });
  const text = await call('onebot_get_forward_msg', { id: 'f' }, room);
  expect(text).toContain('内层原文');
  expect(text).toContain('[图片]');
});

it('关闭自动展开时登记内嵌转发的收件会话，直到工具读取才获取', async () => {
  const s = await boot('v11', [room], '10000', undefined, false);
  const call = await recordTools(s.app);
  push(raw(2, forward([outer, { content: [{ type: 'forward', data: { id: 'empty' } }] }])));
  await tick();
  expect(actions.some(a => a.action === 'get_forward_msg')).toBe(false);
  expect(s.inbound[0].forwards).toEqual([{ id: 'f', content: '<forward id="f">[合并转发消息]</forward>' }]);
  replies.set('get_forward_msg', { messages: [outer] });
  expect(await call('onebot_get_forward_msg', { id: 'f' }, room)).toContain('内层原文');
  replies.set('get_forward_msg', { messages: inner.data.content });
  expect(await call('onebot_get_forward_msg', { id: 'inner' }, room)).toContain('内层原文');
});

it('工具即时取转发只截顶层，保留第一条中的内层原文和图片描述', async () => {
  const s = await boot('v11', [room], '10000', undefined, false);
  const call = await recordTools(s.app);
  push(raw(2, forward()));
  await tick();
  s.host.provide.use(media, { describeImage: async () => '猫' } as never);
  replies.set('get_forward_msg', {
    messages: [
      { ...outer, data: { ...outer.data, content: [inner, { type: 'forward', data: { messages: [imageNode()] } }] } },
      { content: '次条' },
    ],
  });
  const result = await call('onebot_get_forward_msg', { id: 'f', limit: 1 }, room);
  expect(result).toContain('内层原文');
  expect(result).toContain('[图片: 猫]');
  expect(result).not.toContain('次条');
});

it('适配器停用时不等忽略中止的识图，转发留占位，后续消息按顺序交出', async () => {
  const s = await boot();
  const gate = deferred<string>();
  const began = deferred<AbortSignal>();
  const describeImage = vi.fn((_src: string, opts: { signal: AbortSignal }) => {
    began.resolve(opts.signal);
    return gate.promise;
  });
  s.host.provide.use(media, { recognitionTimeoutMs: 60000, describeImage } as never);
  push(raw(2, forward(Array(10).fill(imageNode()))));
  const signal = await began.promise;
  push(raw(3));
  await tick();
  const started = describeImage.mock.calls.length;
  const closing = accepted(s.app.plugins.disable(adapter.name));
  try {
    await within(closing, 250);
    expect(s.inbound.map(m => m.messageId)).toEqual(['2', '3']);
    expect(signal.aborted).toBe(true);
    expect(describeImage).toHaveBeenCalledTimes(started);
    expect(s.inbound[0].forwards?.[0].content).toBe('<forward id="f">[合并转发消息]</forward>');
  } finally {
    gate.resolve('迟到');
    await closing;
  }
});

it('含图转发没有内嵌节点时新会话重新拉取，没有展开结果的会话由工具当场取', async () => {
  const s = await boot('v11', [room, other]);
  push(raw(2, imageForward()));
  await vi.waitFor(() => expect(s.inbound).toHaveLength(1));
  replies.set('get_forward_msg', { messages: [] });
  push({ ...raw(3, forward()), user_id: 30000 });
  await vi.waitFor(() => expect(s.inbound).toHaveLength(2));
  expect(actions.filter(a => a.action === 'get_forward_msg')).toHaveLength(1);
  const call = await recordTools(s.app);
  replies.set('get_forward_msg', { messages: [{ content: '当场原文' }] });
  expect(await call('onebot_get_forward_msg', { id: 'f' }, other)).toContain('当场原文');
  push({ ...raw(4, forward([{ content: '纯文字节点' }])), user_id: 30000 });
  await vi.waitFor(() => expect(s.inbound).toHaveLength(3));
  expect(await call('onebot_get_forward_msg', { id: 'f' }, other)).toContain('纯文字节点');
  expect(await call('onebot_get_forward_msg', { id: 'f' }, room)).toContain('ref:attachments:/');
});

it('无媒体转发跨会话复用文字，工具按当前会话读取原文', async () => {
  const s = await boot('v11', [room, other]);
  push(raw(2, forward([{ content: '共享文字' }])));
  await tick();
  push({ ...raw(3, forward()), user_id: 30000 });
  await tick();
  expect(s.inbound[1].forwards?.[0].content).toContain('共享文字');
  const call = await recordTools(s.app);
  expect(await call('onebot_get_forward_msg', { id: 'f' }, other)).toContain('共享文字');
  expect(actions.some(a => a.action === 'get_forward_msg')).toBe(false);
});

it('离线前的末页晚回，不能写入或让恢复后收到的实时消息挡住历史缺口', async () => {
  const s = await boot();
  held.add(historyAction);
  await s.login([]);
  heartbeat(false);
  push(raw(3));
  await tick();
  expect(await s.ids()).toEqual(['1', '3']);
  held.delete(historyAction);
  replies.set(historyAction, { messages: [raw(1), raw(2), raw(3)] });
  answer(historyAction, { messages: [raw(1), raw(4)] });
  await tick();
  expect(historyCount()).toBe(2);
  expect(await s.ids()).toEqual(['1', '2', '3']);
});

it.each(['10000', ''])('登录查询未报账号，连接事件确认后只补一遍（配置账号 %s）', async id => {
  const s = await boot('v11', [room], id);
  answer('get_login_info', {});
  await tick();
  replies.set(historyAction, { messages: [raw(1), raw(2)] });
  push({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: false } });
  const connect = { post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 10000 };
  push(connect);
  push(connect);
  await tick();
  expect(await s.ids()).toEqual(['1', '2']);
  expect(historyCount()).toBe(1);
});

it('报离线后连接事件和未报账号的来信不能恢复补记，同账号有效消息只恢复一遍', async () => {
  const s = await boot();
  await s.login([raw(1)]);
  heartbeat(false);
  replies.set(historyAction, { messages: [raw(1), raw(2)] });
  push({ post_type: 'meta_event', meta_event_type: 'lifecycle', self_id: 10000 });
  push({ ...raw(3), self_id: 0 });
  await tick();
  expect(await s.ids()).toEqual(['1', '3']);
  push(raw(4));
  await tick();
  expect(await s.ids()).toEqual(['1', '2', '3', '4']);
  expect(historyCount()).toBe(2);
});

async function openConnection(index: number, nickname: string) {
  const other = sockets[index];
  other.emit('open');
  await tick();
  answer('get_login_info', { user_id: 10000 }, other);
  await tick();
  answer('get_login_info', { user_id: 10000, nickname }, other);
  await tick();
  return other;
}

it('同时在取账号信息时，后回的空昵称不能抹掉已取得的昵称', async () => {
  const s = await boot();
  heartbeat(true);
  await tick();
  const [first, second] = actions.filter(a => a.action === 'get_login_info');
  push({ status: 'ok', retcode: 0, echo: second.echo, data: { user_id: 10000, nickname: '甲' } });
  await tick();
  push({ status: 'ok', retcode: 0, echo: first.echo, data: { user_id: 10000 } });
  await tick();
  expect(s.host.platform.list()[0].use.getSelfIdentity?.()?.nickname).toBe('甲');
});

it('多个账号不猜自身身份，同账号优先连接缺昵称时可用另一条的昵称', async () => {
  const s = await boot('v11', [room], ['10000', '30000']);
  const adapter = s.host.platform.list()[0].use;
  answer('get_login_info', { user_id: 10000 });
  await tick();
  expect(adapter.getSelfIdentity?.()).toBeUndefined();
  expect(adapter.getSelfIdentity?.(room)?.selfId).toBe('10000');
  await openConnection(1, '甲');
  expect(adapter.getSelfIdentity?.(room)).toMatchObject({ selfId: '10000', nickname: '甲' });
});

it.each(['离线', '在线未确认'])('同账号有一条连接%s，优先经在线且已确认的连接发消息', async first => {
  const s = await boot('v11', [room], ['10000', '30000']);
  if (first === '离线') {
    await s.login([raw(1)]);
    socket.emit('close');
  }
  const other = await openConnection(1, '乙');
  expect(
    s.host.platform
      .list()[0]
      .use.getConnections()
      .map(c => c.detail?.accountConfirmed),
  ).toEqual([false, true]);
  held.add('send_private_msg');
  const sending = s.send('交接');
  await tick();
  const request = actions.find(a => a.action === 'send_private_msg');
  expect(request?.params.user_id).toBe(20000);
  answer('send_private_msg', { message_id: 23 }, other);
  await expect(sending).resolves.toEqual({ ok: true, messageIds: ['23'] });
  expect(s.host.platform.list()[0].use.getSelfIdentity?.(room)?.nickname).toBe('乙');
});

it('同账号有离线与在线未确认的连接，发信回报等待确认', async () => {
  const s = await boot('v11', [room], ['30000', '10000']);
  await s.login([raw(1)]);
  socket.emit('close');
  sockets[1].emit('open');
  await tick();
  const result = await s.send('交接');
  expect(result?.ok === false && toSource(result.error)).toContain('还没在这次连接上报出');
});

it('连接交接后，实时消息与补记的迟到帧都不会再次交给网关', async () => {
  const s = await boot('v11', [room], ['10000', '30000']);
  await s.login([raw(1), raw(2)]);
  push(raw(3));
  await tick();
  socket.emit('close');
  const other = await openConnection(1, '乙');
  push(raw(2), other);
  push(raw(3), other);
  await tick();
  expect(s.inbound.map(m => m.messageId)).toEqual(['3']);
  expect(await s.ids()).toEqual(['1', '2', '3']);
});

it('两条连接同时确认同一账号，逐遍补记，跨连接收到的实时消息不能挡住缺口', async () => {
  const s = await boot('v11', [room], ['10000', '30000']);
  held.add(historyAction);
  await s.login([]);
  const other = await openConnection(1, '乙');
  const concurrent = historyCount();
  push(raw(3), other);
  await tick();
  const page = { messages: [raw(1), raw(2), raw(3)] };
  answer(historyAction, page);
  await tick();
  expect(concurrent).toBe(1);
  expect(historyCount()).toBe(2);
  answer(historyAction, page, other);
  await tick();
  expect(await s.ids()).toEqual(['1', '2', '3']);
});

it('账号未确认时不查禁言，确认后的首条群消息恢复禁言', async () => {
  const s = await boot();
  const message = { ...raw(2), message_type: 'group', group_id: 88 };
  replies.set('get_group_member_info', { role: 'member', shut_up_timestamp: 0 });
  push({ ...message, self_id: 0 });
  await tick();
  const early = actions.filter(a => a.params.no_cache);
  await s.login([]);
  replies.set('get_group_member_info', { role: 'member', shut_up_timestamp: Math.floor(Date.now() / 1000) + 600 });
  push({ ...message, message_id: 3 });
  await tick();
  const adapter = s.host.platform.list()[0].use as unknown as { getSelfMutes(): unknown[] };
  expect({ early, muted: adapter.getSelfMutes() }).toMatchObject({ early: [], muted: [{ groupId: '88' }] });
});

it.each([false, true])('自己的管理员变动使本群身份失效，变动前的查询晚回为 %s', async late => {
  const s = await boot();
  await s.login([]);
  const member = 'get_group_member_info';
  const message = { ...raw(2), message_type: 'group', group_id: 88 };
  if (late) held.add(member);
  replies.set(member, { role: 'member', shut_up_timestamp: 0 });
  push(message);
  await tick();
  const pending = actions.filter(a => a.action === member);
  held.delete(member);
  replies.set(member, { role: 'admin', shut_up_timestamp: 0 });
  const notice = {
    post_type: 'notice',
    notice_type: 'group_admin',
    sub_type: 'set',
    group_id: 88,
    self_id: 10000,
    user_id: 10000,
  };
  push(notice);
  await tick();
  if (late)
    for (const { echo } of pending)
      push({ echo, status: 'ok', retcode: 0, data: { role: 'member', shut_up_timestamp: 0 } });
  await tick();
  push({ ...message, message_id: 3 });
  await tick();
  replies.set(member, { role: 'member' });
  push({ ...notice, user_id: 20000 });
  push({ ...notice, group_id: 99 });
  push({ ...message, message_id: 4 });
  await tick();
  expect(s.inbound.map(m => m.selfRole)).toEqual([late ? 'admin' : 'member', 'admin', 'admin']);
});

it('投递回报逐项列出下载失败、物化失败和上传成功的文件名', async () => {
  const s = await boot();
  await s.login([]);
  await s.send('', {
    source: 'agent',
    attachments: [
      { kind: 'file', name: '甲.txt', data: 'https://example.invalid/missing' },
      { kind: 'file', name: '丙.txt', data: 'data:/missing.txt' },
      { kind: 'image', name: '丁.png', data: 'data:/missing.png' },
      { kind: 'file', name: '乙.txt', data: 'data:text/plain;base64,YQ==' },
    ],
  });
  await tick();
  const note = (await s.history()).find(m => m.kind === 'outbound-delivery-failed');
  expect(note?.content).toContain('已送达的文件：乙.txt。未送达的文件：甲.txt、丙.txt、丁.png。');
  expect(note?.content).toContain('未送达的图片');
});

it.each(['明确失败', '回执未知'])('只上传文件且部分成功，另一份%s时分列结果，不建议整条重发', async outcome => {
  const s = await boot();
  await s.login([]);
  held.add('upload_private_file');
  const delivery = s.send('', {
    source: 'agent',
    attachments: ['a.txt', 'b.txt'].map(name => ({ kind: 'file', name, data: 'data:text/plain;base64,YQ==' })),
  });
  await vi.waitFor(() => expect(actions.at(-1)?.action).toBe('upload_private_file'));
  answer('upload_private_file', {});
  await tick();
  expect(actions.filter(a => a.action === 'upload_private_file').map(a => a.params.name)).toEqual(['a.txt', 'b.txt']);
  if (outcome === '回执未知') socket.emit('close');
  else push({ echo: actions.at(-1)!.echo, status: 'failed', retcode: 1, message: '上传失败' });
  await expect(delivery).resolves.toMatchObject(
    outcome === '回执未知' ? { ok: false, unconfirmed: true } : { ok: false },
  );
  await tick();
  const note = (await s.history()).find(m => m.kind === 'outbound-delivery-failed');
  expect(note?.content).toContain('已送达的文件：a.txt');
  expect(note?.content).toContain('不要整条重发');
  if (outcome === '回执未知') {
    expect(note?.content).not.toContain('未送达的文件');
    expect(note?.metadata?.unconfirmed).toEqual(['文件 b.txt']);
  } else expect(note?.content).toContain('未送达的文件：b.txt');
});

it.each([
  new OneBotV11(),
  new OneBotV12(),
])('$version 消息、通知与申请只收字符串和数字编号，名字只收字符串', protocol => {
  const frame = {
    time: 1,
    message_type: 'group',
    detail_type: 'group',
    user_id: [42],
    group_id: {},
    guild_id: false,
    channel_id: [],
    message_id: {},
    operator_id: [1],
    sender: { card: [], nickname: 42, role: 'admin', title: '头衔' },
    message: [
      { type: 'reply', data: { id: [1] } },
      { type: 'text', data: { text: '甲' } },
    ],
  };
  const message = protocol.parseMessageEvent(frame, '1');
  expect(message).toMatchObject({ senderRole: 'admin', senderTitle: '头衔' });
  const name = (sender: object) => protocol.parseMessageEvent({ ...frame, sender }, '1')?.nickname;
  expect(name({ user_name: '甲' })).toBe(protocol.version === 'v12' ? '甲' : undefined);
  expect(name({ nickname: '乙', user_name: '甲' })).toBe('乙');
  expect(name({ card: '丙', nickname: '乙', user_name: '甲' })).toBe('丙');
  expect([
    message?.userId,
    message?.groupId,
    message?.guildId,
    message?.channelId,
    message?.messageId,
    message?.replyToMessageId,
    message?.nickname,
  ]).toEqual(Array(7).fill(undefined));
  const notice = protocol.parseNoticeEvent({ ...frame, notice_type: 'group_recall' }, '1');
  expect([notice.userId, notice.groupId, notice.data?.messageId, notice.data?.operatorId]).toEqual(
    Array(4).fill(undefined),
  );
  const poke = protocol.parseNoticeEvent({ ...frame, notice_type: 'notify', sub_type: 'poke', target_id: [1] }, '1');
  expect(poke.targetId).toBeUndefined();
  const request = { ...frame, request_type: 'group', sub_type: 'add', flag: 2, user_id: 42, group_id: '3' };
  for (const key of ['flag', 'user_id', 'group_id'])
    expect(protocol.parseRequestEvent({ ...request, [key]: [2] }, '1')).toBeNull();
  expect(protocol.parseRequestEvent(request, '1')).toMatchObject({ flag: '2', groupId: '3', userId: '42' });
  expect(protocol.parseSelfInfo({ user_id: 1, nickname: {}, user_name: 42 }).nickname).toBeUndefined();
  expect(protocol.parseSelfInfo({ user_id: 1, nickname: [], user_name: '乙' }).nickname).toBe(
    protocol.version === 'v12' ? '乙' : undefined,
  );
});

it('未配账号且心跳没有账号，随后登录查询确认时才开始补记', async () => {
  const s = await boot('v11', [room], '');
  answer('get_login_info', {});
  await tick();
  push({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: true, good: true } });
  await tick();
  expect(actions.filter(a => a.action === 'get_login_info')).toHaveLength(2);
  await s.login([raw(1), raw(2)]);
  expect(await s.ids()).toEqual(['1', '2']);
});

it('确认账号的在线心跳发起补记，取不到、实现端说账号不在线，之后持续在线不重复发起', async () => {
  const s = await boot();
  replies.set('get_status', { online: false, good: false });
  answer('get_login_info', {});
  await tick();
  held.add(historyAction);
  heartbeat(true);
  await tick();
  const req = actions.find(a => a.action === historyAction)!;
  push({ echo: req.echo, status: 'failed', retcode: 100, message: 'QQ 未登录' });
  await tick();
  heartbeat(true);
  await tick();
  expect(historyCount()).toBe(1);
  held.delete(historyAction);
  replies.set(historyAction, { messages: [raw(1), raw(2)] });
  heartbeat(false);
  heartbeat(true);
  await tick();
  expect(await s.ids()).toEqual(['1', '2']);
});

it('离线前取的登录信息在恢复后才返回，不再多补一遍', async () => {
  const s = await boot();
  replies.set(historyAction, { messages: [raw(1), raw(2)] });
  heartbeat(false);
  push(raw(3));
  await tick();
  await s.login([raw(1), raw(2)]);
  expect(historyCount()).toBe(1);
  expect(await s.ids()).toEqual(['1', '2', '3']);
});

it('通知到时会话表读不出、排队期间读出来了：不算删过，照样入档', async () => {
  const s = await boot();
  await s.login([]);
  const generation = vi.spyOn(s.manager, 'generationOf').mockReturnValue(undefined);
  push({ post_type: 'notice', notice_type: 'friend_add', user_id: 20000, self_id: 10000 });
  generation.mockReturnValue(1);
  await tick();
  expect((await s.history()).at(-1)).toMatchObject({ kind: 'friend_add' });
});

it('带附件收据的入站正常交出，普通通知排队期间会话删了则不入档', async () => {
  const s = await boot();
  await s.login([]);
  push(raw(2));
  await tick();
  expect(s.inbound).toHaveLength(1);
  const notice = { post_type: 'notice', notice_type: 'friend_add', user_id: 20000, self_id: 10000 };
  push(notice);
  const deleted = vi.spyOn(s.manager, 'isRetired').mockReturnValue(true);
  await tick();
  deleted.mockRestore();
  expect(await s.ids()).toEqual(['1', '2']);
  push(notice);
  await tick();
  expect((await s.history()).at(-1)).toMatchObject({
    kind: 'friend_add',
    metadata: { platform: 'onebot', userId: '20000' },
  });
});

it.each([new OneBotV11(), new OneBotV12()])('$version 引用跳过无效编号，优先取各协议的首个有效消息号', protocol => {
  const frame = {
    time: 1,
    message_type: 'private',
    detail_type: 'private',
    user_id: 42,
    message: [
      { type: 'face', data: { id: 2 } },
      { type: 'reply', data: { id: [3] } },
      { type: 'reply', data: { message_id: '4', id: '5' } },
      { type: 'reply', data: { id: '6' } },
      { type: 'text', data: { text: '正文' } },
    ],
  };
  expect(protocol.parseMessageEvent(frame, '1')?.replyToMessageId).toBe(protocol.version === 'v11' ? '5' : '4');
  expect(
    protocol.parseMessageEvent(
      { ...frame, message: [{ type: 'reply', data: { message_id: [], id: 7 } }, ...frame.message.slice(-1)] },
      '1',
    )?.replyToMessageId,
  ).toBe('7');
});

it('群文件通知只接受数字或字符串文件号和业务号', () => {
  const notice = (id: unknown, busid: unknown) =>
    new OneBotV11().parseNoticeEvent({ time: 1, notice_type: 'group_upload', file: { id, busid } }, '1').data;
  expect(notice([1], {})).toMatchObject({ fileId: undefined, busid: undefined });
  expect(notice('1', 0)).toMatchObject({ fileId: '1', busid: 0 });
  expect(notice(1, '2')).toMatchObject({ fileId: '1', busid: '2' });
});

it('三遍同账号补记等待各自前一遍结束，断开不使后面的连接并发读同一页', async () => {
  const s = await boot('v11', [room], ['10000', '30000', '40000']);
  held.add(historyAction);
  await s.login([]);
  const second = await openConnection(1, '乙');
  socket.emit('close');
  await tick();
  const third = await openConnection(2, '丙');
  expect(s.host.platform.list()[0].use.getConnections()[2]).toMatchObject({ selfId: '10000', selfNickname: '丙' });
  expect(historyCount()).toBe(2);
  const page = { messages: [raw(1), raw(2)] };
  answer(historyAction, page, second);
  await tick();
  expect(historyCount()).toBe(3);
  answer(historyAction, page, third);
  await tick();
  expect(await s.ids()).toEqual(['1', '2']);
});

it('重连后登录查询期间的实时消息不算上一遍已补完的停止点', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const s = await boot();
  await s.login([raw(1)]);
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  socket.emit('open');
  await tick();
  push(raw(3));
  await tick();
  await s.login([raw(1), raw(2), raw(3)]);
  expect(await s.ids()).toEqual(['1', '2', '3']);
});

it('v12 以登录查询确认的新账号为准', async () => {
  replies.set('get_self_info', { user_id: '10000', nickname: '甲' });
  const s = await boot('v12', [room], '30000');
  expect(s.host.platform.list()[0].use.getConnections()[0].selfId).toBe('10000');
});

it('v12 取历史失败、get_status 里这个账号不在线：不逐房间取，收到这个账号的消息再从头补', async () => {
  const other = 'onebot:10000:private:20001';
  const bot = (user_id: string, online: boolean) => ({ self: { platform: 'qq', user_id }, online });
  const v12 = (id: number, user_id = '20000') => ({
    type: 'message',
    detail_type: 'private',
    self: { platform: 'qq', user_id: '10000' },
    user_id,
    message_id: String(id),
    time: raw(id).time,
    message: [{ type: 'text', data: { text: `消息${id}` } }],
  });
  replies.set('get_self_info', { user_id: '10000', user_name: '甲' });
  replies.set('get_status', { good: true, bots: [bot('10001', true), bot('10000', false)] });
  held.add(historyAction);
  const s = await boot('v12', [room, other]);
  await tick();
  push({ status: 'failed', retcode: 34001, data: null, echo: actions.find(a => a.action === historyAction)!.echo });
  await tick();
  expect(historyCount()).toBe(1);
  held.delete(historyAction);
  replies.set(historyAction, { messages: [v12(1), v12(2), v12(3)] });
  push(v12(3));
  await tick();
  expect(await s.ids()).toEqual(['1', '2', '3']);
});

it.each<[unknown, boolean | undefined, boolean | undefined]>([
  [{ online: true, good: false }, true, undefined],
  [{ online: false, good: false }, false, undefined],
  [{ online: null, good: false }, undefined, undefined],
  [{ online: 'false' }, undefined, undefined],
  [{ good: true, bots: [{ self: { user_id: '2' }, online: false }] }, undefined, undefined],
  [{ good: true, bots: [null, {}, { self: { user_id: '1' }, online: true }] }, undefined, true],
  [{ good: true, bots: [{ self: { user_id: '1' }, online: 0 }] }, undefined, undefined],
  [{ bots: {} }, undefined, undefined],
  [null, undefined, undefined],
  [undefined, undefined, undefined],
])('状态里账号 1 在不在线：%j', (status, v11, v12) => {
  expect(new OneBotV11().onlineOf(status)).toBe(v11);
  expect(new OneBotV12().onlineOf(status, '1')).toBe(v12);
});

it('还不知道自己是哪个账号时，状态里没写账号的那一项不当成自己的', () => {
  expect(new OneBotV12().onlineOf({ good: true, bots: [{ online: false }] }, undefined)).toBeUndefined();
});

it('同一条连接换号，前一账号的历史返回后才读新账号的历史', async () => {
  const second = 'onebot:30000:private:20000';
  const s = await boot('v11', [room, second]);
  held.add(historyAction);
  await s.login([]);
  held.delete('get_login_info');
  replies.set('get_login_info', { user_id: 30000, nickname: '乙' });
  push({ ...raw(3), self_id: 30000 });
  await tick();
  expect(historyCount()).toBe(1);
  answer(historyAction, { messages: [raw(1), raw(2)] });
  await tick();
  expect(historyCount()).toBe(2);
  answer(historyAction, { messages: [raw(1), raw(2), raw(3)].map(m => ({ ...m, self_id: 30000 })) });
  await tick();
  expect(await s.ids()).toEqual(['1']);
  expect(await s.ids(second)).toEqual(['1', '2', '3']);
});

it.each(['报离线', '断线重连'])('补记写入后%s，作废的一遍不能清除恢复后收到的实时消息标记', async reason => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const s = await boot();
  const gate = deferred<void>();
  const off = s.host.events.use.on('history:changed', async () => {
    off();
    await gate.promise;
  });
  await s.login([raw(1), raw(2)]);
  if (reason === '报离线') heartbeat(false);
  else {
    socket.emit('close');
    await vi.advanceTimersByTimeAsync(5000);
    socket.emit('open');
    await tick();
    answer('get_login_info', { user_id: 10000, nickname: '甲' });
  }
  push(raw(4));
  await tick();
  replies.set(historyAction, { messages: [raw(1), raw(2), raw(3), raw(4)] });
  gate.resolve();
  await tick();
  expect(await s.ids()).toEqual(['1', '2', '3', '4']);
});

it('自己的入群通知用自身称谓，其他成员按账号标明', async () => {
  const s = await boot();
  await s.login([]);
  for (const user_id of [10000, 20000])
    push({ post_type: 'notice', notice_type: 'group_increase', group_id: 88, self_id: 10000, user_id });
  await tick();
  const rows = await s.history(group);
  expect(rows[0].content).toContain('我 加入了群');
  expect(rows[1].content).toContain('20000');
});

it('文件段的数组编号不交给平台换取地址', async () => {
  const s = await boot();
  await s.login([]);
  push(raw(2, [{ type: 'file', data: { file_id: ['f'], file: 'f.txt' } }]));
  await tick();
  expect(actions.some(a => a.action === 'get_private_file_url')).toBe(false);
  expect(await s.ids()).toEqual(['1', '2']);
});

it('补完前一个会话后，后一个会话的多条实时消息仍不挡住补记', async () => {
  const s = await boot('v11', [room, other]);
  held.add(historyAction);
  await s.login([]);
  const messages = [1, 2, 3, 4].map(id => ({ ...raw(id), user_id: 30000 }));
  push(messages[2]);
  push(messages[3]);
  await tick();
  expect(await s.ids(other)).toEqual(['1', '3', '4']);
  answer(historyAction, { messages: [raw(1)] });
  await tick();
  answer(historyAction, { messages });
  await tick();
  expect(await s.ids(other)).toEqual(['1', '2', '3', '4']);
});

const IMPL = { app_name: 'zz-impl', app_version: '1.0.0', protocol_version: 'v11' };
const HISTORY_ACTIONS = [historyAction, 'get_group_msg_history'];
/**
 * 协议按 protocol（缺省自动），一个私聊、一个群：依次连上 links 里的实现端（impl 是版本检测交回的，supports 为假时两种取历史都回不认，为真时
 * 交回空的一页），第一次连上之后收 300 条实时私聊消息，每次断开再连。交回私聊补存档各次读存档的条数，与每次连上发出的两种取历史各几次
 */
async function connectInTurn(links: Array<{ impl: Row; supports?: boolean }>, protocol = 'auto') {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  replies.set('get_version_info', links[0].impl);
  const s = await boot(protocol, [room, group]);
  const provider = s.app.bind({ services }).services.use.get(memory) as MemoryService;
  const read = vi.spyOn(provider, 'getFullHistory');
  for (const action of HISTORY_ACTIONS) held.add(action);
  const count = (action: string) => actions.filter(a => a.action === action).length;
  const sent: number[][] = [];
  for (const [i, { impl, supports }] of links.entries()) {
    const before = HISTORY_ACTIONS.map(count);
    if (i === 0) await s.login([]);
    else {
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(5000);
      replies.set('get_version_info', impl);
      socket.emit('open');
      await tick();
      answer('get_login_info', { user_id: 10000, nickname: '甲' });
    }
    for (const [k, action] of HISTORY_ACTIONS.entries()) {
      for (let n = 0; n < 10 && count(action) === before[k]; n++) await tick();
      const echo = count(action) > before[k] ? actions.findLast(a => a.action === action)?.echo : undefined;
      if (echo === undefined) continue;
      push(
        supports
          ? { status: 'ok', retcode: 0, data: { messages: [] }, echo }
          : { status: 'failed', retcode: 1404, data: null, echo },
      );
    }
    for (let n = 0; n < 10; n++) await tick();
    if (i === 0) for (let id = 2; id < 302; id++) push(raw(id));
    await tick();
    sent.push(HISTORY_ACTIONS.map((action, k) => count(action) - before[k]));
  }
  const reads = read.mock.calls
    .filter(([id, limit]) => id === room && limit !== undefined && limit >= 500 && Number.isFinite(limit))
    .map(([, limit]) => limit);
  return { reads, sent };
}

it.each([
  'auto',
  'v11',
])('协议 %s，实现端回过不认取历史，同一账号重连到同一实现端：补存档在读存档之前就停下，读的条数不随实时消息涨，两种取历史都不再发', async protocol => {
  expect(await connectInTurn([{ impl: IMPL }, { impl: IMPL }], protocol)).toEqual({
    reads: [500],
    sent: [
      [1, 1],
      [0, 0],
    ],
  });
});

it.each([
  ['版本不同', IMPL, { ...IMPL, app_version: '1.0.1' }],
  ['名字不同', IMPL, { ...IMPL, app_name: 'zz-other' }],
  ['没报版本，不算标识', { app_name: 'zz-impl' }, { app_name: 'zz-impl' }],
  ['没报名字，不算标识', { app_version: '1.0.0' }, { app_version: '1.0.0' }],
])('实现端回过不认取历史，重连到的实现端标识对不上（%s）：重新试', async (_case, first, next) => {
  expect((await connectInTurn([{ impl: first }, { impl: next }])).sent[1]).toEqual([1, 1]);
});

it('重连到标识不同的实现端时记下的作废：之后再连回原来的实现端也重新试', async () => {
  const other = { ...IMPL, app_version: '1.0.1' };
  const { sent } = await connectInTurn([{ impl: IMPL }, { impl: other, supports: true }, { impl: IMPL }]);
  expect(sent.slice(1)).toEqual([
    [1, 1],
    [1, 1],
  ]);
});

it.each([
  'auto',
  'v11',
])('协议 %s，取频道成员 id 回过不认：同一账号重连到同一实现端，连上之后取账号信息之前就不再发', async protocol => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const channelProfile = 'get_guild_service_profile';
  const count = () => actions.filter(a => a.action === channelProfile).length;
  replies.set('get_version_info', IMPL);
  held.add(channelProfile);
  await boot(protocol);
  for (let n = 0; n < 10 && count() === 0; n++) await tick();
  const echo = actions.findLast(a => a.action === channelProfile)?.echo;
  push({ status: 'failed', retcode: 1404, data: null, echo });
  await tick();
  answer('get_login_info', { user_id: 10000, nickname: '甲' });
  await tick();
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  socket.emit('open');
  for (let n = 0; n < 10 && !actions.some(a => a.action === 'get_login_info' && a.connection === 1); n++) await tick();
  expect(actions.filter(a => a.connection === 1).map(a => a.action)).toEqual(['get_version_info', 'get_login_info']);
  expect(count()).toBe(1);
});

it('实现端回过不认取历史，重连时同名同版本的实现端改按另一版协议认出：标识对不上，重新试', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const count = () => actions.filter(a => a.action === historyAction).length;
  const fail = (action: string) =>
    push({ status: 'failed', retcode: 1404, data: null, echo: actions.findLast(a => a.action === action)?.echo });
  replies.set('get_version_info', IMPL);
  const s = await boot('auto');
  held.add(historyAction);
  await s.login([]);
  for (let n = 0; n < 10 && count() === 0; n++) await tick();
  fail(historyAction);
  await tick();
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  held.add('get_version_info');
  replies.set('get_version', { impl: IMPL.app_name, version: IMPL.app_version });
  replies.set('get_self_info', { user_id: '10000', nickname: '甲' });
  socket.emit('open');
  await tick();
  fail('get_version_info');
  for (let n = 0; n < 10 && count() === 1; n++) await tick();
  expect(count()).toBe(2);
});

it('配置写明协议、实现端回不认版本动作：照常连上，没有标识，重连之后照旧再试不认的取历史', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const count = () => actions.filter(a => a.action === historyAction).length;
  const fail = (action: string) =>
    push({ status: 'failed', retcode: 1404, data: null, echo: actions.findLast(a => a.action === action)?.echo });
  held.add('get_version_info');
  held.add(historyAction);
  await boot('v11');
  for (const connection of [0, 1]) {
    if (connection === 1) {
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(5000);
      socket.emit('open');
      await tick();
    }
    fail('get_version_info');
    await tick();
    answer('get_login_info', { user_id: 10000, nickname: '甲' });
    for (let n = 0; n < 10 && count() === connection; n++) await tick();
    fail(historyAction);
    await tick();
  }
  expect(actions.map(a => a.action).filter(a => a === 'get_version_info' || a === historyAction)).toEqual([
    'get_version_info',
    historyAction,
    'get_version_info',
    historyAction,
  ]);
});

it('配置写明协议、问版本期间实现端在连接事件里报了新账号：新账号的初始化只做一遍', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const s = await boot('v11');
  await s.login([]);
  socket.emit('close');
  await vi.advanceTimersByTimeAsync(5000);
  held.add('get_version_info');
  socket.emit('open');
  await tick();
  push({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 30000 });
  await tick();
  answer('get_version_info', IMPL);
  for (let n = 0; n < 10; n++) await tick();
  expect(actions.filter(a => a.connection === 1 && a.action === 'get_login_info')).toHaveLength(1);
});

it('配置写明协议、问版本途中连接断了：记下的不作废，再连上同一实现端时照旧不再取', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const count = () => actions.filter(a => a.action === historyAction).length;
  const reconnect = async () => {
    socket.emit('close');
    await vi.advanceTimersByTimeAsync(5000);
    socket.emit('open');
    await tick();
  };
  replies.set('get_version_info', IMPL);
  const s = await boot('v11');
  held.add(historyAction);
  await s.login([]);
  for (let n = 0; n < 10 && count() === 0; n++) await tick();
  push({ status: 'failed', retcode: 1404, data: null, echo: actions.findLast(a => a.action === historyAction)?.echo });
  await tick();
  held.add('get_version_info');
  await reconnect();
  await reconnect();
  answer('get_version_info', IMPL);
  await tick();
  answer('get_login_info', { user_id: 10000, nickname: '甲' });
  for (let n = 0; n < 10; n++) await tick();
  expect(actions.filter(a => a.connection === 2).map(a => a.action)).toEqual([
    'get_version_info',
    'get_guild_service_profile',
    'get_login_info',
  ]);
  expect(count()).toBe(1);
});

it('配置写明协议、重连后认出实现端之前回的不认只记进这条连接（其间报了新账号，不做取回）：之后连上原来的实现端照旧再试', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const channelProfile = 'get_guild_service_profile';
  const reconnect = async () => {
    socket.emit('close');
    await vi.advanceTimersByTimeAsync(5000);
    socket.emit('open');
    for (let n = 0; n < 10; n++) await tick();
  };
  replies.set('get_version_info', IMPL);
  const s = await boot('v11');
  await s.login([]);
  held.add('get_version_info');
  held.add(channelProfile);
  await reconnect();
  push({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 30000 });
  for (let n = 0; n < 10 && !actions.some(a => a.connection === 1 && a.action === channelProfile); n++) await tick();
  push({ status: 'failed', retcode: 1404, data: null, echo: actions.findLast(a => a.action === channelProfile)?.echo });
  await tick();
  answer('get_version_info', { ...IMPL, app_version: '1.0.1' });
  await tick();
  held.delete('get_version_info');
  await reconnect();
  expect(actions.filter(a => a.connection === 2).map(a => a.action)).toEqual(['get_version_info', channelProfile]);
});

it('v12 的实现端回过不认取历史，同一账号重连到 get_version 报的名字与版本相同的实现端：不再取', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const count = () => actions.filter(a => a.action === historyAction).length;
  replies.set('get_version', { impl: 'zz-impl', version: '1.0.0', onebot_version: '12' });
  replies.set('get_self_info', { user_id: '10000', user_name: '甲' });
  held.add(historyAction);
  await boot('v12');
  for (const connection of [0, 1]) {
    if (connection === 1) {
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(5000);
      socket.emit('open');
    }
    for (let n = 0; n < 10 && !actions.some(a => a.connection === connection && a.action === 'get_self_info'); n++)
      await tick();
    for (let n = 0; n < 10 && count() === connection; n++) await tick();
    if (count() > connection)
      push({
        status: 'failed',
        retcode: 10002,
        data: null,
        echo: actions.findLast(a => a.action === historyAction)?.echo,
      });
    await tick();
  }
  expect(count()).toBe(1);
});
