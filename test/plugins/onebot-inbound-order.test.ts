import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { type MediaService, media } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { getPlatformAdapters, platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, type AppOptions, type Logger, optional, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { provideRooms } from '../fixtures/rooms.js';
import { accepted } from '../helpers/accepted.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// onebot 入站的先后：同一个会话里先收到的先交出去。带附件的消息要等附件落盘才交、合并转发要等摘要写完才交，后收到的
// 消息与通知不越过它（只入档、不交给网关的通知也一样）；各件交之前的准备同时做，不同会话互不等待；停用时排着的在清理里
// 先交完（连接这时还开着），在途的向实现端查资料的请求与域名解析不等，本机的写入卡住时等它写完。
// 本地起一个假的 OneBot 实现端，附件落进内存 storage，写入与摘要模型的回答由用例放行。
// ════════════════════════════════════════════════════════════

/** 网络服务取网址时的域名解析：替身，用例不做真的解析 */
const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup }));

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

const SELF = '10000';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
const PNG_URI = `data:image/png;base64,${PNG.toString('base64')}`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 摘要模型收到的请求里用例用到的部分 */
type SummaryRequest = { messages: Array<{ content: unknown }>; signal?: AbortSignal };

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise(r => setTimeout(r, 10));
  }
}

/**
 * 假实现端 + onebot 适配器。附件的写入与摘要模型的回答都停在 landing 上，release 放行；清理时先放行再停应用，用例中途失败
 * 时停应用不卡在等它们上。writes 是开始写的次数，asks 是模型被问的次数，lookups 是存档被反查的次数。before 是排在前面的
 * 另一个入站监听方（事件按订阅先后逐个等）；silent 是假实现端先不回的动作（answer 补回）。delivered 按先后记下交出去的
 * 每一件：交给网关的入站记正文，入档的通知记它的正文；connections 是实现端被连上的次数
 */
