import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionAttachments, sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type MessageArchiveService, messageArchive } from '../../packages/api-message-archive/src/index.js';
import { getPlatformSelfIdentity, platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { ATTACHMENT_KINDS, createSessionAttachments } from '../../packages/plugin-session-manager/src/attachments.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { startOneBotServer, type WsSocket } from '../fixtures/onebot-ws.js';
import { roomsDouble, sessionInfoOf } from '../fixtures/rooms.js';
import { fixedRef, PNG_BYTES, ref } from '../fixtures/service-ref.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// onebot 连上之后补存档：对这个账号已有的群与私聊，从最新往旧向实现端取历史（get_group_msg_history、get_friend_msg_history），
// 取到存档里已有的消息（按消息 id 认）为止，每个房间有上限，补满了还有更早的时在补进的最早一条之前记一条通知；漏掉的附件照收到
// 的消息落盘，经存档的 backfillIncoming 按发送时间插进历史、标明是补进来的，不交给网关。她自己发的、这条连接上收到的（含取历史、
// 落盘期间才收到的）不补；存档里这个房间一条入站都没有的认不出从哪接，不补。实现端不认取历史的动作时这条
// 连接不再取那一种；回别的失败、取到一半连接断开的这个房间不补；停用时不等回执。账号未登录时补存档暂停，取不到自己的账号信息；
// 同一条连接上登录之后（实现端不断开重连），心跳转为在线时接着补、补取自己的账号信息。
// 本地启动一个假的 OneBot 实现端（WebSocket 服务），历史按 message_id 往前翻页、从早到晚排；附件的地址是 data URI，落进内存 storage。
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const GROUP = `onebot:${SELF}:group:20001`;
const OTHER_GROUP = `onebot:${SELF}:group:20002`;
const PRIVATE = `onebot:${SELF}:private:30001`;
/** 别的账号的房间、别的平台的房间与频道：不归这条连接补 */
const ELSEWHERE = ['onebot:19999:group:20009', `other:${SELF}:group:20008`, `onebot:${SELF}:channel:5:6`];
/** 实现端那边的消息时间（秒）从一小时前起 */
const T = Math.floor(Date.now() / 1000) - 3600;
const PNG_URI = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
/** 过期了的图片地址：网络服务只放行公网地址，取不到 */
const EXPIRED = 'http://127.0.0.1:9/expired.png';

type Raw = Record<string, unknown>;

/** 实现端历史里的一条：群消息带群号，私聊的不带；发送时间是 T + i 秒；message 是正文（包成一个文本段）或消息段 */
function raw(id: number, i: number, userId: string, message: string | Raw[], groupId?: number): Raw {
  return {
    post_type: 'message',
    message_type: groupId === undefined ? 'private' : 'group',
    ...(groupId === undefined ? {} : { group_id: groupId }),
    message_id: id,
    real_id: id,
    time: T + i,
    self_id: Number(SELF),
    user_id: Number(userId),
    sender: { user_id: Number(userId), nickname: `昵称${userId}` },
    message: typeof message === 'string' ? [{ type: 'text', data: { text: message } }] : message,
  };
}

/** 群 20001 的历史：已存的 1000（发送时间 T），之后漏掉的 n 条 1001…1000 + n */
function missed(n: number): Raw[] {
  const list = [raw(1000, 0, '30001', '已存', 20001)];
  for (let i = 1; i <= n; i += 1) list.push(raw(1000 + i, i, '30002', `漏${i}`, 20001));
  return list;
}

/** 一张取得到的图片、一段要经 get_record 换来源的语音 */
const IMAGE: Raw = { type: 'image', data: { file: 'a.png', url: PNG_URI } };
const VOICE: Raw = { type: 'record', data: { file: 'v.amr' } };

/** 历史里补进来的各条：[消息 id, 时间戳, 正文] */
const backfilledOf = (history: Message[]) =>
  history
    .filter(m => m.metadata?.[WellKnownMetadataKeys.Backfilled] === true)
    .map(m => [m.metadata?.[WellKnownMetadataKeys.MessageId], m.timestamp, m.content]);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 等到 cond 成立：不经定时器（有的用例假了 setTimeout） */
async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise(r => setImmediate(r));
  }
}

/**
 * 假实现端 + 存档 + onebot 适配器。histories 按 `group:<群号>`、`friend:<QQ 号>` 给实现端的历史（从早到晚）；anchors 是装适配器
 * 之前已在会话历史里的记录（会话 → [消息 id, 发送时间的秒序号, 角色（缺省是入站的 user）]）；archive 为 false 时不装存档；fail 里的动作回失败、带给定的返回码；
 * onHistory 在回第 nth 个取历史的请求之前调（reply 按这个请求回一条应答），交回 false 时不回，交回数字时回失败、带这个返回码；onAction 在回
 * 别的动作之前调，交回 false 时不回；retired 是删过的会话（随时可加：会话管理认它删过，会话附件认它换了代）；memory 给了时在记下 anchors
 * 之后、装适配器之前把记忆换成一层代理（换掉它交回的那几个方法，inner 是原来的记忆）。loginFailure 为 true 时要登录的动作（取历史、
 * 取自己的账号信息）回返回码 100 与 loginFailureText，为 'history' 时只有取历史这样回（报出账号之后才下线）。account 是实现端那边登录着的账号（缺省 SELF），取账号信息与历史里的收件账号按它回，可以中途改。rooms 是会话表里的房间。requests 是收到的
 * 取历史请求，inbound 是交给网关的入站，changed 是发过 history:changed 的会话，lines 是 debug、info 与 warn 日志，drop 让实现端
 * 断开现有的连接，self 是适配器报的自身身份，selfInfos 是收到的取自己账号信息的请求数，backfillIncoming 观察存档的补记入口
 * （装了存档时），archiveIncoming 把一条入站经存档记下（同 agent 归档收到的消息），history 读一个会话的全部记录，stored 是一个
 * 会话的附件目录里存着的文件，clearAttachments 是会话附件的清理（像 /clear 那样，还在路上的不删）
 */
