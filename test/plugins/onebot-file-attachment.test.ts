import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { media, sessionAttachments } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { callPlatformAction, platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { ACCESS_UNKNOWN, type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { type MergeContext, notAccepted, readHistory } from '../../packages/plugin-session-server/src/history.js';
import { t as storageTexts } from '../../packages/plugin-storage-local/src/texts.js';
import { isTextRef, TextError, toSource } from '../../packages/schema-i18n/src/index.js';
import {
  type IncomingMessage,
  type Message,
  type MessageAttachment,
  type OutboundDeliveryResult,
  type OutgoingMessage,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { roomsDouble, storedRoom } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// onebot 出站的文件附件与内联前的文件头核对。
//
// file 附件经 upload_group_file / upload_private_file 发出，内容是 base64:// 或分块上传交回的路径。超过内联上限的存储文件
// 先经 upload_file_stream 按区间逐块读、分块交给实现端，消息段与上传用它交回的路径；实现端不认这个动作时（这条连接记住、
// 不再试）能内联的媒体退回 file://<宿主路径>，文件与改走上传的媒体拒发；中途出错的这一个附件发不出。超过内联上限的网址附件
// （不论类型）一律拒发，原网址不交给实现端去下载。私聊的一轮里每秒对那位好友显示一次「正在输入」，给他发出消息、这一轮结束
// 或实现端回失败就停，群聊不显示。
// image、audio、video 按文件头分流：NapCat 能内联的格式走消息段；send_attachment 白名单里其余的媒体
// （BMP、AVIF、HEIC 图片，MKV、AVI 视频）改经文件上传，不静默丢弃；不是媒体的（如配置文本）拒发，
// 免得任意可读文件冒充媒体发出。没发出去的附件，agent 发出的消息在会话记忆里留投递失败记录。
// 带 markup 的正文（她的回复）里存储地址的媒体标记经网关派发时由 image-sender 转成附件：按回复所在那一轮的人过媒体
// 判据（不是回合里的是没有人的一轮），都核文件头。它只摘掉转成了附件的标记，没转成的与别的写法留在正文里：网址的由适配器下载
// 内联，其余由适配器去掉、投递报失败（会话表、取用规则与 owner 判定是替身：私聊的对端与 WebUI 的 console 是 owner，取用规则
// 一律不放行）。一条回复里的媒体（网址的标记与转成的附件合计）最多发 10 个，附件同时最多读 4 个。入站的引用与撤回按存档反查原文时，按归档时记下的标签去掉发送者前缀。
// 发送不重试：没等到回执（超时、回执前断线）的记结果未知；逐条发出时一条没发成就停，投递结果与回报写明前几条已发出。实现端回
// 失败时报错带返回码，「不支持该动作」另标出来；合并转发只按 id 拉，缓存命中时带截断标志与收到它的会话，没展开过的交回收到它的
// 会话与当场获取的办法、不先获取。
// 本地启动一个假的 OneBot 实现端（WebSocket 服务）记录适配器发出的 action。
// ════════════════════════════════════════════════════════════

type WsServer = {
  on(event: 'connection', cb: (socket: WsSocket) => void): void;
  once(event: 'listening', cb: () => void): void;
  address(): AddressInfo;
  clients: Set<WsSocket>;
  close(cb: () => void): void;
};
type WsSocket = { on(event: 'message', cb: (raw: Buffer) => void): void; send(data: string): void; terminate(): void };

const { WebSocketServer } = createRequire(
  new URL('../../packages/plugin-adapter-onebot/package.json', import.meta.url),
)('ws') as { WebSocketServer: new (opts: { host: string; port: number }) => WsServer };

const MIB = 1024 * 1024;
const SELF = '10000';
const GROUP = `onebot:${SELF}:group:20001`;
const PRIVATE = `onebot:${SELF}:private:30001`;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(24)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(24)]);
const HTML = Buffer.from('<!doctype html><title>占位报告</title><p>占位</p>');
const le32 = (n: number) => Buffer.from([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]);
const be32 = (n: number) => Buffer.from([n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
/** ISO 基础媒体文件的 ftyp 盒：主品牌、次版本 0、兼容品牌表，后面补零 */
const ftyp = (major: string, ...compatible: string[]) =>
  Buffer.concat([
    be32(16 + 4 * compatible.length),
    Buffer.from(`ftyp${major}`),
    Buffer.alloc(4),
    Buffer.from(compatible.join('')),
    Buffer.alloc(24),
  ]);
/** EBML 头：版本字段后接 DocType（0x4282 + 一字节长度 + 名字），后面补零 */
const ebml = (docType: string) =>
  Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]),
    Buffer.from([0x42, 0x82, 0x80 | docType.length]),
    Buffer.from(docType),
    Buffer.alloc(24),
  ]);
const BMP = Buffer.concat([Buffer.from('BM'), le32(58), Buffer.alloc(4), le32(54), le32(40), Buffer.alloc(24)]);
const AVIF = ftyp('avif', 'avif', 'mif1', 'miaf', 'MA1B');
const HEIC = ftyp('heic', 'mif1', 'heic');
const MKV = ebml('matroska');
const AVI = Buffer.concat([Buffer.from('RIFF'), le32(4096), Buffer.from('AVI LIST'), Buffer.alloc(24)]);
const MOV = ftyp('qt  ', 'qt  ');
const WEBM = ebml('webm');
const M4A = ftyp('M4A ', 'M4A ', 'mp42', 'isom');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF'), Buffer.alloc(24)]);
const CONFIG = Buffer.from('llm:\n  apiKey: <占位 key>\n');

let httpServer: Server;
let httpBase: string;

