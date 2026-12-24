import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { media, sessionAttachments } from '../../packages/api-media/src/index.js';
import { platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { hitsMuteKeyword, isAddressed } from '../../packages/api-trigger/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import { segmentsToText } from '../../packages/plugin-adapter-onebot/src/types.js';
import { OneBotV12 } from '../../packages/plugin-adapter-onebot/src/v12.js';
import fileReaderPlugin from '../../packages/plugin-file-reader/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import {
  AT_SELF_PATTERN,
  buildIncomingContent,
  extractMentions,
  type IncomingMessage,
  parseAttachmentRefs,
} from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryReadStream } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { accountsReady, startOneBotServer, untilDelivery as until, type WsSocket } from '../fixtures/onebot-ws.js';
import { roomsDouble } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// onebot 入站按消息段渲染：落盘了的图片、语音、视频与文件，引用写在各自消息段的位置，落盘不了的写占位；引用消息里的图片按
// 段查描述缓存。文字段（以及昵称、分享标题这些用户写的字）里能拼成 at、转发与附件引用标记的起始字符换成全角，手打的标记不算
// 标记：不算点名、不算 @ 了谁、不算附件引用。消息段里能当来源读的只有网址与 base64 的 data URL：file 字段只当文件名，
// 本机路径、file:// 与存储地址不读。合并转发的展开不写进正文，另放 forwards（给模型的信封加给界面的事实），正文在转发处留占位：
// 归档文本拼回原位、与展开写在正文里逐字相同，点名、禁言关键词与 @ 都不看展开。
// 本地启动一个假的 OneBot 实现端（WebSocket 服务），附件的地址是 data URI，落进内存 storage。
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(300)]);
const dataUri = (mime: string, buf: Buffer) => `data:${mime};base64,${buf.toString('base64')}`;
const PNG_URI = dataUri('image/png', PNG);
/** 引用消息里那张图的原始地址（描述缓存按它查，不下载） */
const QUOTED_IMAGE = 'https://img.example/quoted.png';
/** 引用消息里另一张图：识图写下的描述里带着 at 标记（图上写着这几个字） */
const QUOTED_MARKUP_IMAGE = 'https://img.example/quoted-markup.png';
const DESCRIPTIONS = new Map([
  [QUOTED_IMAGE, '一只猫'],
  [QUOTED_MARKUP_IMAGE, '图上写着 <at id="30003">丙</at>'],
]);
const IMAGE_REF = /\[图片 \| ref:attachments:\/[^\]/]+\/a\.[0-9a-f]{16}\.png\]/;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 内存 storage：data 根、会话附件的根与插件私有数据的根，可写；reads 记下读过与量过的地址 */
function memStorage(files: Map<string, Buffer>, reads: string[]) {
  const get = (uri: string) => {
    if (!/^(data|attachments|pluginData):\//.test(uri)) throw new Error(`未知存储根: ${uri}`);
    const f = files.get(uri);
    if (!f) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
    return f;
  };
  return {
    createReadStream: memoryReadStream,
    async stat(uri: string) {
      reads.push(uri);
      return { size: get(uri).byteLength, isDirectory: false };
    },
    async readFile(uri: string) {
      reads.push(uri);
      return get(uri);
    },
    async writeFile(uri: string, data: Uint8Array | string) {
      files.set(uri, Buffer.from(data));
    },
  };
}

/**
 * 假实现端 + onebot 适配器。replies 是各动作回的 data（缺省回机器人账号），fail 里的动作回失败、带给定的返回码，silent 里的
 * 动作不回；stop 停下应用；语音转码由
 * processService 替身给出一段 WAV。post 推一个原始事件，inbound 是适配器发出的入站；actions 与 requests 是收到的动作名与请求；
 * storageReads 与 externalReads 是读过的存储地址与本机路径。fileReader 时另装文件读取，readFiles 把一条入站交给它挂在输入阶段的
 * 中间件、返回第一个附件的描述；forward 原样并进适配器配置的 forward，fetchMaxBytes 是按需取回的单文件上限；network 是网络
 * 服务的配置；adapter 是适配器登记的平台服务
 */
async function boot(
  protocol: 'v11' | 'v12',
  replies: Record<string, unknown> = {},
  opts: {
    fileReader?: boolean;
    forward?: Record<string, unknown>;
    network?: Record<string, unknown>;
    fail?: Record<string, number>;
    silent?: string[];
    fetchMaxBytes?: number;
  } = {},
) {
  const server = await startOneBotServer(cleanups);
  const actions: string[] = [];
  const requests: Array<{ action: string; params: Record<string, unknown> }> = [];
  let socket: WsSocket | undefined;
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo?: string };
      actions.push(req.action);
      requests.push({ action: req.action, params: req.params });
      const data = replies[req.action] ?? { user_id: SELF };
      const retcode = opts.fail?.[req.action];
      const reply =
        retcode === undefined ? { status: 'ok', retcode: 0, data } : { status: 'failed', retcode, data: null };
      if (req.echo && !opts.silent?.includes(req.action)) ws.send(JSON.stringify({ ...reply, echo: req.echo }));
    });
  });

  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  await registerNetwork(app, opts.network);
  provideGateway(app);
  const host = app.bind({ provide, events, hooks });
  const files = new Map<string, Buffer>();
  const storageReads: string[] = [];
  const externalReads: string[] = [];
  const store = memStorage(files, storageReads) as unknown as StorageService;
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  host.provide.use(processService, {
    async makeTempDir() {
      return { uri: 'data:/tmp/t', path: '/host/tmp/t', cleanup: async () => {} };
    },
    async execFile() {
      files.set('data:/tmp/t/out.wav', WAV);
      return { stdout: '', stderr: '' };
    },
    async readExternalFile(path: string) {
      externalReads.push(path);
      return Buffer.from('LOCAL-PLACEHOLDER');
    },
  } as never);
  // 会话管理：入站用到的找或建与代号取替身；会话表里不给记录（与没有会话管理时一样，文件读取把读到的内容放进描述）
  host.provide.use(sessionManager, { ...roomsDouble(), getSession: () => undefined } as never);
  if (opts.fileReader) await app.plugins.register(fileReaderPlugin, {});
  /** 查描述缓存时带的会话 */
  const lookedUpIn: Array<string | undefined> = [];
  host.provide.use(media, {
    recognitionTimeoutMs: 60_000,
    lookupDescription: (url: string, sessionId?: string) => {
      lookedUpIn.push(sessionId);
      return DESCRIPTIONS.get(url) ?? null;
    },
    rememberDescriptionAlias() {},
  } as never);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', (m: IncomingMessage) => void inbound.push(m));
  await app.plugins.register(memoryInMemoryPlugin, {});
  await app.plugins.register(onebotPlugin, {
    connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol, selfId: SELF }],
    ...(opts.forward ? { forward: opts.forward } : {}),
    ...(opts.fetchMaxBytes ? { attachmentCache: { fetchMaxBytes: opts.fetchMaxBytes } } : {}),
  });
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  if (opts.fileReader && app.plugins.getPlugin(fileReaderPlugin.name)?.state !== 'active') {
    throw new Error('文件读取未激活');
  }
  await until(() => accountsReady(app));
  return {
    actions,
    requests,
    stop: () => app.stop(),
    adapter: app.bind({ platform }).platform.use as unknown as GroupFileAdapter,
    inbound,
    lookedUpIn,
    files,
    storageReads,
    externalReads,
    post: (event: Record<string, unknown>) => socket?.send(JSON.stringify({ time: 0, ...event })),
    async readFiles(msg: IncomingMessage): Promise<string> {
      if (!opts.fileReader) throw new Error('文件读取没装上');
      await host.hooks.use.run(
        'agent:input:before',
        { message: msg, signal: new AbortController().signal },
        async () => undefined,
      );
      return msg._attachmentDescriptions?.[0] ?? '';
    },
  };
}