async function boot({
  before,
  silent = [],
  archiving,
  saving,
  summarize,
  options,
  mediaService,
}: {
  before?: (message: IncomingMessage) => Promise<void>;
  silent?: readonly string[];
  /** 给了：通知入档等它落定才做完 */
  archiving?: Promise<void>;
  /** 给了：装上记忆替身、不装摘要模型，转发原文的写入等它落定才做完 */
  saving?: Promise<void>;
  /** 给了：摘要模型的回答由它定，不停在 landing 上 */
  summarize?: (request: SummaryRequest) => Promise<string>;
  /** 给了：并进应用的选项 */
  options?: Partial<AppOptions>;
  /** 给了：登记成媒体服务（合并转发里的媒体由它识别） */
  mediaService?: Partial<MediaService>;
} = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(r => server.once('listening', r));
  cleanups.push(
    () =>
      new Promise<void>(r => {
        for (const c of server.clients) c.terminate();
        server.close(() => r());
      }),
  );
  const actions: string[] = [];
  /** 实现端收到的各次请求：动作名与它点名的账号 */
  const asked: string[] = [];
  const unanswered: string[] = [];
  let socket: WsSocket | undefined;
  let connections = 0;
  server.on('connection', ws => {
    socket = ws;
    connections += 1;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; echo?: string; params?: { user_id?: unknown } };
      actions.push(req.action);
      asked.push(`${req.action}:${String(req.params?.user_id ?? '')}`);
      const data = req.action === 'get_forward_msg' ? { messages: [FORWARDED] } : { user_id: SELF };
      if (!req.echo) return;
      if (silent.includes(req.action)) unanswered.push(req.echo);
      else ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
    });
  });

  const app = new App({ logger: silentLogger(), ...options });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, hooks, platform: optional(platform) });
  const files = new Map<string, Buffer>();
  let writes = 0;
  let release: () => void = () => {};
  const landing = new Promise<void>(r => {
    release = r;
  });
  cleanups.push(async () => release());
  const store = {
    async stat(uri: string) {
      return { size: files.get(uri)?.byteLength ?? 0, isDirectory: false };
    },
    async readFile(uri: string) {
      const f = files.get(uri);
      if (!f) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return f;
    },
    async writeFile(uri: string, data: Uint8Array | string) {
      writes += 1;
      await landing;
      files.set(uri, Buffer.from(data));
    },
  } as unknown as StorageService;
  provideRooms(app, store);
  host.provide.use(storage, store);
  host.provide.use(processService, {
    async makeTempDir() {
      return { uri: 'data:/tmp/t', path: '/host/tmp/t', cleanup: async () => {} };
    },
    async execFile() {
      return { stdout: '', stderr: '' };
    },
    async readExternalFile() {
      return Buffer.from('LOCAL-PLACEHOLDER');
    },
  } as never);
  if (mediaService) host.provide.use(media, mediaService as MediaService);
  let asks = 0;
  let saves = 0;
  // 适配器必需记忆；给了 saving 时，写转发原文等它放行
  host.provide.use(memory, {
    getMetadata: async () => undefined,
    listMetadata: async () => [],
    commitMetadata: async () => {},
    async saveMetadata() {
      saves += 1;
      await saving;
    },
  } as never);
  if (!saving) {
    host.provide.use(llm, {
      id: 'stub-model',
      capabilities: ['chat'],
      async chat(request: SummaryRequest) {
        asks += 1;
        if (summarize) return { content: await summarize(request), finishReason: 'stop' };
        await landing;
        return { content: '摘要', finishReason: 'stop' };
      },
    } as never);
  }
  let archivings = 0;
  const inbound: IncomingMessage[] = [];
  const delivered: string[] = [];
  let lookups = 0;
  host.provide.use(messageArchive, {
    async archiveNotice({ content }: { content: string }) {
      archivings += 1;
      await archiving;
      delivered.push(content);
      return null;
    },
    async findByMessageId() {
      lookups += 1;
      return null;
    },
  } as never);
  if (before) host.events.use.on('inbound:message', before);
  host.events.use.on('inbound:message', (m: IncomingMessage) => {
    inbound.push(m);
    delivered.push(m.content);
  });
  await registerNetwork(app);
  await app.plugins.register(onebotPlugin, {
    connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol: 'v11', selfId: SELF }],
  });
  await pluginsSettled(app);
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  await until(() => actions.includes('get_login_info'));
  let nextId = 0;
  /** 推一个 v11 的原始事件 */
  const send = (event: Record<string, unknown>) =>
    socket?.send(JSON.stringify({ time: 0, self_id: Number(SELF), ...event }));
  return {
    app,
    actions,
    inbound,
    delivered,
    release,
    connections: () => connections,
    writes: () => writes,
    asks: () => asks,
    asked,
    saves: () => saves,
    archivings: () => archivings,
    lookups: () => lookups,
    /** 补上 silent 里的动作此前没回的回执 */
    answer() {
      for (const echo of unanswered.splice(0)) {
        socket?.send(JSON.stringify({ status: 'ok', retcode: 0, data: {}, echo }));
      }
    },
    /** 让适配器往群里发一句，交回投递结果 */
    async reply(groupId: number, content: string) {
      const message: OutgoingMessage = { sessionId: `onebot:${SELF}:group:${groupId}`, source: 'agent', content };
      await host.events.use.emit('outbound:message', message);
      return message.delivery;
    },
    send,
    /** 向适配器按 id 取一条没展开过的转发：交回工具当场获取用的那个函数 */
    async forwardFetch(groupId: number, id: string) {
      const [adapter] = getPlatformAdapters(host.platform);
      const receipt = await adapter.callAction?.(`onebot:${SELF}:group:${groupId}`, 'get_forward_msg', { id });
      return (receipt as { fetch(): Promise<unknown> }).fetch;
    },
    /** 推一条消息：给了群号是群消息，没给是这个人的私聊 */
    say(userId: number, message: unknown[], groupId?: number) {
      nextId += 1;
      send({
        post_type: 'message',
        message_type: groupId === undefined ? 'private' : 'group',
        user_id: userId,
        ...(groupId !== undefined && { group_id: groupId }),
        message_id: nextId,
        message,
        sender: { nickname: '甲' },
      });
    },
  };
}

const text = (s: string) => ({ type: 'text', data: { text: s } });
const image = { type: 'image', data: { file: 'a.png', url: PNG_URI } };
const IMAGE_REF = /^\[图片 \| ref:attachments:\//;
/** 假实现端对取转发内容的回应：转发里只有一句话 */
const FORWARDED = { type: 'node', data: { nickname: '乙', user_id: '30002', content: [text('转发里的话')] } };
/** 一段内嵌内容的合并转发：里面只有一句话 */
const forwarded = (id: string, said: string) => ({
  type: 'forward',
  data: { id, content: [{ type: 'node', data: { nickname: '乙', user_id: '30002', content: [text(said)] } }] },
});
type Harness = Awaited<ReturnType<typeof boot>>;

/** 记下报错的日志 */
function recording() {
  const errors: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error: (...args) => void errors.push(args.map(String).join(' ')),
    child: () => logger,
  };
  return { logger, errors };
}

