import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { media, sessionAttachments, sessionDirName } from '../../packages/api-media/src/index.js';
import type {} from '../../packages/api-memory/src/index.js'; // declaration merging：memory:clear 钩子类型
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import {
  type IncomingMessage,
  type Message,
  type OutgoingMessage,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// OneBot 收到的附件经会话附件服务存（attachments:/<会话目录>/，元信息记入口 onebot 与发来的人）：消息的附件、正文占位符与存档的
// 附件清单都是存储地址；这条消息交接完之前清理不删（合并转发里的媒体也一样）；交出之前会话删了的不交出、附件不留；删会话
// 清掉它的附件目录。发出的附件同样存成会话附件，已是本会话的会话附件的直接用（语音只有 WAV 的）。存储是临时数据目录上的 storage-local，OneBot 实现端是本地启动的假服务。
// ════════════════════════════════════════════════════════════

type WsSocket = { on(event: 'message', cb: (raw: Buffer) => void): void; send(data: string): void; terminate(): void };
type WsServer = {
  on(event: 'connection', cb: (socket: WsSocket) => void): void;
  once(event: 'listening', cb: () => void): void;
  address(): AddressInfo;
  clients: Set<WsSocket>;
  close(cb: () => void): void;
};
const { WebSocketServer } = createRequire(
  new URL('../../packages/plugin-adapter-onebot/package.json', import.meta.url),
)('ws') as { WebSocketServer: new (opts: { host: string; port: number }) => WsServer };

const SELF = '10000';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
/** 会话附件文件名里的内容哈希 */
const hashOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);
const HASH = hashOf(PNG);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise(r => setTimeout(r, 10));
  }
}

/**
 * 假实现端 + onebot（只装它，不装指令插件）+ 会话管理 + 存档，存储是临时数据目录上的 storage-local。recognize 为真时另登记识图的
 * 媒体服务（合并转发里的媒体要它在才落盘、识别）；hold 是要卡住应答的动作，release 放行；replies 是各动作回的 data（缺省回机器人
 * 账号），post 推一个原始事件
 */
