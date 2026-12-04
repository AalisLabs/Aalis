import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { inboundMedia, media, sessionDirName, sessionMediaUri } from '../../packages/api-media/src/index.js';
import type {} from '../../packages/api-memory/src/index.js'; // declaration merging：memory:clear 钩子类型
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { App, type LifecycleCap, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { localize, resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { silentLogger } from '../fixtures/authority.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 会话媒体的目录约定（api-media 的 session-media）：写入方各用自己的子目录 `data:/<种类目录>/<会话目录>/<写入方>/`，
// 交出完整的存储地址；谁写的谁清，/clear 与删会话经 memory:clear 各清自己的子目录里的文件（空了的目录一并收掉），每种一行、标 type，
// 别的写入方（第三方）的子目录不动。存储是临时数据目录上的 storage-local，OneBot 实现端是本地启动的假服务。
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

const renders = vi.hoisted(() => ({ png: new Uint8Array(0), frames: [] as Uint8Array[] }));
vi.mock(import('../../packages/util-chromium/src/index.js'), async importOriginal => ({
  ...(await importOriginal()),
  OfflineRenderer: class {
    renderPng = async () => renders.png;
    renderFrames = async () => ({ frames: renders.frames, durationMs: 1000, animationCount: 1 });
    dispose = async () => {};
  } as never,
}));

const SELF = '10000';
const GROUP = `onebot:${SELF}:group:20001`;
const GROUP_DIR = 'onebot_10000_group_20001';
const OTHER_DIR = 'onebot_10000_group_20002';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 临时数据目录：data 根在它的 state/ 下 */
function home(): { base: string; state: (...parts: string[]) => string } {
  const base = mkdtempSync(join(tmpdir(), 'aalis-session-media-'));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  return { base, state: (...parts) => join(base, 'state', ...parts) };
}

/** 在 data 根下放一个文件（相对 state/ 的路径） */
function seed(state: (...parts: string[]) => string, path: string): void {
  const file = state(...path.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, PNG);
}

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise(r => setTimeout(r, 10));
  }
}

describe('会话目录名（sessionDirName）', () => {
  it('`:`、`/`、`\\`、`..` 与前导点换成 `_`；空 id 抛错', () => {
    expect(sessionDirName(GROUP)).toBe(GROUP_DIR);
    expect(sessionDirName('a/b\\c')).toBe('a_b_c');
    expect(sessionDirName('.x..y')).toBe('_x_y');
    expect(() => sessionDirName('')).toThrow();
  });
});

describe('收到的消息的附件（inboundMedia）', () => {
  it('存下之后、这条消息交接完之前清理不删；交接完的、不交了的、删了会话的照常删；按内容寻址，同样的内容同一个地址', async () => {
    // 各会话目录里另放一份别的写入方的：清理不动它
    const theirs = [GROUP, 'onebot:10000:group:20002'].map(id => `${sessionMediaUri('image', id, 'other')}/x.png`);
    const files: MemoryFiles = new Map(theirs.map(uri => [uri, '<别人的>']));
    const storage = memoryStorage(files);
    const media = inboundMedia('w');
    const ours = () => [...files.keys()].filter(key => key.includes('/w/')).sort();
    const sent = media.receive(storage, GROUP);
    const uri = await sent.store('image', Buffer.from('<一>'), 'png');
    expect(uri).toBe(
      `${sessionMediaUri('image', GROUP, 'w')}/${createHash('sha256').update('<一>').digest('hex').slice(0, 16)}.png`,
    );
    const message: IncomingMessage = { sessionId: GROUP, platform: 'onebot', content: '' };
    await sent.handOver(message);
    const given = media.receive(storage, GROUP);
    const givenUp = await given.store('image', Buffer.from('<二>'), 'png');
    given.dropped();
    const other = media.receive(storage, 'onebot:10000:group:20002');
    const elsewhere = await other.store('image', Buffer.from('<三>'), 'png');

    expect(await media.clear(storage, 'image', GROUP)).toBe(1);
    expect(ours()).toEqual([elsewhere, uri].sort());
    expect(givenUp).not.toBe(uri);
    message.handedOver = Date.now();
    expect(await media.clear(storage, 'image')).toBe(1);
    expect(ours()).toEqual([elsewhere]);
    media.forget('onebot:10000:group:20002');
    expect(await media.clear(storage, 'image')).toBe(1);
    expect(ours()).toEqual([]);
    expect([...files.keys()].sort()).toEqual([...theirs].sort());
  });
});