/** 推一条 v11 群消息，等它入站，返回入站消息 */
async function groupMessage(
  t: Awaited<ReturnType<typeof boot>>,
  message: unknown[],
  sender: Record<string, unknown> = { nickname: '甲' },
) {
  const before = t.inbound.length;
  t.post({
    post_type: 'message',
    message_type: 'group',
    self_id: Number(SELF),
    user_id: 30001,
    group_id: 20001,
    message_id: before + 1,
    message,
    sender,
  });
  await until(() => t.inbound.length > before);
  return t.inbound[before];
}

const text = (s: string) => ({ type: 'text', data: { text: s } });

describe('onebot 入站：引用写在消息段的位置', () => {
  it('正文里手打的「[图片]」不丢弃图片的引用，引用紧跟在图片段的位置', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [text('看这个[图片]'), { type: 'image', data: { file: 'a.png', url: PNG_URI } }]);
    expect(msg.content.startsWith('看这个[图片][图片 | ref:attachments:/')).toBe(true);
    expect(msg.content.replace(IMAGE_REF, '<ref>')).toBe('看这个[图片]<ref>');
  });

  it('没有 url 的图片段写占位，引用落在有 url 的那一张的位置', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [
      { type: 'image', data: { file: 'gone.jpg' } },
      { type: 'image', data: { file: 'a.png', url: PNG_URI } },
    ]);
    expect(msg.content.replace(IMAGE_REF, '<ref>')).toBe('[图片]<ref>');
  });

  it('文件段的引用写在原位，不再是「[未知段:file]」加末尾追加', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [
      text('前'),
      { type: 'file', data: { file: 'a.txt', url: dataUri('text/plain', Buffer.from('占位')) } },
      text('后'),
    ]);
    expect(msg.content).toMatch(/^前\[文件 \| ref:attachments:\/[^\]/]+\/a\.[0-9a-f]{16}\.txt\]后$/);
  });

  it('v12 的语音段引用写在原位；不调 get_record（v12 标准没有这个动作），按段里的地址读', async () => {
    const t = await boot('v12');
    const before = t.inbound.length;
    t.post({
      type: 'message',
      detail_type: 'private',
      self: { platform: 'qq', user_id: SELF },
      user_id: '30001',
      message_id: 'm1',
      message: [text('听'), { type: 'voice', data: { file_id: 'v1', url: dataUri('audio/wav', WAV) } }, text('完')],
    });
    await until(() => t.inbound.length > before);
    expect(t.inbound[before].content).toMatch(/^听\[音频 \| ref:attachments:\/[^\]/]+\/audio\.[0-9a-f]{16}\.wav\]完$/);
    expect(t.actions).not.toContain('get_record');
  });

  it('v11 频道消息带图：落盘后重写的正文照旧按她的频道成员 id 标出提及她的 at', async () => {
    const tiny = '144115218677563300';
    const t = await boot('v11', { get_guild_service_profile: { tiny_id: tiny } });
    const before = t.inbound.length;
    t.post({
      post_type: 'message',
      message_type: 'guild',
      sub_type: 'channel',
      self_id: Number(SELF),
      guild_id: '40001',
      channel_id: '50001',
      user_id: '700',
      message_id: '40001:50001:1',
      message: [
        { type: 'at', data: { qq: tiny } },
        { type: 'image', data: { file: 'a.png', url: PNG_URI } },
      ],
    });
    await until(() => t.inbound.length > before);
    expect(t.inbound[before].content.replace(IMAGE_REF, '<ref>')).toBe(`<at self id="${tiny}">${tiny}</at><ref>`);
  });

  it('v12 消息带图：落盘后重写的正文照旧按账号标出提及她的 at', async () => {
    const t = await boot('v12');
    const before = t.inbound.length;
    t.post({
      type: 'message',
      detail_type: 'group',
      self: { platform: 'qq', user_id: SELF },
      group_id: '20001',
      user_id: '30001',
      message_id: 'm1',
      message: [
        { type: 'mention', data: { user_id: SELF } },
        { type: 'image', data: { file_id: 'i1', url: PNG_URI } },
      ],
    });
    await until(() => t.inbound.length > before);
    expect(t.inbound[before].content.replace(/\[图片 \| ref:attachments:\/[^\]]+\]/, '<ref>')).toBe(
      `<at self id="${SELF}">${SELF}</at><ref>`,
    );
  });

  it('引用消息里的图片按段、按这个会话查描述缓存：手打的「[图片]」不被填成那张图的描述', async () => {
    const t = await boot('v11', {
      get_msg: {
        message: [text('[图片]'), { type: 'image', data: { url: QUOTED_IMAGE } }],
        sender: { nickname: '乙' },
        user_id: 30002,
      },
    });
    const msg = await groupMessage(t, [{ type: 'reply', data: { id: 777 } }, text('这是啥')]);
    expect(msg.replyTo?.content).toBe('[图片][图片: 一只猫]');
    expect(t.lookedUpIn).toEqual([msg.sessionId]);
  });

  it('引用消息里的图片描述是模型写的字，写进正文前同样转义：描述里的 <at id> 不算 @ 了谁', async () => {
    const t = await boot('v11', {
      get_msg: {
        message: [{ type: 'image', data: { url: QUOTED_MARKUP_IMAGE } }],
        sender: { nickname: '乙' },
        user_id: 30002,
      },
    });
    const msg = await groupMessage(t, [{ type: 'reply', data: { id: 777 } }, text('这是啥')]);
    expect(msg.replyTo?.content).toBe('[图片: 图上写着 ＜at id="30003">丙＜/at>]');
    expect(extractMentions(msg.replyTo?.content ?? '')).toEqual([]);
  });
});