/**
 * 停用适配器，卡着的写入放行之前跑完所有计时器：停用仍没落定，不靠计时收场；unblock 放行之后等停用落定。只伪造计时器、
 * 且随真实时间推进，网络 I/O 照常；跑计时器之前先等 100 毫秒，让停用走到收尾
 */
async function disableWhileStuck(t: Harness, unblock: () => void): Promise<void> {
  let stopped = false;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  try {
    const disabling = accepted(t.app.plugins.disable(onebotPlugin.name)).then(() => {
      stopped = true;
    });
    await new Promise(r => setTimeout(r, 100));
    await vi.runAllTimersAsync();
    expect(stopped, '跑完所有计时器仍在等').toBe(false);
    unblock();
    await disabling;
  } finally {
    vi.useRealTimers();
  }
}

describe('onebot 入站：同一个会话按收到的先后交出', () => {
  // 先收到一条带图的消息，图还在落盘；紧接着同一个会话里又收到一件事。后一件各走各的处理，都不该越过图
  const GROUP = 20001;
  const FRIEND = 30002;
  const followUps: Array<[name: string, groupId: number | undefined, then: (t: Harness) => void, content: RegExp]> = [
    ['文字', GROUP, t => t.say(30001, [text('后说的话')], GROUP), /^后说的话$/],
    [
      '戳一戳',
      GROUP,
      t =>
        t.send({
          post_type: 'notice',
          notice_type: 'notify',
          sub_type: 'poke',
          group_id: GROUP,
          user_id: 30005,
          target_id: Number(SELF),
        }),
      /^\[戳一戳: 30005 戳了你\]$/,
    ],
    [
      '群文件上传',
      GROUP,
      t =>
        t.send({
          post_type: 'notice',
          notice_type: 'group_upload',
          group_id: GROUP,
          user_id: 30003,
          file: { name: 'a.txt' },
        }),
      /^\[文件上传: 30003 上传了 a\.txt\]$/,
    ],
    [
      '入群申请',
      GROUP,
      t =>
        t.send({
          post_type: 'request',
          request_type: 'group',
          sub_type: 'add',
          user_id: 30003,
          group_id: GROUP,
          flag: 'f3',
        }),
      /^\[系统通知\] 用户 30003 申请加入/,
    ],
    [
      '好友申请',
      undefined,
      t => t.send({ post_type: 'request', request_type: 'friend', user_id: FRIEND, flag: 'f1' }),
      /^\[系统通知\] 用户 30002 向我发出了好友申请/,
    ],
    [
      '入群邀请',
      undefined,
      t =>
        t.send({
          post_type: 'request',
          request_type: 'group',
          sub_type: 'invite',
          user_id: FRIEND,
          group_id: 20002,
          flag: 'f2',
        }),
      /^\[系统通知\] 用户 30002 邀请我加入/,
    ],
    [
      '私聊里的戳一戳',
      undefined,
      t =>
        t.send({
          post_type: 'notice',
          notice_type: 'notify',
          sub_type: 'poke',
          user_id: FRIEND,
          target_id: Number(SELF),
        }),
      /^\[戳一戳: 30002 戳了你\]$/,
    ],
  ];

  it.each(
    followUps,
  )('先收到的图还在落盘时，后收到的%s不越过它；落盘之后图在前', async (_name, groupId, then, content) => {
    const t = await boot();
    t.say(groupId === undefined ? FRIEND : 30001, [image], groupId);
    then(t);
    await until(() => t.writes() === 1);
    // 后一件的处理不用等落盘：给它足够的时间走完，仍不该交出去
    await new Promise(r => setTimeout(r, 200));
    expect(t.inbound.map(m => m.content)).toEqual([]);
    t.release();
    await until(() => t.inbound.length === 2);
    expect(t.inbound[0].content).toMatch(IMAGE_REF);
    expect(t.inbound[1].content).toMatch(content);
  });

  // 只入档、不交给网关的通知：与入站排同一条队
  const notices: Array<[name: string, groupId: number | undefined, event: Record<string, unknown>, content: RegExp]> = [
    [
      '撤回',
      GROUP,
      { notice_type: 'group_recall', group_id: GROUP, user_id: 30003, operator_id: 30003, message_id: 9 },
      /^\[notice\/group_recall\]/,
    ],
    [
      '禁言',
      GROUP,
      { notice_type: 'group_ban', sub_type: 'ban', group_id: GROUP, user_id: 30003, operator_id: 30004, duration: 60 },
      /^\[notice\/group_ban\]/,
    ],
    [
      '成员进群',
      GROUP,
      { notice_type: 'group_increase', sub_type: 'approve', group_id: GROUP, user_id: 30006, operator_id: 30004 },
      /^\[notice\/group_increase\/approve\]/,
    ],
    [
      '管理员变动',
      GROUP,
      { notice_type: 'group_admin', sub_type: 'set', group_id: GROUP, user_id: 30003 },
      /^\[notice\/group_admin\/set\]/,
    ],
    ['加好友', undefined, { notice_type: 'friend_add', user_id: FRIEND }, /^\[notice\/friend_add\]/],
    [
      '私聊撤回',
      undefined,
      { notice_type: 'friend_recall', user_id: FRIEND, message_id: 9 },
      /^\[notice\/friend_recall\]/,
    ],
  ];

  it.each(
    notices,
  )('先收到的图还在落盘时，后收到的%s通知不在它交出之前入档；落盘之后图先交出', async (_name, groupId, event, content) => {
    const t = await boot();
    t.say(groupId === undefined ? FRIEND : 30001, [image], groupId);
    t.send({ post_type: 'notice', ...event });
    await until(() => t.writes() === 1);
    await new Promise(r => setTimeout(r, 200));
    expect(t.delivered).toEqual([]);
    t.release();
    await until(() => t.delivered.length === 2);
    expect(t.delivered[0]).toMatch(IMAGE_REF);
    expect(t.delivered[1]).toMatch(content);
  });

  it.each(
    notices,
  )('通知交之前的准备也从收到时开始：图还在落盘时收到%s通知，取昵称的请求已经发出，入档等图交出之后', async (_name, groupId, event) => {
    const t = await boot();
    t.say(groupId === undefined ? FRIEND : 30001, [image], groupId);
    await until(() => t.writes() === 1);
    t.send({ post_type: 'notice', ...event });
    await until(() => t.asked.some(asked => asked.endsWith(`:${event.user_id}`)));
    expect(t.delivered).toEqual([]);
    t.release();
    await until(() => t.delivered.length === 2);
  });

  it.each([
    ['戳一戳', 'get_group_member_info:30005'],
    ['群文件上传', 'get_group_member_info:30003'],
    ['私聊里的戳一戳', `get_stranger_info:${FRIEND}`],
  ])('要取昵称的入站交之前的准备也从收到时开始：图还在落盘时收到%s，取昵称的请求已经发出', async (name, asked) => {
    const [, groupId, then] = followUps.find(([kind]) => kind === name) as (typeof followUps)[number];
    const t = await boot();
    t.say(groupId === undefined ? FRIEND : 30001, [image], groupId);
    await until(() => t.writes() === 1);
    then(t);
    await until(() => t.asked.includes(asked));
    expect(t.delivered).toEqual([]);
    t.release();
    await until(() => t.delivered.length === 2);
  });

  it('消息交之前向实现端查的资料也从收到时开始查：图还在落盘时收到一句引用了别的消息的话，取被引用消息的请求已经发出', async () => {
    const t = await boot();
    t.say(30001, [image], GROUP);
    await until(() => t.writes() === 1);
    t.say(30001, [{ type: 'reply', data: { id: '5' } }, text('后说的话')], GROUP);
    await until(() => t.actions.includes('get_msg'));
    expect(t.delivered).toEqual([]);
    t.release();
    await until(() => t.delivered.length === 2);
  });

  it.each(
    notices,
  )('通知入档做完之后才交后一件：先收到的%s通知还在入档时，后收到的话不交出', async (_name, groupId, event, content) => {
    let archived: () => void = () => {};
    const t = await boot({ archiving: new Promise<void>(r => (archived = r)) });
    t.send({ post_type: 'notice', ...event });
    t.say(groupId === undefined ? FRIEND : 30001, [text('后说的话')], groupId);
    await until(() => t.archivings() === 1);
    await new Promise(r => setTimeout(r, 200));
    expect(t.inbound).toEqual([]);
    archived();
    await until(() => t.delivered.length === 2);
    expect(t.delivered[0]).toMatch(content);
    expect(t.delivered[1]).toBe('后说的话');
  });

  it('撤回的反查也排在队里：先收到的图还在落盘时不去查被撤回的那条，图交出之后才查', async () => {
    const t = await boot();
    t.say(30001, [image], GROUP);
    t.send({
      post_type: 'notice',
      notice_type: 'group_recall',
      group_id: GROUP,
      user_id: 30003,
      operator_id: 30003,
      message_id: 9,
    });
    await until(() => t.writes() === 1);
    await new Promise(r => setTimeout(r, 200));
    expect(t.lookups()).toBe(0);
    t.release();
    await until(() => t.delivered.length === 2);
    expect(t.lookups()).toBe(1);
  });

  it('各件交之前的准备同时做：同一个会话里图还在落盘时，后收到的合并转发已经在等模型写摘要；放行之后仍按收到的先后交', async () => {
    const t = await boot();
    t.say(30001, [image], GROUP);
    await until(() => t.writes() === 1);
    t.say(30001, [{ type: 'forward', data: { id: 'F1' } }], GROUP);
    await until(() => t.asks() === 1);
    expect(t.inbound).toEqual([]);
    t.release();
    await until(() => t.inbound.length === 2);
    expect(t.inbound.map(m => String(m.messageId))).toEqual(['1', '2']);
  });

  it('先收到的合并转发还在等模型写摘要时，后收到的话不越过它；摘要写完之后转发在前', async () => {
    const t = await boot();
    t.say(30001, [{ type: 'forward', data: { id: 'F1' } }], GROUP);
    await until(() => t.asks() === 1);
    t.say(30001, [text('后说的话')], GROUP);
    await new Promise(r => setTimeout(r, 200));
    expect(t.inbound).toEqual([]);
    t.release();
    await until(() => t.inbound.length === 2);
    expect(t.inbound.map(m => String(m.messageId))).toEqual(['1', '2']);
  });

  it('先收到的合并转发里的图识别卡住（不理会中止信号）：到了媒体服务的识别上限不再等，后收到的话随之交出；交给识别的信号到时断开，那张图只写引用', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let unstick: (value: string) => void = () => {};
    const stuck = new Promise<string>(r => {
      unstick = r;
    });
    const t = await boot({
      // 摘要回空：转发的信封写原文
      summarize: async () => '',
      mediaService: {
        recognitionTimeoutMs: 300,
        rememberDescriptionAlias() {},
        describeImage: (_src, opts) => {
          signals.push(opts?.signal);
          return stuck;
        },
      },
    });
    cleanups.push(async () => unstick('<停机时才回>'));
    t.release();
    const node = { type: 'node', data: { nickname: '乙', user_id: '30002', content: [image] } };
    t.say(30001, [{ type: 'forward', data: { id: 'F1', content: [node] } }], GROUP);
    await until(() => signals.length === 1);
    t.say(30001, [text('后说的话')], GROUP);
    await until(() => t.inbound.length === 2, 3000);
    expect(t.inbound.map(m => String(m.messageId))).toEqual(['1', '2']);
    expect(signals[0]?.aborted, '交给识别的信号到时断开').toBe(true);
    expect(t.inbound[0].forwards?.[0]?.content).toMatch(/1\. 乙\(30002\): \[图片 \| ref:attachments:\//);
  });

  it('停用适配器时排着的入站在停用落定之前交完，关闭期间又收到的也一样', async () => {
    // 收尾期间收到的那一件交得慢：收尾要等到它交完
    const t = await boot({
      before: async message => {
        if (message.content === '收尾时说的话') await new Promise(r => setTimeout(r, 50));
      },
    });
    t.say(30001, [image], GROUP);
    t.say(30001, [text('后说的话')], GROUP);
    await until(() => t.writes() === 1);
    const disabling = t.app.plugins.disable(onebotPlugin.name);
    await new Promise(r => setTimeout(r, 50));
    expect(t.inbound).toEqual([]);
    t.say(30001, [text('收尾时说的话')], GROUP);
    await new Promise(r => setTimeout(r, 50));
    t.release();
    await disabling;
    expect(t.inbound.map(m => m.content.replace(/^\[图片 .*$/, '<图>'))).toEqual(['<图>', '后说的话', '收尾时说的话']);
  });

  it.each([
    ['取群名', 'get_group_info', [text('你好')]],
    ['取自己在群里的身份', 'get_group_member_info', [text('你好')]],
    ['取被引用的消息', 'get_msg', [{ type: 'reply', data: { id: '5' } }, text('你好')]],
    ['取语音', 'get_record', [{ type: 'record', data: { file: 'a.amr' } }]],
    ['取转发内容', 'get_forward_msg', [{ type: 'forward', data: { id: 'F1' } }]],
  ])('停用时排着的一件还在等实现端不回的请求（%s）：不等回执，这一件在停用落定之前交出', async (_name, action, message) => {
    const t = await boot({ silent: [action] });
    t.release();
    t.say(30001, message, GROUP);
    await until(() => t.actions.includes(action));
    await t.app.plugins.disable(onebotPlugin.name);
    expect(t.delivered).toHaveLength(1);
  });

  it.each([
    [
      '取私聊对方的昵称',
      'get_stranger_info',
      { post_type: 'notice', notice_type: 'friend_recall', user_id: FRIEND, message_id: 9 },
    ],
    [
      '取群里的人的昵称',
      'get_group_member_info',
      {
        post_type: 'notice',
        notice_type: 'group_ban',
        sub_type: 'ban',
        group_id: GROUP,
        user_id: 30003,
        operator_id: 30004,
        duration: 60,
      },
    ],
  ])('停用时排着的一条通知还在等实现端不回的请求（%s）：不等回执，在停用落定之前入档', async (_name, action, event) => {
    const t = await boot({ silent: [action] });
    t.send(event);
    await until(() => t.actions.includes(action));
    await t.app.plugins.disable(onebotPlugin.name);
    expect(t.delivered).toHaveLength(1);
  });

  it('关闭时等转发原文落盘的期间收到的一件：等它交完才停用落定', async () => {
    let saved: () => void = () => {};
    const t = await boot({ saving: new Promise<void>(r => (saved = r)) });
    // 内嵌内容的合并转发：展开后原文在后台写（卡在 saved 上），这一条自己照常交出
    t.say(FRIEND, [{ type: 'forward', data: { id: 'zz-forward', content: [FORWARDED] } }]);
    await until(() => t.saves() > 0 && t.inbound.length === 1);
    const disabling = t.app.plugins.disable(onebotPlugin.name);
    await new Promise(r => setTimeout(r, 50));
    t.say(30001, [image], GROUP);
    await until(() => t.writes() === 1);
    saved();
    await new Promise(r => setTimeout(r, 50));
    t.release();
    await disabling;
    expect(t.delivered).toHaveLength(2);
  });

  it('附件的写入卡住时，停用一直等到写入放行才落定', async () => {
    const log = recording();
    const t = await boot({ options: { logger: log.logger } });
    t.say(30001, [image], GROUP);
    await until(() => t.writes() === 1);
    await disableWhileStuck(t, t.release);
    expect(log.errors).toEqual([]);
  });

  it('停用之后再启用，连得上实现端', async () => {
    const t = await boot();
    await t.app.plugins.disable(onebotPlugin.name);
    await t.app.plugins.enable(onebotPlugin.name);
    await until(() => t.connections() === 2);
  });

  it('转发原文的写入卡住时，停用同样一直等到写完才落定', async () => {
    const log = recording();
    let saved: () => void = () => {};
    const t = await boot({
      saving: new Promise<void>(r => (saved = r)),
      options: { logger: log.logger },
    });
    cleanups.push(async () => saved());
    t.say(FRIEND, [{ type: 'forward', data: { id: 'zz-forward', content: [FORWARDED] } }]);
    await until(() => t.saves() > 0 && t.inbound.length === 1);
    await disableWhileStuck(t, saved);
    expect(log.errors).toEqual([]);
  });

  it('停用时排着的一件还在解析图片网址的域名：不等解析，这一件在停用落定之前交出，不带落盘引用', async () => {
    const t = await boot();
    // 解析换成替身，永不落定（getaddrinfo 取消不了）
    lookup.mockImplementation(() => new Promise<never>(() => {}));
    cleanups.push(async () => void lookup.mockReset());
    t.say(30001, [{ type: 'image', data: { file: 'c.png', url: 'http://zz-hang.example/c.png' } }], GROUP);
    await until(() => lookup.mock.calls.length === 1);
    const disabled = await Promise.race([
      accepted(t.app.plugins.disable(onebotPlugin.name)).then(() => '落定'),
      new Promise(r => setTimeout(r, 100, '还在等')),
    ]);
    expect(disabled).toBe('落定');
    expect(t.inbound.map(m => m.content)).toEqual(['[图片]']);
  });

  it('发出去的消息不随停用中止：停用时在途的发送照旧等到回执', async () => {
    const t = await boot({ silent: ['send_group_msg'] });
    t.say(30001, [image], GROUP);
    await until(() => t.writes() === 1);
    const inFlight = t.reply(GROUP, '停用之前发的');
    await until(() => t.actions.includes('send_group_msg'));
    const disabling = t.app.plugins.disable(onebotPlugin.name);
    await new Promise(r => setTimeout(r, 50));
    t.answer();
    expect(await inFlight).toMatchObject({ ok: true });
    t.release();
    await disabling;
  });

  it('收尾期间收到的一件要向实现端查资料：停用之后的请求不发出去等，这一件照样在停用落定之前交出', async () => {
    const t = await boot({ silent: ['get_group_info'] });
    t.say(30001, [image], 20003);
    await until(() => t.writes() === 1);
    const disabling = t.app.plugins.disable(onebotPlugin.name);
    await new Promise(r => setTimeout(r, 50));
    t.say(30001, [text('收尾时说的话')], GROUP);
    await new Promise(r => setTimeout(r, 50));
    t.release();
    await disabling;
    expect(t.delivered).toHaveLength(2);
  });

  it('一条消息带两段合并转发，一段的摘要写好、另一段还在写时停用：交出的这一件带着写好的那一段，没写完的留占位', async () => {
    const asked: string[] = [];
    const t = await boot({
      summarize: ({ messages, signal }) => {
        const first = messages.some(m => String(m.content).includes('第一段'));
        asked.push(first ? 'FA' : 'FB');
        if (first) return Promise.resolve('第一段的摘要');
        return new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      },
    });
    t.say(30001, [forwarded('FA', '第一段'), forwarded('FB', '第二段')], GROUP);
    await until(() => asked.includes('FA') && asked.includes('FB'));
    await t.app.plugins.disable(onebotPlugin.name);
    expect(t.inbound.map(m => m.forwards?.map(f => f.id))).toEqual([['FA', 'FB']]);
    const [first, second] = t.inbound[0].forwards ?? [];
    expect(first.content).toContain('第一段的摘要');
    expect(second.content).toBe('<forward id="FB">[合并转发消息]</forward>');
  });

  it('工具当场取转发内容不随停用落定：收尾期间连接还开着，请求照常发给实现端、等到回执', async () => {
    const t = await boot();
    t.say(30001, [image], GROUP);
    await until(() => t.writes() === 1);
    const fetch = await t.forwardFetch(GROUP, 'zz-never-seen');
    const disabling = t.app.plugins.disable(onebotPlugin.name);
    await new Promise(r => setTimeout(r, 50));
    expect(await fetch()).toEqual({ messages: [FORWARDED] });
    t.release();
    await disabling;
  });

  it.each(
    followUps,
  )('排在网关之前的监听方处理先收到的%s更慢：后一条等它交完才交，到网关的先后不变', async (_name, groupId, first, content) => {
    const t = await boot({
      before: async message => {
        if (content.test(message.content)) await new Promise(r => setTimeout(r, 50));
      },
    });
    t.release();
    first(t);
    t.say(groupId === undefined ? FRIEND : 30001, [text('最后说的话')], groupId);
    await until(() => t.inbound.length === 2);
    expect(t.inbound[0].content).toMatch(content);
    expect(t.inbound[1].content).toBe('最后说的话');
  });

  it('不同会话互不等待：一个群的图还在落盘时，另一个群的文字照常交出', async () => {
    const t = await boot();
    t.say(30001, [image], 20001);
    await until(() => t.writes() === 1);
    t.say(30001, [text('另一个群的话')], 20002);
    await until(() => t.inbound.length === 1);
    expect(t.inbound[0].content).toBe('另一个群的话');
    t.release();
    await until(() => t.inbound.length === 2);
    expect(t.inbound[1].content).toMatch(IMAGE_REF);
  });
});