describe('收到的消息的附件：清理与在路上的附件同时进行', () => {
  /** 内存存储，list 与 delete 可以各在一个地址上卡住，等 release 放行 */
  function gated(files: MemoryFiles) {
    const storage = memoryStorage(files);
    const gates = new Map<
      string,
      { reached: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> }
    >();
    const hold = (op: 'list' | 'delete', uri: string) => {
      const gate = { reached: deferred<void>(), release: deferred<void>() };
      gates.set(`${op} ${uri}`, gate);
      return { reached: gate.reached.promise, release: () => gate.release.resolve() };
    };
    const pass = async (op: 'list' | 'delete', uri: string) => {
      const gate = gates.get(`${op} ${uri}`);
      if (!gate) return;
      gates.delete(`${op} ${uri}`);
      gate.reached.resolve();
      await gate.release.promise;
    };
    return {
      hold,
      storage: {
        ...storage,
        list: async (uri: string) => {
          await pass('list', uri);
          return storage.list(uri);
        },
        delete: async (uri: string) => {
          await pass('delete', uri);
          return storage.delete(uri);
        },
      } as typeof storage,
    };
  }
  const dir = sessionMediaUri('image', GROUP, 'w');
  const handedOver = (): IncomingMessage => ({
    sessionId: GROUP,
    platform: 'onebot',
    content: '',
    handedOver: Date.now(),
  });

  it('清理列完目录、删之前存下的一份：这一份不删', async () => {
    const files: MemoryFiles = new Map();
    const { storage, hold } = gated(files);
    const media = inboundMedia('w');
    const old = media.receive(storage, GROUP);
    await old.store('image', Buffer.from('<旧>'), 'png');
    await old.handOver(handedOver());
    const deleting = hold('delete', `${dir}/${createHash('sha256').update('<旧>').digest('hex').slice(0, 16)}.png`);
    const listed = hold('delete', dir);
    const clearing = media.clear(storage, 'image', GROUP);
    await Promise.race([deleting.reached, listed.reached]);
    const fresh = await media.receive(storage, GROUP).store('image', Buffer.from('<新>'), 'png');
    deleting.release();
    listed.release();
    await clearing;
    expect([...files.keys()]).toEqual([fresh]);
  });

  it('清理开始之后、列目录之前存下的一份：这一份不删', async () => {
    const files: MemoryFiles = new Map();
    const { storage, hold } = gated(files);
    const media = inboundMedia('w');
    const old = media.receive(storage, GROUP);
    const stale = await old.store('image', Buffer.from('<旧>'), 'png');
    await old.handOver(handedOver());
    const listing = hold('list', dir);
    const clearing = media.clear(storage, 'image', GROUP);
    await listing.reached;
    const fresh = await media.receive(storage, GROUP).store('image', Buffer.from('<新>'), 'png');
    listing.release();
    expect(await clearing).toBe(1);
    expect(files.has(stale)).toBe(false);
    expect([...files.keys()]).toEqual([fresh]);
  });

  it('清理正在删的那一份，同样的内容又收到一份：等删完再写，写下的这一份在', async () => {
    const files: MemoryFiles = new Map();
    const { storage, hold } = gated(files);
    const media = inboundMedia('w');
    const old = media.receive(storage, GROUP);
    const uri = await old.store('image', Buffer.from('<同一张>'), 'png');
    await old.handOver(handedOver());
    const deleting = hold('delete', uri);
    const clearing = media.clear(storage, 'image', GROUP);
    await deleting.reached;
    const storing = media.receive(storage, GROUP).store('image', Buffer.from('<同一张>'), 'png');
    // 算完内容哈希、到了要写的那一步，删的那一份还没删完
    await new Promise(resolve => setTimeout(resolve, 20));
    deleting.release();
    expect(await storing).toBe(uri);
    await clearing;
    expect(files.has(uri)).toBe(true);
  });
});