async function boot(opts: {
  rooms: string[];
  histories: Record<string, Raw[]>;
  anchors: Record<string, Array<[string, number, ('user' | 'notice')?]>>;
  fail?: Record<string, number>;
  loginFailure?: boolean | 'history';
  loginFailureText?: string;
  onHistory?: (h: { socket: WsSocket; nth: number; reply: (body: Raw) => void }) => false | number | undefined;
  onAction?: (h: { socket: WsSocket; action: string }) => false | undefined;
  retired?: Set<string>;
  memory?: (inner: MemoryService) => Partial<Record<keyof MemoryService, unknown>>;
  archive?: false;
  account?: string;
}) {
  const server = await startOneBotServer(cleanups);
  const requests: Array<{ action: string; params: Raw }> = [];
  let selfInfos = 0;
  server.on('connection', ws => {
    ws.on('message', buf => {
      const req = JSON.parse(buf.toString()) as { action: string; params: Raw; echo?: string };
      const reply = (body: Raw) => req.echo && ws.send(JSON.stringify({ ...body, echo: req.echo }));
      const retcode = opts.fail?.[req.action];
      const history = req.action === 'get_group_msg_history' || req.action === 'get_friend_msg_history';
      if (history) requests.push({ action: req.action, params: req.params });
      if (req.action === 'get_login_info') selfInfos++;
      if (opts.loginFailure && (history || (req.action === 'get_login_info' && opts.loginFailure === true)))
        return reply({ status: 'failed', retcode: 100, message: opts.loginFailureText ?? 'QQ未登录', data: null });
      if (retcode !== undefined) return reply({ status: 'failed', retcode, data: null });
      if (!history && opts.onAction?.({ socket: ws, action: req.action }) === false) return;
      if (!history)
        return reply({ status: 'ok', retcode: 0, data: { user_id: Number(opts.account ?? SELF), nickname: '她' } });
      const hooked = opts.onHistory?.({ socket: ws, nth: requests.length, reply });
      if (hooked === false) return;
      if (hooked !== undefined) return reply({ status: 'failed', retcode: hooked, data: null });
      const key =
        req.action === 'get_group_msg_history' ? `group:${req.params.group_id}` : `friend:${req.params.user_id}`;
      const list = opts.histories[key] ?? [];
      const count = Number(req.params.count);
      const start = req.params.message_id
        ? list.findIndex(m => m.message_id === req.params.message_id)
        : list.length - 1;
      // 历史里的收件账号是实现端此刻登录着的账号
      const messages = (start < 0 ? [] : list.slice(Math.max(0, start - count + 1), start + 1)).map(m => ({
        ...m,
        self_id: Number(opts.account ?? SELF),
      }));
      reply({ status: 'ok', retcode: 0, data: { messages } });
    });
  });

  const lines: string[] = [];
  const record = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  const logger: Logger = { debug: record, info: record, warn: record, error() {}, child: () => logger };
  const app = new App({ logger });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  await registerNetwork(app);
  provideGateway(app);
  const host = app.bind({ provide, events, hooks, memory, messageArchive, services, platform });
  const files: MemoryFiles = new Map();
  const store = memoryStorage(files);
  const retired = (id: string) => opts.retired?.has(id) ?? false;
  host.provide.use(storage, store);
  // 会话附件服务用会话管理里的那一份实现：会话表不在（不写说明），删过的会话换了代；不按保留期清；还在路上的附件只记在这一份里
  const attachments = createSessionAttachments({
    storage: fixedRef(store),
    sessions: { getSession: () => undefined, generationOf: (id: string) => (retired(id) ? 1 : 0) } as never,
    i18n: ref(),
    logger: silentLogger(),
    retention: { days: 0, maxBytes: 0 },
    host: {},
  });
  host.provide.use(sessionAttachments, attachments.service);
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, {
    ...roomsDouble(),
    listSessions: () => [...ELSEWHERE, ...opts.rooms].map(id => sessionInfoOf(id)),
    isRetired: retired,
  } as never);
  await app.plugins.register(memoryInMemoryPlugin, {});
  let backfillIncoming: MockInstance<Required<MessageArchiveService>['backfillIncoming']> | undefined;
  if (opts.archive !== false) {
    await app.plugins.register(messageArchivePlugin, {});
    backfillIncoming = vi.spyOn(
      host.services.use.get(messageArchive) as Required<MessageArchiveService>,
      'backfillIncoming',
    );
  }
  for (const [sessionId, anchors] of Object.entries(opts.anchors)) {
    for (const [messageId, i, role = 'user'] of anchors) {
      await host.memory.use.saveMessage(sessionId, {
        role,
        content: `已存的 ${messageId}`,
        timestamp: (T + i) * 1000,
        metadata: { [WellKnownMetadataKeys.MessageId]: messageId },
      });
    }
  }
  if (opts.memory) {
    const inner = host.services.use.get(memory) as MemoryService;
    host.provide.use(memory, wrapMemory(inner, opts.memory(inner)), { priority: 100 });
  }
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', (m: IncomingMessage) => void inbound.push(m));
  const changed: string[] = [];
  host.events.use.on('history:changed', ({ sessionId }) => void changed.push(sessionId));
  await app.plugins.register(onebotPlugin, {
    connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol: 'v11', selfId: SELF }],
  });
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  const history = (sessionId: string): Promise<Message[]> => host.memory.use.getHistory(sessionId, Infinity);
  /** 这个会话补进来的各条：[消息 id, 时间戳, 正文] */
  const backfilled = async (sessionId: string) => backfilledOf(await history(sessionId));
  const drop = () => {
    for (const c of server.clients) c.terminate();
  };
  const sendEvent = (event: Raw) => {
    for (const c of server.clients) c.send(JSON.stringify(event));
  };
  const self = () => getPlatformSelfIdentity(host.platform, 'onebot');
  const stored = (sessionId: string) =>
    [...files.keys()].filter(key => key.startsWith(`${sessionAttachmentsUri(sessionId)}/`));
  return {
    app,
    requests,
    inbound,
    changed,
    lines,
    backfilled,
    drop,
    sendEvent,
    self,
    selfInfos: () => selfInfos,
    backfillIncoming,
    archiveIncoming: (m: IncomingMessage) => host.messageArchive.use.archiveIncoming(m),
    history,
    stored,
    clearAttachments: attachments.clear,
  };
}