beforeAll(async () => {
  httpServer = createServer((req, res) => {
    if (req.url === '/ok.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.byteLength) });
      res.end(PNG);
      return;
    }
    if (req.url === '/method.png') {
      res.writeHead(405).end();
      return;
    }
    if (req.url === '/big.html') {
      const body = Buffer.alloc(10 * MIB + 1, 0x61);
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(body.byteLength) });
      res.end(body);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  httpBase = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>(resolve => httpServer.close(() => resolve()));
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise(r => setTimeout(r, 10));
  }
}

/**
 * 内存 storage：只认 data（出站附件落盘用）与 aalis（占位的配置文件所在）两个根；别的根抛 storage-local 的「未知存储根」
 * （它的字典里同一句，TextError）。reads 记整份读取的在途数与峰值、按区间读的次数与一次读出的最多字节数（整份与按区间都算）；
 * 每次读（整份与按区间）等 delayMs
 */
function memStorage(
  files: Map<string, Buffer>,
  reads: { delayMs: number; inFlight: number; peak: number; ranges: number; largest: number },
) {
  const get = (uri: string) => {
    const name = uri.slice(0, uri.indexOf(':/'));
    if (name !== 'data' && name !== 'aalis' && name !== 'attachments') {
      throw new TextError(storageTexts('unknownRoot', { root: name, roots: 'data, aalis, attachments' }));
    }
    const f = files.get(uri);
    if (!f) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
    return f;
  };
  return {
    async stat(uri: string) {
      return { size: get(uri).byteLength, isDirectory: false };
    },
    async readFile(uri: string) {
      reads.peak = Math.max(reads.peak, ++reads.inFlight);
      try {
        if (reads.delayMs) await new Promise(r => setTimeout(r, reads.delayMs));
        const f = get(uri);
        reads.largest = Math.max(reads.largest, f.byteLength);
        return f;
      } finally {
        reads.inFlight--;
      }
    },
    async readFileRange(uri: string, start: number, end: number) {
      reads.ranges++;
      if (reads.delayMs) await new Promise(r => setTimeout(r, reads.delayMs));
      const range = get(uri).subarray(start, end);
      reads.largest = Math.max(reads.largest, range.byteLength);
      return range;
    },
    async writeFile(uri: string, data: Uint8Array) {
      files.set(uri, Buffer.from(data));
    },
    async resolveLocalPath(uri: string) {
      return `/host/${uri.replace(':/', '/')}`;
    },
  };
}

interface Action {
  action: string;
  params: Record<string, unknown>;
}

type ToolHandler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string>;

/**
 * imageSender 为真时另装 plugin-image-sender，经 sendAttachment 调它的 send_attachment；gateway 为真时另装网关，经 dispatch
 * 派发出站，会话表里有 GROUP 与 PRIVATE、PRIVATE 的对端与 WebUI 的 console 是 owner，owner 在 onebot 登记的账号是 PRIVATE 的
 * 对端；不装网关时会话表是空的；post 从实现端推一个 v11 事件，inbound 是适配器发出的入站。
 * replyToSend 是实现端怎么回发送与上传：failText 只让发消息失败、上传照常成功。failSendAt 让第 N 次 send_* 回失败，failActions
 * 让这些动作回给定的返回码与原话。stream 不给时实现端不认 upload_file_stream（1404）；给了时它记下各流收下的块，收尾时缺块回
 * 1400、收齐回存下的路径 /zz-impl/<流 id>（pathless 时回执里没有路径），loseChunk 那一块回收到、却没存下，unsupportedFrom 那
 * 一块起回 1404（中途换成了不认这个动作的实现端）。hold 里的动作先不回（同 replyToSend 的 hold，经 heldReplies 补回）。config
 * 并进适配器的配置。media 是 media 服务的替身，只给出站会调到的那个方法。callAction 经平台路由调 GROUP 所在实例的动作，drop
 * 断开实现端的连接（适配器 5 秒后重连），connections 是被连上的次数，stop 停用适配器；turn 在会话里开一轮（跑
 * agent:turn:before，这一轮本身做 body，缺省什么也不做），交回钩子链是否走到了底
 */
async function boot(
  opts: {
    protocol?: 'v11' | 'v12';
    files?: Record<string, Buffer>;
    imageSender?: boolean;
    gateway?: boolean;
    replyToSend?: 'ok' | 'fail' | 'failText' | 'hold';
    failSendAt?: number;
    failActions?: Record<string, { retcode: number; message: string }>;
    hold?: string[];
    stream?: { loseChunk?: number; pathless?: boolean; unsupportedFrom?: number };
    config?: Record<string, unknown>;
    media?: { rememberDescriptionAlias(source: string, landedRef: string): void };
    /** 每次读存储文件（整份与按区间）等多久（毫秒） */
    readDelayMs?: number;
  } = {},
) {
  const protocol = opts.protocol ?? 'v11';
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(r => server.once('listening', r));
  cleanups.push(
    () =>
      new Promise<void>(r => {
        for (const c of server.clients) c.terminate();
        server.close(() => r());
      }),
  );
  const actions: Action[] = [];
  const heldReplies: Array<() => void> = [];
  /** 分块上传的各流：第一块带来的总块数与收下的块号 */
  const streams = new Map<string, { total: number; got: Set<unknown> }>();
  let socket: WsSocket | undefined;
  let sends = 0;
  let connections = 0;
  server.on('connection', ws => {
    socket = ws;
    connections++;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as Action & { echo?: string };
      actions.push({ action: req.action, params: req.params });
      if (req.echo) {
        const reply = (
          status: 'ok' | 'failed',
          failure = { retcode: 100, message: 'fake send failure' },
          data: unknown = { user_id: SELF },
        ) =>
          ws.send(
            JSON.stringify({
              status,
              retcode: status === 'ok' ? 0 : failure.retcode,
              message: status === 'ok' ? undefined : failure.message,
              data,
              echo: req.echo,
            }),
          );
        const failure =
          opts.failActions?.[req.action] ??
          (req.action === 'upload_file_stream' &&
          (!opts.stream || Number(req.params.chunk_index) >= (opts.stream.unsupportedFrom ?? Number.POSITIVE_INFINITY))
            ? { retcode: 1404, message: '不支持的API upload_file_stream' }
            : undefined);
        if (/^send_/.test(req.action)) sends++;
        const fails =
          (/^(send_|upload_)/.test(req.action) && opts.replyToSend === 'fail') ||
          (/^send_/.test(req.action) && (opts.replyToSend === 'failText' || sends === opts.failSendAt));
        const p = req.params;
        const id = String(p.stream_id);
        if (failure) reply('failed', failure);
        else if (req.action === 'upload_file_stream' && p.is_complete === true) {
          const stream = streams.get(id);
          if (!stream || stream.got.size < stream.total) reply('failed', { retcode: 1400, message: '缺块' });
          else
            reply('ok', undefined, {
              type: 'response',
              status: 'file_complete',
              ...(opts.stream?.pathless ? {} : { file_path: `/zz-impl/${id}` }),
            });
        } else if (req.action === 'upload_file_stream') {
          const stream = streams.get(id) ?? { total: Number(p.total_chunks), got: new Set() };
          streams.set(id, stream);
          if (p.chunk_index !== opts.stream?.loseChunk) stream.got.add(p.chunk_index);
          reply('ok', undefined, { type: 'stream', status: 'chunk_received', received_chunks: stream.got.size });
        } else if (
          (/^(send_|upload_)/.test(req.action) && opts.replyToSend === 'hold') ||
          opts.hold?.includes(req.action)
        )
          heldReplies.push(() => reply('ok'));
        else reply(fails ? 'failed' : 'ok');
      }
    });
  });

  const warns: string[] = [];
  const logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
    child: () => logger,
  } as unknown as Logger;
  const app = new App({ logLevel: 'error', logger });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, events, platform });
  const files = new Map<string, Buffer>(Object.entries(opts.files ?? {}));
  const reads = { delayMs: opts.readDelayMs ?? 0, inFlight: 0, peak: 0, ranges: 0, largest: 0 };
  const store = memStorage(files, reads) as unknown as StorageService;
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  if (opts.media) host.provide.use(media, opts.media as never);
  // 转码一律失败：语音附件保留原数据，直接走内联前的文件头核对
  host.provide.use(processService, {
    async makeTempDir() {
      throw new Error('测试里不转码');
    },
    // 同 process-local：先量大小，超过上限就抛错；宿主路径按 memStorage.resolveLocalPath 的写法映射回 storage
    async readExternalFile(path: string, maxBytes?: number) {
      const uri = path.replace(/^file:\/\/\/host\//, '').replace('/', ':/');
      const f = files.get(uri);
      if (!f) throw new Error(`ENOENT: ${path}`);
      if (maxBytes !== undefined && f.byteLength > maxBytes) throw new Error('外部文件超过上限');
      return f;
    },
  } as never);
  const delivered: OutgoingMessage[] = [];
  host.events.use.on('outbound:delivered', msg => void delivered.push(msg));
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', msg => void inbound.push(msg));
  // 存档用真的：送达之后的快照由它记进会话历史，记忆是只记写入的替身
  const notes: Array<{ sessionId: string; message: Message }> = [];
  host.provide.use(memory, {
    async saveMessage(sessionId: string, message: Message) {
      notes.push({ sessionId, message });
    },
    getHistory: async (sessionId: string) => notes.filter(n => n.sessionId === sessionId).map(n => n.message),
    getFullHistory: async (sessionId: string) => notes.filter(n => n.sessionId === sessionId).map(n => n.message),
    clearSession: async () => {},
  } as unknown as MemoryService);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  // 适配器必需网关：要经它派发的装真的，其余装替身
  if (opts.gateway) await app.plugins.register(gatewayPlugin);
  else provideGateway(app);
  // 会话管理是适配器的必需依赖：按旧写法 id 找房间的替身，取别的会话一律判不出
  host.provide.use(sessionManager, {
    ...roomsDouble(),
    listSessions: () => (opts.gateway ? [GROUP, PRIVATE] : []).map(id => storedRoom(id) as unknown as SessionInfo),
    canAccess: () => ({ ok: false, reason: ACCESS_UNKNOWN }),
  } as never);
  await registerNetwork(app, { policy: { blockPrivate: false } }); // 只为连本机测试服务
  await app.plugins.register(onebotPlugin, {
    connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol, selfId: SELF }],
    ...opts.config,
  });
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  if (opts.gateway) {
    const isOwner = (p: string, u?: string) => (p === 'onebot' && u === '30001') || (p === 'webui' && u === 'console');
    host.provide.use(authority, {
      isOwner,
      ownerOn: (p: string) => (p === 'onebot' ? { userId: '30001' } : undefined),
    } as never);
  }
  const toolHandlers = new Map<string, ToolHandler>();
  if (opts.imageSender) {
    host.provide.use(tools, {
      register: (tool: { definition: { function: { name: string } }; handler: ToolHandler }) => {
        toolHandlers.set(tool.definition.function.name, tool.handler);
        return () => {};
      },
      registerGroup: () => () => {},
    } as never);
    await app.plugins.register(imageSenderPlugin);
    if (app.plugins.getPlugin(imageSenderPlugin.name)?.state !== 'active') throw new Error('image-sender 未激活');
  }
  const selfInfo = protocol === 'v11' ? 'get_login_info' : 'get_self_info';
  await until(() => actions.some(a => a.action === selfInfo));

  /** 发消息与上传群文件、私聊文件的动作（分块上传不算） */
  const sent = () => actions.filter(a => /^(send_|upload_(group|private)_file$)/.test(a.action));
  // 每条出站消息各自在后台投递，先交出的不一定先发完；flush 靠这些回执等它们结束。
  const deliveries: Array<Promise<unknown>> = [];
  const send = async (msg: OutgoingMessage) => {
    await host.events.use.emit('outbound:message', msg);
    if (msg.delivery) deliveries.push(msg.delivery);
  };
  /** 经网关派发（outbound:dispatch 中间件链先跑），投递结果同 send 一样记下 */
  const dispatch = async (msg: OutgoingMessage) => {
    await app.bind({ gateway }).gateway.use.dispatchOutbound(msg);
    if (msg.delivery) deliveries.push(msg.delivery);
  };
  /** 她在一轮里的回复：这一轮的输入是 input，回复带这一轮的回合 id 经网关派发 */
  const dispatchInTurn = (msg: OutgoingMessage, input: IncomingMessage) => {
    const turnId = `turn-${input.userId ?? 'none'}`;
    msg.turnId = turnId;
    return app
      .bind({ hooks })
      .hooks.use.run('agent:turn:before', { turnId, sessionId: msg.sessionId, inputs: [{ message: input }] }, () =>
        dispatch(msg),
      );
  };
  /** 等此前经 send 交出的消息都有了投递结果，再发一条哨兵文字并等它到达 */
  const flush = async (sessionId = GROUP) => {
    await Promise.allSettled(deliveries.splice(0));
    await send({ sessionId, content: '哨兵' });
    await until(() => JSON.stringify(sent()).includes('哨兵'));
  };
  const failureNotes = () => notes.filter(n => n.message.kind === WellKnownKinds.OutboundDeliveryFailed);
  const imageNotes = () => notes.filter(n => n.message.kind === 'outbound-image');
  const sendAttachment = async (args: Record<string, unknown>, sessionId = GROUP, signal?: AbortSignal) => {
    const handler = toolHandlers.get('send_attachment');
    if (!handler) throw new Error('send_attachment 未注册');
    return JSON.parse(await handler(args, toolContext({ sessionId, platform: 'onebot', signal }))) as Record<
      string,
      unknown
    >;
  };
  /** 从实现端推一个 v11 事件 */
  const post = (event: Record<string, unknown>) =>
    socket?.send(JSON.stringify({ self_id: Number(SELF), time: 0, ...event }));
  const callAction = (action: string, params: Record<string, unknown>) =>
    callPlatformAction(host.platform, GROUP, action, params);
  const drop = () => {
    for (const c of server.clients) c.terminate();
  };
  const turn = (sessionId: string, body = async () => {}) =>
    app.bind({ hooks }).hooks.use.run(
      'agent:turn:before',
      {
        turnId: `turn-${sessionId}`,
        sessionId,
        inputs: [{ message: { content: '<占位>', sessionId, platform: 'onebot' } }],
      },
      body,
    );
  return {
    actions,
    files,
    reads,
    sent,
    send,
    post,
    callAction,
    drop,
    connections: () => connections,
    stop: () => app.plugins.disable(onebotPlugin.name),
    turn,
    inbound,
    archive: () => app.bind({ messageArchive }).messageArchive.use,
    dispatch,
    dispatchInTurn,
    flush,
    warns,
    notes,
    delivered,
    failureNotes,
    imageNotes,
    heldReplies,
    sendAttachment,
  };
}

const decode = (file: unknown) => Buffer.from(String(file).slice('base64://'.length), 'base64');
/** 投递结果没成时的原因的原文（给模型的读者取的就是它）；成了或没有结果为 undefined */
const reasonOf = (result: OutboundDeliveryResult | undefined) =>
  result?.ok === false ? toSource(result.error) : undefined;