describe('收到的消息的附件：交出时核会话的代号', () => {
  it('收到之后会话删过（代号变了）：不交出，存下的附件删掉；代号没变的照常交出；没给代号的不核', async () => {
    const files: MemoryFiles = new Map();
    const storage = memoryStorage(files);
    const media = inboundMedia('w');
    let generation = 0;
    const generationOf = () => generation;
    const message = (): IncomingMessage => ({ sessionId: GROUP, platform: 'onebot', content: '' });

    const kept = media.receive(storage, GROUP, generationOf);
    const keptUri = await kept.store('image', Buffer.from('<没删>'), 'png');
    expect(await kept.handOver(message())).toBe(true);

    const stale = media.receive(storage, GROUP, generationOf);
    const staleUri = await stale.store('image', Buffer.from('<删了>'), 'png');
    generation = 1;
    expect(await stale.handOver(message())).toBe(false);
    expect(files.has(staleUri)).toBe(false);
    expect(files.has(keptUri)).toBe(true);

    const unchecked = media.receive(storage, GROUP);
    await unchecked.store('image', Buffer.from('<不核>'), 'png');
    generation = 2;
    expect(await unchecked.handOver(message())).toBe(true);
  });
});

describe('收到的消息的附件：删除之前收到的与之后收到的同样内容', () => {
  it('删除之前收到的那条不交出、删它的附件时，删除之后收到的一条存着同一份（同样的内容同一个地址）：这一份留着', async () => {
    const files: MemoryFiles = new Map();
    const storage = memoryStorage(files);
    const media = inboundMedia('w');
    let generation = 0;
    const generationOf = () => generation;
    const message = (): IncomingMessage => ({ sessionId: GROUP, platform: 'onebot', content: '' });

    const before = media.receive(storage, GROUP, generationOf);
    await before.store('image', Buffer.from('<同一张>'), 'png');
    generation = 1;
    const after = media.receive(storage, GROUP, generationOf);
    const uri = await after.store('image', Buffer.from('<同一张>'), 'png');
    expect(await before.handOver(message())).toBe(false);
    expect(files.has(uri)).toBe(true);
    expect(await after.handOver(message())).toBe(true);
  });

  it('删除之前收到的那条正在删它的附件，删除之后收到的一条正好存同一份：等删完再写，这一份在', async () => {
    const files: MemoryFiles = new Map();
    const storage = memoryStorage(files);
    const gate = deferred<void>();
    const slow = { ...storage, delete: (target: string) => gate.promise.then(() => storage.delete(target)) };
    const media = inboundMedia('w');
    let generation = 0;
    const generationOf = () => generation;
    const message = (): IncomingMessage => ({ sessionId: GROUP, platform: 'onebot', content: '' });
    const before = media.receive(slow, GROUP, generationOf);
    const uri = await before.store('image', Buffer.from('<同一张>'), 'png');
    generation = 1;
    const dropping = before.handOver(message());
    const storing = media.receive(storage, GROUP, generationOf).store('image', Buffer.from('<同一张>'), 'png');
    // 算完内容哈希、到了要写的那一步，删的那一份还没删完
    await new Promise(resolve => setTimeout(resolve, 20));
    gate.resolve();
    expect(await dropping).toBe(false);
    expect(await storing).toBe(uri);
    expect(files.has(uri)).toBe(true);
  });
});

describe('收到的消息的附件：删会话期间收到的新一代', () => {
  it('删会话的事件到时，删除开始（换代）之后收到的消息还在路上：forget 不放掉它，接着的清理不删它的附件；删除之前那一代的照常删', async () => {
    const files: MemoryFiles = new Map();
    const storage = memoryStorage(files);
    const media = inboundMedia('w');
    let generation = 0;
    const generationOf = () => generation;
    const message = (): IncomingMessage => ({ sessionId: GROUP, platform: 'onebot', content: '' });
    const before = media.receive(storage, GROUP, generationOf);
    const stale = await before.store('image', Buffer.from('<删除之前>'), 'png');
    expect(await before.handOver(message())).toBe(true);
    generation = 1;
    const after = media.receive(storage, GROUP, generationOf);
    const fresh = await after.store('image', Buffer.from('<删除之后>'), 'png');
    expect(await after.handOver(message())).toBe(true);
    media.forget(GROUP);
    await media.clear(storage, 'image', GROUP);
    expect(files.has(stale), '删除之前那一代的').toBe(false);
    expect(files.has(fresh), '删除之后收到的').toBe(true);
  });
});