describe('onebot 入站：消息段里能当来源读的只有网址与 base64 的 data URL', () => {
  /** 群友写的文件名写成本机路径、file:// 与存储地址（占位）；本机与存储里各放着一份内容，读了就会出现在描述里 */
  const FORGED = ['/zz-placeholder/secret.txt', 'file:///zz-placeholder/secret.txt', 'data:/zz-placeholder/secret.txt'];

  it.each(FORGED)('文件段只有 file（%s）：不读本机文件与存储，附件照留、没有来源，文件读取写读不出', async file => {
    const t = await boot('v11', {}, { fileReader: true });
    t.files.set('data:/zz-placeholder/secret.txt', Buffer.from('STORED-PLACEHOLDER'));
    const msg = await groupMessage(t, [{ type: 'file', data: { file } }]);
    expect(msg.attachments).toEqual([{ kind: 'file', data: '', name: file }]);
    const desc = await t.readFiles(msg);
    expect(desc).toContain('读不出内容：来源没有给出文件地址');
    expect(desc).not.toContain('STORED-PLACEHOLDER');
    expect(desc).not.toContain('LOCAL-PLACEHOLDER');
    expect(t.externalReads).toEqual([]);
    expect(t.storageReads).toEqual([]);
  });

  it('文件段带网址：照常下载落盘，文件读取读到内容', async () => {
    const server = createServer((_req, res) => res.end('hello'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      await new Promise(resolve => server.close(resolve));
    });
    // 只为连本机的上游桩放开私网
    const t = await boot('v11', {}, { fileReader: true, network: { policy: { blockPrivate: false } } });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/notes.txt`;
    const msg = await groupMessage(t, [{ type: 'file', data: { file: 'notes.txt', url } }]);
    expect(msg.attachments?.[0].data).toMatch(/^attachments:\/[^/]+\/notes\.[0-9a-f]{16}\.txt$/);
    expect(await t.readFiles(msg)).toContain('\nhello\n');
  });

  it.each([
    [
      'v11 语音段只有 file（get_record 没交回地址）',
      'v11',
      { type: 'record', data: { file: '/zz-placeholder/a.amr' } },
    ],
    ['v11 视频段只有 file', 'v11', { type: 'video', data: { file: 'file:///zz-placeholder/a.mp4' } }],
    [
      'v11 图片段的 url 写成存储地址',
      'v11',
      { type: 'image', data: { file: 'a.png', url: 'data:/zz-placeholder/a.png' } },
    ],
    [
      'v11 图片段的 url 写成带「;base64,」的存储地址',
      'v11',
      { type: 'image', data: { file: 'a.png', url: 'data:/zz-placeholder/;base64,x/../a.png' } },
    ],
    [
      'v11 文件段的 url 写成带「;base64,」的存储地址',
      'v11',
      { type: 'file', data: { file: 'a.png', url: 'data:/zz-placeholder/;base64,x/../a.png' } },
    ],
    ['v12 文件段只有 file_id', 'v12', { type: 'file', data: { file_id: '/zz-placeholder/a.txt' } }],
  ] as const)('%s：不读本机文件与存储，附件照留、没有来源', async (_label, protocol, segment) => {
    const t = await boot(protocol);
    t.files.set('data:/zz-placeholder/a.png', PNG);
    const before = t.inbound.length;
    if (protocol === 'v11') {
      await groupMessage(t, [segment]);
    } else {
      t.post({
        type: 'message',
        detail_type: 'private',
        self: { platform: 'qq', user_id: SELF },
        user_id: '30001',
        message_id: 'm1',
        message: [segment],
      });
      await until(() => t.inbound.length > before);
    }
    expect(t.inbound[before].attachments?.map(a => a.data)).toEqual(['']);
    expect(t.externalReads).toEqual([]);
    expect(t.storageReads).toEqual([]);
  });
});

/** 适配器把群文件取成会话附件的扩展（不在平台契约内） */
type GroupFileAdapter = {
  fetchGroupFile(
    selfId: string,
    sessionId: string,
    file: { groupId: string; fileId: string; busid?: number; name: string },
    signal?: AbortSignal,
  ): Promise<string>;
};

/** 本机的下载桩：/notes.txt 回一段文字，别的回 404；交回它的地址前缀。只为连它，启动适配器时放开私网 */
async function fileServer(): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url === '/notes.txt') res.end('hello');
    else res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** 落盘成会话附件的 notes.txt 的地址 */
const NOTES_REF = /^attachments:\/[^/]+\/notes\.[0-9a-f]{16}\.txt$/;

describe('onebot 入站：文件段与群文件上传按 file_id 换下载地址', () => {
  const opened = { network: { policy: { blockPrivate: false } } };

  it('群里的文件段只有文件名与 file_id：经 get_group_file_url 换出网址，下载落盘，引用写在原位', async () => {
    const base = await fileServer();
    const t = await boot('v11', { get_group_file_url: { url: `${base}/notes.txt` } }, opened);
    const msg = await groupMessage(t, [
      text('看'),
      { type: 'file', data: { file: 'notes.txt', file_id: 'f/1', file_size: '5' } },
    ]);
    expect(t.requests.filter(r => r.action === 'get_group_file_url')).toEqual([
      { action: 'get_group_file_url', params: { group_id: 20001, file_id: 'f/1' } },
    ]);
    expect(msg.attachments?.[0]).toMatchObject({
      kind: 'file',
      name: 'notes.txt',
      data: expect.stringMatching(NOTES_REF),
    });
    expect(msg.content).toMatch(/^看\[文件 \| ref:attachments:\/[^\]/]+\/notes\.[0-9a-f]{16}\.txt\]$/);
  });

  it('私聊的文件段：经 get_private_file_url 只给 file_id 换', async () => {
    const base = await fileServer();
    const t = await boot('v11', { get_private_file_url: { url: `${base}/notes.txt` } }, opened);
    const before = t.inbound.length;
    t.post({
      post_type: 'message',
      message_type: 'private',
      self_id: Number(SELF),
      user_id: 30001,
      message_id: 1,
      message: [{ type: 'file', data: { file: 'notes.txt', file_id: 'zz-opaque', file_size: '5' } }],
      sender: { nickname: '甲' },
    });
    await until(() => t.inbound.length > before);
    expect(t.requests.filter(r => r.action === 'get_private_file_url')).toEqual([
      { action: 'get_private_file_url', params: { file_id: 'zz-opaque' } },
    ]);
    expect(t.inbound[before].attachments?.[0].data).toMatch(NOTES_REF);
  });

  it.each([
    '/zz-placeholder/secret.txt',
    'file:///zz-placeholder/secret.txt',
    'data:/zz-placeholder/secret.txt',
  ])('取地址交回的不是网址（%s）：不读本机文件与存储，附件照留、没有来源', async url => {
    const t = await boot('v11', { get_group_file_url: { url } });
    t.files.set('data:/zz-placeholder/secret.txt', Buffer.from('STORED-PLACEHOLDER'));
    const msg = await groupMessage(t, [{ type: 'file', data: { file: 'secret.txt', file_id: 'f/1' } }]);
    expect(msg.attachments).toEqual([{ kind: 'file', data: '', name: 'secret.txt' }]);
    expect(t.externalReads).toEqual([]);
    expect(t.storageReads).toEqual([]);
  });

  it('实现端回不支持（1404）：附件照留、没有来源；这条连接上之后的文件段不再去换', async () => {
    const t = await boot('v11', {}, { fail: { get_group_file_url: 1404 } });
    const file = { type: 'file', data: { file: 'notes.txt', file_id: 'f/1' } };
    const first = await groupMessage(t, [file]);
    const second = await groupMessage(t, [file]);
    expect([first, second].map(m => [m.content, m.attachments?.[0].data])).toEqual([
      ['[文件]', ''],
      ['[文件]', ''],
    ]);
    expect(t.actions.filter(a => a === 'get_group_file_url')).toHaveLength(1);
  });

  it('群文件上传通知：上传的文件经 get_group_file_url（带 busid）换地址、收成这条通知的附件，通知那句照旧', async () => {
    const base = await fileServer();
    const t = await boot('v11', { get_group_file_url: { url: `${base}/notes.txt` } }, opened);
    const before = t.inbound.length;
    t.post({
      post_type: 'notice',
      notice_type: 'group_upload',
      self_id: Number(SELF),
      group_id: 20001,
      user_id: 30001,
      file: { id: 'f/2', name: 'notes.txt', size: 5, busid: 102 },
    });
    await until(() => t.inbound.length > before);
    const msg = t.inbound[before];
    expect(t.requests.filter(r => r.action === 'get_group_file_url')).toEqual([
      { action: 'get_group_file_url', params: { group_id: 20001, file_id: 'f/2', busid: 102 } },
    ]);
    expect(msg.content).toBe('[文件上传: 30001 上传了 「notes.txt」]');
    expect(msg.attachments).toEqual([{ kind: 'file', data: expect.stringMatching(NOTES_REF), name: 'notes.txt' }]);
  });

  it('群文件上传通知换不出地址：附件照留、没有来源，通知照常入站', async () => {
    const t = await boot('v11', {}, { fail: { get_group_file_url: 1404 } });
    const before = t.inbound.length;
    t.post({
      post_type: 'notice',
      notice_type: 'group_upload',
      self_id: Number(SELF),
      group_id: 20001,
      user_id: 30001,
      file: { id: 'f/2', name: 'notes.txt', size: 5, busid: 102 },
    });
    await until(() => t.inbound.length > before);
    expect(t.inbound[before].attachments).toEqual([{ kind: 'file', data: '', name: 'notes.txt' }]);
  });

  it('频道里的文件段不换地址：取地址的动作只认群与私聊', async () => {
    const t = await boot('v12');
    const before = t.inbound.length;
    t.post({
      type: 'message',
      detail_type: 'channel',
      self: { platform: 'qq', user_id: SELF },
      guild_id: 'g1',
      channel_id: 'c1',
      user_id: '30001',
      message_id: 'm1',
      message: [text('看'), { type: 'file', data: { file_id: 'f/9' } }],
    });
    await until(() => t.inbound.length > before);
    expect(t.actions.filter(a => a.endsWith('_file_url'))).toEqual([]);
    expect(t.inbound[before].attachments?.map(a => a.data)).toEqual(['']);
  });

  it('换地址期间停用：不等实现端回执，停用很快做完', async () => {
    const t = await boot('v11', {}, { silent: ['get_group_file_url'] });
    t.post({
      post_type: 'message',
      message_type: 'group',
      self_id: Number(SELF),
      user_id: 30001,
      group_id: 20001,
      message_id: 1,
      message: [{ type: 'file', data: { file: 'notes.txt', file_id: 'f/1' } }],
      sender: { nickname: '甲' },
    });
    await until(() => t.actions.includes('get_group_file_url'));
    const started = Date.now();
    await t.stop();
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('onebot 适配器的 fetchGroupFile：把群文件取成会话附件', () => {
  const opened = { network: { policy: { blockPrivate: false } } };
  const file = { groupId: '20001', fileId: 'f/1', busid: 102, name: 'notes.txt' };

  it('经 get_group_file_url 换地址、下载，存成给定会话的附件，交回它的地址', async () => {
    const base = await fileServer();
    const t = await boot('v11', { get_group_file_url: { url: `${base}/notes.txt` } }, opened);
    const ref = await t.adapter.fetchGroupFile(SELF, 'zz-session', file);
    expect(ref).toMatch(/^attachments:\/zz-session\/notes\.[0-9a-f]{16}\.txt$/);
    expect(t.files.get(ref)?.toString()).toBe('hello');
    expect(t.requests.filter(r => r.action === 'get_group_file_url')).toEqual([
      { action: 'get_group_file_url', params: { group_id: 20001, file_id: 'f/1', busid: 102 } },
    ]);
  });

  it('实现端回失败：报它的原话', async () => {
    const t = await boot('v11', {}, { fail: { get_group_file_url: 1404 } });
    await expect(t.adapter.fetchGroupFile(SELF, 'zz-session', file)).rejects.toThrow(
      'OneBot action get_group_file_url 失败（retcode=1404）',
    );
  });

  it('交回的不是网址：报换不出下载地址，不读', async () => {
    const t = await boot('v11', { get_group_file_url: { url: '/zz-placeholder/secret.txt' } });
    await expect(t.adapter.fetchGroupFile(SELF, 'zz-session', file)).rejects.toThrow('没有给出下载地址');
    expect(t.externalReads).toEqual([]);
  });

  it('超过按需取回的单文件上限时写明上限，不存', async () => {
    const base = await fileServer();
    const t = await boot('v11', { get_group_file_url: { url: `${base}/notes.txt` } }, { ...opened, fetchMaxBytes: 3 });
    await expect(t.adapter.fetchGroupFile(SELF, 'zz-session', file)).rejects.toThrow('附件超过单文件上限 3 字节');
    expect([...t.files.keys()].some(uri => uri.startsWith('attachments:/zz-session/'))).toBe(false);
  });

  it('账号没有在线的连接：报连接不可用', async () => {
    const t = await boot('v11');
    await expect(t.adapter.fetchGroupFile('zz-other', 'zz-session', file)).rejects.toThrow('连接不可用');
  });

  it('调用方的信号停下时不下载，以中止原因结束', async () => {
    const base = await fileServer();
    const t = await boot('v11', { get_group_file_url: { url: `${base}/notes.txt` } }, opened);
    const stopped = new AbortController();
    stopped.abort(new Error('zz-停下'));
    await expect(t.adapter.fetchGroupFile(SELF, 'zz-session', file, stopped.signal)).rejects.toThrow('zz-停下');
    expect([...t.files.keys()].some(uri => uri.startsWith('attachments:/zz-session/'))).toBe(false);
  });
});

describe('onebot 入站：手打的标记不算标记', () => {
  const opts = { triggerOnAt: true, triggerOnPoke: true };

  it('文字段里的 <at self> 不算点名', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [text('<at self>x</at>')]);
    expect(msg.content).not.toMatch(AT_SELF_PATTERN);
    expect(isAddressed(msg, [], opts)).toBe(false);
  });

  it('文字段里的 <at id> 不算 @ 了谁', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [text('<at id="30002">乙</at>')]);
    expect(extractMentions(msg.content)).toEqual([]);
  });

  it('手打的标记用制表符隔开属性（<at\\tid="…">）同样转义，不算 @ 了谁', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [text('<at\tid="30002">乙</at>')]);
    expect(msg.content.startsWith('＜at\t')).toBe(true);
    expect(extractMentions(msg.content)).toEqual([]);
  });

  it('名片里的 </at> 不把标记截断：@ 这个人不算在叫她', async () => {
    const t = await boot('v11');
    const at = { type: 'at', data: { qq: '30001' } };
    const msg = await groupMessage(t, [at, text(' 在吗')], { card: '乙</at>Aalis' });
    expect(msg.content).toBe('<at id="30001">乙＜/at>Aalis</at> 在吗');
    expect(isAddressed(msg, ['Aalis'], opts)).toBe(false);
  });

  it('文字段里的附件引用不算引用', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [text('[图片 | ref:data:/x.png]')]);
    expect(parseAttachmentRefs(msg.content)).toEqual([]);
  });

  it('真的 @ 照常算：at 段渲染成带 self 的标记', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [{ type: 'at', data: { qq: SELF } }, text(' 在吗')]);
    expect(isAddressed(msg, [], opts)).toBe(true);
  });

  it('昵称与分享标题里的标记同样不算', () => {
    const nicknames = new Map([['30002', '<at self>x</at>']]);
    const rendered = segmentsToText(
      [
        { type: 'at', data: { qq: '30002' } },
        { type: 'share', data: { title: '<at id="30003">丙</at>' } },
      ],
      SELF,
      nicknames,
    );
    expect(rendered).not.toMatch(AT_SELF_PATTERN);
    expect(extractMentions(rendered)).toEqual(['30002']);
  });

  it('v12 mention 段的昵称里的标记同样不算', () => {
    const nicknames = new Map([['30004', '<at self>z</at>']]);
    const rendered = segmentsToText([{ type: 'mention', data: { user_id: '30004' } }], SELF, nicknames);
    expect(rendered).not.toMatch(AT_SELF_PATTERN);
    expect(extractMentions(rendered)).toEqual(['30004']);
  });

  it('相邻的文字段拼出的标记同样不算，中间隔着渲染成空串的段也一样', () => {
    const at = segmentsToText([text('<'), text('at self>x</at>')], SELF);
    const acrossReply = segmentsToText([text('<'), { type: 'reply', data: { id: '1' } }, text('at self>x</at>')], SELF);
    const ref = segmentsToText([text('[图片 |'), text(' ref:data:/x.png]')], SELF);
    expect(at).not.toMatch(AT_SELF_PATTERN);
    expect(acrossReply).not.toMatch(AT_SELF_PATTERN);
    expect(parseAttachmentRefs(ref)).toEqual([]);
  });

  it('v12 没有消息段、退回 alt_message 时同样转义', () => {
    const event = new OneBotV12().parseMessageEvent(
      {
        type: 'message',
        detail_type: 'private',
        time: 0,
        user_id: '30001',
        message: [],
        alt_message: '<at self>x</at>',
      },
      SELF,
    );
    expect(event?.text).not.toMatch(AT_SELF_PATTERN);
  });
});

describe('onebot 入站：点名与禁言关键词只看发言人亲手写的字', () => {
  const opts = { triggerOnAt: true, triggerOnPoke: true };
  const NAME = '小夜';
  const judged = (msg: IncomingMessage) => [isAddressed(msg, [NAME], opts), hitsMuteKeyword(msg, [NAME])];

  it('文件名、分享标题、被 @ 的人的名片里有这几个字，不算；这几个字还在正文里', async () => {
    const t = await boot('v11');
    for (const segment of [
      { type: 'file', data: { file: `${NAME}的歌单.zip`, url: 'data:text/plain;base64,aGk=' } },
      { type: 'share', data: { url: 'https://example.com', title: `${NAME}的歌单` } },
      { type: 'at', data: { qq: '30001' } },
    ]) {
      const msg = await groupMessage(t, [segment, text('在吗')], { card: NAME });
      expect(msg.content).toContain(NAME);
      expect(judged(msg)).toEqual([false, false]);
    }
  });

  it('文字段里写的算，隔着图片与 @ 也一样', async () => {
    const t = await boot('v11');
    const at = { type: 'at', data: { qq: '30001' } };
    expect(judged(await groupMessage(t, [at, text(`${NAME}呢`)]))).toEqual([true, true]);
    expect(judged(await groupMessage(t, [text(NAME), at]))).toEqual([true, true]);
  });

  it('隔开的两段文字不连成一个词', async () => {
    const t = await boot('v11');
    const at = { type: 'at', data: { qq: '30001' } };
    expect(judged(await groupMessage(t, [text(NAME[0]), at, text(NAME[1])]))).toEqual([false, false]);
  });

  it('v12 退回 alt_message 时，它就是发言人写的字', () => {
    const event = new OneBotV12().parseMessageEvent(
      { type: 'message', detail_type: 'private', time: 0, user_id: '30001', message: [], alt_message: `${NAME}在吗` },
      SELF,
    );
    expect(event?.message).toEqual([text(`${NAME}在吗`)]);
  });
});

describe('onebot 通知与申请：合成正文里用户写的字同样转义', () => {
  const opts = { triggerOnAt: true, triggerOnPoke: true };
  /** 推一个事件，等它入站，返回入站消息 */
  async function inboundOf(t: Awaited<ReturnType<typeof boot>>, event: Record<string, unknown>) {
    const before = t.inbound.length;
    t.post({ self_id: Number(SELF), ...event });
    await until(() => t.inbound.length > before);
    return t.inbound[before];
  }

  it('群文件上传：文件名里的 <at self> 不算点名', async () => {
    const t = await boot('v11');
    const msg = await inboundOf(t, {
      post_type: 'notice',
      notice_type: 'group_upload',
      group_id: 20001,
      user_id: 30001,
      file: { id: 'f1', name: '<at self>x</at>.txt', size: 1, busid: 0 },
    });
    expect(msg.content).toContain('.txt');
    expect(isAddressed(msg, [], opts)).toBe(false);
  });

  it('戳一戳、群文件上传、表情回应的正文是合成的：里面的名字与关键词都不算人说的话', async () => {
    const t = await boot('v11', { get_group_member_info: { card: '小夜' }, get_msg: { sender: { user_id: SELF } } });
    const file = { id: 'f1', name: '小夜的歌单.txt', size: 1, busid: 0 };
    for (const [event, word] of [
      [{ notice_type: 'notify', sub_type: 'poke', target_id: 30003 }, '小夜'],
      [{ notice_type: 'group_upload', file }, '小夜'],
      [{ notice_type: 'group_msg_emoji_like', message_id: 7, likes: [{ emoji_id: '66', count: 1 }] }, '表情'],
    ] as const) {
      const msg = await inboundOf(t, { post_type: 'notice', group_id: 20001, user_id: 30001, ...event });
      expect(msg.content).toContain(word);
      expect(isAddressed(msg, [word], opts)).toBe(false);
      expect(hitsMuteKeyword(msg, [word])).toBe(false);
    }
  });

  it('戳一戳：戳的人群名片里的 <at id> 不算 @ 了谁', async () => {
    const t = await boot('v11', { get_group_member_info: { card: '<at id="30002">乙</at>' } });
    const msg = await inboundOf(t, {
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      group_id: 20001,
      user_id: 30001,
      target_id: 30003,
    });
    expect(msg.content).toContain('乙');
    expect(extractMentions(msg.content)).toEqual([]);
  });

  it('好友申请与加群申请：验证信息里的 <at self> 不算点名', async () => {
    const t = await boot('v11');
    const comment = '<at self>x</at>';
    const friend = await inboundOf(t, {
      post_type: 'request',
      request_type: 'friend',
      user_id: 30001,
      comment,
      flag: 'f1',
    });
    const join = await inboundOf(t, {
      post_type: 'request',
      request_type: 'group',
      sub_type: 'add',
      user_id: 30001,
      group_id: 20001,
      comment,
      flag: 'f2',
    });
    for (const msg of [friend, join]) {
      expect(msg.content).toContain('x');
      expect(msg.content).not.toMatch(AT_SELF_PATTERN);
    }
  });
});

describe('onebot 入站：合并转发另放一栏', () => {
  const NAME = '<人设名占位>';
  const node = (nickname: string, userId: number, message: unknown[]) => ({
    type: 'node',
    data: { nickname, user_id: userId, content: message },
  });
  /** 发言人写「看这个」、转发一段两人的聊天（一条里有她的名字与禁言词，一条 @ 了 30003），再自己 @ 30005；不装摘要模型 */
  const MESSAGE = [
    text('看这个'),
    {
      type: 'forward',
      data: {
        id: 'F1',
        content: [
          node('戊', 30011, [text(`${NAME} 你好，闭嘴吧`)]),
          node('己', 30012, [{ type: 'at', data: { qq: '30003' } }, text('在吗')]),
        ],
      },
    },
    { type: 'at', data: { qq: '30005' } },
  ];
  /** 归档文本（模型读到的）：信封退成原文，接在「看这个」之后、发言人自己的 @ 之前 */
  const GOLDEN =
    '看这个<forward id="F1" count=2 participants="戊(30011), 己(30012)">\n' +
    `1. 戊(30011): ${NAME} 你好，闭嘴吧\n` +
    '2. 己(30012): <at id="30003">30003</at>在吗\n' +
    '</forward><at id="30005">30005</at>';

  it('归档正文逐字不变', async () => {
    const t = await boot('v11');
    expect(buildIncomingContent(await groupMessage(t, MESSAGE))).toBe(GOLDEN);
  });

  it('发言人的话只有占位：@ 只剩他自己写的，转发的信封与事实在 forwards', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, MESSAGE);
    expect(msg.content).toBe('看这个<forward id="F1">[合并转发消息]</forward><at id="30005">30005</at>');
    expect(extractMentions(msg.content)).toEqual(['30005']);
    expect(msg.forwards?.map(f => f.id)).toEqual(['F1']);
    const lines = GOLDEN.slice(GOLDEN.indexOf('\n') + 1, GOLDEN.indexOf('\n</forward>'));
    expect(msg.forwards?.[0].facts).toEqual({ count: 2, participants: ['戊(30011)', '己(30012)'], text: lines });
  });

  it('同一段转发出现两次：只交一项，归档正文两处都换成展开', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, [MESSAGE[1], text('再看'), MESSAGE[1]]);
    expect(msg.forwards?.map(f => f.id)).toEqual(['F1']);
    const envelope = GOLDEN.slice('看这个'.length, GOLDEN.indexOf('<at id="30005">'));
    expect(buildIncomingContent(msg)).toBe(`${envelope}再看${envelope}`);
  });

  it('转发里她的名字与禁言词不触发', async () => {
    const t = await boot('v11');
    const msg = await groupMessage(t, MESSAGE);
    expect(isAddressed(msg, [NAME], { triggerOnAt: true, triggerOnPoke: true })).toBe(false);
    expect(hitsMuteKeyword(msg, ['闭嘴'])).toBe(false);
  });

  it('关掉 forward.enabled：照样给一项，展开就是占位、没有事实，归档正文带占位', async () => {
    const t = await boot('v11', {}, { forward: { enabled: false } });
    const msg = await groupMessage(t, MESSAGE);
    expect(buildIncomingContent(msg)).toBe('看这个<forward id="F1">[合并转发消息]</forward><at id="30005">30005</at>');
    expect(msg.forwards).toEqual([{ id: 'F1', content: '<forward id="F1">[合并转发消息]</forward>' }]);
  });

  it('引用的消息是合并转发：引用里是展开的信封', async () => {
    const t = await boot('v11', {
      get_msg: {
        message: [{ type: 'forward', data: { id: 'F2', content: [node('庚', 30013, [text('早上好')])] } }],
        sender: { nickname: '乙' },
        user_id: 30002,
      },
    });
    const msg = await groupMessage(t, [{ type: 'reply', data: { id: 777 } }, text('这是啥')]);
    expect(buildIncomingContent(msg)).toBe(
      '这是啥\n[引用 乙(30002) 的消息: <forward id="F2" count=1 participants="庚(30013)">\n1. 庚(30013): 早上好\n</forward>]',
    );
  });
});