describe('onebot 出站：文件附件', () => {
  it('群会话：文字与消息段先发，文件随后经 upload_group_file 以 base64:// 上传，不进消息段', async () => {
    const t = await boot({ files: { 'data:/out/a.html': HTML, 'data:/out/a.png': PNG } });
    await t.send({
      sessionId: GROUP,
      content: '文件在这',
      attachments: [
        { kind: 'image', data: 'data:/out/a.png' },
        { kind: 'file', data: 'data:/out/a.html', name: '占位报告.html' },
      ],
    });
    await until(() => t.sent().some(a => a.action === 'upload_group_file'));

    const sent = t.sent();
    const upload = sent.find(a => a.action === 'upload_group_file');
    expect(upload?.params.group_id).toBe(20001);
    expect(String(upload?.params.file).startsWith('base64://')).toBe(true);
    expect(decode(upload?.params.file).equals(HTML)).toBe(true);
    expect(upload?.params.name).toBe('占位报告.html');

    const messages = sent.filter(a => a.action === 'send_group_msg');
    expect(messages.length).toBeGreaterThan(0);
    expect(sent.indexOf(upload as Action), '文件在文字与消息段之后上传').toBeGreaterThan(
      sent.indexOf(messages[messages.length - 1]),
    );
    const segmentTypes = messages.flatMap(m => (m.params.message as Array<{ type: string }>).map(s => s.type));
    expect(segmentTypes).toContain('image');
    expect(segmentTypes, '文件不以消息段发出').not.toContain('file');
    expect(JSON.stringify(messages)).not.toContain(HTML.toString('base64'));
    // 送达快照：文字发出了，带 content
    await until(() => t.delivered.length > 0);
    expect(t.delivered.map(msg => msg.content)).toEqual(['文件在这']);
  });

  it('存储地址的附件（如工具产出的文件，没带 ref）：落盘的副本只用来发，记进历史的是原来的地址；data URL 的图记落盘的副本', async () => {
    const t = await boot({ files: { 'data:/out/a.html': HTML } });
    await t.send({
      sessionId: GROUP,
      content: '',
      source: 'agent',
      attachments: [
        { kind: 'file', data: 'data:/out/a.html', name: '占位报告.html' },
        { kind: 'image', data: `data:image/png;base64,${PNG.toString('base64')}` },
      ],
    });
    await until(() => t.notes.length >= 2);
    // 送达快照里消息段发出的附件在前、上传的文件在后
    expect(t.notes.map(n => [n.message.kind, n.message.metadata?.ref])).toEqual([
      ['outbound-image', expect.stringMatching(/^attachments:\/onebot_10000_group_20001\/image\.[0-9a-f]{16}\.png$/)],
      ['outbound-file', 'data:/out/a.html'],
    ]);
  });

  it('文字没发出、文件上传成功：送达快照的 content 是空串，只带上传了的文件', async () => {
    const t = await boot({ replyToSend: 'failText', files: { 'data:/out/a.html': HTML } });
    await t.send({
      sessionId: GROUP,
      content: '文件在这',
      source: 'command',
      attachments: [{ kind: 'file', data: 'data:/out/a.html', name: '占位报告.html' }],
    });
    await until(() => t.delivered.length > 0);
    expect(t.delivered.map(msg => [msg.content, msg.attachments?.map(att => att.name)])).toEqual([
      ['', ['占位报告.html']],
    ]);
  });

  it('私聊：经 upload_private_file 上传，文件名去掉路径分隔符', async () => {
    const t = await boot({ files: { 'data:/out/a.html': HTML } });
    await t.send({
      sessionId: PRIVATE,
      content: '',
      attachments: [{ kind: 'file', data: 'data:/out/a.html', name: '../占位/目录\\报告.html' }],
    });
    await until(() => t.sent().some(a => a.action === 'upload_private_file'));
    const upload = t.sent().find(a => a.action === 'upload_private_file');
    expect(upload?.params.user_id).toBe(30001);
    expect(decode(upload?.params.file).equals(HTML)).toBe(true);
    expect(upload?.params.name).toBe('..占位目录报告.html');
    expect(t.sent().some(a => a.action === 'upload_group_file')).toBe(false);
  });

  it('实现端不认分块上传时，超过内联上限的文件附件不发、warn，agent 发出的在会话记忆里留投递失败记录', async () => {
    const t = await boot({ files: { 'data:/out/big.html': Buffer.alloc(10 * MIB + 1, 0x61) } });
    await t.send({
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'file', data: 'data:/out/big.html', name: 'big.html' }],
      source: 'agent',
    });
    await until(() => t.failureNotes().length > 0);
    await t.flush();
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
    expect(t.warns.some(w => w.includes('文件附件'))).toBe(true);
    expect(t.failureNotes().map(n => [n.sessionId, n.message.role])).toEqual([[GROUP, 'system']]);
  });

  it('投递失败记录带这条消息的回合或调用 id，原因与投递结果同一句', async () => {
    const t = await boot({ files: { 'data:/out/big.html': Buffer.alloc(10 * MIB + 1, 0x61) } });
    const big = { kind: 'file' as const, data: 'data:/out/big.html', name: 'big.html' };
    const reply: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [big],
      source: 'agent',
      turnId: 't-1',
    };
    const viaTool: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [big],
      source: 'agent',
      callId: 'c-1',
    };
    await t.send(reply);
    await t.send(viaTool);
    await until(() => t.failureNotes().length === 2);
    const [replyResult, toolResult] = [await reply.delivery, await viaTool.delivery];
    expect(t.failureNotes().map(n => n.message.metadata)).toEqual([
      expect.objectContaining({ turnId: 't-1', error: replyResult?.ok === false && replyResult.error }),
      expect.objectContaining({ callId: 'c-1', error: toolResult?.ok === false && toolResult.error }),
    ]);
    expect(t.failureNotes()[0].message.metadata).not.toHaveProperty('callId');
    expect(t.failureNotes()[0].message.kind).toBe(WellKnownKinds.OutboundDeliveryFailed);
  });

  it('文件附件是透传的宿主路径（file:// 或本机绝对路径）：不上传，写明原因', async () => {
    const t = await boot();
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [
        { kind: 'file', data: 'file:///zz/report.pdf', name: 'report.pdf' },
        { kind: 'file', data: '/zz/report.pdf', name: 'report.pdf' },
      ],
    };
    await t.send(msg);
    const reason = '文件上传不收宿主路径（实现端在容器里时读不到）';
    expect(reasonOf(await msg.delivery)).toBe(`${reason}；${reason}`);
    expect(t.sent()).toEqual([]);
  });

  it('别处已经认领了这条消息（带着回执）：不发、不换掉回执', async () => {
    const t = await boot();
    const delivery = Promise.resolve({ ok: true as const });
    const msg: OutgoingMessage = { sessionId: GROUP, content: '<占位文字>', delivery };
    await t.send(msg);
    await t.flush();
    expect(msg.delivery).toBe(delivery);
    expect(JSON.stringify(t.sent())).not.toContain('<占位文字>');
  });

  it('selfId 无匹配连接时不误发到其他机器人', async () => {
    const t = await boot({ files: { 'data:/out/a.html': HTML } });
    // selfId 对不上：当前适配器不认领该会话
    const other = `onebot:99999:group:20001`;
    await t.send({
      sessionId: other,
      content: '',
      attachments: [{ kind: 'file', data: 'data:/out/a.html', name: 'a.html' }],
      source: 'agent',
    });
    await t.flush();
    expect(t.failureNotes()).toEqual([]);
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
  });

  it('回归：图片、语音照旧以 base64:// 消息段发出；不超过上限的视频也改走 base64://', async () => {
    const t = await boot({
      files: { 'data:/m/a.png': PNG, 'data:/m/a.wav': WAV, 'data:/m/a.mp4': MP4 },
    });
    const attachments: MessageAttachment[] = [
      { kind: 'image', data: 'data:/m/a.png' },
      { kind: 'audio', data: 'data:/m/a.wav' },
      { kind: 'video', data: 'data:/m/a.mp4' },
    ];
    await t.send({ sessionId: GROUP, content: '', attachments });
    await t.flush();
    const segments = t
      .sent()
      .filter(a => a.action === 'send_group_msg')
      .flatMap(m => m.params.message as Array<{ type: string; data: { file?: string } }>);
    const byType = (type: string) => segments.find(s => s.type === type)?.data.file;
    expect(decode(byType('image')).equals(PNG)).toBe(true);
    expect(decode(byType('record')).equals(WAV)).toBe(true);
    expect(String(byType('video')).startsWith('base64://')).toBe(true);
    expect(decode(byType('video')).equals(MP4)).toBe(true);
  });

  it('附件的消息段各自单独成一条发出：语音与视频不同条', async () => {
    const t = await boot({ files: { 'data:/m/a.wav': WAV, 'data:/m/a.mp4': MP4 } });
    const attachments: MessageAttachment[] = [
      { kind: 'audio', data: 'data:/m/a.wav' },
      { kind: 'video', data: 'data:/m/a.mp4' },
    ];
    await t.send({ sessionId: GROUP, content: '', attachments });
    await t.flush();
    const messages = t
      .sent()
      .filter(a => a.action === 'send_group_msg')
      .map(m => (m.params.message as Array<{ type: string }>).map(s => s.type));
    expect(messages).toEqual([['record'], ['video'], ['text']]);
  });

  it('v12 连接：文件附件不支持，warn 并按投递失败处理', async () => {
    const t = await boot({ protocol: 'v12', files: { 'data:/out/a.html': HTML } });
    await t.send({
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'file', data: 'data:/out/a.html', name: 'a.html' }],
      source: 'agent',
    });
    await until(() => t.failureNotes().length > 0);
    await t.flush();
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
    expect(t.warns.some(w => w.includes('v12'))).toBe(true);
  });

  it('上传超时：报结果未知、不要重发，不说未能送达', async () => {
    const t = await boot({ replyToSend: 'hold', files: { 'data:/out/a.html': HTML } });
    // 只伪造计时器、且随真实时间推进：until() 的轮询照常，再一次性跳过 action 的 30 秒上限
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const msg: OutgoingMessage = {
        sessionId: GROUP,
        content: '',
        attachments: [{ kind: 'file', data: 'data:/out/a.html', name: 'a.html' }],
        source: 'agent',
      };
      await t.send(msg);
      await until(() => t.sent().some(a => a.action === 'upload_group_file'));
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await msg.delivery;
      expect(result, '只有上传超时：结构化地标为结果未知').toMatchObject({ ok: false, unconfirmed: true });
      expect(reasonOf(result)).toBe('已发出但没等到确认，结果未知，可能已经送达，不要重发：文件 a.html');
      await until(() => t.failureNotes().length > 0);
      const note = String(t.failureNotes()[0].message.content);
      expect(note).toContain('可能已经送达');
      expect(note).not.toContain('未能送达');
      expect(t.sent().filter(a => a.action === 'upload_group_file')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('上传超时夹着确定没发出的附件：照样标结果未知，原因里写着结果未知的那个', async () => {
    const t = await boot({
      replyToSend: 'hold',
      files: { 'data:/out/a.html': HTML, 'data:/out/big.html': Buffer.alloc(10 * MIB + 1, 0x61) },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const msg: OutgoingMessage = {
        sessionId: GROUP,
        content: '',
        attachments: [
          { kind: 'file', data: 'data:/out/a.html', name: 'a.html' },
          { kind: 'file', data: 'data:/out/big.html', name: 'big.html' },
        ],
        source: 'agent',
      };
      await t.send(msg);
      await until(() => t.sent().some(a => a.action === 'upload_group_file'));
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await msg.delivery;
      expect(result).toMatchObject({ ok: false, unconfirmed: true });
      expect(reasonOf(result)).toContain('已发出但没等到确认，结果未知，可能已经送达，不要重发：文件 a.html');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('onebot 出站：发送不重试，停在没发成的那一条', () => {
  const textSends = (t: Awaited<ReturnType<typeof boot>>) => t.sent().filter(a => a.action === 'send_group_msg');
  const THREE_PIECES = '第一句足够长的一段话。第二句也足够长的一段话。第三句同样足够长的一段话。';

  /**
   * 她这条回复在 WebUI 里标的未发出原因：实时按投递结果（会话服务的 notAccepted），刷新后按存档里的投递失败记录（readHistory；
   * 她的回复由 agent 先落库，记录随后由适配器经存档写下）
   */
  async function undeliveredReasons(t: Awaited<ReturnType<typeof boot>>, msg: OutgoingMessage) {
    const result = await msg.delivery;
    if (result?.ok !== false) throw new Error('应当投递失败');
    await until(() => t.failureNotes().length > 0);
    const archived: Message[] = [
      { role: 'assistant', content: msg.content, timestamp: 1, metadata: { turnId: msg.turnId } },
      ...t.failureNotes().map(n => n.message),
    ];
    const room: MergeContext = {
      isOwner: () => false,
      room: true,
      signFile: () => undefined,
      display: () => undefined,
      lookup: () => false,
    };
    const { items } = await readHistory(
      { getFullHistory: async () => archived } as unknown as MemoryService,
      GROUP,
      { limit: 100, skip: () => false },
      room,
      { warn() {} },
    );
    return {
      live: toSource(notAccepted(result.error, result)),
      history: items.flatMap(i =>
        i.kind === 'agent-message' && i.undelivered ? [toSource(i.undelivered.reason)] : [],
      ),
    };
  }

  it('发消息超时：只发一次，报结果未知、不劝重发', async () => {
    const t = await boot({ replyToSend: 'hold' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const msg: OutgoingMessage = { sessionId: GROUP, content: '<占位文字>', source: 'agent' };
      await t.send(msg);
      await until(() => textSends(t).length > 0);
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(textSends(t), '超时不重发').toHaveLength(1);
      expect(await msg.delivery).toMatchObject({ ok: false, unconfirmed: true });
      await until(() => t.failureNotes().length > 0);
      const note = String(t.failureNotes()[0].message.content);
      expect(note).toContain('可能已经送达');
      expect(note).not.toContain('未能送达');
    } finally {
      vi.useRealTimers();
    }
  });

  it('发消息回失败：只发一次，按确定失败报，不带结果未知', async () => {
    const t = await boot({ replyToSend: 'fail' });
    const msg: OutgoingMessage = { sessionId: GROUP, content: '<占位文字>', source: 'agent' };
    await t.send(msg);
    const result = await msg.delivery;
    expect(textSends(t)).toHaveLength(1);
    expect(result).toMatchObject({ ok: false });
    expect(result && 'unconfirmed' in result).toBe(false);
  });

  it('回执前连接断开：报结果未知，不重发', async () => {
    const t = await boot({ replyToSend: 'hold' });
    const msg: OutgoingMessage = { sessionId: GROUP, content: '<占位文字>', source: 'agent' };
    await t.send(msg);
    await until(() => textSends(t).length > 0);
    t.drop();
    expect(await msg.delivery).toMatchObject({ ok: false, unconfirmed: true });
    expect(textSends(t)).toHaveLength(1);
  });

  it('正文分三条、第二条回失败：停在第二条，投递结果与回报写明前 1 条已发出，只补没发出的部分', async () => {
    const t = await boot({
      failSendAt: 2,
      config: { splitMessage: { enabled: true, delayPerChar: 0, maxDelay: 0, patterns: ['。'] } },
    });
    const msg: OutgoingMessage = { sessionId: GROUP, content: THREE_PIECES, source: 'agent', markup: true };
    await t.send(msg);
    const result = await msg.delivery;
    expect(textSends(t), '第三条不再发').toHaveLength(2);
    expect(result).toMatchObject({ ok: false, sentPieces: 1 });
    expect(reasonOf(result)).toContain('fake send failure');
    await until(() => t.failureNotes().length > 0);
    const [note] = t.failureNotes();
    expect(note.message.content).toContain('前 1 条已经发出，从第 2 条起没有送达');
    expect(note.message.content).not.toContain('未能送达对方');
    expect(note.message.content).not.toContain('稍后重发');
    expect(note.message.metadata).toMatchObject({
      [WellKnownMetadataKeys.SentPieces]: 1,
      error: result?.ok === false && result.error,
    });
  });

  it('正文分两条、第一条没等到回执：第二条不发，投递结果标结果未知，时间线与刷新后的历史都写「可能已经发出」', async () => {
    const t = await boot({
      replyToSend: 'hold',
      config: { splitMessage: { enabled: true, delayPerChar: 0, maxDelay: 0, patterns: ['。'] } },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const msg: OutgoingMessage = {
        sessionId: GROUP,
        content: '第一句足够长的一段话。第二句也足够长的一段话。',
        source: 'agent',
        markup: true,
        turnId: 'turn-1',
      };
      await t.send(msg);
      await until(() => textSends(t).length === 1);
      await vi.advanceTimersByTimeAsync(30_000);
      const { live, history } = await undeliveredReasons(t, msg);
      expect(live).toMatch(/^可能已经发出，没等到平台确认：/);
      expect(history).toEqual([live]);
      expect(textSends(t), '第二条不再发').toHaveLength(1);
      expect(await msg.delivery).toMatchObject({ ok: false, unconfirmed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('正文分三条、第二条没等到回执：第 2 条记结果未知，从第 3 条起没发出；时间线与刷新后的历史按已发出的条数写「只发出了前 1 条」', async () => {
    const t = await boot({
      replyToSend: 'hold',
      config: { splitMessage: { enabled: true, delayPerChar: 0, maxDelay: 0, patterns: ['。'] } },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const msg: OutgoingMessage = {
        sessionId: GROUP,
        content: THREE_PIECES,
        source: 'agent',
        markup: true,
        turnId: 'turn-1',
      };
      await t.send(msg);
      await until(() => textSends(t).length === 1);
      for (const ack of t.heldReplies.splice(0)) ack();
      await until(() => textSends(t).length === 2);
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await msg.delivery;
      expect(textSends(t), '第三条不再发').toHaveLength(2);
      expect(result).toMatchObject({ ok: false, sentPieces: 1, unconfirmed: true });
      expect(reasonOf(result)).toBe(
        '从第 3 条起没发出；已发出但没等到确认，结果未知，可能已经送达，不要重发：消息（第 2 条）',
      );
      expect(result?.ok === false && renderIn(result.error, 'en')).toBe(
        'Not sent from message 3 onward; Sent but not confirmed (the result is unknown and it may already have been delivered, so do not resend): message 2',
      );
      const { live, history } = await undeliveredReasons(t, msg);
      expect(live).toMatch(/^只发出了前 1 条：/);
      expect(history).toEqual([live]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('停在最后一条、这一条没等到回执，另有文件没传上去：回报照样写明前 1 条已发出、不要整条重发，另说有文件没送达', async () => {
    const t = await boot({
      replyToSend: 'hold',
      failActions: { upload_group_file: { retcode: 100, message: '<占位原话>' } },
      files: { 'data:/out/a.html': HTML },
      config: { splitMessage: { enabled: true, delayPerChar: 0, maxDelay: 0, patterns: ['。'] } },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const msg: OutgoingMessage = {
        sessionId: GROUP,
        content: '第一句足够长的一段话。第二句也足够长的一段话。',
        source: 'agent',
        markup: true,
        attachments: [{ kind: 'file', data: 'data:/out/a.html', name: 'a.html' }],
      };
      await t.send(msg);
      await until(() => textSends(t).length === 1);
      for (const ack of t.heldReplies.splice(0)) ack();
      await until(() => textSends(t).length === 2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await msg.delivery).toMatchObject({ ok: false, sentPieces: 1 });
      await until(() => t.failureNotes().length > 0);
      const note = String(t.failureNotes()[0].message.content);
      expect(note).toContain('前 1 条已经发出');
      expect(note).toContain('不要整条重发');
      expect(note).toContain('另有图片、媒体或文件未能送达对方');
      expect(note).toContain('结果未知，可能已经送达；不要重发，以免出现两份：消息（第 2 条）');
      expect(note).not.toContain('稍后重发');
    } finally {
      vi.useRealTimers();
    }
  });

  it('WebUI 时间线与刷新后的历史里只写一次「前 1 条」：投递结果的原因只交原话，已发出的条数随 sentPieces', async () => {
    const t = await boot({
      failSendAt: 2,
      config: { splitMessage: { enabled: true, delayPerChar: 0, maxDelay: 0, patterns: ['。'] } },
    });
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: THREE_PIECES,
      source: 'agent',
      markup: true,
      turnId: 'turn-1',
    };
    await t.send(msg);
    const { live, history } = await undeliveredReasons(t, msg);
    expect(history).toEqual([live]);
    expect(live.match(/前 1 条/g), live).toHaveLength(1);
    expect(live).toContain('fake send failure');
  });

  it('停在中途、另有文件没传上去：回报写明前 1 条已发出，另说有文件没送达', async () => {
    const t = await boot({
      failSendAt: 2,
      failActions: { upload_group_file: { retcode: 100, message: '<占位原话>' } },
      files: { 'data:/out/a.html': HTML },
      config: { splitMessage: { enabled: true, delayPerChar: 0, maxDelay: 0, patterns: ['。'] } },
    });
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: THREE_PIECES,
      source: 'agent',
      markup: true,
      attachments: [{ kind: 'file', data: 'data:/out/a.html', name: 'a.html' }],
    };
    await t.send(msg);
    expect(await msg.delivery).toMatchObject({ ok: false, sentPieces: 1 });
    await until(() => t.failureNotes().length > 0);
    const note = String(t.failureNotes()[0].message.content);
    expect(note).toContain('前 1 条已经发出，从第 2 条起没有送达');
    expect(note).toContain('另有图片、媒体或文件未能送达对方');
  });

  it('两个内联附件、第二个回失败：送达快照只带第一个，投递结果带已发出条数', async () => {
    const t = await boot({ failSendAt: 2, files: { 'data:/m/a.png': PNG, 'data:/m/b.jpg': JPEG } });
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      source: 'agent',
      attachments: [
        { kind: 'image', data: 'data:/m/a.png' },
        { kind: 'image', data: 'data:/m/b.jpg' },
      ],
    };
    await t.send(msg);
    expect(await msg.delivery).toMatchObject({ ok: false, sentPieces: 1 });
    await until(() => t.delivered.length > 0);
    expect(t.delivered.flatMap(m => m.attachments ?? []).map(a => a.ref)).toEqual(['data:/m/a.png']);
  });
});

describe('onebot 动作：失败带返回码，合并转发只按 id 拉', () => {
  it('实现端回不支持该动作（v11 为 1404）时拒绝带 unsupported；别的返回码不带', async () => {
    const t = await boot({
      failActions: {
        zz_unknown: { retcode: 1404, message: '不支持的API zz_unknown' },
        set_group_ban: { retcode: 200, message: '<占位原话>' },
      },
    });
    const unsupported = await t.callAction('zz_unknown', {}).catch((err: unknown) => err);
    expect(unsupported).toMatchObject({ unsupported: true, retcode: 1404 });
    expect(String((unsupported as Error).message)).toContain('retcode=1404');
    const refused = await t.callAction('set_group_ban', {}).catch((err: unknown) => err);
    expect(refused).toMatchObject({ unsupported: false, retcode: 200 });
    expect(String((refused as Error).message)).toContain('<占位原话>');
  });

  it('收到时没获取到的转发：get_forward_msg 交回收到它的会话与当场获取的办法、不先获取；当场获取只按 id 获取，获取失败时抛出实现端原话；从没收到过的会话为空', async () => {
    const t = await boot({ failActions: { get_forward_msg: { retcode: 100, message: '<占位原话>' } } });
    t.post({
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: 803,
      group_id: 20001,
      user_id: 30002,
      sender: { user_id: 30002, nickname: '甲' },
      message: [{ type: 'forward', data: { id: 'zz-forward' } }],
    });
    await until(() => t.inbound.length > 0);
    const pulls = () => t.actions.filter(a => a.action === 'get_forward_msg').map(a => a.params);
    expect(pulls()).toEqual([{ id: 'zz-forward' }]);
    const receipt = (await t.callAction('get_forward_msg', { id: 'zz-forward' })) as {
      sessionIds: string[];
      fetch: () => Promise<unknown>;
    };
    expect(receipt).toMatchObject({ __aalisForwardReceipt: true, sessionIds: [GROUP] });
    expect(pulls()).toHaveLength(1);
    await expect(receipt.fetch()).rejects.toThrow('<占位原话>');
    expect(pulls()).toEqual([{ id: 'zz-forward' }, { id: 'zz-forward' }]);
    expect(await t.callAction('get_forward_msg', { id: 'zz-unknown' })).toMatchObject({ sessionIds: [] });
    expect(pulls()).toHaveLength(2);
  });

  it('入站展开过的转发：get_forward_msg 命中缓存时带截断标志与收到它的会话', async () => {
    const t = await boot({ config: { forward: { maxNodesPerLevel: 2, summarize: false } } });
    const node = (text: string) => ({ type: 'node', data: { nickname: '甲', user_id: 30002, content: text } });
    t.post({
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: 802,
      group_id: 20001,
      user_id: 30002,
      sender: { user_id: 30002, nickname: '甲' },
      message: [{ type: 'forward', data: { id: 'zz-forward', content: [node('一'), node('二'), node('三')] } }],
    });
    await until(() => t.inbound.length > 0);
    expect(await t.callAction('get_forward_msg', { id: 'zz-forward' })).toMatchObject({
      truncatedNodes: true,
      truncatedDepth: false,
      sessionIds: [GROUP],
    });
  });
});

describe('onebot 出站：媒体按文件头分流', () => {
  it('认得出但不能内联的媒体（BMP、AVIF、HEIC、MKV、AVI）改经群文件上传，不进消息段，不留投递失败记录', async () => {
    const files = {
      'data:/m/a.bmp': BMP,
      'data:/m/a.avif': AVIF,
      'data:/m/a.heic': HEIC,
      'data:/m/a.mkv': MKV,
      'data:/m/a.avi': AVI,
    };
    const t = await boot({ files });
    await t.send({
      sessionId: GROUP,
      content: '',
      attachments: [
        { kind: 'image', data: 'data:/m/a.bmp' },
        { kind: 'image', data: 'data:/m/a.avif' },
        { kind: 'image', data: 'data:/m/a.heic' },
        { kind: 'video', data: 'data:/m/a.mkv' },
        { kind: 'video', data: 'data:/m/a.avi' },
      ],
      source: 'agent',
    });
    await until(() => t.sent().filter(a => a.action === 'upload_group_file').length === 5);
    await t.flush();
    const uploads = t.sent().filter(a => a.action === 'upload_group_file');
    expect(uploads.map(u => u.params.name)).toEqual([
      'image.bmp',
      'image.avif',
      'image.heic',
      'video.mkv',
      'video.avi',
    ]);
    expect(uploads.map(u => decode(u.params.file))).toEqual([BMP, AVIF, HEIC, MKV, AVI]);
    const segmentTypes = t
      .sent()
      .flatMap(m => (m.params.message as Array<{ type: string }> | undefined)?.map(s => s.type) ?? []);
    expect(segmentTypes).not.toContain('image');
    expect(segmentTypes).not.toContain('video');
    expect(t.failureNotes()).toEqual([]);
  });

  it('私聊：改走上传的媒体经 upload_private_file 发出，附件自带名字时用它', async () => {
    const t = await boot({ files: { 'data:/m/a.heic': HEIC } });
    await t.send({
      sessionId: PRIVATE,
      content: '',
      attachments: [{ kind: 'image', data: 'data:/m/a.heic', name: '占位/照片.heic' }],
    });
    await until(() => t.sent().some(a => a.action === 'upload_private_file'));
    const upload = t.sent().find(a => a.action === 'upload_private_file');
    expect(upload?.params.name).toBe('占位照片.heic');
    expect(decode(upload?.params.file).equals(HEIC)).toBe(true);
  });

  it('回归：能内联的格式（JPEG、MOV、WebM、M4A）照旧以 base64:// 消息段发出，不上传', async () => {
    const t = await boot({
      files: { 'data:/m/a.jpg': JPEG, 'data:/m/a.mov': MOV, 'data:/m/a.webm': WEBM, 'data:/m/a.m4a': M4A },
    });
    await t.send({
      sessionId: GROUP,
      content: '',
      attachments: [
        { kind: 'image', data: 'data:/m/a.jpg' },
        { kind: 'video', data: 'data:/m/a.mov' },
        { kind: 'video', data: 'data:/m/a.webm' },
        { kind: 'audio', data: 'data:/m/a.m4a' },
      ],
    });
    await t.flush();
    const segments = t
      .sent()
      .filter(a => a.action === 'send_group_msg')
      .flatMap(m => m.params.message as Array<{ type: string; data: { file?: string } }>);
    const files = (type: string) => segments.filter(s => s.type === type).map(s => decode(s.data.file));
    expect(files('image')).toEqual([JPEG]);
    expect(files('video')).toEqual([MOV, WEBM]);
    expect(files('record')).toEqual([M4A]);
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
  });

  it('实现端不认分块上传时，超过内联上限、又不能内联的媒体不发、不交宿主路径，留投递失败记录', async () => {
    const t = await boot({ files: { 'data:/m/big.bmp': Buffer.concat([BMP, Buffer.alloc(10 * MIB)]) } });
    await t.send({
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'image', data: 'data:/m/big.bmp' }],
      source: 'agent',
    });
    await until(() => t.failureNotes().length > 0);
    await t.flush();
    expect(JSON.stringify(t.actions)).not.toContain('file://');
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
  });
});

describe('onebot 出站：send_attachment 交来的存储库文件', () => {
  it('实现端不认分块上传时，超过 10 MiB 的 PNG：send_attachment 交出 storage URI，适配器按区间读出文件头核对后交宿主路径', async () => {
    const bigPng = Buffer.concat([PNG, Buffer.alloc(10 * MIB)]);
    const t = await boot({ imageSender: true, files: { 'attachments:/onebot_10000_group_20001/big.png': bigPng } });
    expect(
      await t.sendAttachment({ kind: 'image', ref: 'attachments:/onebot_10000_group_20001/big.png' }),
    ).toMatchObject({
      ok: true,
    });
    await t.flush();
    const segments = t
      .sent()
      .filter(a => a.action === 'send_group_msg')
      .flatMap(m => m.params.message as Array<{ type: string; data: { file?: string } }>);
    expect(segments.find(s => s.type === 'image')?.data.file).toBe(
      'file:///host/attachments/onebot_10000_group_20001/big.png',
    );
    expect(t.failureNotes()).toEqual([]);
  });

  it('实现端不认分块上传时，超过 10 MiB 的 BMP（send_attachment 放行、实现端不能内联）：不以宿主路径发出，留投递失败记录', async () => {
    const bigBmp = Buffer.concat([BMP, Buffer.alloc(10 * MIB)]);
    const t = await boot({ imageSender: true, files: { 'attachments:/onebot_10000_group_20001/big.bmp': bigBmp } });
    expect(
      await t.sendAttachment({ kind: 'image', ref: 'attachments:/onebot_10000_group_20001/big.bmp' }),
    ).toHaveProperty('error');
    await until(() => t.failureNotes().length > 0);
    await t.flush();
    expect(JSON.stringify(t.actions)).not.toContain('file://');
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
    expect(t.imageNotes()).toEqual([]);
  });
});

describe('onebot 出站：她回复里的媒体标记', () => {
  const GROUP_DIR = 'onebot_10000_group_20001';
  const OTHER = 'attachments:/onebot_10000_group_20002/b.png';
  const segmentsOf = (actions: Action[], action: string) =>
    actions
      .filter(a => a.action === action)
      .flatMap(a => a.params.message as Array<{ type: string; data: { file?: string; text?: string } }>);
  const sendAction = (sessionId: string) => (sessionId === GROUP ? 'send_group_msg' : 'send_private_msg');
  const textOf = (actions: Action[], sessionId = GROUP) =>
    segmentsOf(actions, sendAction(sessionId))
      .filter(s => s.type === 'text')
      .map(s => s.data.text);

  it.each([
    ['群里', 'file://', GROUP, 'file:///zz/placeholder.png'],
    ['群里', '本机绝对路径', GROUP, '/zz/placeholder.png'],
    ['群里', 'data: 内联数据', GROUP, `data:image/png;base64,${PNG.toString('base64')}`],
    ['群里', '别的会话的存储地址', GROUP, OTHER],
    ['群里', 'base64://（按根名 base64 的存储地址算，读不出）', GROUP, `base64://${PNG.toString('base64')}`],
    ['受众只有 owner 的私聊', 'file://', PRIVATE, 'file:///zz/placeholder.png'],
    [
      '受众只有 owner 的私聊',
      'base64://（按根名 base64 的存储地址算，读不出）',
      PRIVATE,
      `base64://${PNG.toString('base64')}`,
    ],
  ])('%s：%s 的标记没转成附件，留在正文里由适配器去掉，不发，投递报失败', async (_where, _label, sessionId, url) => {
    const t = await boot({ imageSender: true, gateway: true, files: { [OTHER]: JPEG } });
    const content = `一<image url="${url}"/>二`;
    const message: OutgoingMessage = { sessionId, source: 'agent', markup: true, content };
    await t.dispatch(message);
    expect(message.content, '派发前的转换不动这个标记').toBe(content);
    expect(message.attachments ?? []).toEqual([]);
    expect(reasonOf(await message.delivery)).toContain('不是网址');
    await t.flush(sessionId);
    expect(segmentsOf(t.sent(), sendAction(sessionId)).filter(s => s.type !== 'text')).toEqual([]);
    expect(JSON.stringify(t.actions)).not.toContain(url);
    expect(textOf(t.sent(), sessionId)).toEqual(['一', '二', '哨兵']);
  });

  it.each([
    ['owner 私聊里 owner 那一轮的本机文件', PRIVATE, 'aalis:/aalis.config.yaml'],
    ['群里本会话的目录', GROUP, `attachments:/${GROUP_DIR}/note.png`],
  ])('%s：不是媒体的存储文件的标记留在正文里由适配器去掉，投递报失败，也不复制进会话的媒体目录', async (_where, sessionId, uri) => {
    const t = await boot({ imageSender: true, gateway: true, files: { [uri]: CONFIG } });
    const content = `一<image url="${uri}"/>二`;
    const message: OutgoingMessage = { sessionId, source: 'agent', markup: true, content };
    await t.dispatchInTurn(message, { content: '<占位>', sessionId, platform: 'onebot', userId: '30001' });
    expect(message.content).toBe(content);
    expect(message.attachments ?? []).toEqual([]);
    expect(reasonOf(await message.delivery)).toContain('不是网址');
    await t.flush(sessionId);
    expect(JSON.stringify(t.actions)).not.toContain(CONFIG.toString('base64'));
    expect([...t.files.keys()]).toEqual([uri]);
  });

  it('群里：协议名大写的网址 image-sender 不碰，由适配器当网址经网络服务的 fetchUntrusted 下载内联', async () => {
    const t = await boot({ imageSender: true, gateway: true });
    const url = `${httpBase.replace('http://', 'HTTP://')}/ok.png`;
    await t.dispatch({ sessionId: GROUP, source: 'agent', markup: true, content: `一<image url="${url}"/>二` });
    await t.flush();
    const images = segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type === 'image');
    expect(images.map(s => decode(s.data.file))).toEqual([PNG]);
    expect(JSON.stringify(t.actions)).not.toContain(url);
    expect(textOf(t.sent())).toEqual(['一', '二', '哨兵']);
  });

  it.each([
    ['file://', 'file:///zz/placeholder.png'],
    ['别的会话的存储地址', OTHER],
  ])('群里：适配器去掉取不下来的网址标记后，两边的文字照旧是文字，拼不出 %s 的标记', async (_label, url) => {
    const t = await boot({ imageSender: true, gateway: true, files: { [OTHER]: JPEG } });
    await t.dispatch({
      sessionId: GROUP,
      source: 'agent',
      markup: true,
      content: `一<ima<image url="${httpBase}/missing.png"/>ge url="${url}"/>二`,
    });
    await t.flush();
    expect(segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type !== 'text')).toEqual([]);
    expect(textOf(t.sent())).toEqual(['一<ima', `ge url="${url}"/>二`, '哨兵']);
  });

  it.each([
    ['群里', GROUP],
    ['owner 私聊', PRIVATE],
  ])('%s：http:// 开头、解析不了的网址标记不交给实现端，投递报失败', async (_label, sessionId) => {
    const t = await boot({ imageSender: true, gateway: true });
    const url = 'http://127.0.0.1:99999/zz-placeholder.png';
    const message: OutgoingMessage = { sessionId, source: 'agent', markup: true, content: `一<image url="${url}"/>二` };
    await t.dispatch(message);
    expect(await message.delivery).toMatchObject({ ok: false });
    await t.flush(sessionId);
    expect(JSON.stringify(t.actions)).not.toContain(url);
  });

  it('群里：不设 markup 的 agent 文字按纯文字显示，里面的标记不转附件、不去掉', async () => {
    const t = await boot({ imageSender: true, gateway: true, files: { [`attachments:/${GROUP_DIR}/a.png`]: PNG } });
    const content = `一<image url="attachments:/${GROUP_DIR}/a.png"/>二<image url="file:///zz/placeholder.png"/>三`;
    await t.dispatch({ sessionId: GROUP, source: 'agent', content });
    await t.flush();
    expect(segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type !== 'text')).toEqual([]);
    expect(textOf(t.sent())).toEqual([content, '哨兵']);
  });

  it('群里：设了 markup 的宿主正文同样按受众处理，本会话的转成附件，别的会话的留在正文里由适配器去掉', async () => {
    const own = `attachments:/${GROUP_DIR}/a.png`;
    const t = await boot({ imageSender: true, gateway: true, files: { [own]: PNG, [OTHER]: JPEG } });
    const message: OutgoingMessage = {
      sessionId: GROUP,
      source: 'system',
      markup: true,
      content: `一<image url="${own}"/>二<image url="${OTHER}"/>三`,
    };
    await t.dispatch(message);
    expect(message.content).toBe(`一二<image url="${OTHER}"/>三`);
    expect(reasonOf(await message.delivery)).toContain('不是网址');
    await t.flush();
    const images = segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type === 'image');
    expect(images.map(s => decode(s.data.file))).toEqual([PNG]);
    expect(JSON.stringify(t.actions)).not.toContain(OTHER);
  });

  it('群里：本会话的存储地址按同类附件发出（image、record 为语音、video），送达之后与别的附件一样记进历史', async () => {
    const t = await boot({
      imageSender: true,
      gateway: true,
      files: {
        [`attachments:/${GROUP_DIR}/a.png`]: PNG,
        [`attachments:/${GROUP_DIR}/a.wav`]: WAV,
        [`attachments:/${GROUP_DIR}/a.mp4`]: MP4,
      },
    });
    await t.dispatch({
      sessionId: GROUP,
      source: 'agent',
      markup: true,
      content:
        `一<image url="attachments:/${GROUP_DIR}/a.png"/>二<record url="attachments:/${GROUP_DIR}/a.wav"/>` +
        `三<video url="attachments:/${GROUP_DIR}/a.mp4"/>`,
    });
    await t.flush();
    const segments = segmentsOf(t.sent(), 'send_group_msg');
    const byType = (type: string) => segments.filter(s => s.type === type).map(s => decode(s.data.file));
    expect(byType('image')).toEqual([PNG]);
    expect(byType('record')).toEqual([WAV]);
    expect(byType('video')).toEqual([MP4]);
    expect(textOf(t.sent())).toContain('一二三');
    await until(() => t.imageNotes().length > 0);
    expect(t.imageNotes().map(n => n.message.metadata?.ref)).toEqual([`attachments:/${GROUP_DIR}/a.png`]);
  });

  it('群里：网址的标记留在正文原处，由适配器经网络服务的 fetchUntrusted 下载内联，超过内联上限的去掉，网址不交给实现端', async () => {
    const t = await boot({ imageSender: true, gateway: true });
    await t.dispatch({
      sessionId: GROUP,
      source: 'agent',
      markup: true,
      content: `一<image url="${httpBase}/ok.png"/>二<image url="${httpBase}/big.html"/>三`,
    });
    await t.flush();
    const images = segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type === 'image');
    expect(images.map(s => decode(s.data.file))).toEqual([PNG]);
    expect(textOf(t.sent())).toEqual(['一', '二', '三', '哨兵']);
    expect(JSON.stringify(t.actions)).not.toContain(httpBase);
  });

  it('群里：网址的标记与存储地址的标记混排，只摘掉转成附件的那个，网址的留在原处内联', async () => {
    const t = await boot({ imageSender: true, gateway: true, files: { [`attachments:/${GROUP_DIR}/a.png`]: PNG } });
    const message: OutgoingMessage = {
      sessionId: GROUP,
      source: 'agent',
      markup: true,
      content: `一<image url="${httpBase}/ok.png"/>二<image url="attachments:/${GROUP_DIR}/a.png"/>三`,
    };
    await t.dispatch(message);
    expect(message.content).toBe(`一<image url="${httpBase}/ok.png"/>二三`);
    expect(message.attachments).toHaveLength(1);
    expect(await message.delivery).toEqual({ ok: true });
    await t.flush();
    const images = segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type === 'image');
    expect(images.map(s => decode(s.data.file))).toEqual([PNG, PNG]);
  });

  it('群里：一条回复里存储地址的标记转成的附件也计入最多 10 个媒体，多出的不读、去掉，投递报多出的个数；附件同时最多读 4 个', async () => {
    const t = await boot({
      imageSender: true,
      gateway: true,
      readDelayMs: 20,
      files: { [`attachments:/${GROUP_DIR}/a.png`]: PNG },
    });
    const message: OutgoingMessage = {
      sessionId: GROUP,
      source: 'agent',
      markup: true,
      content: `看${`<image url="attachments:/${GROUP_DIR}/a.png"/>`.repeat(24)}`,
    };
    await t.dispatch(message);
    const delivery = await message.delivery;
    await t.flush();
    expect(segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type === 'image')).toHaveLength(10);
    expect(t.reads.peak).toBeLessThanOrEqual(4);
    expect(delivery?.ok === false && toSource(delivery.error)).toBe('一条回复最多发 10 个媒体，多出的 14 个已拒发');
  });

  it('群里：网址的标记与存储地址的标记合计最多 10 个，按发出的先后数（正文在前，转成的附件接在后面）', async () => {
    const t = await boot({ imageSender: true, gateway: true, files: { [`attachments:/${GROUP_DIR}/a.png`]: PNG } });
    const pair = `<image url="${httpBase}/ok.png"/><image url="attachments:/${GROUP_DIR}/a.png"/>`;
    const message: OutgoingMessage = {
      sessionId: GROUP,
      source: 'agent',
      markup: true,
      content: `看${pair.repeat(6)}`,
    };
    await t.dispatch(message);
    const delivery = await message.delivery;
    await t.flush();
    expect(segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type === 'image')).toHaveLength(10);
    expect(delivery?.ok === false && toSource(delivery.error)).toBe('一条回复最多发 10 个媒体，多出的 2 个已拒发');
  });

  it.each([
    ['file://', 'file:///zz/outer.png'],
    ['本会话的存储地址', `attachments:/${GROUP_DIR}/b.png`],
  ])('群里：摘掉转成附件的标记后两边的文字拼成 %s 的标记，不再转换，由适配器去掉，投递报失败', async (_label, url) => {
    const t = await boot({
      imageSender: true,
      gateway: true,
      files: { [`attachments:/${GROUP_DIR}/a.png`]: PNG, [`attachments:/${GROUP_DIR}/b.png`]: JPEG },
    });
    const message: OutgoingMessage = {
      sessionId: GROUP,
      source: 'agent',
      markup: true,
      content: `一<ima<image url="attachments:/${GROUP_DIR}/a.png"/>ge url="${url}"/>二`,
    };
    await t.dispatch(message);
    expect(message.content).toBe(`一<image url="${url}"/>二`);
    expect(reasonOf(await message.delivery)).toContain('不是网址');
    await t.flush();
    const images = segmentsOf(t.sent(), 'send_group_msg').filter(s => s.type !== 'text');
    expect(images.map(s => decode(s.data.file))).toEqual([PNG]);
    expect(JSON.stringify(t.actions)).not.toContain(url);
    expect(textOf(t.sent())).toEqual(['一', '二', '哨兵']);
  });

  it('owner 私聊里 owner 那一轮：本会话附件的标记转成同类附件发出、送达之后记进历史；别的会话的按取用规则判，替身不放行，留在正文里由适配器去掉', async () => {
    const own = 'attachments:/onebot_10000_private_30001/b.jpg';
    const other = `attachments:/${GROUP_DIR}/a.png`;
    const t = await boot({ imageSender: true, gateway: true, files: { [other]: PNG, [own]: JPEG } });
    const message: OutgoingMessage = {
      sessionId: PRIVATE,
      source: 'agent',
      markup: true,
      content: `一<image url="${other}"/>二<image url="${own}"/>`,
    };
    await t.dispatchInTurn(message, { content: '<占位>', sessionId: PRIVATE, platform: 'onebot', userId: '30001' });
    expect(message.content).toBe(`一<image url="${other}"/>二`);
    expect(reasonOf(await message.delivery)).toContain('不是网址');
    await t.flush(PRIVATE);
    const images = segmentsOf(t.sent(), 'send_private_msg').filter(s => s.type === 'image');
    expect(images.map(s => decode(s.data.file))).toEqual([JPEG]);
    expect(JSON.stringify(t.actions)).not.toContain(other);
    await until(() => t.imageNotes().length === 1);
    expect(t.imageNotes().map(n => n.message.metadata?.ref)).toEqual([own]);
  });
});

describe('onebot 出站：send_attachment 投递结果', () => {
  const imageOnWire = (actions: Action[]) =>
    actions
      .filter(a => a.action === 'send_group_msg')
      .flatMap(a => a.params.message as Array<{ type: string; data: { file?: string } }>)
      .filter(s => s.type === 'image');

  it('HTTP 405：工具返回错误，平台没有发图，也没有成功归档', async () => {
    const t = await boot({ imageSender: true });
    const result = await t.sendAttachment({ kind: 'image', url: `${httpBase}/method.png` });
    expect(result).toHaveProperty('error');
    await t.flush();
    expect(imageOnWire(t.sent())).toEqual([]);
    expect(t.imageNotes()).toEqual([]);
  });

  it('拒绝连接：工具返回错误，平台没有发图，也没有成功归档', async () => {
    const t = await boot({ imageSender: true });
    const result = await t.sendAttachment({ kind: 'image', url: 'http://127.0.0.1:1/unreachable.png' });
    expect(result).toHaveProperty('error');
    await t.flush();
    expect(imageOnWire(t.sent())).toEqual([]);
    expect(t.imageNotes()).toEqual([]);
  });

  it('HTTP PNG：实际 WebSocket 图片消息段携带原字节，OneBot ACK 后工具才成功', async () => {
    const t = await boot({ imageSender: true, replyToSend: 'hold' });
    let settled = false;
    const resultPromise = t.sendAttachment({ kind: 'image', url: `${httpBase}/ok.png` }).then(result => {
      settled = true;
      return result;
    });
    await until(() => imageOnWire(t.sent()).length > 0);
    expect(imageOnWire(t.sent())).toHaveLength(1);
    expect(decode(imageOnWire(t.sent())[0].data.file)).toEqual(PNG);
    expect(settled, '平台尚未确认时工具不能报告成功').toBe(false);
    expect(t.imageNotes(), '平台尚未确认时不能成功归档').toEqual([]);
    for (const ack of t.heldReplies.splice(0)) ack();
    expect(await resultPromise).toMatchObject({ ok: true });
    await until(() => t.imageNotes().length > 0);
    expect(t.imageNotes()).toHaveLength(1);
  });

  it.each(['url', 'ref'])('%s 写协议名大写的网址：照网址下载、内联发出', async key => {
    const t = await boot({ imageSender: true });
    const url = `${httpBase.replace('http://', 'HTTP://')}/ok.png`;
    expect(await t.sendAttachment({ kind: 'image', [key]: url })).toMatchObject({ ok: true });
    expect(imageOnWire(t.sent()).map(s => decode(s.data.file))).toEqual([PNG]);
  });

  it('等待 ACK 时回合中止：工具立即返回未确认，不报告成功也不报未发送', async () => {
    const t = await boot({ imageSender: true, replyToSend: 'hold' });
    const turn = new AbortController();
    const resultPromise = t.sendAttachment({ kind: 'image', url: `${httpBase}/ok.png` }, GROUP, turn.signal);
    await until(() => imageOnWire(t.sent()).length > 0);
    turn.abort();
    const result = await resultPromise;
    expect(result).not.toHaveProperty('ok');
    expect(String(result.error)).toContain('未确认');
    for (const ack of t.heldReplies.splice(0)) ack();
    await until(() => t.imageNotes().length > 0);
    expect(t.imageNotes(), '中止后平台照常确认的附件仍归档').toHaveLength(1);
  });

  it('图片消息段迟迟没有回执：适配器到回执时限报结果未知，send_attachment 不报告成功、不劝重发，也不重发', async () => {
    const t = await boot({ imageSender: true, replyToSend: 'hold' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      let settled = false;
      const resultPromise = t.sendAttachment({ kind: 'image', url: `${httpBase}/ok.png` }).then(result => {
        settled = true;
        return result;
      });
      await until(() => imageOnWire(t.sent()).length > 0);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(settled, '回执时限之前照常等待').toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await resultPromise;
      expect(result).not.toHaveProperty('ok');
      expect(String(result.error)).toContain('可能已经送达');
      expect(String(result.error)).toContain('请勿重发');
      expect(imageOnWire(t.sent()), '不重发').toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('OneBot action 返回失败：工具不报告成功，也不成功归档', async () => {
    const t = await boot({
      imageSender: true,
      replyToSend: 'fail',
      files: { 'attachments:/onebot_10000_group_20001/a.png': PNG },
    });
    const result = await t.sendAttachment({
      kind: 'image',
      ref: 'attachments:/onebot_10000_group_20001/a.png',
    });
    expect(result).toHaveProperty('error');
    expect(t.imageNotes()).toEqual([]);
  });

  it('连接不可用：工具不报告成功，也不成功归档', async () => {
    const t = await boot({ imageSender: true, files: { 'attachments:/onebot_99999_group_20001/a.png': PNG } });
    const result = await t.sendAttachment(
      { kind: 'image', ref: 'attachments:/onebot_99999_group_20001/a.png' },
      'onebot:99999:group:20001',
    );
    expect(result).toHaveProperty('error');
    expect(t.imageNotes()).toEqual([]);
    expect(imageOnWire(t.sent())).toEqual([]);
  });

  it('网址图片落盘后登记描述别名：原网址指到会话附件里的落盘路径', async () => {
    const aliases: Array<[string, string]> = [];
    const t = await boot({
      imageSender: true,
      media: { rememberDescriptionAlias: (source, landedRef) => void aliases.push([source, landedRef]) },
    });
    const url = `${httpBase}/ok.png`;
    expect(await t.sendAttachment({ kind: 'image', url })).toMatchObject({ ok: true });
    expect(aliases).toEqual([
      [url, expect.stringMatching(/^attachments:\/onebot_10000_group_20001\/image\.[0-9a-f]{16}\.png$/)],
    ]);
    expect(t.files.get(aliases[0][1])).toEqual(PNG);
  });

  it('混合附件部分失败：只归档已投递的 PNG', async () => {
    const t = await boot({ imageSender: true });
    const goodRef = `${httpBase}/ok.png`;
    const badRef = `${httpBase}/method.png`;
    await t.send({
      sessionId: GROUP,
      content: '',
      source: 'agent',
      attachments: [
        { kind: 'image', data: goodRef, ref: goodRef },
        { kind: 'image', data: badRef, ref: badRef },
      ],
    });
    await until(() => imageOnWire(t.sent()).length > 0);
    await until(() => t.imageNotes().length > 0);
    expect(imageOnWire(t.sent())).toHaveLength(1);
    expect(decode(imageOnWire(t.sent())[0].data.file)).toEqual(PNG);
    expect(t.imageNotes().map(n => n.message.metadata?.ref)).toEqual([goodRef]);
  });
});

describe('onebot 出站：安全', () => {
  it('实现端不认分块上传时，超限的 storage 文件与超限的 http 文件：发出的 action 里没有 file:// 与 http 形态，按失败处理', async () => {
    const t = await boot({ files: { 'data:/out/big.html': Buffer.alloc(10 * MIB + 1, 0x61) } });
    await t.send({
      sessionId: GROUP,
      content: '',
      attachments: [
        { kind: 'file', data: 'data:/out/big.html', name: 'big.html' },
        { kind: 'file', data: `${httpBase}/big.html`, name: 'remote.html' },
      ],
      source: 'agent',
    });
    // 等到有定论：拒发时留投递失败记录；防线失守时两个文件都会被上传
    await until(() => t.failureNotes().length > 0 || t.sent().filter(a => a.action.startsWith('upload_')).length === 2);
    await t.flush();
    const wire = JSON.stringify(t.actions);
    expect(wire).not.toContain('file://');
    expect(wire).not.toContain(httpBase);
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
  });

  it('超过内联上限的网址图片附件：不发，原网址不交给实现端去下载，投递报超过内联上限', async () => {
    const t = await boot();
    const message: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'image', data: `${httpBase}/big.html` }],
    };
    await t.send(message);
    expect(reasonOf(await message.delivery)).toContain('超过内联上限');
    await t.flush();
    expect(JSON.stringify(t.actions)).not.toContain(httpBase);
  });

  it('不是对应格式的文件（占位的配置文本）以 image、audio、video 发出：不内联、不发出，并有 warn', async () => {
    const t = await boot({ files: { 'aalis:/aalis.config.yaml': CONFIG } });
    for (const kind of ['image', 'audio', 'video'] as const) {
      await t.send({ sessionId: GROUP, content: '', attachments: [{ kind, data: 'aalis:/aalis.config.yaml' }] });
    }
    await t.flush();
    const wire = JSON.stringify(t.actions);
    expect(wire).not.toContain(CONFIG.toString('base64'));
    const segmentTypes = t
      .sent()
      .flatMap(m => (m.params.message as Array<{ type: string }> | undefined)?.map(s => s.type) ?? []);
    expect(segmentTypes).not.toContain('image');
    expect(segmentTypes).not.toContain('record');
    expect(segmentTypes).not.toContain('video');
    expect(
      t.sent().some(a => a.action.startsWith('upload_')),
      '不是媒体的也不改走文件上传',
    ).toBe(false);
    expect(t.warns.filter(w => w.includes('文件头')).length).toBe(3);
  });

  it('agent 发出的非媒体附件与指向没登记的存储根的附件都拒发：留投递失败记录，不当作已发出；原因是文字对象，时间线按读者的语言写出两条，给模型的是原文，都不带 Error: 前缀', async () => {
    const t = await boot({ files: { 'aalis:/aalis.config.yaml': CONFIG } });
    const message: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [
        { kind: 'image', data: 'aalis:/aalis.config.yaml' },
        { kind: 'file', data: 'zz:/a.html', name: 'a.html' },
      ],
      source: 'agent',
    };
    await t.send(message);
    await until(() => t.failureNotes().length > 0);
    await t.flush();
    expect(JSON.stringify(t.actions)).not.toContain(CONFIG.toString('base64'));
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
    expect(t.failureNotes().map(n => n.sessionId)).toEqual([GROUP]);
    expect(isTextRef(t.failureNotes()[0].message.metadata?.[WellKnownMetadataKeys.DeliveryError])).toBe(true);
    const result = await message.delivery;
    if (result?.ok !== false) throw new Error('应当投递失败');
    const shown = notAccepted(result.error, result);
    expect([renderIn(shown, 'en'), renderIn(shown, 'zh-CN'), toSource(result.error)]).toEqual([
      'Not sent: the platform did not accept it (The content is not a sendable image format (the file header does not match), so it was not sent; Unknown storage root: zz (registered roots: data, aalis, attachments))',
      '没有发出：平台没收下（内容不是可发送的 image 格式（文件头不符），已拒发；未知存储根：zz（已注册根：data, aalis, attachments））',
      '内容不是可发送的 image 格式（文件头不符），已拒发；未知存储根：zz（已注册根：data, aalis, attachments）',
    ]);
  });

  it('拒发的附件多到超过渲染的嵌套上限（40 件）：各条原因照样按读者的语言相连（原文以「；」，英文以「; 」）', async () => {
    const t = await boot();
    const message: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: Array.from({ length: 40 }, (_, i) => ({
        kind: 'file' as const,
        data: `zz:/${i}.html`,
        name: `${i}.html`,
      })),
      source: 'agent',
    };
    await t.send(message);
    const result = await message.delivery;
    if (result?.ok !== false) throw new Error('应当投递失败');
    expect([renderIn(result.error, 'en'), toSource(result.error)]).toEqual([
      Array(40).fill('Unknown storage root: zz (registered roots: data, aalis, attachments)').join('; '),
      Array(40).fill('未知存储根：zz（已注册根：data, aalis, attachments）').join('；'),
    ]);
  });

  it('超过内联上限的 storage 文件分块上传与退回宿主路径之前都核对文件头：不是对应格式的不发，实现端不认分块上传时真的图片照旧交宿主路径', async () => {
    const bigText = Buffer.concat([CONFIG, Buffer.alloc(10 * MIB, 0x61)]);
    const bigPng = Buffer.concat([PNG, Buffer.alloc(10 * MIB)]);
    const t = await boot({ files: { 'aalis:/big.log': bigText, 'data:/images/big.png': bigPng } });
    for (const kind of ['image', 'video'] as const) {
      await t.send({ sessionId: GROUP, content: '', attachments: [{ kind, data: 'aalis:/big.log' }] });
    }
    await t.send({ sessionId: GROUP, content: '', attachments: [{ kind: 'image', data: 'data:/images/big.png' }] });
    await t.flush();
    const wire = JSON.stringify(t.actions);
    expect(wire).not.toContain('big.log');
    expect(wire).toContain('file:///host/data/images/big.png');
    expect(t.warns.filter(w => w.includes('文件头')).length).toBe(2);
  });
});

describe('onebot 入站：引用与撤回反查归档原文', () => {
  it('owner 从 WebUI 往群里插的话被引用、被撤回：按归档时记下的标签去掉「[<owner 账号>]: 」，不按这条消息自己的身份拼', async () => {
    const t = await boot({ gateway: true });
    const archived = await t.archive().archiveIncoming({
      content: '周五停课',
      sessionId: GROUP,
      platform: 'webui',
      userId: 'console',
      messageId: 'zz-quoted',
    });
    expect(archived?.content).toBe('[30001]: 周五停课');

    t.post({
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: 801,
      group_id: 20001,
      user_id: 30002,
      sender: { user_id: 30002, nickname: '乙' },
      message: [
        { type: 'reply', data: { id: 'zz-quoted' } },
        { type: 'text', data: { text: '收到' } },
      ],
    });
    await until(() => t.inbound.length > 0);
    expect(t.inbound[0].replyTo).toMatchObject({ messageId: 'zz-quoted', content: '周五停课' });

    t.post({
      post_type: 'notice',
      notice_type: 'group_recall',
      group_id: 20001,
      user_id: 30001,
      message_id: 'zz-quoted',
    });
    await until(() => t.notes.some(n => n.message.kind === 'group_recall'));
    expect(t.notes.find(n => n.message.kind === 'group_recall')?.message.content).toContain('发送：「周五停课」）');
  });
});

describe('onebot 出站：超过内联上限的存储文件分块上传', () => {
  /** 超过内联上限的一份：文件头之后每 4 KiB 写一次偏移，块的先后错了拼不回原样 */
  const big = (head: Buffer) => {
    const body = Buffer.alloc(10 * MIB);
    for (let i = 0; i < body.byteLength; i += 4096) body.writeUInt32BE(i, i);
    return Buffer.concat([head, body]);
  };
  const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
  /** 适配器发出的各个分块上传请求的参数 */
  const streamed = (t: Awaited<ReturnType<typeof boot>>) =>
    t.actions.filter(a => a.action === 'upload_file_stream').map(a => a.params);
  const bytesOf = (chunk: Record<string, unknown>) => Buffer.from(String(chunk.chunk_data), 'base64');
  /** 群里发出的媒体段的 file */
  const mediaFiles = (t: Awaited<ReturnType<typeof boot>>, type: string) =>
    t
      .sent()
      .filter(a => a.action === 'send_group_msg')
      .flatMap(m => m.params.message as Array<{ type: string; data: { file?: string } }>)
      .filter(s => s.type === type)
      .map(s => s.data.file);

  it('大视频：按区间逐块读、每块 4 MiB 交给实现端，第一块带总块数、大小、sha256 与文件名，块都交完再发收尾；视频段用交回的路径', async () => {
    const video = big(MP4);
    const t = await boot({ stream: {}, files: { 'data:/m/big.mp4': video } });
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'video', data: 'data:/m/big.mp4' }],
    };
    await t.send(msg);
    expect(await msg.delivery).toMatchObject({ ok: true });
    const requests = streamed(t);
    const chunks = requests.slice(0, -1);
    const id = chunks[0]?.stream_id;
    expect(typeof id === 'string' && id !== '').toBe(true);
    expect(chunks.map(c => [c.stream_id, c.chunk_index, bytesOf(c).byteLength])).toEqual([
      [id, 0, 4 * MIB],
      [id, 1, 4 * MIB],
      [id, 2, video.byteLength - 8 * MIB],
    ]);
    expect(Buffer.concat(chunks.map(bytesOf)).equals(video)).toBe(true);
    expect(chunks[0]).toMatchObject({
      total_chunks: 3,
      file_size: video.byteLength,
      expected_sha256: sha256(video),
      filename: 'big.mp4',
    });
    expect(chunks.slice(1).map(c => Object.keys(c).sort())).toEqual([
      ['chunk_data', 'chunk_index', 'stream_id'],
      ['chunk_data', 'chunk_index', 'stream_id'],
    ]);
    expect(requests.at(-1)).toEqual({ stream_id: id, is_complete: true });
    expect(mediaFiles(t, 'video')).toEqual([`/zz-impl/${id}`]);
    expect(t.reads.largest, '一次只读一块，不整份读进内存').toBe(4 * MIB);
  });

  it('文件与不能内联的大媒体：各自分块上传（每个附件一个新的流），再以交回的路径上传群文件、私聊文件', async () => {
    const t = await boot({ stream: {}, files: { 'data:/out/big.html': big(HTML), 'data:/m/big.bmp': big(BMP) } });
    const group: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [
        { kind: 'file', data: 'data:/out/big.html', name: '占位报告.html' },
        { kind: 'image', data: 'data:/m/big.bmp' },
      ],
    };
    await t.send(group);
    expect(await group.delivery).toMatchObject({ ok: true });
    const direct: OutgoingMessage = {
      sessionId: PRIVATE,
      content: '',
      attachments: [{ kind: 'file', data: 'data:/out/big.html', name: '占位报告.html' }],
    };
    await t.send(direct);
    expect(await direct.delivery).toMatchObject({ ok: true });
    const firsts = streamed(t).filter(p => p.chunk_index === 0);
    expect(firsts.map(p => p.filename)).toEqual(['big.html', 'big.bmp', 'big.html']);
    expect(new Set(firsts.map(p => p.stream_id)).size).toBe(3);
    const [html, bmp, again] = streamed(t)
      .filter(p => p.is_complete === true)
      .map(p => `/zz-impl/${p.stream_id}`);
    expect(t.sent().map(a => [a.action, a.params.file, a.params.name])).toEqual([
      ['upload_group_file', html, '占位报告.html'],
      ['upload_group_file', bmp, 'image.bmp'],
      ['upload_private_file', again, '占位报告.html'],
    ]);
  });

  it('实现端不认分块上传（1404）：能内联的媒体退回宿主路径，文件拒发并写明原因；同一条连接之后不再试，也不为它读文件', async () => {
    const html = big(HTML);
    const t = await boot({
      files: { 'data:/m/a.png': big(PNG), 'data:/m/b.png': big(PNG), 'data:/out/big.html': html },
    });
    const first: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'image', data: 'data:/m/a.png' }],
    };
    await t.send(first);
    expect(await first.delivery).toMatchObject({ ok: true });
    expect(streamed(t).map(p => p.chunk_index)).toEqual([0]);
    t.reads.largest = 0;
    const second: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      source: 'agent',
      attachments: [
        { kind: 'image', data: 'data:/m/b.png' },
        { kind: 'file', data: 'data:/out/big.html', name: 'big.html' },
      ],
    };
    await t.send(second);
    const result = await second.delivery;
    expect(streamed(t), '同一条连接不再试').toHaveLength(1);
    expect(t.reads.largest, '只读了文件头').toBe(4096);
    expect(mediaFiles(t, 'image')).toEqual(['file:///host/data/m/a.png', 'file:///host/data/m/b.png']);
    expect(t.sent().some(a => a.action.startsWith('upload_'))).toBe(false);
    expect(reasonOf(result)).toBe(`${html.byteLength}B 超过内联上限，实现端不支持分块上传，不能以文件上传`);
  });

  it('实现端不认分块上传之后重连：新的连接上再试一次', async () => {
    const t = await boot({ files: { 'data:/m/big.png': big(PNG) } });
    const send = async () => {
      const msg: OutgoingMessage = {
        sessionId: GROUP,
        content: '',
        attachments: [{ kind: 'image', data: 'data:/m/big.png' }],
      };
      await t.send(msg);
      expect(await msg.delivery).toMatchObject({ ok: true });
    };
    await send();
    await send();
    expect(streamed(t)).toHaveLength(1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      t.drop();
      // 等适配器收到断开、排上 5 秒后的重连，再跳过这 5 秒；连上之后它取一次账号信息
      await new Promise(resolve => setTimeout(resolve, 100));
      await vi.advanceTimersByTimeAsync(5_000);
      await until(() => t.actions.filter(a => a.action === 'get_login_info').length === 2);
    } finally {
      vi.useRealTimers();
    }
    expect(t.connections()).toBe(2);
    await send();
    expect(streamed(t)).toHaveLength(2);
  });

  it('第一块就回失败（不是不支持）：这个附件发不出、不退回宿主路径；下一条照样分块上传', async () => {
    const t = await boot({
      failActions: { upload_file_stream: { retcode: 1400, message: '<占位原话>' } },
      files: { 'data:/m/big.png': big(PNG) },
    });
    const send = async () => {
      const msg: OutgoingMessage = {
        sessionId: GROUP,
        content: '',
        attachments: [{ kind: 'image', data: 'data:/m/big.png' }],
      };
      await t.send(msg);
      return reasonOf(await msg.delivery);
    };
    expect(await send()).toBe('分块上传没有完成：OneBot action upload_file_stream 失败（retcode=1400）：<占位原话>');
    expect(await send()).toBe('分块上传没有完成：OneBot action upload_file_stream 失败（retcode=1400）：<占位原话>');
    expect(streamed(t).map(p => p.chunk_index)).toEqual([0, 0]);
    expect(JSON.stringify(t.actions)).not.toContain('file://');
  });

  it('第一块之后才回不支持（中途换成了不认分块上传的实现端）：这个附件发不出、不退回宿主路径', async () => {
    const t = await boot({ stream: { unsupportedFrom: 1 }, files: { 'data:/m/big.png': big(PNG) } });
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'image', data: 'data:/m/big.png' }],
    };
    await t.send(msg);
    expect(reasonOf(await msg.delivery)).toBe(
      '分块上传没有完成：OneBot action upload_file_stream 失败（retcode=1404）：不支持的API upload_file_stream',
    );
    expect(streamed(t).map(p => p.chunk_index)).toEqual([0, 1]);
    expect(JSON.stringify(t.actions)).not.toContain('file://');
  });

  it('收尾的回执里没有 file_path：这个附件发不出、写明原因', async () => {
    const t = await boot({ stream: { pathless: true }, files: { 'data:/m/big.png': big(PNG) } });
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'image', data: 'data:/m/big.png' }],
    };
    await t.send(msg);
    expect(reasonOf(await msg.delivery)).toBe('分块上传没有完成：实现端的回执里没有 file_path');
    expect(mediaFiles(t, 'image')).toEqual([]);
  });

  it('算 sha256 读到一半时适配器停用：不再往下读，不交给实现端', async () => {
    const t = await boot({ stream: {}, readDelayMs: 100, files: { 'data:/m/big.mp4': big(MP4) } });
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: '',
      attachments: [{ kind: 'video', data: 'data:/m/big.mp4' }],
    };
    await t.send(msg);
    // 文件头读完、第一块正在读
    await until(() => t.reads.ranges === 2);
    await t.stop();
    expect(await msg.delivery).toMatchObject({ ok: false });
    expect(t.reads.ranges, '停下之后不再开始读下一块').toBe(2);
    expect(streamed(t)).toEqual([]);
  });

  it('缺块（收尾回 1400）：这个附件发不出、写明原因，正文照发，不重试、不丢流', async () => {
    const t = await boot({ stream: { loseChunk: 1 }, files: { 'data:/m/big.mp4': big(MP4) } });
    const msg: OutgoingMessage = {
      sessionId: GROUP,
      content: '<占位文字>',
      source: 'agent',
      attachments: [{ kind: 'video', data: 'data:/m/big.mp4' }],
    };
    await t.send(msg);
    const result = await msg.delivery;
    expect(reasonOf(result)).toBe('分块上传没有完成：OneBot action upload_file_stream 失败（retcode=1400）：缺块');
    expect(streamed(t).map(p => p.chunk_index ?? p.is_complete)).toEqual([0, 1, 2, true]);
    expect(streamed(t).some(p => 'reset' in p)).toBe(false);
    expect(mediaFiles(t, 'video')).toEqual([]);
    expect(t.warns.some(w => w.includes('视频附件未发出'))).toBe(true);
    await until(() => t.failureNotes().length > 0);
    expect(t.delivered.map(m => m.content)).toEqual(['<占位文字>']);
  });
});