describe('收空目录与写入互斥', () => {
  it('清理收目录时（列完、删之前）要往这个会话目录里写的一份：等收完再写，写下的这一份在', async () => {
    const { base, state } = home();
    const app = new App({ logLevel: 'error' });
    cleanups.push(() => app.stop());
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {});
    const local = app.bind({ storage }).storage.use;
    const writerDir = sessionMediaUri('image', GROUP, 'w');
    const reached = deferred<void>();
    const release = deferred<void>();
    const gated = {
      list: (uri: string) => local.list(uri),
      writeFile: (uri: string, data: string | Buffer) => local.writeFile(uri, data),
      delete: async (uri: string) => {
        if (uri === writerDir) {
          reached.resolve();
          await release.promise;
        }
        return local.delete(uri);
      },
    };
    const media = inboundMedia('w');
    const old = media.receive(gated, GROUP);
    await old.store('image', Buffer.from('<旧>'), 'png');
    await old.handOver({ sessionId: GROUP, platform: 'onebot', content: '', handedOver: Date.now() });
    const clearing = media.clear(gated, 'image', GROUP);
    await reached.promise;
    const storing = media.receive(gated, GROUP).store('image', Buffer.from('<新>'), 'png');
    await new Promise(resolve => setTimeout(resolve, 20));
    release.resolve();
    const fresh = await storing;
    await clearing;
    expect(existsSync(state(...fresh.slice('data:/'.length).split('/')))).toBe(true);
  });

  it('清理收目录时有一份正在写（目录已建好、文件还没写下）：这一次不收，写下的这一份在', async () => {
    const { base, state } = home();
    const app = new App({ logLevel: 'error' });
    cleanups.push(() => app.stop());
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugin(storageLocalPlugin, {});
    const local = app.bind({ storage }).storage.use;
    const reached = deferred<void>();
    const release = deferred<void>();
    let hold = false;
    // 写入先建目录再写：在两步之间停住，这时把目录删掉的话文件写不进去
    const gated = {
      list: (uri: string) => local.list(uri),
      delete: (uri: string) => local.delete(uri),
      writeFile: async (uri: string, data: string | Buffer) => {
        const file = state(...uri.slice('data:/'.length).split('/'));
        mkdirSync(dirname(file), { recursive: true });
        if (hold) {
          reached.resolve();
          await release.promise;
        }
        writeFileSync(file, data);
      },
    };
    const media = inboundMedia('w');
    const old = media.receive(gated, GROUP);
    await old.store('image', Buffer.from('<旧>'), 'png');
    await old.handOver({ sessionId: GROUP, platform: 'onebot', content: '', handedOver: Date.now() });
    hold = true;
    const storing = media.receive(gated, GROUP).store('image', Buffer.from('<新>'), 'png');
    await reached.promise;
    expect(await media.clear(gated, 'image', GROUP)).toBe(1);
    release.resolve();
    const fresh = await storing;
    expect(existsSync(state(...fresh.slice('data:/'.length).split('/')))).toBe(true);
  });
});