describe('onebot 连上之后补存档', () => {
  it('账号未登录只暂停当前连接，收到同账号有效消息后补未处理房间一次', async () => {
    const opts: Parameters<typeof boot>[0] = {
      rooms: [GROUP, OTHER_GROUP],
      histories: {
        'group:20001': [raw(101, 1, '30001', '已存', 20001), raw(102, 2, '30001', '漏了', 20001)],
        'group:20002': [raw(201, 1, '30001', '已存', 20002), raw(202, 2, '30001', '漏了', 20002)],
      },
      anchors: {
        [GROUP]: [['101', 1]],
        [OTHER_GROUP]: [['201', 1]],
      },
      loginFailure: 'history',
    };
    const t = await boot(opts);
    await until(() => t.requests.length === 1);
    await new Promise(r => setTimeout(r, 20));
    expect(t.requests).toHaveLength(1);
    t.sendEvent({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: Number(SELF) });
    await new Promise(r => setTimeout(r, 20));
    expect(t.requests).toHaveLength(1);
    opts.loginFailure = false;
    t.sendEvent(raw(999, 5, '30001', '上线', 20001));
    await until(() => [GROUP, OTHER_GROUP].every(id => t.changed.includes(id)));
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['102']);
    expect((await t.backfilled(OTHER_GROUP)).map(([id]) => id)).toEqual(['202']);
    expect(t.requests).toHaveLength(3);
  });

  it('普通返回码 100 只跳过失败房间，其他房间继续补', async () => {
    const t = await boot({
      rooms: [GROUP, OTHER_GROUP],
      histories: { 'group:20002': [raw(201, 1, '30001', '已存', 20002), raw(202, 2, '30001', '漏了', 20002)] },
      anchors: { [GROUP]: [['101', 1]], [OTHER_GROUP]: [['201', 1]] },
      onHistory: ({ nth }) => (nth === 1 ? 100 : undefined),
    });
    await until(() => t.changed.includes(OTHER_GROUP));
    expect(t.requests).toHaveLength(2);
    expect((await t.backfilled(OTHER_GROUP)).map(([id]) => id)).toEqual(['202']);
  });

  it('英文未登录原话暂停，其他错误文本不暂停', async () => {
    const english = await boot({
      rooms: [GROUP, OTHER_GROUP],
      histories: {},
      anchors: { [GROUP]: [['101', 1]], [OTHER_GROUP]: [['201', 1]] },
      loginFailure: 'history',
      loginFailureText: 'QQ is not logged in',
    });
    await until(() => english.requests.length === 1);
    await new Promise(r => setTimeout(r, 20));
    expect(english.requests).toHaveLength(1);
    const unrelated = await boot({
      rooms: [GROUP, OTHER_GROUP],
      histories: {},
      anchors: { [GROUP]: [['101', 1]], [OTHER_GROUP]: [['201', 1]] },
      loginFailure: 'history',
      loginFailureText: '其他账号消息：QQ 未登录',
    });
    await until(() => unrelated.requests.length === 2);
    expect(unrelated.requests).toHaveLength(2);
  });

  it('同账号明确在线心跳按边沿恢复，持续在线不反复补', async () => {
    const opts: Parameters<typeof boot>[0] = {
      rooms: [GROUP, OTHER_GROUP],
      histories: { 'group:20002': [raw(201, 1, '30001', '已存', 20002), raw(202, 2, '30001', '漏了', 20002)] },
      anchors: {
        [GROUP]: [['101', 1]],
        [OTHER_GROUP]: [['201', 1]],
      },
      loginFailure: 'history',
    };
    const t = await boot(opts);
    await until(() => t.requests.length === 1);
    const heartbeat = (selfId: number, online?: boolean, good = online) =>
      t.sendEvent({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: selfId, status: { online, good } });
    heartbeat(Number(SELF));
    heartbeat(Number(SELF), true, false);
    await new Promise(r => setTimeout(r, 20));
    expect(t.requests).toHaveLength(1);
    heartbeat(Number(SELF), true);
    await until(() => t.requests.length === 2);
    heartbeat(Number(SELF), true);
    await new Promise(r => setTimeout(r, 20));
    expect(t.requests).toHaveLength(2);
    opts.loginFailure = false;
    heartbeat(Number(SELF), false);
    heartbeat(Number(SELF), true);
    await until(() => t.changed.includes(OTHER_GROUP));
    expect((await t.backfilled(OTHER_GROUP)).map(([id]) => id)).toEqual(['202']);
  });

  it('补存档没在跑时同账号下线再上线：离线期间的消息按上线的边沿补进来，补一次', async () => {
    const history = [raw(101, 1, '30001', '已存', 20001)];
    const t = await boot({ rooms: [GROUP], histories: { 'group:20001': history }, anchors: { [GROUP]: [['101', 1]] } });
    await until(() => t.requests.length === 1);
    const heartbeat = (online: boolean) =>
      t.sendEvent({
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        self_id: Number(SELF),
        status: { online, good: online },
      });
    heartbeat(true);
    await new Promise(r => setTimeout(r, 20));
    expect(t.requests).toHaveLength(1);
    heartbeat(false);
    history.push(raw(102, 2, '30001', '离线时发的', 20001));
    heartbeat(true);
    await until(() => t.changed.includes(GROUP));
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['102']);
    heartbeat(true);
    await new Promise(r => setTimeout(r, 20));
    expect(t.requests).toHaveLength(2);
  });

  it('补存档在跑时同账号下线再上线：重补等在跑的那遍落定再开始，同一条不补两遍', async () => {
    const history = [raw(101, 1, '30001', '已存', 20001), raw(102, 2, '30001', '漏了', 20001)];
    let late: ((body: Raw) => void) | undefined;
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': history },
      anchors: { [GROUP]: [['101', 1]] },
      // 第一个取历史的请求先不回，留到下线再上线之后
      onHistory: ({ nth, reply }) => {
        if (nth !== 1) return undefined;
        late = reply;
        return false;
      },
    });
    await until(() => late !== undefined);
    const heartbeat = (online: boolean) =>
      t.sendEvent({
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        self_id: Number(SELF),
        status: { online, good: online },
      });
    heartbeat(false);
    heartbeat(true);
    // 别的群的一条消息排在两次心跳后面：它交给网关了，上线的边沿就已处理过，再回那一页
    t.sendEvent(raw(901, 9, '30009', '别处的', 20009));
    await until(() => t.inbound.length === 1);
    late?.({ status: 'ok', retcode: 0, data: { messages: history } });
    await until(() => t.requests.length === 2);
    await new Promise(r => setTimeout(r, 20));
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['102']);
  });

  it('连上时账号未登录取不到自己的昵称，同一条连接上心跳转为在线后补取；账号与昵称都有了不再取', async () => {
    const opts = { rooms: [], histories: {}, anchors: {}, loginFailure: true };
    const t = await boot(opts);
    await until(() => t.lines.some(line => line.includes('获取 self info 失败')));
    expect(t.self()).toEqual({ platform: 'onebot', selfId: SELF, nickname: undefined });
    const heartbeat = (online: boolean) =>
      t.sendEvent({
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        self_id: Number(SELF),
        status: { online, good: online },
      });
    opts.loginFailure = false;
    heartbeat(true);
    await until(() => t.self()?.nickname === '她');
    const asked = t.selfInfos();
    heartbeat(false);
    heartbeat(true);
    await new Promise(r => setTimeout(r, 20));
    expect(t.selfInfos()).toBe(asked);
  });

  it('同一条连接换了账号：旧号在跑的补存档停下，取到的不写；按新号补它的房间', async () => {
    const NEW = '19999';
    const NEW_GROUP = `onebot:${NEW}:group:20009`;
    const opts: Parameters<typeof boot>[0] = {
      rooms: [GROUP, OTHER_GROUP],
      histories: {
        'group:20001': [raw(101, 1, '30001', '已存', 20001), raw(102, 2, '30001', '旧号漏了', 20001)],
        'group:20002': [raw(201, 1, '30001', '已存', 20002), raw(202, 2, '30001', '旧号漏了', 20002)],
        'group:20009': [raw(901, 1, '30001', '已存', 20009), raw(902, 2, '30001', '新号漏了', 20009)],
      },
      anchors: { [GROUP]: [['101', 1]], [OTHER_GROUP]: [['201', 1]], [NEW_GROUP]: [['901', 1]] },
      // 旧号取第一个群的历史时，实现端换成新号登录、先推一条新号的在线心跳，再回这一页
      onHistory: ({ socket, nth }) => {
        if (nth !== 1) return undefined;
        opts.account = NEW;
        const beat = { post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: Number(NEW) };
        socket.send(JSON.stringify({ ...beat, status: { online: true, good: true } }));
        return undefined;
      },
    };
    const t = await boot(opts);
    await until(() => t.changed.includes(NEW_GROUP));
    expect((await t.backfilled(NEW_GROUP)).map(([id]) => id)).toEqual(['902']);
    expect(await t.backfilled(GROUP)).toEqual([]);
    expect(t.requests.map(r => r.params.group_id)).toEqual([20001, 20009]);
    expect(t.self()?.selfId).toBe(NEW);
  });

  it('同一条连接上换了号又马上换回来：换走之前发出、换回来之后才到的那页不写，按换回来的号重补', async () => {
    const NEW = '19999';
    let late: ((body: Raw) => void) | undefined;
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': [raw(101, 1, '30001', '已存', 20001), raw(102, 2, '30001', '漏了', 20001)] },
      anchors: { [GROUP]: [['101', 1]] },
      // 第一个取历史的请求先不回，留到换号之后
      onHistory: ({ nth, reply }) => {
        if (nth !== 1) return undefined;
        late = reply;
        return false;
      },
    });
    await until(() => late !== undefined);
    const online = (selfId: string) =>
      t.sendEvent({
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        self_id: Number(selfId),
        status: { online: true, good: true },
      });
    // 换成新号又换回来，紧接着才回那一页：它是换走期间回的，里面那条 103 不是这个号看到的
    online(NEW);
    online(SELF);
    late?.({
      status: 'ok',
      retcode: 0,
      data: { messages: [raw(101, 1, '30001', '已存', 20001), raw(103, 3, '30001', '换走期间回的', 20001)] },
    });
    await until(() => t.requests.length === 2 && t.changed.includes(GROUP));
    await new Promise(r => setTimeout(r, 20));
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['102']);
  });

  it('旧号未登录、补存档暂停着时换了号：按新号补', async () => {
    const NEW = '19999';
    const NEW_GROUP = `onebot:${NEW}:group:20009`;
    const opts: Parameters<typeof boot>[0] = {
      rooms: [GROUP],
      histories: { 'group:20009': [raw(901, 1, '30001', '已存', 20009), raw(902, 2, '30001', '新号漏了', 20009)] },
      anchors: { [GROUP]: [['101', 1]], [NEW_GROUP]: [['901', 1]] },
      loginFailure: 'history',
    };
    const t = await boot(opts);
    await until(() => t.lines.some(line => line.includes('暂停这条连接补存档')));
    opts.loginFailure = false;
    opts.account = NEW;
    t.sendEvent({
      post_type: 'meta_event',
      meta_event_type: 'heartbeat',
      self_id: Number(NEW),
      status: { online: true },
    });
    await until(() => t.changed.includes(NEW_GROUP));
    expect((await t.backfilled(NEW_GROUP)).map(([id]) => id)).toEqual(['902']);
  });

  it('配置里写的账号与实现端登录的不同：按登录的那个补，只补一遍', async () => {
    const NEW = '19999';
    const NEW_GROUP = `onebot:${NEW}:group:20009`;
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20009': [raw(901, 1, '30001', '已存', 20009), raw(902, 2, '30001', '漏了', 20009)] },
      anchors: { [GROUP]: [['101', 1]], [NEW_GROUP]: [['901', 1]] },
      account: NEW,
    });
    await until(() => t.changed.includes(NEW_GROUP));
    await new Promise(r => setTimeout(r, 50));
    expect(t.requests.map(r => r.params.group_id)).toEqual([20009]);
    expect((await t.backfilled(NEW_GROUP)).map(([id]) => id)).toEqual(['902']);
  });

  it('从最新往旧取到存档里已有的那条为止，漏掉的按发送时间补进存档、标明补进来的；她自己发的不补；不交给网关', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: {
        'group:20001': [
          raw(101, 1, '30001', '更早', 20001),
          raw(102, 2, '30001', '已存', 20001),
          raw(103, 3, '30002', '漏一', 20001),
          raw(104, 4, SELF, '她说的', 20001),
          raw(105, 5, '30003', '漏二', 20001),
        ],
      },
      anchors: { [GROUP]: [['102', 2]] },
    });
    await until(() => t.changed.includes(GROUP));
    expect(await t.backfilled(GROUP)).toEqual([
      ['103', (T + 3) * 1000, expect.stringContaining('漏一')],
      ['105', (T + 5) * 1000, expect.stringContaining('漏二')],
    ]);
    expect((await t.backfilled(GROUP))[0][2]).toContain('昵称30002');
    expect(t.requests).toEqual([{ action: 'get_group_msg_history', params: { group_id: 20001, count: 20 } }]);
    expect(t.inbound).toEqual([]);
  });

  it('一页里没有已存的那条时从这一页最旧的一条往前接着取；每个房间最多补 100 条，补最新的；补满了还有更早的，在补进的最早一条之前记一条通知', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': missed(130) },
      anchors: { [GROUP]: [['1000', 0]] },
    });
    await until(() => t.changed.includes(GROUP));
    const history = await t.history(GROUP);
    const ids = backfilledOf(history).map(([id]) => Number(id));
    expect(ids).toHaveLength(100);
    expect(ids[0]).toBe(1031);
    expect(ids.at(-1)).toBe(1130);
    expect(t.requests.slice(0, 2).map(r => r.params)).toEqual([
      { group_id: 20001, count: 20 },
      { group_id: 20001, count: 20, message_id: 1111 },
    ]);
    const at = history.findIndex(m => m.role === 'notice');
    expect(history[at + 1].metadata?.[WellKnownMetadataKeys.MessageId]).toBe('1031');
    expect(history[at].timestamp).toBe((T + 31) * 1000);
    expect(history[at]).toMatchObject({
      kind: 'backfill',
      content: '[notice/backfill/truncated] 这里漏收的消息超过 100 条，更早的没有补上',
      metadata: {
        subType: 'truncated',
        [WellKnownMetadataKeys.Platform]: 'onebot',
        [WellKnownMetadataKeys.Text]: { key: 'backfillTruncated', params: { limit: 100 } },
      },
    });
    expect(history.filter(m => m.role === 'notice')).toHaveLength(1);
  });

  it('正好补满 100 条、再往前就是已有的：不记通知', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': missed(100) },
      anchors: { [GROUP]: [['1000', 0]] },
    });
    await until(() => t.changed.includes(GROUP));
    const history = await t.history(GROUP);
    expect(backfilledOf(history)).toHaveLength(100);
    expect(history.filter(m => m.role === 'notice')).toEqual([]);
  });

  it('补回的附件照收到的消息落盘：正文与附件与这条连接上收到的同样消息段一样；来源过期取不到的留占位、附件留原地址', async () => {
    const segments = [
      { type: 'text', data: { text: '看' } },
      IMAGE,
      { type: 'image', data: { file: 'b.png', url: EXPIRED } },
    ];
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(103, 3, '30002', segments, 20001)] },
      anchors: { [GROUP]: [['102', 2]] },
    });
    await until(() => t.changed.includes(GROUP));
    t.sendEvent(raw(106, 6, '30002', segments, 20001));
    await until(() => t.inbound.length === 1);
    // 看交给存档的那一条：写进历史的正文另拼了发送者前缀与附件描述
    const [[, [{ message }]]] = t.backfillIncoming?.mock.calls ?? [];
    expect(message.content).toMatch(/^看\[图片 \| ref:attachments:\/[^\]]+\/a\.[0-9a-f]{16}\.png\]\[图片\]$/);
    expect(message.attachments).toEqual([
      expect.objectContaining({ kind: 'image', data: expect.stringMatching(/^attachments:\//), name: 'a.png' }),
      expect.objectContaining({ kind: 'image', data: EXPIRED, name: 'b.png' }),
    ]);
    const [live] = t.inbound;
    expect({ content: message.content, attachments: message.attachments }).toEqual({
      content: live.content,
      attachments: live.attachments,
    });
  });

  it('补进了之后附件不再算在路上：清附件时照常删', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: {
        'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(103, 3, '30002', [IMAGE], 20001)],
      },
      anchors: { [GROUP]: [['102', 2]] },
    });
    await until(() => t.changed.includes(GROUP));
    expect(t.stored(GROUP).some(uri => /\/a\.[0-9a-f]{16}\.png$/.test(uri))).toBe(true);
    await t.clearAttachments(GROUP, ATTACHMENT_KINDS);
    expect(t.stored(GROUP)).toEqual([]);
  });

  it('删过的会话不补，附件不落盘', async () => {
    const t = await boot({
      rooms: [GROUP, PRIVATE],
      retired: new Set([GROUP]),
      histories: {
        'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(103, 3, '30002', [IMAGE], 20001)],
        'friend:30001': [raw(301, 1, '30001', '已存'), raw(302, 2, '30001', '漏了')],
      },
      anchors: { [GROUP]: [['102', 2]], [PRIVATE]: [['301', 1]] },
    });
    await until(() => t.changed.includes(PRIVATE));
    expect(t.stored(GROUP)).toEqual([]);
    expect(await t.backfilled(GROUP)).toEqual([]);
  });

  it('落盘途中会话被删：这个房间不写，已存下的附件删掉', async () => {
    const retired = new Set<string>();
    const t = await boot({
      rooms: [GROUP, PRIVATE],
      retired,
      histories: {
        'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(103, 3, '30002', [IMAGE, VOICE], 20001)],
        'friend:30001': [raw(301, 1, '30001', '已存'), raw(302, 2, '30001', '漏了')],
      },
      anchors: { [GROUP]: [['102', 2]], [PRIVATE]: [['301', 1]] },
      // 落盘语音换来源时这个群的会话被删了
      onAction: ({ action }) => void (action === 'get_record' && retired.add(GROUP)),
    });
    await until(() => t.changed.includes(PRIVATE));
    expect(t.stored(GROUP)).toEqual([]);
    expect(await t.backfilled(GROUP)).toEqual([]);
  });

  it('落盘期间才收到的消息不补', async () => {
    const live = raw(105, 5, '30003', '刚收到', 20001);
    const t = await boot({
      rooms: [GROUP],
      histories: {
        'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(103, 3, '30002', [VOICE], 20001), live],
      },
      anchors: { [GROUP]: [['102', 2]] },
      // 落盘语音换来源时推一条：它也在历史里
      onAction: ({ socket, action }) => void (action === 'get_record' && socket.send(JSON.stringify(live))),
    });
    await until(() => t.changed.includes(GROUP));
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['103']);
  });

  it('落盘期间连接断开：这个房间不写', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: {
        'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(103, 3, '30002', [VOICE], 20001)],
      },
      anchors: { [GROUP]: [['102', 2]] },
      onAction: ({ socket, action }) => {
        if (action !== 'get_record') return undefined;
        socket.terminate();
        return false;
      },
    });
    await until(() => t.lines.some(line => line.includes('OneBot 连接断开')));
    await new Promise(r => setTimeout(r, 50));
    expect(await t.backfilled(GROUP)).toEqual([]);
    expect(t.changed).toEqual([]);
  });

  it('存档里这个房间一条入站都没有的不补、不向实现端取；别的账号、别的平台的房间与频道不归这条连接补', async () => {
    const t = await boot({
      rooms: [GROUP, PRIVATE],
      histories: {
        'group:20001': [raw(201, 1, '30001', '没有锚', 20001)],
        'friend:30001': [raw(301, 1, '30001', '已存'), raw(302, 2, '30001', '漏了')],
      },
      anchors: {
        [PRIVATE]: [['301', 1]],
        [ELSEWHERE[0]]: [['901', 1]],
        [ELSEWHERE[1]]: [['902', 1]],
        [ELSEWHERE[2]]: [['903', 1]],
      },
    });
    await until(() => t.changed.includes(PRIVATE));
    expect(t.requests).toEqual([{ action: 'get_friend_msg_history', params: { user_id: 30001, count: 20 } }]);
    expect(await t.backfilled(PRIVATE)).toEqual([['302', (T + 2) * 1000, expect.stringContaining('漏了')]]);
    expect(t.changed).toEqual([PRIVATE]);
  });

  it('同一秒里的几条按实现端给的先后补', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: {
        'group:20001': [
          raw(102, 2, '30001', '已存', 20001),
          raw(103, 3, '30002', '先说', 20001),
          raw(104, 3, '30003', '后说', 20001),
        ],
      },
      anchors: { [GROUP]: [['102', 2]] },
    });
    await until(() => t.changed.includes(GROUP));
    expect((await t.backfilled(GROUP)).map(([id, at]) => [id, at])).toEqual([
      ['103', (T + 3) * 1000],
      ['104', (T + 3) * 1000 + 1],
    ]);
  });

  it('取到实现端最早的一条也没遇到已存的：补进取到的全部', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': [raw(103, 3, '30002', '漏一', 20001), raw(105, 5, '30003', '漏二', 20001)] },
      anchors: { [GROUP]: [['102', 2]] },
    });
    await until(() => t.changed.includes(GROUP));
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['103', '105']);
  });

  it('这条连接上收到的消息不补，照常交给网关', async () => {
    const live = raw(106, 6, '30004', '刚收到', 20001);
    const t = await boot({
      rooms: [GROUP],
      histories: {
        'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(105, 5, '30003', '漏了', 20001), live],
      },
      anchors: { [GROUP]: [['102', 2]] },
      // 回历史之前先推一条：它也在历史里
      onHistory: ({ socket }) => void socket.send(JSON.stringify(live)),
    });
    await until(() => t.changed.includes(GROUP));
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['105']);
    await until(() => t.inbound.length > 0);
    expect(t.inbound.map(m => m.messageId)).toEqual(['106']);
  });

  it('之前那条连接上收到、还没进存档的消息（指令、还在准备交出的），重连之后不补', async () => {
    const live = raw(105, 5, '30003', '/指令', 20001);
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': [raw(102, 2, '30001', '已存', 20001), live] },
      anchors: { [GROUP]: [['102', 2]] },
      onHistory: ({ socket, nth }) => void (nth === 1 && socket.send(JSON.stringify(live))),
    });
    await until(() => t.requests.length === 1 && t.inbound.length === 1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    t.drop();
    await until(() => t.lines.some(line => line.includes('OneBot 连接断开')));
    vi.advanceTimersByTime(5000);
    vi.useRealTimers();
    await until(() => t.requests.length === 2);
    await new Promise(r => setTimeout(r, 50));
    expect(await t.backfilled(GROUP)).toEqual([]);
    expect(t.changed).toEqual([]);
  });

  it('取历史期间才收到的、已在前一页里的消息不补', async () => {
    const list = missed(30);
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': list },
      anchors: { [GROUP]: [['1000', 0]] },
      // 回第二页之前推第一页里最新的那条
      onHistory: ({ socket, nth }) => void (nth === 2 && socket.send(JSON.stringify(list[30]))),
    });
    await until(() => t.changed.includes(GROUP));
    const ids = (await t.backfilled(GROUP)).map(([id]) => Number(id));
    expect(ids).toHaveLength(29);
    expect(ids).not.toContain(1030);
  });

  it.each([100, 5000])('没补完的群里实时收到、已入档的消息，之后别处又收到 %i 条：下一遍补存档不再补它', async n => {
    const group = [raw(1000, 0, '30001', '已存', 20001)];
    const other = [raw(2000, 0, '30001', '已存', 20002), raw(2001, 1, '30001', '漏了', 20002)];
    const t = await boot({
      rooms: [GROUP, OTHER_GROUP],
      histories: { 'group:20001': group, 'group:20002': other },
      anchors: { [GROUP]: [['1000', 0]], [OTHER_GROUP]: [['2000', 0]] },
      // 第一遍群 20001 取历史临时失败：它没补完
      onHistory: ({ nth }) => (nth === 1 ? 1200 : undefined),
    });
    // 群 20002 每遍补进一条：补到它就是这一遍走完了
    const passes = () => t.changed.filter(id => id === OTHER_GROUP).length;
    await until(() => passes() === 1);
    for (let i = 1; i <= 3; i++) {
      group.push(raw(1000 + i, i, '30002', `实时${i}`, 20001));
      t.sendEvent(group[i]);
    }
    await until(() => t.inbound.length === 3);
    for (const m of t.inbound) await t.archiveIncoming(m);
    // 不在待补列表里的私聊
    for (let i = 0; i < n; i++) t.sendEvent(raw(100_000 + i, 10, '39999', `别处${i}`));
    await until(() => t.inbound.length === 3 + n);
    const heartbeat = (online: boolean) =>
      t.sendEvent({
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        self_id: Number(SELF),
        status: { online, good: online },
      });
    heartbeat(false);
    other.push(raw(2002, 2, '30001', '离线时发的', 20002));
    heartbeat(true);
    await until(() => passes() === 2);
    const ids = (await t.history(GROUP)).map(m => m.metadata?.[WellKnownMetadataKeys.MessageId]);
    expect(ids).toEqual(['1000', '1001', '1002', '1003']);
  }, 30_000);

  it.each([100, 5000])('没补完的群断线期间漏掉的消息：之后同样没补完的群又收到 %i 条，下一遍照样补上', async n => {
    // 1000 是断线前入档的，1001、1002 是断线期间群里说的
    const group = [0, 1, 2].map(i => raw(1000 + i, i, '30001', `历史${i}`, 20001));
    const friend = [raw(301, 0, '30001', '已存'), raw(302, 1, '30001', '漏了')];
    const t = await boot({
      rooms: [GROUP, OTHER_GROUP, PRIVATE],
      histories: {
        'group:20001': group,
        'group:20002': [raw(2000, 0, '30001', '已存', 20002)],
        'friend:30001': friend,
      },
      anchors: { [GROUP]: [['1000', 0]], [OTHER_GROUP]: [['2000', 0]], [PRIVATE]: [['301', 0]] },
      // 第一遍两个群取历史都临时失败：都没补完
      onHistory: ({ nth }) => (nth <= 2 ? 1200 : undefined),
    });
    // 私聊每遍补进一条，排在两个群之后：补到它就是这一遍走完了
    const passes = () => t.changed.filter(id => id === PRIVATE).length;
    await until(() => passes() === 1);
    for (let i = 3; i <= 5; i++) {
      group.push(raw(1000 + i, i, '30002', `实时${i}`, 20001));
      t.sendEvent(group[i]);
    }
    await until(() => t.inbound.length === 3);
    for (const m of t.inbound) await t.archiveIncoming(m);
    for (let i = 0; i < n; i++) t.sendEvent(raw(100_000 + i, 10, '39999', `别处${i}`, 20002));
    await until(() => t.inbound.length === 3 + n);
    const heartbeat = (online: boolean) =>
      t.sendEvent({
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        self_id: Number(SELF),
        status: { online, good: online },
      });
    heartbeat(false);
    friend.push(raw(303, 2, '30001', '离线时发的'));
    heartbeat(true);
    await until(() => passes() === 2);
    const ids = (await t.history(GROUP)).map(m => m.metadata?.[WellKnownMetadataKeys.MessageId]);
    expect(ids).toEqual(['1000', '1001', '1002', '1003', '1004', '1005']);
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['1001', '1002']);
  }, 30_000);

  it('实现端不认取群历史的动作：这条连接不再为别的群取，记一条 info；私聊照取', async () => {
    const t = await boot({
      rooms: [GROUP, OTHER_GROUP, PRIVATE],
      histories: { 'friend:30001': [raw(301, 1, '30001', '已存'), raw(302, 2, '30001', '漏了')] },
      anchors: { [GROUP]: [['102', 2]], [OTHER_GROUP]: [['202', 2]], [PRIVATE]: [['301', 1]] },
      fail: { get_group_msg_history: 1404 },
    });
    await until(() => t.changed.includes(PRIVATE));
    expect(t.requests.map(r => r.action)).toEqual(['get_group_msg_history', 'get_friend_msg_history']);
    expect(t.lines.filter(line => line.includes('get_group_msg_history') && line.includes('不再'))).toHaveLength(1);
  });

  it('实现端回别的失败、取到一半连接断开的房间不补，已取到的不写', async () => {
    const list = missed(30);
    const failing = await boot({
      rooms: [GROUP, PRIVATE],
      histories: {
        'group:20001': list,
        'friend:30001': [raw(301, 1, '30001', '已存'), raw(302, 2, '30001', '漏了')],
      },
      anchors: { [GROUP]: [['1000', 0]], [PRIVATE]: [['301', 1]] },
      // 群的第二页回失败
      onHistory: ({ nth }) => (nth === 2 ? 100 : undefined),
    });
    await until(() => failing.changed.includes(PRIVATE));
    expect(failing.changed).toEqual([PRIVATE]);

    const dropping = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': list },
      anchors: { [GROUP]: [['1000', 0]] },
      onHistory: ({ socket, nth }) => {
        if (nth !== 2) return undefined;
        socket.terminate();
        return false;
      },
    });
    await until(() => dropping.lines.some(line => line.includes('OneBot 连接断开')));
    await new Promise(r => setTimeout(r, 50));
    expect(await dropping.backfilled(GROUP)).toEqual([]);
    expect(dropping.changed).toEqual([]);
  });

  it('认已存的只看存档里的入站：别的记录（如撤回通知）里记着的消息 id 不算', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: {
        'group:20001': [
          raw(102, 2, '30001', '已存', 20001),
          raw(103, 3, '30002', '漏一', 20001),
          raw(105, 5, '30003', '漏二', 20001),
        ],
      },
      anchors: {
        [GROUP]: [
          ['102', 2],
          ['103', 4, 'notice'],
        ],
      },
    });
    await until(() => t.changed.includes(GROUP));
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['103', '105']);
  });

  it('停用时等补存档落定：卡在本机记忆读取上的等它读完，之后不再向实现端取、不再读别的房间', async () => {
    const gate = deferred();
    let reads = 0;
    const t = await boot({
      rooms: [GROUP, PRIVATE],
      histories: { 'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(105, 5, '30003', '漏了', 20001)] },
      anchors: { [GROUP]: [['102', 2]], [PRIVATE]: [['301', 1]] },
      memory: inner => ({
        getFullHistory: async (...args: Parameters<MemoryService['getFullHistory']>) => {
          reads += 1;
          await gate.promise;
          return inner.getFullHistory(...args);
        },
      }),
    });
    await until(() => reads === 1);
    let stopped = false;
    const stopping = t.app.stop().then(() => {
      stopped = true;
    });
    await new Promise(r => setTimeout(r, 50));
    expect(stopped).toBe(false);
    gate.resolve();
    await stopping;
    expect(t.requests).toEqual([]);
    expect(reads).toBe(1);
  });

  it('存档不在时不补、不向实现端取', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(105, 5, '30003', '漏了', 20001)] },
      anchors: { [GROUP]: [['102', 2]] },
      archive: false,
    });
    await until(() => t.lines.some(line => line.includes('OneBot 已连接')));
    await new Promise(r => setTimeout(r, 50));
    expect(t.requests).toEqual([]);
  });

  it('读存档期间连接断了又连上：之前那条连接的补存档不往新连接上发，新连接上的等它落定再补', async () => {
    const gate = deferred();
    let reads = 0;
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(105, 5, '30003', '漏了', 20001)] },
      anchors: { [GROUP]: [['102', 2]] },
      memory: inner => ({
        getFullHistory: async (...args: Parameters<MemoryService['getFullHistory']>) => {
          reads += 1;
          await gate.promise;
          return inner.getFullHistory(...args);
        },
      }),
    });
    await until(() => reads === 1);
    // 只假计时器：重连定时器由用例推进，网络 I/O 照常
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    t.drop();
    await until(() => t.lines.some(line => line.includes('OneBot 连接断开')));
    vi.advanceTimersByTime(5000);
    await until(() => t.lines.filter(line => line.includes('OneBot 已连接')).length === 2);
    vi.useRealTimers();
    await new Promise(r => setTimeout(r, 50));
    expect(reads).toBe(1);
    gate.resolve();
    await until(() => t.changed.includes(GROUP));
    await new Promise(r => setTimeout(r, 50));
    // 之前那条连接的读了一次就停；新连接上的读两次：认停止点，排先后
    expect(reads).toBe(3);
    expect(t.requests).toHaveLength(1);
    expect((await t.backfilled(GROUP)).map(([id]) => id)).toEqual(['105']);
  });

  it('停用时不等取历史的回执，补存档随之停下、不写', async () => {
    const t = await boot({
      rooms: [GROUP],
      histories: { 'group:20001': [raw(102, 2, '30001', '已存', 20001), raw(105, 5, '30003', '漏了', 20001)] },
      anchors: { [GROUP]: [['102', 2]] },
      onHistory: () => false,
    });
    await until(() => t.requests.length === 1);
    await t.app.stop();
    expect(t.changed).toEqual([]);
  });
});