async function boot({
  hold,
  recognize = false,
  replies = {},
}: {
  hold?: string;
  recognize?: boolean;
  replies?: Record<string, unknown>;
} = {}) {
  const base = mkdtempSync(join(tmpdir(), 'aalis-onebot-attachments-'));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const held = deferred();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanups.push(
    () =>
      new Promise<void>(resolve => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  );
  let socket: WsSocket | undefined;
  const actions: string[] = [];
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { echo?: string; action?: string };
      if (req.action) actions.push(req.action);
      const data = (req.action && replies[req.action]) ?? { user_id: SELF };
      const reply = () => ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
      if (req.echo && req.action === hold) void held.promise.then(reply);
      else if (req.echo) reply();
    });
  });

  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  provideHostPaths(app, base);
  const host = app.bind({ provide, events, hooks, sessionManager, messageArchive, memory, sessionAttachments });
  /** 语音转码的次数：转码先建临时目录，这里记一次就抛错，不真的转（附件照原样发） */
  let transcodes = 0;
  host.provide.use(processService, {
    makeTempDir: async () => {
      transcodes++;
      throw new Error('<不转码>');
    },
  } as never);
  if (recognize)
    host.provide.use(media, { recognitionTimeoutMs: 60_000, describeImage: async () => '<一张图>' } as never);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', (msg: IncomingMessage) => void inbound.push(msg));
  await registerNetwork(app);
  await Promise.all([
    app.plugins.register(storageLocalPlugin, {}),
    app.plugins.register(memoryInMemory),
    app.plugins.register(messageArchivePlugin, { debugLogs: false }),
    app.plugins.register(sessionManagerPlugin),
    app.plugins.register(onebotPlugin, {
      connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol: 'v11', selfId: SELF }],
    }),
  ]);
  await pluginsSettled(app);
  const inactive = app.plugins
    .getStatus()
    .filter(p => p.state !== 'active')
    .map(p => `${p.instanceId}: ${p.state}`);
  expect(inactive).toEqual([]);
  await until(() => socket !== undefined && actions.includes('get_login_info'));

  const groupMessage = (id: number, message: unknown[]) =>
    socket?.send(
      JSON.stringify({
        time: 0,
        post_type: 'message',
        message_type: 'group',
        sub_type: 'normal',
        self_id: Number(SELF),
        user_id: 30001,
        group_id: 20001,
        message_id: id,
        message,
        raw_message: '',
        sender: { user_id: 30001, nickname: '<占位昵称>' },
      }),
    );
  /** 实现端推一条带图的群消息；replying 为真时它还引用了一条（适配器交出之前取被引用的那条） */
  function sendImage(replying = false): void {
    const image = { type: 'image', data: { file: 'a.png', url: `data:image/png;base64,${PNG.toString('base64')}` } };
    groupMessage(1, replying ? [{ type: 'reply', data: { id: '99' } }, image] : [image]);
  }
  async function next(send: () => void): Promise<IncomingMessage> {
    const before = inbound.length;
    send();
    await until(() => inbound.length > before);
    return inbound[inbound.length - 1] as IncomingMessage;
  }
  /** 一条群消息，只有一段内嵌了节点的合并转发，节点里一张不带文件名的图 */
  const sendForward = () => {
    const image = { type: 'image', data: { url: `data:image/png;base64,${PNG.toString('base64')}` } };
    const content = [{ type: 'node', data: { nickname: '<乙>', user_id: '30002', content: [image] } }];
    groupMessage(2, [{ type: 'forward', data: { id: 'F1', content } }]);
  };
  /** 会话目录在磁盘上的位置与里面的文件名 */
  const dirOf = (sessionId: string) => join(base, 'attachments', sessionDirName(sessionId));
  const listed = (sessionId: string) => (existsSync(dirOf(sessionId)) ? readdirSync(dirOf(sessionId)).sort() : []);
  const clear = (sessionId: string) =>
    host.hooks.use.run('memory:clear', { scope: 'session', sessionId, types: ['image'], results: [] });
  return {
    base,
    host,
    dirOf,
    listed,
    clear,
    pushImage: () => next(sendImage),
    pushForward: () => next(sendForward),
    sendImage,
    actions,
    inbound,
    transcodes: () => transcodes,
    release: () => held.resolve(),
    post: (event: Record<string, unknown>) => socket?.send(JSON.stringify({ time: 0, ...event })),
  };
}