describe('onebot 入站附件落进自己的子目录', () => {
  /**
   * 假实现端 + onebot（只装它，不装指令插件）+ 会话管理 + 存档；push 推一条带图的群消息，等它进了 inbound:message。recognize 为真时
   * 另登记识图的媒体服务（合并转发里的媒体要它在才落盘、识别）
   */
  async function boot({ hold, recognize = false }: { hold?: string; recognize?: boolean } = {}) {
    const { base, state } = home();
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
        const reply = () =>
          ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: SELF }, echo: req.echo }));
        if (req.echo && req.action === hold) void held.promise.then(reply);
        else if (req.echo) reply();
      });
    });

    const app = new App({ logLevel: 'error' });
    cleanups.push(() => app.stop());
    await registerHubs(app);
    provideGateway(app);
    provideHostPaths(app, base);
    const host = app.bind({ provide, events, hooks, sessionManager, messageArchive, memory });
    host.provide.use(processService, {} as never);
    if (recognize) host.provide.use(media, { describeImage: async () => '<一张图>' } as never);
    const inbound: IncomingMessage[] = [];
    host.events.use.on('inbound:message', (msg: IncomingMessage) => void inbound.push(msg));
    await registerNetwork(app);
    await Promise.all([
      app.plugin(storageLocalPlugin, {}),
      app.plugin(memoryInMemory),
      app.plugin(messageArchivePlugin, { debugLogs: false }),
      app.plugin(sessionManagerPlugin),
      app.plugin(onebotPlugin, {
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

    /** 实现端推一条带图的群消息；replying 为真时它还引用了一条（适配器交出之前取被引用的那条） */
    function sendImage(replying = false): void {
      const image = { type: 'image', data: { file: 'a.png', url: `data:image/png;base64,${PNG.toString('base64')}` } };
      socket?.send(
        JSON.stringify({
          time: 0,
          post_type: 'message',
          message_type: 'group',
          sub_type: 'normal',
          self_id: Number(SELF),
          user_id: 30001,
          group_id: 20001,
          message_id: 1,
          message: replying ? [{ type: 'reply', data: { id: '99' } }, image] : [image],
          raw_message: '',
          sender: { user_id: 30001, nickname: '<占位昵称>' },
        }),
      );
    }
    async function pushImage(): Promise<IncomingMessage> {
      const before = inbound.length;
      sendImage();
      await until(() => inbound.length > before);
      return inbound[inbound.length - 1] as IncomingMessage;
    }
    /** 实现端推一条群消息，只有一段内嵌了节点的合并转发，节点里一张图；等它进了 inbound:message */
    async function pushForward(): Promise<IncomingMessage> {
      const before = inbound.length;
      const image = { type: 'image', data: { url: `data:image/png;base64,${PNG.toString('base64')}` } };
      const content = [{ type: 'node', data: { nickname: '<乙>', user_id: '30002', content: [image] } }];
      socket?.send(
        JSON.stringify({
          time: 0,
          post_type: 'message',
          message_type: 'group',
          sub_type: 'normal',
          self_id: Number(SELF),
          user_id: 30001,
          group_id: 20001,
          message_id: 2,
          message: [{ type: 'forward', data: { id: 'F1', content } }],
          raw_message: '',
          sender: { user_id: 30001, nickname: '<占位昵称>' },
        }),
      );
      await until(() => inbound.length > before);
      return inbound[inbound.length - 1] as IncomingMessage;
    }
    return { state, host, pushImage, pushForward, sendImage, actions, inbound, release: () => held.resolve() };
  }

  /** 这张图落在会话 sessionId 的目录里的存储地址：会话 id 由会话管理给（找或建），目录名按它算 */
  const landedIn = (sessionId: string) =>
    `data:/images/${sessionDirName(sessionId)}/onebot/${createHash('sha256').update(PNG).digest('hex').slice(0, 16)}.png`;

  it('落在 data:/images/<会话目录>/onebot/：消息的附件、正文占位符与存档的附件清单都是存储地址', async () => {
    const { state, host, pushImage } = await boot();
    const msg = await pushImage();
    const landed = landedIn(msg.sessionId);
    expect(msg.attachments?.[0]?.data).toBe(landed);
    expect(msg.content).toContain(`ref:${landed}]`);
    expect(readdirSync(state('images', sessionDirName(msg.sessionId), 'onebot'))).toHaveLength(1);

    await host.messageArchive.use.archiveIncoming(msg);
    const [saved] = (await host.memory.use.getHistory(msg.sessionId, 10)) as Message[];
    expect(saved.content).toContain(`ref:${landed}]`);
    expect(saved.metadata?.[WellKnownMetadataKeys.Attachments]).toEqual([
      { kind: 'image', name: 'a.png', ref: landed },
    ]);
  });

  it('清消息历史时这条还在路上（网关还没交接完）：它的附件不删；交接完了照常删，空了的目录一并收掉', async () => {
    const { state, host, pushImage } = await boot();
    const msg = await pushImage();
    const dir = sessionDirName(msg.sessionId);
    const clear = () =>
      host.hooks.use.run('memory:clear', { scope: 'session', sessionId: msg.sessionId, types: ['image'], results: [] });
    await clear();
    expect(readdirSync(state('images', dir, 'onebot')), '还在路上').toHaveLength(1);
    msg.handedOver = Date.now();
    await clear();
    expect(existsSync(state('images', dir)), '交接完了').toBe(false);
  });

  it('清消息历史时这条还在路上：合并转发里落盘的媒体与直接收到的附件一样不删；交接完了照常删', async () => {
    const { state, host, pushForward } = await boot({ recognize: true });
    const msg = await pushForward();
    const dir = sessionDirName(msg.sessionId);
    expect(readdirSync(state('images', dir, 'onebot')), '转发里的图落了盘').toHaveLength(1);
    const clear = () =>
      host.hooks.use.run('memory:clear', { scope: 'session', sessionId: msg.sessionId, types: ['image'], results: [] });
    await clear();
    expect(readdirSync(state('images', dir, 'onebot')), '还在路上').toHaveLength(1);
    msg.handedOver = Date.now();
    await clear();
    expect(existsSync(state('images', dir)), '交接完了').toBe(false);
  });

  it('交出之前（取被引用的那条期间）删了这个会话：这一条不交出，存下的附件不留', async () => {
    const { state, host, pushImage, sendImage, actions, inbound, release } = await boot({ hold: 'get_msg' });
    const { sessionId } = await pushImage();
    const before = inbound.length;
    sendImage(true);
    await until(() => actions.includes('get_msg'));
    await host.sessionManager.use.deleteSession(sessionId);
    release();
    // 交出的话会在取完被引用的那条之后很快到：等一会儿没到即不交出
    await until(() => inbound.length > before, 300).catch(() => {});
    expect(inbound.length, '删除之前收到的这一条不交出').toBe(before);
    expect(existsSync(state(...landedIn(sessionId).slice('data:/'.length).split('/'))), '附件不留').toBe(false);
  });

  it('不装指令插件也清：删会话后它的 onebot 子目录里的文件都删掉，子目录与会话目录空了一并收掉（还在路上的那条之后按代号放掉，附件不留）', async () => {
    const { state, host, pushImage } = await boot();
    const { sessionId } = await pushImage();
    expect(host.sessionManager.use.getSession(sessionId)).toBeDefined();
    await host.sessionManager.use.deleteSession(sessionId);
    expect(existsSync(state('images', sessionDirName(sessionId)))).toBe(false);
    expect(readdirSync(state('images'))).toEqual([]);
  });
});

describe('/clear 的附件清理归写入方', () => {
  /**
   * 两个 onebot 实例、媒体识别与绘图，存储是 storage-local；预先放好两个会话里各家写的文件与一个第三方写入方的子目录。
   * clear 直接跑 memory:clear（与 /clear、删会话同一条路），回结果行
   */
  async function world() {
    const { base, state } = home();
    for (const path of [
      `images/${GROUP_DIR}/onebot/1111222233334444.png`,
      `images/${GROUP_DIR}/media/5555666677778888.png`,
      `images/${GROUP_DIR}/draw/draw-9999aaaabbbbcccc.png`,
      `images/${GROUP_DIR}/zz-third/x.png`,
      `videos/${GROUP_DIR}/onebot/ddddeeeeffff0000.mp4`,
      `images/${OTHER_DIR}/onebot/1111222233334444.png`,
      `images/${OTHER_DIR}/draw/draw-0000111122223333.png`,
      `images/${OTHER_DIR}/zz-third/y.png`,
    ])
      seed(state, path);
    const app = new App({ logLevel: 'error' });
    cleanups.push(() => app.stop());
    await registerHubs(app);
    provideGateway(app);
    provideHostPaths(app, base);
    const host = app.bind({ provide, hooks, contributions });
    host.provide.use(processService, {} as never);
    host.provide.use(sessionManager, sessionTableManager([]));
    await app.plugin(storageLocalPlugin, {});
    await app.plugin(memoryInMemory);
    await registerNetwork(app);
    await app.plugin(onebotPlugin, { connections: [] });
    await app.plugin(onebotPlugin, { connections: [] }, `${onebotPlugin.name}:b`);
    await app.plugin(mediaPlugin, {});
    await app.plugin(drawPlugin, {});
    const inactive = app.plugins
      .getStatus()
      .filter(p => p.state !== 'active')
      .map(p => `${p.instanceId}: ${p.state}`);
    expect(inactive).toEqual([]);
    async function clear(req: Omit<HookContextMap['memory:clear'], 'results'>) {
      const data: HookContextMap['memory:clear'] = { ...req, results: [] };
      await host.hooks.use.run('memory:clear', data, async () => {});
      return data.results;
    }
    const left = (kindDir: string, dir: string) =>
      existsSync(state(kindDir, dir))
        ? readdirSync(state(kindDir, dir))
            .filter(writer => readdirSync(state(kindDir, dir, writer)).length > 0)
            .sort()
        : [];
    /** 登记的清理类型：全局键 → 类型 id */
    const registered = () =>
      Object.fromEntries(host.contributions.use.collect('memory:clear-type').map(({ key, spec }) => [key, spec.id]));
    return { clear, left, registered };
  }

  it('各写入方登记自己清的种类，/clear -t 选得中', async () => {
    const { registered } = await world();
    const ids = Object.entries(registered());
    for (const [instance, kinds] of [
      [onebotPlugin.name, ['audio', 'file', 'image', 'video']],
      [`${onebotPlugin.name}:b`, ['audio', 'file', 'image', 'video']],
      [mediaPlugin.name, ['image', 'video']],
      [drawPlugin.name, ['image']],
    ] as const)
      expect(
        ids.filter(([key]) => key.startsWith(`${instance}/`)).map(([, id]) => id),
        instance,
      ).toEqual(kinds);
  });

  it('会话级 -t image：onebot、媒体识别、绘图各删本会话自己的子目录，各出一行标 image 的结果；别的会话、别的种类与第三方不动', async () => {
    const { clear, left } = await world();
    const results = await clear({ scope: 'session', sessionId: GROUP, types: ['image'] });
    const files = results.filter(r => r.source !== 'media-description');
    expect(files.map(r => [r.source, r.type, r.success, toSource(r.message)])).toEqual([
      // 各家的结果按插件 id 排
      ['onebot-image', 'image', true, 'OneBot 收发的图片已清空（1 个）'],
      ['draw', 'image', true, '绘图产物已清空（1 个）'],
      ['media-image', 'image', true, '上传的图片已清空（1 个）'],
    ]);
    expect(
      files.map(r => localize(r.message, text => resolveText(text, ['en']))),
      '英文同样按文件计',
    ).toEqual([
      'Cleared images sent and received over OneBot (1 file)',
      'Cleared drawings (1 file)',
      'Cleared uploaded images (1 file)',
    ]);
    expect(left('images', GROUP_DIR)).toEqual(['zz-third']);
    expect(left('images', OTHER_DIR)).toEqual(['draw', 'onebot', 'zz-third']);
    expect(left('videos', GROUP_DIR)).toEqual(['onebot']);
  });

  it('全局 -t image：各家删全部会话里自己的子目录，第三方写入方的子目录不动', async () => {
    const { clear, left } = await world();
    const results = await clear({ scope: 'all', types: ['image'] });
    expect(
      results
        .filter(r => r.source !== 'media-description')
        .map(r => [r.source, r.type, r.success, toSource(r.message)]),
      '与会话级同一套句子，按删掉的文件数计',
    ).toEqual([
      ['onebot-image', 'image', true, 'OneBot 收发的图片已清空（2 个）'],
      ['draw', 'image', true, '绘图产物已清空（2 个）'],
      ['media-image', 'image', true, '上传的图片已清空（1 个）'],
    ]);
    expect(left('images', GROUP_DIR)).toEqual(['zz-third']);
    expect(left('images', OTHER_DIR)).toEqual(['zz-third']);
    expect(left('videos', GROUP_DIR)).toEqual(['onebot']);
  });

  it('这种附件一个都没有（目录不在）：会话级与全局都回「已清空（0 个）」', async () => {
    const { clear } = await world();
    for (const req of [{ scope: 'session', sessionId: GROUP }, { scope: 'all' }] as const)
      expect((await clear({ ...req, types: ['audio'] })).map(r => [r.source, r.success, toSource(r.message)])).toEqual([
        ['onebot-audio', true, 'OneBot 收发的语音已清空（0 个）'],
      ]);
  });
});

describe('绘图：动图的检查帧', () => {
  it('与动图一样经会话媒体的写入存（与收这个会话目录互斥），按内容命名，落在动图旁边', async () => {
    /** 2×2 的 PNG 头，tail 区分两帧的内容 */
    const frame = (tail: number) =>
      Uint8Array.from([...PNG.subarray(0, 16), 0, 0, 0, 2, 0, 0, 0, 2, ...new Array(7).fill(0), tail]);
    renders.frames = [frame(1), frame(2)];
    const files: MemoryFiles = new Map([['workspace:/zz-draw-tmp/out.gif', Buffer.from('GIF89a')]]);
    const registered: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
    await drawPlugin.apply({
      tools: fixedRef(
        stubBoundTools({
          onRegister: t => {
            registered[t.definition.function.name] = t;
          },
        }),
      ),
      storage: fixedRef(memoryStorage(files) as never),
      processService: fixedRef({
        makeTempDir: async () => ({ uri: 'workspace:/zz-draw-tmp', path: '/zz-draw-tmp', cleanup: async () => {} }),
        execFile: async () => ({ stdout: '', stderr: '' }),
      } as never),
      hooks: fixedRef({ middleware: () => () => {} } as never),
      contributions: fixedRef({ contribute: () => () => {} } as never),
      logger: fixedRef(silentLogger()),
      lifecycle: fixedRef({
        signal: new AbortController().signal,
        onDispose: () => () => {},
      } as unknown as LifecycleCap),
      config: fixedRef({}),
    });
    const out = await registered.draw_animation.handler(
      { source: '<svg viewBox="0 0 2 2" xmlns="http://www.w3.org/2000/svg"/>' },
      toolContext({ sessionId: GROUP }),
    );
    const result = JSON.parse(typeof out === 'string' ? out : out.content) as { uri: string; check_frames: string[] };
    const dir = sessionMediaUri('image', GROUP, 'draw');
    const named = (bytes: Uint8Array) =>
      `${dir}/draw-${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.png`;
    expect(result.uri.startsWith(`${dir}/draw-`)).toBe(true);
    expect(result.check_frames).toEqual(renders.frames.map(named));
    for (const uri of result.check_frames) expect(files.has(uri), uri).toBe(true);
    renders.frames = [];
  });
});

describe('绘图：会话 id 为空', () => {
  it('回工具错误，不落盘', async () => {
    renders.png = Uint8Array.from([...PNG.subarray(0, 16), 0, 0, 0, 2, 0, 0, 0, 2, ...new Array(8).fill(0)]);
    const written: string[] = [];
    const registered: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
    await drawPlugin.apply({
      tools: fixedRef(
        stubBoundTools({
          onRegister: t => {
            registered[t.definition.function.name] = t;
          },
        }),
      ),
      storage: fixedRef({ writeFile: async (uri: string) => void written.push(uri) } as never),
      processService: ref(),
      hooks: fixedRef({ middleware: () => () => {} } as never),
      contributions: fixedRef({ contribute: () => () => {} } as never),
      logger: fixedRef(silentLogger()),
      lifecycle: fixedRef({
        signal: new AbortController().signal,
        onDispose: () => () => {},
      } as unknown as LifecycleCap),
      config: fixedRef({}),
    });
    const out = await registered.draw_image.handler(
      { source: '<svg viewBox="0 0 2 2" xmlns="http://www.w3.org/2000/svg"/>' },
      toolContext({
        sessionId: '',
      }),
    );
    expect(JSON.parse(typeof out === 'string' ? out : out.content)).toHaveProperty('error');
    expect(written).toEqual([]);
  });
});