describe('onebot 私聊里生成回复期间显示「正在输入」', () => {
  /** 适配器发出的 set_input_status 的参数 */
  const typing = (t: Awaited<ReturnType<typeof boot>>) =>
    t.actions.filter(a => a.action === 'set_input_status').map(a => a.params);
  /** 这之前发出的动作的回执都已收到：实现端按收到的先后回，等一条文字的回执 */
  const settle = async (t: Awaited<ReturnType<typeof boot>>) => {
    const msg: OutgoingMessage = { sessionId: GROUP, content: '哨兵' };
    await t.send(msg);
    await msg.delivery;
  };

  /** 等 ms 毫秒：比重发的间隔（1 秒）长，没停的话这期间会再调一次 */
  const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

  it('私聊的一轮里每隔一秒对那位好友调一次 set_input_status（event_type 1），这一轮结束就不再调；群聊不调', async () => {
    const t = await boot();
    // 这一轮等实现端收到两次正在输入：一轮做完才发的话，这一轮走不完
    expect(await t.turn(PRIVATE, () => until(() => typing(t).length === 2))).toBe(true);
    expect(await t.turn(GROUP)).toBe(true);
    await pause(1500);
    await settle(t);
    expect(typing(t)).toEqual([
      { user_id: 30001, event_type: 1 },
      { user_id: 30001, event_type: 1 },
    ]);
  });

  it('给这位好友发出消息就停：这一轮还没结束也不再调，停下时还没到的回执到了也不再调', async () => {
    const t = await boot({ hold: ['set_input_status'] });
    const ran = await t.turn(PRIVATE, async () => {
      await until(() => t.heldReplies.length === 1);
      const msg: OutgoingMessage = { sessionId: PRIVATE, content: '回复' };
      await t.send(msg);
      await msg.delivery;
      t.heldReplies[0]();
      await pause(1500);
    });
    expect(ran).toBe(true);
    expect(typing(t)).toHaveLength(1);
  });

  it('实现端迟迟不回：这一轮照常往下走、不等它，没回之前不重发', async () => {
    const t = await boot({ hold: ['set_input_status'] });
    const ran = await t.turn(PRIVATE, async () => {
      await until(() => t.heldReplies.length === 1);
      await pause(1500);
    });
    expect(ran).toBe(true);
    expect(typing(t)).toHaveLength(1);
  });

  it('实现端回别的失败：这一轮不再调，只记 debug；下一轮照样调', async () => {
    const t = await boot({ failActions: { set_input_status: { retcode: 100, message: '失败' } } });
    expect(await t.turn(PRIVATE, () => pause(1500))).toBe(true);
    expect(typing(t)).toHaveLength(1);
    expect(await t.turn(PRIVATE)).toBe(true);
    await settle(t);
    expect(typing(t)).toHaveLength(2);
    expect(t.warns.filter(w => w.includes('set_input_status'))).toEqual([]);
  });

  it('实现端回不支持（1404）：只记 debug、这一轮照常，同一条连接之后不再调', async () => {
    const t = await boot({
      failActions: { set_input_status: { retcode: 1404, message: '不支持的API set_input_status' } },
    });
    expect(await t.turn(PRIVATE)).toBe(true);
    await settle(t);
    expect(await t.turn(PRIVATE)).toBe(true);
    await settle(t);
    expect(typing(t)).toHaveLength(1);
    expect(t.warns.filter(w => w.includes('set_input_status'))).toEqual([]);
  });
});