describe('onebot 收发的附件存成会话附件', () => {
  it('落在 attachments:/<会话目录>/：消息的附件、正文占位符与存档的附件清单都是存储地址，元信息记入口与发来的人', async () => {
    const { host, dirOf, listed, pushImage } = await boot();
    const msg = await pushImage();
    const landed = `attachments:/${sessionDirName(msg.sessionId)}/a.${HASH}.png`;
    expect(msg.attachments?.[0]?.data).toBe(landed);
    expect(msg.content).toContain(`ref:${landed}]`);
    expect(listed(msg.sessionId)).toEqual(['README.txt', `a.${HASH}.png`, `a.${HASH}.png.json`]);
    expect(JSON.parse(readFileSync(join(dirOf(msg.sessionId), `a.${HASH}.png.json`), 'utf8'))).toEqual({
      name: 'a.png',
      size: PNG.byteLength,
      kind: 'image',
      format: 'PNG',
      from: 'onebot',
      sender: '30001',
      receivedAt: expect.any(Number),
    });

    await host.messageArchive.use.archiveIncoming(msg);
    const [saved] = (await host.memory.use.getHistory(msg.sessionId, 10)) as Message[];
    expect(saved.content).toContain(`ref:${landed}]`);
    expect(saved.metadata?.[WellKnownMetadataKeys.Attachments]).toEqual([
      { kind: 'image', name: 'a.png', ref: landed },
    ]);
  });

  it('发出去的附件同样存成会话附件：元信息记入口 onebot，没有发来的人', async () => {
    const { host, dirOf, listed, pushImage, actions } = await boot();
    const { sessionId } = await pushImage();
    const sent = Buffer.concat([PNG, Buffer.from([1])]);
    const hash = hashOf(sent);
    const out: OutgoingMessage = {
      sessionId,
      platform: 'onebot',
      content: '',
      source: 'agent',
      attachments: [{ kind: 'image', data: `data:image/png;base64,${sent.toString('base64')}`, name: 'b.png' }],
    };
    await host.events.use.emit('outbound:message', out);
    expect(await out.delivery).toEqual({ ok: true });
    expect(actions).toContain('send_group_msg');
    expect(listed(sessionId)).toContain(`b.${hash}.png`);
    expect(JSON.parse(readFileSync(join(dirOf(sessionId), `b.${hash}.png.json`), 'utf8'))).toEqual({
      name: 'b.png',
      size: sent.byteLength,
      kind: 'image',
      format: 'PNG',
      from: 'onebot',
      receivedAt: expect.any(Number),
    });
  });

  it('发的已是本会话的会话附件（这个会话的附件目录里、附件的写法）：直接用它发，不读出来重存，元信息不动、不多出一份', async () => {
    const { host, dirOf, listed, pushImage, actions } = await boot();
    const { sessionId } = await pushImage();
    const landed = `attachments:/${sessionDirName(sessionId)}/a.${HASH}.png`;
    const files = listed(sessionId);
    const meta = readFileSync(join(dirOf(sessionId), `a.${HASH}.png.json`), 'utf8');
    const out: OutgoingMessage = {
      sessionId,
      platform: 'onebot',
      content: '',
      source: 'agent',
      // 重存的话，带原文件名的那份改写元信息（换成没有发来的人），不带的多出一份 image.<内容哈希>.png
      attachments: [
        { kind: 'image', data: landed, name: 'a.png' },
        { kind: 'image', data: landed },
      ],
    };
    await host.events.use.emit('outbound:message', out);
    expect(await out.delivery).toEqual({ ok: true });
    expect(actions.filter(action => action === 'send_group_msg')).toHaveLength(2);
    expect(out.attachments?.map(att => att.data)).toEqual([landed, landed]);
    expect(listed(sessionId)).toEqual(files);
    expect(readFileSync(join(dirOf(sessionId), `a.${HASH}.png.json`), 'utf8')).toBe(meta);
  });

  it('别的会话的附件与本会话目录里不是附件写法的文件（说明）照旧存一份进本会话再发', async () => {
    const { host, dirOf, listed, pushImage } = await boot();
    const { sessionId } = await pushImage();
    const dir = `attachments:/${sessionDirName(sessionId)}`;
    const other = Buffer.concat([PNG, Buffer.from([2])]);
    // 别的会话的目录名以本会话的目录名开头：按前缀判会把它当成本会话的
    const elsewhere = await host.sessionAttachments.use.write(
      `${sessionId}0`,
      { kind: 'image', bytes: other, name: 'c.png' },
      { from: 'webui' },
    );
    const readme = hashOf(readFileSync(join(dirOf(sessionId), 'README.txt')));
    const out: OutgoingMessage = {
      sessionId,
      platform: 'onebot',
      content: '',
      source: 'agent',
      attachments: [
        { kind: 'image', data: elsewhere, name: 'c.png' },
        { kind: 'file', data: `${dir}/README.txt`, name: 'README.txt' },
      ],
    };
    await host.events.use.emit('outbound:message', out);
    expect(await out.delivery).toEqual({ ok: true });
    expect(out.attachments?.map(att => att.data)).toEqual([
      `${dir}/c.${hashOf(other)}.png`,
      `${dir}/README.${readme}.txt`,
    ]);
    expect(listed(sessionId)).toEqual(expect.arrayContaining([`c.${hashOf(other)}.png`, `README.${readme}.txt`]));
  });

  it('语音照旧按要不要转码走：本会话的附件里元信息记着 WAV 的直接用；别的格式与没有元信息的照样转码', async () => {
    const { host, dirOf, pushImage, transcodes } = await boot();
    const { sessionId } = await pushImage();
    const wav = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVE', 'latin1'), Buffer.alloc(32)]);
    const mp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]), Buffer.alloc(32)]);
    const write = (bytes: Buffer, name: string) =>
      host.sessionAttachments.use.write(sessionId, { kind: 'audio', bytes, name }, { from: 'webui' });
    const send = async (data: string) => {
      const out: OutgoingMessage = {
        sessionId,
        platform: 'onebot',
        content: '',
        source: 'agent',
        attachments: [{ kind: 'audio', data }],
      };
      await host.events.use.emit('outbound:message', out);
      expect(await out.delivery).toEqual({ ok: true });
    };
    await send(await write(wav, 'v.wav'));
    expect(transcodes(), 'WAV 直接用').toBe(0);
    await send(await write(mp3, 'm.mp3'));
    expect(transcodes(), 'MP3 照样转码').toBe(1);
    // 不经会话附件服务写下的没有元信息，判不出格式
    const bare = `w.${hashOf(wav)}.wav`;
    writeFileSync(join(dirOf(sessionId), bare), wav);
    await send(`attachments:/${sessionDirName(sessionId)}/${bare}`);
    expect(transcodes(), '没有元信息的照样转码').toBe(2);
  });

  it('清理时这条还在路上（网关还没交接完）：它的附件不删；交接完了照常删，没有附件剩下的目录连同说明删掉', async () => {
    const { dirOf, listed, clear, pushImage } = await boot();
    const msg = await pushImage();
    await clear(msg.sessionId);
    expect(listed(msg.sessionId), '还在路上').toContain(`a.${HASH}.png`);
    msg.handedOver = Date.now();
    await clear(msg.sessionId);
    expect(existsSync(dirOf(msg.sessionId)), '交接完了').toBe(false);
  });

  it('清理时这条还在路上：合并转发里落盘的媒体与直接收到的附件一样不删；交接完了照常删', async () => {
    const { dirOf, listed, clear, pushForward } = await boot({ recognize: true });
    const msg = await pushForward();
    expect(listed(msg.sessionId), '转发里的图落了盘').toContain(`image.${HASH}.png`);
    await clear(msg.sessionId);
    expect(listed(msg.sessionId), '还在路上').toContain(`image.${HASH}.png`);
    msg.handedOver = Date.now();
    await clear(msg.sessionId);
    expect(existsSync(dirOf(msg.sessionId)), '交接完了').toBe(false);
  });

  it('交出之前（取被引用的那条期间）删了这个会话：这一条不交出，存下的附件不留', async () => {
    const { host, dirOf, pushImage, sendImage, actions, inbound, release } = await boot({ hold: 'get_msg' });
    const { sessionId } = await pushImage();
    const before = inbound.length;
    sendImage(true);
    await until(() => actions.includes('get_msg'));
    await host.sessionManager.use.deleteSession(sessionId);
    release();
    // 交出的话会在取完被引用的那条之后很快到：等一会儿没到即不交出
    await until(() => inbound.length > before, 300).catch(() => {});
    expect(inbound.length, '删除之前收到的这一条不交出').toBe(before);
    expect(existsSync(dirOf(sessionId)), '附件不留').toBe(false);
  });

  it('群文件上传：交出之前（换下载地址期间）删了这个会话：这条通知不交出，存下的附件不留', async () => {
    const { host, dirOf, pushImage, post, actions, inbound, release } = await boot({
      hold: 'get_group_file_url',
      replies: { get_group_file_url: { url: `data:text/plain;base64,${Buffer.from('hello').toString('base64')}` } },
    });
    const { sessionId } = await pushImage();
    const before = inbound.length;
    post({
      post_type: 'notice',
      notice_type: 'group_upload',
      self_id: Number(SELF),
      group_id: 20001,
      user_id: 30002,
      file: { id: 'f/2', name: 'notes.txt', size: 5, busid: 102 },
    });
    await until(() => actions.includes('get_group_file_url'));
    await host.sessionManager.use.deleteSession(sessionId);
    release();
    // 交出的话会在换完地址、存完附件之后很快到：等一会儿没到即不交出
    await until(() => inbound.length > before, 300).catch(() => {});
    expect(inbound.length, '删除之前收到的这一条不交出').toBe(before);
    expect(existsSync(dirOf(sessionId)), '附件不留').toBe(false);
  });

  it('不装指令插件也清：删会话后它的附件目录整个删掉（还在路上的那条之后按代号放掉，附件不留）', async () => {
    const { base, host, pushImage } = await boot();
    const { sessionId } = await pushImage();
    expect(host.sessionManager.use.getSession(sessionId)).toBeDefined();
    await host.sessionManager.use.deleteSession(sessionId);
    expect(readdirSync(join(base, 'attachments'))).toEqual([]);
  });
});
