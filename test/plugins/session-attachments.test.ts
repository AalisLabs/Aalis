import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Command, type CommandArgv, commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import {
  contentHashOf,
  isAttachmentName,
  type SessionAttachmentMeta,
  sessionAttachments,
  sessionAttachmentsUri,
  sessionDirName,
} from '../../packages/api-media/src/index.js';
import type {} from '../../packages/api-memory/src/index.js'; // declaration merging：memory:clear 钩子类型
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, pluginsService, provide, services } from '../../packages/core/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { parseConfig } from '../../packages/schema-config/src/index.js';
import { localize, resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import {
  AttachmentRefKind,
  formatAttachmentRef,
  type IncomingMessage,
  parseAttachmentRefs,
} from '../../packages/schema-message/src/index.js';
import { hanging } from '../fixtures/clearing.js';
import { minimalDocx, storedZip } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { seedRooms } from '../fixtures/rooms.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { recordingLogger } from '../fixtures/session-settings.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 会话附件（api-media 的 sessionAttachments，会话管理提供）：每个会话一个目录 `attachments:/<会话目录>/`，附件名是
// 「原文件名.内容哈希.扩展名」，旁边一份同名 .json 的元信息，目录里一份说明。收到的消息的附件经 receive 存，交接完之前
// 清理与保留期都不删；/clear 与删会话按元信息里的种类清；保留期按天数与总量清旧的，缺省全部留着；/attachments clean 按收到
// 时间段清；会话或场所改名时改写说明。存储是内存替身（可在某个地址上的列目录、删除处卡住）。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);
/** 认不出格式、也不是 UTF-8 文本的字节 */
const BLOB = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x02]);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ROOT = 'attachments:/';

const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);
const dirOf = (sessionId: string) => sessionAttachmentsUri(sessionId);
const readmeOf = (files: MemoryFiles, sessionId: string) => {
  const value = files.get(`${dirOf(sessionId)}/README.txt`);
  return value === undefined ? undefined : Buffer.from(value).toString('utf8');
};
const metaOf = (files: MemoryFiles, uri: string) =>
  JSON.parse(Buffer.from(files.get(`${uri}.json`) ?? '').toString('utf8')) as SessionAttachmentMeta;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

/** 从市场更新会话管理之后的新代码：它的模块另起一份，包外的依赖仍是同一份 */
async function updatedPlugin() {
  const attachments = '../../packages/plugin-session-manager/src/attachments.js';
  vi.doMock(attachments, () => vi.importActual(`${attachments}?updated`));
  const { default: definition } = await vi.importActual<{ default: typeof sessionManagerPlugin }>(
    '../../packages/plugin-session-manager/src/index.js?updated',
  );
  vi.doUnmock(attachments);
  expect(definition, '确是另一份').not.toBe(sessionManagerPlugin);
  return definition;
}

async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise(r => setTimeout(r, 5));
  }
}

/** 内存存储，list、delete 与 writeFile 可以各在一个地址上卡住，等 release 放行；calls 数各地址上这三种调用的次数 */
function gated(files: MemoryFiles) {
  const base = memoryStorage(files);
  type Op = 'list' | 'delete' | 'writeFile';
  type Gate = ReturnType<typeof deferred<void>>;
  const gates = new Map<string, { reached: Gate; release: Gate }>();
  const counts = new Map<string, number>();
  const hold = (op: Op, uri: string) => {
    const gate = { reached: deferred(), release: deferred() };
    gates.set(`${op} ${uri}`, gate);
    return { reached: gate.reached.promise, release: () => gate.release.resolve() };
  };
  const pass = async (op: Op, uri: string) => {
    counts.set(`${op} ${uri}`, (counts.get(`${op} ${uri}`) ?? 0) + 1);
    const gate = gates.get(`${op} ${uri}`);
    if (!gate) return;
    gates.delete(`${op} ${uri}`);
    gate.reached.resolve();
    await gate.release.promise;
  };
  const storage = {
    ...base,
    list: async (uri: string) => {
      await pass('list', uri);
      return base.list(uri);
    },
    delete: async (uri: string) => {
      await pass('delete', uri);
      return base.delete(uri);
    },
    writeFile: async (uri: string, data: string | Buffer) => {
      await pass('writeFile', uri);
      return base.writeFile(uri, data);
    },
  } as StorageService;
  return { storage, hold, calls: (op: Op, uri: string) => counts.get(`${op} ${uri}`) ?? 0 };
}

/** 内存存储，读元信息（.json）时先经 before(地址) 再读；stats 记读过几份、此刻在读几份、同时在读的最多几份 */
function metaReads(files: MemoryFiles, before: (uri: string) => Promise<void>) {
  const base = memoryStorage(files);
  const stats = { reads: 0, inFlight: 0, peak: 0 };
  const storage = {
    ...base,
    readFile: async (uri: string, encoding?: BufferEncoding) => {
      if (!uri.endsWith('.json')) return base.readFile(uri, encoding);
      stats.reads++;
      stats.peak = Math.max(stats.peak, ++stats.inFlight);
      try {
        await before(uri);
        return await base.readFile(uri, encoding);
      } finally {
        stats.inFlight--;
      }
    },
  } as StorageService;
  return { storage, stats };
}

/** 内存存储，列 list 里的目录、删 remove 里的地址时抛一个不是「不在」的错误（如权限不够） */
function refusing(
  files: MemoryFiles,
  { list = [], remove = [] }: { list?: string[]; remove?: string[] },
): StorageService {
  const base = memoryStorage(files);
  return {
    ...base,
    list: async (path: string) => {
      if (list.includes(path)) throw new Error('<列不了>');
      return base.list(path);
    },
    delete: async (path: string) => {
      if (remove.includes(path)) throw new Error('<删不了>');
      return base.delete(path);
    },
  } as StorageService;
}

/** 在存储里放一份附件与它的元信息（不经服务），交回地址 */
function seed(files: MemoryFiles, sessionId: string, bytes: Uint8Array, meta: Partial<SessionAttachmentMeta>): string {
  const uri = `${dirOf(sessionId)}/file.${hash(bytes)}.bin`;
  files.set(uri, bytes);
  files.set(
    `${uri}.json`,
    JSON.stringify({ size: bytes.byteLength, kind: 'file', from: 'zz-seed', receivedAt: Date.now(), ...meta }),
  );
  return uri;
}

/**
 * 会话管理（记忆在内存里）加内存存储；rooms 预置进会话表的房间（旧写法 id → 群名），withCommands 另装指令服务（网关是只满足
 * 在场的桩）。clear 直接跑 memory:clear（与 /clear、删会话同一条路），回结果行；command 取登记的指令
 */
/** 保留期关掉：天数与总量都不清 */
const NO_RETENTION = { attachments: { retentionDays: 0, maxTotalMB: 0 } };

/**
 * 起会话管理。config 缺省关掉保留期：激活时那一遍清理要列目录、删旧附件，测别的的用例不受它干扰；测保留期的自己给，给 `{}` 即
 * 插件的缺省。logger 缺省不记
 */
async function boot({
  files = new Map(),
  store,
  config = NO_RETENTION,
  rooms,
  withCommands = false,
  logger = silentLogger(),
}: {
  files?: MemoryFiles;
  store?: StorageService;
  config?: Record<string, unknown>;
  rooms?: Record<string, string>;
  withCommands?: boolean;
  logger?: Logger;
} = {}) {
  const app = new App({ logger });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  const host = app.bind({
    provide,
    events,
    hooks,
    contributions,
    memory,
    sessionManager,
    sessionAttachments,
    commands,
  });
  const withdraw = host.provide.use(storage, store ?? memoryStorage(files));
  if (withCommands) {
    host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
    await app.plugins.register(commandsPlugin, {});
  }
  await app.plugins.register(memoryInMemory);
  await pluginsSettled(app);
  if (rooms) await seedRooms(host.memory.use, rooms);
  await app.plugins.register(sessionManagerPlugin, config);
  await pluginsSettled(app);
  async function clear(req: Omit<HookContextMap['memory:clear'], 'results'>) {
    const data: HookContextMap['memory:clear'] = { ...req, results: [] };
    await host.hooks.use.run('memory:clear', data, async () => {});
    return data.results;
  }
  const command = (name: string) => host.commands.use.getAll().find(c => c.name === name);
  return {
    app,
    host,
    files,
    sm: host.sessionManager.use,
    attachments: host.sessionAttachments.use,
    clear,
    command,
    withdraw,
  };
}

/** 直接调 /attachments clean 的处理函数（门槛与确认由指令服务的守卫管，声明另有用例核），回执的原文 */
async function cleanBy(command: (name: string) => Command | undefined, ...args: unknown[]): Promise<string> {
  const handler = command('attachments.clean')?.handler;
  if (!handler) throw new Error('/attachments clean 没有登记');
  const argv: CommandArgv = {
    session: {
      sessionId: 'zz-owner',
      platform: 'webui',
      userId: 'owner',
      people: [{ platform: 'webui', userId: 'owner' }],
      raw: '/attachments clean',
    },
    options: {},
  };
  return String(toSource((await handler(argv, ...args)) ?? ''));
}

const message = (sessionId = GROUP): IncomingMessage => ({ sessionId, platform: 'onebot', content: '' });

describe('会话目录名与附件的文件名', () => {
  it('会话目录名：`:`、`/`、`\\`、`..` 与前导点换成 `_`；空 id 抛错', () => {
    expect(sessionDirName(GROUP)).toBe('onebot_10000_group_20001');
    expect(sessionDirName('a/b\\c')).toBe('a_b_c');
    expect(sessionDirName('.x..y')).toBe('_x_y');
    expect(() => sessionDirName('')).toThrow();
    expect(sessionAttachmentsUri(GROUP)).toBe('attachments:/onebot_10000_group_20001');
  });

  it('附件名带内容哈希，说明与元信息不带；内容哈希只从 attachments 根里取', () => {
    const name = `a.${'0123456789abcdef'}.png`;
    expect(isAttachmentName(name)).toBe(true);
    expect(isAttachmentName(`${name}.json`)).toBe(false);
    expect(isAttachmentName('README.txt')).toBe(false);
    expect(contentHashOf(`attachments:/s/${name}`)).toBe('0123456789abcdef');
    expect(contentHashOf(`workspace:/s/${name}`)).toBeUndefined();
    expect(contentHashOf(`https://h/s/${name}`)).toBeUndefined();
  });
});

describe('写入（write）', () => {
  it('文件名是「原文件名.内容哈希.扩展名」：扩展名按内容判出，判不出取原文件名的，再没有是 bin；没有名字按种类起名', async () => {
    const { attachments } = await boot();
    expect(await attachments.write(GROUP, { kind: 'image', bytes: PNG, name: 'photo.JPG' }, { from: 'onebot' })).toBe(
      `${dirOf(GROUP)}/photo.${hash(PNG)}.png`,
    );
    expect(
      await attachments.write(
        GROUP,
        { kind: 'file', bytes: Buffer.from('a,b\n'), name: 'data.csv' },
        { from: 'webui' },
      ),
    ).toBe(`${dirOf(GROUP)}/data.${hash('a,b\n')}.csv`);
    expect(await attachments.write(GROUP, { kind: 'file', bytes: BLOB }, { from: 'webui' })).toBe(
      `${dirOf(GROUP)}/file.${hash(BLOB)}.bin`,
    );
    expect(await attachments.write(GROUP, { kind: 'audio', bytes: BLOB, name: 'x.Y_Z!' }, { from: 'webui' })).toBe(
      `${dirOf(GROUP)}/x.${hash(BLOB)}.bin`,
    );
  });

  it('原文件名去掉路径，控制字符与文件名里不能有的字符换成 `_`，首尾的点与空白去掉，过长的截断', async () => {
    const { attachments } = await boot();
    const write = (name: string) => attachments.write(GROUP, { kind: 'file', bytes: BLOB, name }, { from: 'webui' });
    const file = (stem: string) => `${dirOf(GROUP)}/${stem}.${hash(BLOB)}.bin`;
    expect(await write('../../etc/pass\nwd')).toBe(file('pass_wd'));
    expect(await write('C:\\Users\\a<b>:c|d?.bin')).toBe(file('a_b__c_d_'));
    expect(await write(' .hidden. ')).toBe(file('hidden'));
    expect(await write('...')).toBe(file('file'));
    expect(await write(`${'长'.repeat(100)}.bin`)).toBe(file('长'.repeat(76)));
  });

  it('长中文主名按完整码点截断，元信息的文件名不超过 255 字节', async () => {
    const { attachments } = await boot();
    for (const [ext, bytes, kept] of [
      ['pdf', Buffer.from('%PDF-1.7\n'), 14],
      ['abcdefghij', BLOB, 11],
    ] as const) {
      const name = `${'文'.repeat(61)}𠮷${'件'.repeat(16)}.${ext}`;
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
      const uri = await attachments.write(GROUP, { name, kind: 'file', bytes }, { from: 'webui' });
      const file = uri.split('/').at(-1)!;
      expect(Buffer.byteLength(`${file}.json`)).toBeLessThanOrEqual(255);
      expect(file).toBe(`${'文'.repeat(61)}𠮷${'件'.repeat(kept)}.${hash(bytes)}.${ext}`);
    }
  });

  it('不压缩的压缩包里装着一份 DOCX：照原名存成 zip，格式不写 DOCX', async () => {
    const { attachments, files } = await boot();
    const bytes = storedZip({ '说明.txt': '文字', '报告.docx': minimalDocx(['正文']) });
    const uri = await attachments.write(GROUP, { kind: 'file', bytes, name: '资料.zip' }, { from: 'onebot' });
    expect(uri).toBe(`${dirOf(GROUP)}/资料.${hash(bytes)}.zip`);
    expect(metaOf(files, uri)).not.toHaveProperty('format');
  });

  it('原文件名带右方括号的换掉：存储地址写进正文的附件引用后能原样认回来', async () => {
    const { attachments } = await boot();
    const input = { kind: 'file', bytes: BLOB, name: '[终稿]清单.bin' } as const;
    const ref = await attachments.write(GROUP, input, { from: 'onebot' });
    expect(parseAttachmentRefs(formatAttachmentRef({ kind: AttachmentRefKind.File, ref }))).toMatchObject([{ ref }]);
  });

  it('文件名第一个点之前不落在 Windows 的保留设备名上（不分大小写，原名去掉扩展名后仍带点、点前带空格的也算）：在它后面加 `_`', async () => {
    const { attachments } = await boot();
    const write = (name: string) => attachments.write(GROUP, { kind: 'file', bytes: BLOB, name }, { from: 'webui' });
    const file = (stem: string, ext: string) => `${dirOf(GROUP)}/${stem}.${hash(BLOB)}.${ext}`;
    expect(await write('con.png')).toBe(file('con_', 'png'));
    expect(await write('NUL.txt')).toBe(file('NUL_', 'txt'));
    expect(await write('Com1.tar.gz')).toBe(file('Com1_.tar', 'gz'));
    expect(await write('con.backup.png')).toBe(file('con_.backup', 'png'));
    expect(await write('lpt²')).toBe(file('lpt²_', 'bin'));
    expect(await write('aux .x.png')).toBe(file('aux_ .x', 'png'));
    // 不是保留名的照旧
    expect(await write('console.png')).toBe(file('console', 'png'));
    expect(await write('com10.png')).toBe(file('com10', 'png'));
    expect(await write('com0.png')).toBe(file('com0', 'png'));
    expect(await write('nul_.png')).toBe(file('nul_', 'png'));
    expect(await write('falcon.png')).toBe(file('falcon', 'png'));
  });

  it('旁边一份同名 .json 的元信息：原文件名、大小、种类、判出的格式、从哪来、谁发的、收到的时间；同一份再写一次改写元信息', async () => {
    const { attachments, files } = await boot();
    const before = Date.now();
    const uri = await attachments.write(
      GROUP,
      { kind: 'file', bytes: PNG, name: 'p.png' },
      { from: 'onebot', sender: '30001' },
    );
    const first = metaOf(files, uri);
    expect(first).toEqual({
      name: 'p.png',
      size: PNG.byteLength,
      kind: 'file',
      format: 'PNG',
      from: 'onebot',
      sender: '30001',
      receivedAt: first.receivedAt,
    });
    expect(first.receivedAt).toBeGreaterThanOrEqual(before);
    const text = await attachments.write(GROUP, { kind: 'file', bytes: Buffer.from('文字') }, { from: 'webui' });
    expect(metaOf(files, text)).toMatchObject({ kind: 'file', format: 'TEXT', from: 'webui' });
    expect(metaOf(files, text)).not.toHaveProperty('name');
    expect(metaOf(files, text)).not.toHaveProperty('sender');
    await new Promise(r => setTimeout(r, 2));
    expect(await attachments.write(GROUP, { kind: 'file', bytes: PNG, name: 'p.png' }, { from: 'webui' })).toBe(uri);
    expect(metaOf(files, uri).from).toBe('webui');
    expect(metaOf(files, uri)).not.toHaveProperty('sender');
    expect(metaOf(files, uri).receivedAt).toBeGreaterThan(first.receivedAt);
  });

  it('永久删除的会话拒绝直接写入，连元信息也不写', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, calls } = gated(files);
    const { attachments, sm } = await boot({ files, store });
    const { id } = await sm.createSession();
    await sm.deleteSession(id);
    await expect(attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'test' })).rejects.toThrow('已删除');
    expect(calls('writeFile', `${dirOf(id)}/image.${hash(PNG)}.png.json`)).toBe(0);
    expect([...files.keys()]).toEqual([]);
  });

  it('固定 ID 等删除清完才建回，建档后写入的附件留在新会话里', async () => {
    const { app, sm, files, attachments } = await boot();
    await sm.ensureSession(GROUP);
    const hold = hanging('session:deleted', GROUP);
    await hold.install(app);
    const deleting = sm.deleteSession(GROUP);
    await hold.entered;
    const creating = sm.ensureSession(GROUP, { name: '新会话' });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(sm.getSession(GROUP)).toBeUndefined();
    } finally {
      hold.release();
      await deleting;
    }
    const expected = { id: GROUP, name: '新会话' };
    expect(await creating).toMatchObject(expected);
    expect(sm.getSession(GROUP)).toMatchObject(expected);
    const uri = await attachments.write(GROUP, { kind: 'file', bytes: BLOB }, { from: 'test' });
    expect(files.get(uri)).toEqual(new Uint8Array(BLOB));
  });

  it('直接写入等内容哈希时会话被删，下一代同地址的附件照常写入', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, calls } = gated(files);
    const { attachments, sm } = await boot({ files, store });
    await sm.ensureSession(GROUP);
    const file = { kind: 'file', bytes: BLOB } as const;
    const pending = attachments.write(GROUP, file, { from: 'before' });
    await Promise.all([sm.deleteSession(GROUP), expect(pending).rejects.toThrow('已删除')]);
    expect(calls('writeFile', `${dirOf(GROUP)}/file.${hash(BLOB)}.bin.json`)).toBe(0);
    const uri = await attachments.write(GROUP, file, { from: 'after' });
    expect(metaOf(files, uri).from).toBe('after');
  });

  it.each(['固定 ID', '永久删除', '收到的消息'])('写到一半会话被删除，写完立即撤销（%s）', async mode => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold } = gated(files);
    const { attachments, sm, host } = await boot({ files, store });
    const { id } = mode === '永久删除' ? await sm.createSession() : await sm.ensureSession(GROUP);
    const file = { kind: 'image', bytes: PNG } as const;
    const uri = await attachments.write(id, file, { from: 'first' });
    expect(readmeOf(files, id)).toBeDefined();
    const writing = hold('writeFile', uri);
    const receipt = mode === '收到的消息' ? attachments.receive(id, { from: 'test' }) : undefined;
    const pending = receipt ? receipt.store(file) : attachments.write(id, file, { from: 'test' });
    await writing.reached;
    expect(files.has(`${uri}.json`)).toBe(true);
    const gate = deferred();
    host.events.use.on('session:deleted', () => gate.promise);
    const deleting = sm.deleteSession(id);
    writing.release();
    try {
      if (receipt) expect(await pending).toBe(uri);
      else await expect(pending).rejects.toThrow('已删除');
      expect([...files.keys()]).toEqual([]);
    } finally {
      gate.resolve();
      await deleting;
    }
  });

  it('元信息写不下时写入抛错，附件不留下（没有元信息的附件列不出、保留期也删不到）', async () => {
    const files: MemoryFiles = new Map();
    const base = memoryStorage(files);
    const store = {
      ...base,
      async writeFile(uri: string, data: string | Buffer) {
        if (uri.endsWith('.json')) throw new Error('<写不下>');
        return base.writeFile(uri, data);
      },
    } as StorageService;
    const { attachments } = await boot({ files, store });
    await expect(attachments.write(GROUP, { kind: 'image', bytes: PNG }, { from: 'onebot' })).rejects.toThrow(
      '<写不下>',
    );
    expect([...files.keys()].filter(uri => isAttachmentName(uri.slice(uri.lastIndexOf('/') + 1)))).toEqual([]);
  });

  it('存储不在时写入抛错；/clear 不清附件、不出结果行（指令对显式选的类型说明没人处理、未清理）', async () => {
    const app = new App({ logger: silentLogger() });
    cleanups.push(() => app.stop());
    await registerHubs(app);
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(sessionManagerPlugin, {});
    await pluginsSettled(app);
    const host = app.bind({ sessionAttachments, hooks });
    const service = host.sessionAttachments.use;
    await expect(service.write(GROUP, { kind: 'image', bytes: PNG }, { from: 'onebot' })).rejects.toThrow();
    for (const req of [{ scope: 'session', sessionId: GROUP }, { scope: 'all' }] as const) {
      const data: HookContextMap['memory:clear'] = { ...req, types: ['image', 'audio'], results: [] };
      await host.hooks.use.run('memory:clear', data, async () => {});
      expect(data.results).toEqual([]);
    }
  });
});

describe('说明', () => {
  it('会话目录第一次写进去时一并写说明：会话的标题、id、平台与场所', async () => {
    const { attachments, files, sm } = await boot();
    const { id } = await sm.createSession({ name: '<占位会话>' }, { createdFrom: 'webui' });
    await attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'webui' });
    const readme = readmeOf(files, id) ?? '';
    expect(readme).toContain('「<占位会话>」');
    expect(readme).toContain(`会话 id：${id}`);
    expect(readme).toContain('平台：webui');
    expect(readme).toContain('场所：默认工作区（工作区）');
  });

  it('先写附件、会话还没建档：建档时补写说明', async () => {
    const { attachments, files, sm } = await boot();
    await attachments.write('zz-later', { kind: 'image', bytes: PNG }, { from: 'webui' });
    expect(readmeOf(files, 'zz-later')).toBeUndefined();
    await sm.ensureSession('zz-later', { name: '<后建>' });
    await until(() => readmeOf(files, 'zz-later')?.includes('「<后建>」') === true);
  });

  it('标题改回原值时等待前一次写说明完成，目录里留下最后的标题', async () => {
    const files: MemoryFiles = new Map();
    const { storage, hold } = gated(files);
    const { sm, attachments } = await boot({ store: storage });
    const { id } = await sm.createSession({ title: '甲' });
    await attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'webui' });
    const original = readmeOf(files, id);
    expect(original).toContain('「甲」');
    const gate = hold('writeFile', `${dirOf(id)}/README.txt`);
    await sm.updateSessionTitle(id, '乙');
    await gate.reached;
    await sm.updateSessionTitle(id, '甲');
    gate.release();
    await attachments.list(id);
    expect(readmeOf(files, id)).toBe(original);
  });

  it('会话改名、改标题时改写说明；没有附件目录的会话不写', async () => {
    const { attachments, files, sm } = await boot();
    const { id } = await sm.createSession({ name: '<旧名>' }, { createdFrom: 'webui' });
    const empty = await sm.createSession({ name: '<没有附件>' }, { createdFrom: 'webui' });
    await attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'webui' });
    await sm.updateSession(id, { name: '<新名>' });
    await until(() => readmeOf(files, id)?.includes('「<新名>」') === true);
    await sm.updateSessionTitle(id, '<标题>');
    await until(() => readmeOf(files, id)?.includes('「<标题>」') === true);
    await sm.updateSession(empty.id, { name: '<还是没有>' });
    await new Promise(r => setTimeout(r, 20));
    expect([...files.keys()].filter(key => key.startsWith(dirOf(empty.id)))).toEqual([]);
  });

  it('群改名（场所改名）：群与它的子会话的说明都改写', async () => {
    const { attachments, files, sm } = await boot({ rooms: { [GROUP]: '<旧群名>' } });
    const child = await sm.createChildSession(GROUP, { name: '<子会话>' });
    await attachments.write(GROUP, { kind: 'image', bytes: PNG }, { from: 'onebot' });
    await attachments.write(child.id, { kind: 'image', bytes: PNG }, { from: 'onebot' });
    expect(readmeOf(files, GROUP)).toContain('场所：<旧群名>（聊天窗口）');
    expect(readmeOf(files, child.id)).toContain('场所：<旧群名>（聊天窗口）');
    expect(readmeOf(files, GROUP)).toContain('平台：onebot');
    await sm.recordInbound({
      ...message(),
      selfId: '10000',
      sessionType: 'group',
      groupId: '20001',
      groupName: '<新群名>',
    });
    await until(() => readmeOf(files, GROUP)?.includes('场所：<新群名>') === true);
    await until(() => readmeOf(files, child.id)?.includes('场所：<新群名>') === true);
  });

  it('说明写不下时附件照样存下、交回地址；下一次写进这个目录时再写说明', async () => {
    const files: MemoryFiles = new Map();
    const base = memoryStorage(files);
    let failReadme = true;
    const store = {
      ...base,
      async writeFile(uri: string, data: string | Buffer) {
        if (failReadme && uri.endsWith('/README.txt')) throw new Error('<写不下>');
        return base.writeFile(uri, data);
      },
    } as StorageService;
    const { attachments, sm } = await boot({ files, store });
    const { id } = await sm.createSession({ name: '<占位会话>' }, { createdFrom: 'webui' });
    const uri = await attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'webui' });
    expect(files.has(uri)).toBe(true);
    expect(readmeOf(files, id)).toBeUndefined();
    failReadme = false;
    await attachments.write(id, { kind: 'file', bytes: BLOB }, { from: 'webui' });
    expect(readmeOf(files, id)).toContain('「<占位会话>」');
  });

  it('说明的文字走 i18n：全局语言是英文时说明是英文', async () => {
    const { attachments, files, sm } = await boot();
    const { id } = await sm.createSession({ name: '<占位会话>' }, { createdFrom: 'webui' });
    await attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'webui' });
    // i18n 缺席时按原文（中文）写；英文译文与原文一一对应
    expect(readmeOf(files, id)).toContain('这个目录是会话');
    const { t } = await import('../../packages/plugin-session-manager/src/texts.js');
    const english = localize(
      t('readme', { title: 'x', id: 'y', hasPlatform: 'yes', platform: 'webui', place: 'z', placeKind: 'workspace' }),
      text => resolveText(text, ['en']),
    );
    expect(english).toContain('session "x"');
  });
});

describe('收到的消息的附件（receive）', () => {
  it('存储的提供者重载（同一份文件，换了提供者对象）：还没交接完的附件清理不删', async () => {
    const { host, attachments, files, clear, withdraw } = await boot();
    const receipt = attachments.receive(GROUP, { from: 'onebot' });
    const uri = await receipt.store({ kind: 'image', bytes: PNG });
    expect(await receipt.handOver(message())).toBe(true);
    withdraw();
    host.provide.use(storage, memoryStorage(files));
    await clear({ scope: 'session', sessionId: GROUP });
    expect(files.has(uri)).toBe(true);
  });

  it.each([
    ['重载', async () => sessionManagerPlugin],
    ['换上新代码（模块另起一份）', updatedPlugin],
  ])('换了一家存储、会话管理%s：还没交接完的地址照样不删（消息里的地址读的时候按当时的存储取）；不交了之后清得掉', async (how, code) => {
    const { app, host, attachments, clear, withdraw } = await boot();
    const receipt = attachments.receive(GROUP, { from: 'onebot' });
    const file = { kind: 'image', bytes: PNG } as const;
    const uri = await receipt.store(file);
    withdraw();
    const other: MemoryFiles = new Map();
    host.provide.use(storage, memoryStorage(other));
    expect(await attachments.write(GROUP, file, { from: 'onebot' })).toBe(uri);
    const next = await receipt.store({ kind: 'file', bytes: BLOB });
    const request = { scope: 'session', sessionId: GROUP } as const;
    await clear(request);
    expect(other.has(uri), '换了一家存储').toBe(true);
    expect(other.has(next)).toBe(true);
    expect(await app.plugins.reload(sessionManagerPlugin.name, { definition: await code() })).toBe(true);
    await clear(request);
    expect(other.has(uri), `会话管理${how}之后`).toBe(true);
    expect(other.has(next), `会话管理${how}之后`).toBe(true);
    receipt.dropped();
    await clear(request);
    expect([...other.keys()]).toEqual([]);
  });

  it('换上的新代码接着用的那份状态长这样：形状变了，它的符号名一起换', async () => {
    const { app, attachments } = await boot();
    const receipt = attachments.receive(GROUP, { from: 'onebot' });
    const uri = await receipt.store({ kind: 'image', bytes: PNG });
    const msg = message();
    expect(await receipt.handOver(msg)).toBe(true);
    const hosts = Reflect.get(globalThis, Symbol.for('@aalis/plugin-session-manager.inTransit')) as WeakMap<
      object,
      Set<object>
    >;
    const carrying = hosts.get(app.bind({ services }).services.use.get(pluginsService)!)!;
    expect([...carrying]).toEqual([
      { sessionId: GROUP, uris: new Set([uri]), generation: expect.any(Number), message: msg },
    ]);
  });

  it('存下之后、这条消息交接完之前清理不删；交接完的、不交了的照常删', async () => {
    const { attachments, files, clear } = await boot();
    const sent = attachments.receive(GROUP, { from: 'onebot', sender: '30001' });
    const kept = await sent.store({ kind: 'image', bytes: Buffer.from('<一>') });
    const another = await sent.store({ kind: 'file', bytes: BLOB });
    const msg = message();
    expect(await sent.handOver(msg)).toBe(true);
    const given = attachments.receive(GROUP, { from: 'onebot' });
    const givenUp = await given.store({ kind: 'image', bytes: Buffer.from('<二>') });
    given.dropped();
    expect(metaOf(files, kept)).toMatchObject({ from: 'onebot', sender: '30001', kind: 'image' });

    await clear({ scope: 'session', sessionId: GROUP });
    expect(files.has(kept), '还在路上').toBe(true);
    expect(files.has(another), '同一条消息的另一份附件').toBe(true);
    expect(files.has(givenUp), '不交了').toBe(false);
    msg.handedOver = Date.now();
    await clear({ scope: 'session', sessionId: GROUP });
    expect([...files.keys()], '交接完了：目录连同说明一并删掉').toEqual([]);
  });

  it('清理正在删的时候存下的一份：排在清理之后写，写下的这一份在；同样的内容也一样', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold } = gated(files);
    const { attachments, clear } = await boot({ files, store });
    const old = attachments.receive(GROUP, { from: 'onebot' });
    const same = await old.store({ kind: 'image', bytes: Buffer.from('<同一张>') });
    await old.handOver({ ...message(), handedOver: Date.now() });
    await attachments.write(GROUP, { kind: 'image', bytes: Buffer.from('<另一张>') }, { from: 'onebot' });
    const deleting = hold('delete', same);
    const clearing = clear({ scope: 'session', sessionId: GROUP });
    await deleting.reached;
    const fresh = attachments.receive(GROUP, { from: 'onebot' });
    const storingNew = fresh.store({ kind: 'image', bytes: Buffer.from('<新>') });
    const storingSame = fresh.store({ kind: 'image', bytes: Buffer.from('<同一张>') });
    await new Promise(r => setTimeout(r, 20));
    deleting.release();
    await clearing;
    const written = await Promise.all([storingNew, storingSame]);
    expect(written[1]).toBe(same);
    for (const uri of written) {
      expect(files.has(uri), uri).toBe(true);
      expect(files.has(`${uri}.json`), uri).toBe(true);
    }
    expect([...files.keys()].filter(key => key.includes('file.') || key.includes('image.')).length).toBe(4);
  });

  it('迟到的交接不删下一代已经交付的同地址附件，也不删直接写入的同地址附件', async () => {
    const { attachments, sm, files } = await boot();
    await sm.ensureSession(GROUP);
    const old = attachments.receive(GROUP, { from: 'before' });
    const image = { kind: 'image', bytes: PNG } as const;
    const file = { kind: 'file', bytes: BLOB } as const;
    const shared = await old.store(image);
    const direct = await old.store(file);
    await sm.deleteSession(GROUP);
    const fresh = attachments.receive(GROUP, { from: 'after' });
    expect(await fresh.store(image)).toBe(shared);
    const msg = message();
    expect(await fresh.handOver(msg)).toBe(true);
    msg.handedOver = Date.now();
    expect(await attachments.write(GROUP, file, { from: 'after' })).toBe(direct);
    expect(await old.handOver(message())).toBe(false);
    for (const uri of [shared, direct]) {
      expect(files.has(uri)).toBe(true);
      expect(metaOf(files, uri).from).toBe('after');
    }
  });

  it('上一代的保存排在下一代同地址写入之后，不覆盖元信息，放掉消息后也不挡清理', async () => {
    const { attachments, sm, files, clear } = await boot();
    await sm.ensureSession(GROUP);
    const old = attachments.receive(GROUP, { from: 'before' });
    await sm.deleteSession(GROUP);
    const file = { kind: 'file', bytes: BLOB } as const;
    const uri = await attachments.write(GROUP, file, { from: 'after' });
    await old.store(file);
    expect(await old.handOver(message())).toBe(false);
    expect(metaOf(files, uri).from).toBe('after');
    await clear({ scope: 'session', sessionId: GROUP });
    expect(files.has(uri)).toBe(false);
  });

  it('删除还在等子会话时，两条同地址消息都不交出，父会话清理时统一删附件', async () => {
    const { app, attachments, sm, files } = await boot();
    await sm.ensureSession(GROUP);
    const child = await sm.createSession({ parentId: GROUP });
    const first = attachments.receive(GROUP, { from: 'test' });
    const second = attachments.receive(GROUP, { from: 'test' });
    const file = { kind: 'file', bytes: BLOB } as const;
    const uri = await first.store(file);
    expect(await second.store(file)).toBe(uri);
    const hold = hanging('session:deleted', child.id);
    await hold.install(app);
    const deleting = sm.deleteSession(GROUP);
    await hold.entered;
    try {
      expect(await first.handOver(message())).toBe(false);
      expect(files.has(uri)).toBe(true);
      expect(await second.handOver(message())).toBe(false);
      expect(files.has(uri)).toBe(true);
    } finally {
      hold.release();
      await deleting;
    }
    expect([...files.keys()]).toEqual([]);
  });

  it('会话清理完成后上一代的收据不再写文件和元信息，交接时放掉消息', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, calls } = gated(files);
    const { attachments, sm } = await boot({ files, store });
    await sm.ensureSession(GROUP);
    const old = attachments.receive(GROUP, { from: 'before' });
    await sm.deleteSession(GROUP);
    const uri = await old.store({ kind: 'file', bytes: BLOB });
    expect(calls('writeFile', uri)).toBe(0);
    expect(calls('writeFile', `${uri}.json`)).toBe(0);
    expect([...files.keys()]).toEqual([]);
    expect(await old.handOver(message())).toBe(false);
    expect([...files.keys()]).toEqual([]);
  });

  it('收到之后会话删过（代号变了）：不交出，存下的附件删掉；同一个地址还有删除之后收到的消息在路上的不删', async () => {
    const { attachments, files, sm } = await boot();
    await sm.ensureSession(GROUP);
    const before = attachments.receive(GROUP, { from: 'onebot' });
    const stale = await before.store({ kind: 'image', bytes: Buffer.from('<删了>') });
    const shared = await before.store({ kind: 'image', bytes: Buffer.from('<同一张>') });
    await sm.deleteSession(GROUP);
    const after = attachments.receive(GROUP, { from: 'onebot' });
    expect(await after.store({ kind: 'image', bytes: Buffer.from('<同一张>') })).toBe(shared);
    expect(await before.handOver(message())).toBe(false);
    expect(files.has(stale)).toBe(false);
    expect(files.has(shared)).toBe(true);
    expect(await after.handOver(message())).toBe(true);
  });

  it('收到时会话表读不出、之后读出来了：不算删过，附件照样存下，这条照样交出', async () => {
    const { app, files, attachments, sm } = await boot();
    await sm.ensureSession(GROUP);
    await sm.deleteSession(GROUP);
    await sm.ensureSession(GROUP);
    const unread = vi
      .spyOn(app.bind({ services }).services.use.get(sessionManager)!, 'generationOf')
      .mockReturnValue(undefined);
    const receipt = attachments.receive(GROUP, { from: 'onebot' });
    unread.mockRestore();
    const uri = await receipt.store({ kind: 'image', bytes: PNG });
    expect(await receipt.handOver(message())).toBe(true);
    expect(files.has(uri)).toBe(true);
  });

  it('收到时会话表读不出、之后会话删了且不会再回来：附件不写，这条不交出', async () => {
    const { app, files, attachments, sm } = await boot();
    const { id } = await sm.createSession();
    const unread = vi
      .spyOn(app.bind({ services }).services.use.get(sessionManager)!, 'generationOf')
      .mockReturnValue(undefined);
    const receipt = attachments.receive(id, { from: 'onebot' });
    unread.mockRestore();
    await sm.deleteSession(id);
    await receipt.store({ kind: 'image', bytes: PNG });
    expect([...files.keys()]).toEqual([]);
    expect(await receipt.handOver(message())).toBe(false);
  });

  it('代号读回更小（换了后端）：不算删过，正在存的附件照样存下，路上的那条照样交出', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold } = gated(files);
    const { app, host, attachments, sm } = await boot({ files, store });
    await sm.ensureSession(GROUP);
    await sm.deleteSession(GROUP);
    await sm.ensureSession(GROUP);
    expect(sm.generationOf(GROUP)).toBe(1);
    const receipt = attachments.receive(GROUP, { from: 'onebot' });
    const received = await receipt.store({ kind: 'image', bytes: PNG });
    const writing = hold('writeFile', `${dirOf(GROUP)}/file.${hash(BLOB)}.bin`);
    const pending = attachments.write(GROUP, { kind: 'file', bytes: BLOB }, { from: 'webui' });
    const queued = attachments.write(GROUP, { kind: 'file', bytes: Buffer.from('<排着>') }, { from: 'webui' });
    await writing.reached;
    host.provide.use(memory, fakeMemory() as never, { priority: 10, entryId: 'memory-empty' });
    await pluginsSettled(app);
    expect(sm.generationOf(GROUP)).toBe(0);
    writing.release();
    for (const uri of await Promise.all([pending, queued])) expect(files.has(uri)).toBe(true);
    expect(await receipt.handOver(message())).toBe(true);
    expect(files.has(received)).toBe(true);
  });

  it('附件移走后删除会话，迟到的收据不删手工放回同一地址的文件', async () => {
    const { files, attachments, sm } = await boot();
    await sm.ensureSession(GROUP);
    const receipt = attachments.receive(GROUP, { from: 'test' });
    const uri = await receipt.store({ kind: 'file', bytes: BLOB });
    files.delete(uri);
    await sm.deleteSession(GROUP);
    expect(seed(files, GROUP, BLOB, {})).toBe(uri);
    expect(await receipt.handOver(message())).toBe(false);
    expect(files.has(uri)).toBe(true);
  });

  it('删会话：删除之前那一代还在路上的附件随删除一并删掉，删除开始之后收到的（新的一代）留着', async () => {
    const { host, attachments, files, sm } = await boot();
    await sm.ensureSession(GROUP);
    const before = attachments.receive(GROUP, { from: 'onebot' });
    const stale = await before.store({ kind: 'image', bytes: Buffer.from('<删除之前>') });
    expect(await before.handOver(message())).toBe(true);
    let fresh: string | undefined;
    host.events.use.on('session:deleted', async id => {
      const after = attachments.receive(id, { from: 'onebot' });
      fresh = await after.store({ kind: 'image', bytes: Buffer.from('<删除之后>') });
      await after.handOver(message());
    });
    await sm.deleteSession(GROUP);
    expect(files.has(stale), '删除之前那一代的').toBe(false);
    expect(fresh && files.has(fresh), '删除之后收到的').toBe(true);
  });
});

describe('清理（memory:clear）', () => {
  /** 两个会话里各放好几种附件 */
  async function world() {
    const booted = await boot();
    const { attachments } = booted;
    const other = 'onebot:10000:group:20002';
    const put = (sessionId: string, kind: 'image' | 'video' | 'audio' | 'file', bytes: string) =>
      attachments.write(sessionId, { kind, bytes: Buffer.from(bytes) }, { from: 'onebot' });
    const mine = {
      image: await put(GROUP, 'image', '<图>'),
      video: await put(GROUP, 'video', '<视频>'),
      file: await put(GROUP, 'file', '<文件>'),
    };
    const theirs = { image: await put(other, 'image', '<别的图>'), audio: await put(other, 'audio', '<语音>') };
    return { ...booted, other, mine, theirs };
  }

  it('登记 image、audio、video、file 四种清理类型，/clear -t 选得中', async () => {
    const { host } = await boot();
    const ids = host.contributions.use
      .collect('memory:clear-type')
      .filter(({ key }) => key.startsWith(`${sessionManagerPlugin.name}/`))
      .map(({ spec }) => spec.id);
    expect(ids.sort()).toEqual(['audio', 'file', 'image', 'video']);
  });

  it('清理附件时删除存在但没有任何条目的会话目录', async () => {
    const dirs = new Set([dirOf(GROUP)]);
    const base = memoryStorage(new Map());
    const { clear } = await boot({
      store: {
        ...base,
        list: async path => (dirs.has(path) ? { path, entries: [] } : base.list(path)),
        async delete(uri) {
          if (!dirs.delete(uri)) await base.delete(uri);
        },
      },
    });
    await clear({ scope: 'session', sessionId: GROUP, types: ['image'] });
    expect(dirs.size).toBe(0);
  });

  it('只清图片时保留原名含哈希的 JSON 附件及其元信息', async () => {
    const { files, attachments, clear } = await boot();
    const file = { kind: 'file' as const, name: 'report.0123456789abcdef.json', bytes: Buffer.from('{}') };
    const uri = await attachments.write(GROUP, file, { from: 'webui' });
    await clear({ scope: 'session', sessionId: GROUP, types: ['image'] });
    expect(files.get(uri)).toEqual(new Uint8Array(file.bytes));
    expect(await attachments.list(GROUP)).toMatchObject([{ uri, name: file.name }]);
  });

  it('会话级 -t image：只删这个会话里元信息种类是图片的，一行结果标 image；说明与别的种类、别的会话不动', async () => {
    const { files, clear, mine, theirs, other } = await world();
    const results = await clear({ scope: 'session', sessionId: GROUP, types: ['image'] });
    expect(results.map(r => [r.source, r.type, r.success, toSource(r.message)])).toEqual([
      ['session-attachments', 'image', true, '会话附件里的图片已清空（1 个）'],
    ]);
    expect(
      results.map(r => localize(r.message, text => resolveText(text, ['en']))),
      '英文同样按文件计',
    ).toEqual(['Cleared images from session attachments (1 file)']);
    expect(files.has(mine.image)).toBe(false);
    expect(files.has(`${mine.image}.json`)).toBe(false);
    for (const uri of [mine.video, mine.file, theirs.image]) expect(files.has(uri), uri).toBe(true);
    expect(readmeOf(files, GROUP) ?? readmeOf(files, other)).toBeUndefined();
  });

  it('全局 -t image：各会话里的图片都删；不给类型时每种一行，全部删完的会话目录连同说明删掉', async () => {
    const { files, clear, mine, theirs } = await world();
    const image = await clear({ scope: 'all', types: ['image'] });
    expect(image.map(r => [r.type, toSource(r.message)])).toEqual([['image', '会话附件里的图片已清空（2 个）']]);
    expect(files.has(theirs.image)).toBe(false);
    expect(files.has(theirs.audio)).toBe(true);
    const all = await clear({ scope: 'all' });
    expect(all.map(r => [r.type, toSource(r.message)])).toEqual([
      ['image', '会话附件里的图片已清空（0 个）'],
      ['audio', '会话附件里的语音已清空（1 个）'],
      ['video', '会话附件里的视频已清空（1 个）'],
      ['file', '会话附件里的文件已清空（1 个）'],
    ]);
    expect(files.has(mine.file)).toBe(false);
    expect([...files.keys()]).toEqual([]);
  });

  it('全局清理时一份元信息读不了（不是不在）：这一份不删，记一条告警写明是哪一份；排在它后面的与别的会话照清，结果行照常', async () => {
    const files: MemoryFiles = new Map();
    const unreadable = seed(files, 'zz-a', Buffer.from('<读不了>'), {});
    const sibling = seed(files, 'zz-a', Buffer.from('<同一会话>'), {});
    const other = seed(files, 'zz-b', Buffer.from('<别的会话>'), {});
    const { storage: store } = metaReads(files, async uri => {
      if (uri === `${unreadable}.json`) throw new Error('<读不了>');
    });
    const warns: string[] = [];
    const { clear } = await boot({ files, store, logger: recordingLogger(warns) });
    expect((await clear({ scope: 'all' })).map(r => [r.type, r.success, toSource(r.message)])).toEqual([
      ['image', true, '会话附件里的图片已清空（0 个）'],
      ['audio', true, '会话附件里的语音已清空（0 个）'],
      ['video', true, '会话附件里的视频已清空（0 个）'],
      ['file', true, '会话附件里的文件已清空（2 个）'],
    ]);
    expect(files.has(unreadable)).toBe(true);
    for (const uri of [sibling, other]) expect(files.has(uri), uri).toBe(false);
    expect(warns).toEqual([expect.stringContaining(`${unreadable}.json`)]);
    expect(warns[0]).toContain('<读不了>');
  });

  it('全局清理时一个会话目录列不了、一份删不了（不是不在）：各记一条告警写明是哪个会话或哪一份，跳过它们，别的照清，结果行照常', async () => {
    const files: MemoryFiles = new Map();
    const unlisted = seed(files, 'zz-a', Buffer.from('<列不了>'), {});
    const stuck = seed(files, 'zz-b', Buffer.from('<删不了>'), {});
    const sibling = seed(files, 'zz-b', Buffer.from('<同一会话>'), {});
    const other = seed(files, 'zz-c', Buffer.from('<别的会话>'), {});
    const warns: string[] = [];
    const { clear } = await boot({
      files,
      store: refusing(files, { list: [dirOf('zz-a')], remove: [stuck] }),
      logger: recordingLogger(warns),
    });
    expect((await clear({ scope: 'all' })).map(r => [r.type, r.success, toSource(r.message)])).toEqual([
      ['image', true, '会话附件里的图片已清空（0 个）'],
      ['audio', true, '会话附件里的语音已清空（0 个）'],
      ['video', true, '会话附件里的视频已清空（0 个）'],
      ['file', true, '会话附件里的文件已清空（2 个）'],
    ]);
    for (const uri of [unlisted, stuck, `${stuck}.json`]) expect(files.has(uri), uri).toBe(true);
    for (const uri of [sibling, other]) expect(files.has(uri), uri).toBe(false);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain(dirOf('zz-a'));
    expect(warns[0]).toContain('<列不了>');
    expect(warns[1]).toContain(stuck);
    expect(warns[1]).toContain('<删不了>');
  });

  it('全局清理收尾时删不掉空的会话目录（不是不在）：记一条告警写明是哪个会话，别的照清；目录删掉一半（说明没了）之后再写进来时照常补写说明', async () => {
    const files: MemoryFiles = new Map();
    const warns: string[] = [];
    const { attachments, sm, clear } = await boot({
      files,
      store: refusing(files, { remove: [dirOf(GROUP)] }),
      logger: recordingLogger(warns),
    });
    await sm.ensureSession(GROUP);
    await attachments.write(GROUP, { kind: 'image', bytes: PNG }, { from: 'onebot' });
    const other = seed(files, 'zz-b', Buffer.from('<别的会话>'), {});
    expect((await clear({ scope: 'all' })).map(r => [r.type, r.success, toSource(r.message)])).toEqual([
      ['image', true, '会话附件里的图片已清空（1 个）'],
      ['audio', true, '会话附件里的语音已清空（0 个）'],
      ['video', true, '会话附件里的视频已清空（0 个）'],
      ['file', true, '会话附件里的文件已清空（1 个）'],
    ]);
    expect(files.has(other)).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(dirOf(GROUP));
    expect(warns[0]).toContain('<删不了>');
    // 删目录删到一半停下：说明删了，目录还在
    files.delete(`${dirOf(GROUP)}/README.txt`);
    await attachments.write(GROUP, { kind: 'file', bytes: BLOB }, { from: 'onebot' });
    expect(readmeOf(files, GROUP)).toBeDefined();
  });

  it('全局清理收尾时删空目录删到一半出错：排在这次清理之后的改名照常改写这个会话的说明', async () => {
    const files: MemoryFiles = new Map();
    const base = memoryStorage(files);
    let refused: string | undefined;
    const reached = deferred();
    const gate = deferred();
    const store = {
      ...base,
      delete: async (path: string) => {
        if (path !== refused) return base.delete(path);
        refused = undefined;
        reached.resolve();
        await gate.promise;
        // 删到一半：说明删了，留下的那份没有附件的元信息删不掉
        files.delete(`${path}/README.txt`);
        throw new Error('<删不了>');
      },
    } as StorageService;
    const { attachments, sm, clear } = await boot({ files, store });
    const { id } = await sm.createSession({ name: '<旧名>' }, { createdFrom: 'webui' });
    await attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'webui' });
    files.set(`${dirOf(id)}/zz.${hash('zz')}.bin.json`, '{}');
    refused = dirOf(id);
    const clearing = clear({ scope: 'all' });
    await reached.promise;
    await sm.updateSession(id, { name: '<新名>' });
    // 改写说明排进这个目录的队里，等在删目录的那一步之后
    await new Promise(r => setTimeout(r, 20));
    gate.resolve();
    await clearing;
    await until(() => readmeOf(files, id)?.includes('「<新名>」') === true);
  });

  it('全局清理时一个会话目录列不了：排在这次清理之后的改名照常改写这个会话的说明', async () => {
    const files: MemoryFiles = new Map();
    const base = memoryStorage(files);
    let refused: string | undefined;
    const reached = deferred();
    const gate = deferred();
    const store = {
      ...base,
      list: async (path: string) => {
        if (path !== refused) return base.list(path);
        refused = undefined;
        reached.resolve();
        await gate.promise;
        throw new Error('<列不了>');
      },
    } as StorageService;
    const { attachments, sm, clear } = await boot({ files, store });
    const { id } = await sm.createSession({ name: '<旧名>' }, { createdFrom: 'webui' });
    await attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'webui' });
    refused = dirOf(id);
    const clearing = clear({ scope: 'all' });
    await reached.promise;
    await sm.updateSession(id, { name: '<新名>' });
    // 改写说明排进这个目录的队里，等在列不了的那一步之后
    await new Promise(r => setTimeout(r, 20));
    gate.resolve();
    await clearing;
    await until(() => readmeOf(files, id)?.includes('「<新名>」') === true);
  });

  it('删会话：它的附件目录整个删掉（连同没有元信息的文件与说明）', async () => {
    const { files, sm, attachments } = await boot();
    await sm.ensureSession(GROUP);
    await attachments.write(GROUP, { kind: 'image', bytes: PNG }, { from: 'onebot' });
    files.set(`${dirOf(GROUP)}/zz.${hash('zz')}.bin`, Buffer.from('zz'));
    await sm.deleteSession(GROUP);
    expect([...files.keys()]).toEqual([]);
  });

  it('没有附件目录：会话级与全局都回「已清空（0 个）」', async () => {
    const { clear } = await boot();
    for (const req of [{ scope: 'session', sessionId: GROUP }, { scope: 'all' }] as const)
      expect((await clear({ ...req, types: ['audio'] })).map(r => [r.source, r.success, toSource(r.message)])).toEqual([
        ['session-attachments', true, '会话附件里的语音已清空（0 个）'],
      ]);
  });

  it('只清消息历史（-t context）：附件不动、不出结果行', async () => {
    const { files, clear, mine } = await world();
    expect(await clear({ scope: 'session', sessionId: GROUP, types: ['context'] })).toEqual([]);
    expect(files.has(mine.image)).toBe(true);
  });
});

describe('保留期', () => {
  it('只剩说明的目录删掉，手工放入的文件、子目录和缺少元信息的附件都保留', async () => {
    const files: MemoryFiles = new Map();
    const names = ['notes.txt', 'notes.json', 'sub/notes.txt', `file.${hash('a')}.bin`, `file.${hash('b')}.bin.data`];
    for (const name of names) {
      const dir = dirOf(hash(name));
      files.set(`${dir}/README.txt`, '<说明>');
      files.set(`${dir}/${name}`, '<保留>');
    }
    files.set(`${dirOf('directory')}/README.txt/notes.txt`, '<保留>');
    const keep = new Map(files);
    files.set(`${dirOf('orphan')}/file.${hash('b')}.bin.json`, '{}');
    files.set(`${dirOf(GROUP)}/README.txt`, '<说明>');
    const { app } = await boot({ files, config: {} });
    await app.stop();
    expect(files).toEqual(keep);
  });

  it('目录从存储消失后列表为空，再写附件时补上说明', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { attachments, sm, files } = await boot({ config: {} });
    await sm.ensureSession(GROUP);
    const write = () => attachments.write(GROUP, { kind: 'image', bytes: PNG }, { from: 'test' });
    await write();
    expect(await attachments.list(GROUP)).toHaveLength(1);
    files.clear();
    const marker = seed(files, 'other', BLOB, { receivedAt: 1 });
    vi.advanceTimersByTime(HOUR);
    await until(() => !files.has(marker));
    expect(await attachments.list(GROUP)).toEqual([]);
    await write();
    expect(readmeOf(files, GROUP)).toBeDefined();
  });

  it('启动时与之后每小时清一次：超过天数的删掉，总量超过上限时从最早收到的删起；没有附件剩下的会话目录删掉', async () => {
    const files: MemoryFiles = new Map();
    const now = Date.now();
    const expired = seed(files, 'zz-a', Buffer.from('<过期>'), { receivedAt: now - 31 * DAY });
    const oldest = seed(files, 'zz-b', Buffer.from('<最早的十个字节>'), { receivedAt: now - 3 * DAY });
    const newer = seed(files, 'zz-b', Buffer.from('<较新>'), { receivedAt: now - DAY });
    const newest = seed(files, 'zz-c', Buffer.from('<最新>'), { receivedAt: now });
    const limit = Buffer.byteLength('<较新><最新>');
    await boot({ files, config: { attachments: { retentionDays: 30, maxTotalMB: limit / 1024 / 1024 } } });
    await until(() => !files.has(oldest));
    expect(files.has(expired)).toBe(false);
    expect([...files.keys()].some(key => key.startsWith(dirOf('zz-a')))).toBe(false);
    for (const uri of [newer, newest]) expect(files.has(uri), uri).toBe(true);
  });

  it('天数缺省 90：收到超过 90 天的删掉；总量缺省 0，不按总量清，很大的附件留着', async () => {
    const files: MemoryFiles = new Map();
    const now = Date.now();
    const old = seed(files, 'zz-a', Buffer.from('<很旧>'), { receivedAt: now - 91 * DAY });
    const kept = seed(files, 'zz-a', Buffer.from('<没到期>'), { receivedAt: now - 89 * DAY });
    const large = seed(files, 'zz-b', Buffer.from('<很大>'), { size: 4096 * 1024 * 1024 });
    const { app } = await boot({ files, config: {} });
    // 关闭等激活时的那一遍清完
    await app.stop();
    expect(files.has(old)).toBe(false);
    for (const uri of [kept, large]) expect(files.has(uri), uri).toBe(true);
  });

  it('一份元信息读不了（不是不在）：这一份不删，记一条告警写明是哪一份；同一会话与别的会话里过期的照删', async () => {
    const files: MemoryFiles = new Map();
    const old = { receivedAt: Date.now() - 100 * DAY };
    const unreadable = seed(files, 'zz-a', Buffer.from('<读不了>'), old);
    const sibling = seed(files, 'zz-a', Buffer.from('<同一会话>'), old);
    const other = seed(files, 'zz-b', Buffer.from('<别的会话>'), old);
    const { storage: store } = metaReads(files, async uri => {
      if (uri === `${unreadable}.json`) throw new Error('<读不了>');
    });
    const warns: string[] = [];
    const { app } = await boot({ files, store, config: {}, logger: recordingLogger(warns) });
    // 关闭等激活时的那一遍清完
    await app.stop();
    expect(files.has(unreadable)).toBe(true);
    for (const uri of [sibling, other]) expect(files.has(uri), uri).toBe(false);
    expect(warns).toEqual([expect.stringContaining(`${unreadable}.json`)]);
    expect(warns[0]).toContain('<读不了>');
  });

  it('两项都设成 0：不按它们清，很旧、很大的附件都留着', async () => {
    const files: MemoryFiles = new Map();
    const old = seed(files, 'zz-a', Buffer.from('<很旧>'), { receivedAt: Date.now() - 365 * DAY });
    const large = seed(files, 'zz-b', Buffer.from('<很大>'), { size: 4096 * 1024 * 1024 });
    const { app } = await boot({ files, config: NO_RETENTION });
    await app.stop();
    for (const uri of [old, large]) expect(files.has(uri), uri).toBe(true);
  });

  it('间隔按 intervalHours：激活时清一次，之后每隔这么多小时一次', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const files: MemoryFiles = new Map();
    const { storage: store, calls } = gated(files);
    await boot({ files, store, config: { attachments: { retentionDays: 1, intervalHours: 3 } } });
    await until(() => calls('list', ROOT) === 1);
    const old = seed(files, 'zz-a', Buffer.from('<过期>'), { receivedAt: Date.now() - 2 * DAY });
    vi.advanceTimersByTime(3 * HOUR - 1);
    // 到点清的那一遍在微任务里开始列目录：等一拍宏任务就看得到
    await new Promise(r => setTimeout(r, 0));
    expect(calls('list', ROOT), '不到 3 小时不清').toBe(1);
    vi.advanceTimersByTime(1);
    await until(() => !files.has(old));
    expect(calls('list', ROOT)).toBe(2);
  });

  it('intervalHours 只收 1 到 168：定时器的毫秒数超过 2^31−1 时会当成 1 毫秒', () => {
    const parse = (intervalHours: number) => () =>
      parseConfig(sessionManagerPlugin.configSchema ?? {}, { attachments: { intervalHours } });
    for (const ok of [1, 168]) expect(parse(ok), String(ok)).not.toThrow();
    for (const bad of [0, 0.5, 169]) expect(parse(bad), String(bad)).toThrow();
  });

  it('还在路上的不删，也不当作腾出了地方：照旧从别的里删到不超', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    // 上限装得下写下的那一份、装不下在路上的那一份
    const { attachments, files } = await boot({ config: { attachments: { maxTotalMB: 50 / 1024 / 1024 } } });
    const receipt = attachments.receive(GROUP, { from: 'onebot' });
    const carried = await receipt.store({ kind: 'image', bytes: Buffer.alloc(100, 1) });
    const written = await attachments.write(GROUP, { kind: 'image', bytes: Buffer.from('<写下的>') }, { from: 'zz' });
    vi.advanceTimersByTime(3_600_000);
    await until(() => !files.has(written));
    expect(files.has(carried)).toBe(true);
  });
});

describe('按收到时间段清（/attachments clean）', () => {
  /** 这一天按本机时区的 0 点 */
  const midnight = (date: string) => new Date(`${date}T00:00:00`).getTime();
  const USAGE =
    '要给出起始与结束两个日期，起始不晚于结束：/attachments clean <起始日期> <结束日期>。日期写 YYYY-MM-DD，按本机时区，两头那天都算在内';

  it('门槛同 /clear all：只有 owner、要确认；另登记父指令 attachments', async () => {
    const { command } = await boot({ withCommands: true });
    expect(command('attachments.clean')?.policy).toEqual({ level: 'owner', confirm: true });
    expect(command('attachments.clean')?.policy).toEqual(command('clear.all')?.policy);
    expect(command('attachments')?.isGroup).toBe(false);
  });

  it('清全部会话里收到时间在这几天里的，两头那天都算；之外的与没有元信息的不动；清完没有附件的会话目录删掉', async () => {
    const files: MemoryFiles = new Map();
    const before = seed(files, 'zz-a', Buffer.alloc(1, 1), { receivedAt: midnight('2026-11-02') - 1 });
    const first = seed(files, 'zz-a', Buffer.alloc(1000, 2), { receivedAt: midnight('2026-11-02') });
    const last = seed(files, 'zz-b', Buffer.alloc(1100, 3), { receivedAt: midnight('2026-11-05') - 1 });
    files.set(`${dirOf('zz-b')}/README.txt`, '<说明>');
    const after = seed(files, 'zz-c', Buffer.alloc(1, 4), { receivedAt: midnight('2026-11-05') });
    const bare = `${dirOf('zz-c')}/zz.${hash('zz')}.bin`;
    files.set(bare, Buffer.from('zz'));
    const { command } = await boot({ files, withCommands: true });

    expect(await cleanBy(command, '2026-11-02', '2026-11-04')).toBe(
      '已清掉 2026-11-02 到 2026-11-04 收到的会话附件 2 份，合计 2.1 kB',
    );
    for (const uri of [first, last]) {
      expect(files.has(uri), uri).toBe(false);
      expect(files.has(`${uri}.json`), uri).toBe(false);
    }
    for (const uri of [before, after, bare]) expect(files.has(uri), uri).toBe(true);
    expect(
      [...files.keys()].some(key => key.startsWith(`${dirOf('zz-b')}/`)),
      '会话目录连同说明',
    ).toBe(false);

    expect(await cleanBy(command, '2026-11-01', '2026-11-01'), '起止同一天').toBe(
      '已清掉 2026-11-01 到 2026-11-01 收到的会话附件 1 份，合计 1 B',
    );
    expect(files.has(before)).toBe(false);
  });

  it('还在路上的不删，回执不算它', async () => {
    const { attachments, files, command } = await boot({ withCommands: true });
    const receipt = attachments.receive(GROUP, { from: 'onebot' });
    const carried = await receipt.store({ kind: 'image', bytes: Buffer.alloc(10, 1) });
    const written = await attachments.write(GROUP, { kind: 'image', bytes: Buffer.alloc(20, 2) }, { from: 'zz' });
    expect(await cleanBy(command, '2000-01-01', '2999-12-31')).toBe(
      '已清掉 2000-01-01 到 2999-12-31 收到的会话附件 1 份，合计 20 B',
    );
    expect(files.has(carried)).toBe(true);
    expect(files.has(written)).toBe(false);
  });

  it('参数缺、写法不对、没有这一天、起始晚于结束：不清，回执写正确写法', async () => {
    const files: MemoryFiles = new Map();
    const old = seed(files, 'zz-a', Buffer.from('<旧>'), { receivedAt: midnight('2026-11-02') });
    const { command } = await boot({ files, withCommands: true });
    for (const args of [
      [],
      ['2026-11-02'],
      ['2026-11-2', '2026-11-04'],
      ['2026-1-02', '2026-11-04'],
      ['2026-11-02', '2026/11/04'],
      ['2026-11-02', '2026-11-04T00:00'],
      ['x2026-11-02', '2026-11-04'],
      ['2026-02-30', '2026-11-04'],
      ['2026-11-03', '2026-11-02'],
    ])
      expect(await cleanBy(command, ...args), JSON.stringify(args)).toBe(USAGE);
    expect(files.has(old)).toBe(true);
  });

  it('停用时停在当前这一个会话目录，关闭等它清完这个目录；回执是中止', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold } = gated(files);
    const a = seed(files, 'zz-a', Buffer.from('<甲>'), { receivedAt: midnight('2026-11-02') });
    const b = seed(files, 'zz-b', Buffer.from('<乙>'), { receivedAt: midnight('2026-11-02') });
    const { app, command } = await boot({ files, store, withCommands: true });
    const deleting = hold('delete', a);
    const cleaning = cleanBy(command, '2026-11-02', '2026-11-02');
    await deleting.reached;
    const disabling = app.plugins.disable(sessionManagerPlugin.name);
    if (disabling === false) throw new Error('停用没有受理');
    let stopped = false;
    const stopping = disabling.then(() => {
      stopped = true;
    });
    await new Promise(r => setTimeout(r, 20));
    expect(stopped, '关闭等着这个目录清完').toBe(false);
    deleting.release();
    await stopping;
    await expect(cleaning).rejects.toMatchObject({ name: 'AbortError' });
    expect(files.has(a)).toBe(false);
    expect(files.has(b), '没轮到的会话目录').toBe(true);
  });

  it('列目录的途中停用：没列到的会话目录不再列，什么都不删；回执是中止', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold, calls } = gated(files);
    const a = `${dirOf('zz-a')}/README.txt`;
    files.set(a, '<说明>');
    const b = seed(files, 'zz-b', Buffer.from('<乙>'), { receivedAt: midnight('2026-11-02') });
    const { app, command } = await boot({ files, store, withCommands: true });
    const listing = hold('list', dirOf('zz-a'));
    const cleaning = cleanBy(command, '2026-11-02', '2026-11-02');
    await listing.reached;
    const disabling = app.plugins.disable(sessionManagerPlugin.name);
    if (disabling === false) throw new Error('停用没有受理');
    // 设上关闭标记之后，下一个微任务开始关、断开信号
    await until(() => app.plugins.getPlugin(sessionManagerPlugin.name)?.state === 'deactivating');
    await new Promise(r => setTimeout(r, 0));
    listing.release();
    await disabling;
    await expect(cleaning).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls('list', dirOf('zz-b'))).toBe(0);
    for (const uri of [a, b]) expect(files.has(uri), uri).toBe(true);
  });

  it('列出后元信息消失，按日期清理保留文件，列表和单份查询都不再返回它', async () => {
    const { attachments, files, command } = await boot({ withCommands: true });
    const uri = await attachments.write(GROUP, { kind: 'file', bytes: BLOB }, { from: 'test' });
    expect(await attachments.list(GROUP)).toHaveLength(1);
    files.delete(`${uri}.json`);
    expect(await attachments.get(uri)).toBeUndefined();
    expect(await attachments.list(GROUP)).toEqual([]);
    expect(await cleanBy(command, '2000-01-01', '2999-12-31')).toContain('0 份');
    expect(files.has(uri)).toBe(true);
  });

  it('列完目录到实际删除之间元信息损坏，文件保留且不计入回执', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold } = gated(files);
    const uri = seed(files, 'a', BLOB, {});
    seed(files, 'b', PNG, {});
    const { command } = await boot({ files, store, withCommands: true });
    const listing = hold('list', dirOf('b'));
    const cleaning = cleanBy(command, '2000-01-01', '2999-12-31');
    await listing.reached;
    files.set(`${uri}.json`, '{}');
    listing.release();
    expect(await cleaning).toContain('1 份');
    expect(files.has(uri)).toBe(true);
  });

  it('列完目录到实际删除之间一份元信息读不了了（不是不在）：这一份不删，记一条告警写明是哪一份；别的会话照删，回执不算它', async () => {
    const files: MemoryFiles = new Map();
    const flaky = seed(files, 'zz-a', Buffer.from('<甲>'), { receivedAt: midnight('2026-11-02') });
    const other = seed(files, 'zz-b', Buffer.from('<乙>'), { receivedAt: midnight('2026-11-02') });
    // 列出时读得了，删之前核对时读不了
    let reads = 0;
    const { storage: store } = metaReads(files, async uri => {
      if (uri === `${flaky}.json` && ++reads === 2) throw new Error('<读不了>');
    });
    const warns: string[] = [];
    const { command } = await boot({ files, store, withCommands: true, logger: recordingLogger(warns) });
    expect(await cleanBy(command, '2026-11-02', '2026-11-02')).toBe(
      '已清掉 2026-11-02 到 2026-11-02 收到的会话附件 1 份，合计 5 B',
    );
    expect(files.has(flaky)).toBe(true);
    expect(files.has(other)).toBe(false);
    expect(warns).toEqual([expect.stringContaining(`${flaky}.json`)]);
  });

  it('一个会话目录列不了、一份删不了（不是不在）：各记一条告警写明是哪个会话或哪一份，跳过它们，别的照删，回执只算删掉的', async () => {
    const files: MemoryFiles = new Map();
    const day = { receivedAt: midnight('2026-11-02') };
    const unlisted = seed(files, 'zz-a', Buffer.from('<列不了>'), day);
    const stuck = seed(files, 'zz-b', Buffer.from('<删不了>'), day);
    const sibling = seed(files, 'zz-b', Buffer.from('<同一会话>'), day);
    const other = seed(files, 'zz-c', Buffer.from('<别的会话>'), day);
    const warns: string[] = [];
    const { command } = await boot({
      files,
      store: refusing(files, { list: [dirOf('zz-a')], remove: [stuck] }),
      withCommands: true,
      logger: recordingLogger(warns),
    });
    expect(await cleanBy(command, '2026-11-02', '2026-11-02')).toBe(
      '已清掉 2026-11-02 到 2026-11-02 收到的会话附件 2 份，合计 28 B',
    );
    for (const uri of [unlisted, stuck, `${stuck}.json`]) expect(files.has(uri), uri).toBe(true);
    for (const uri of [sibling, other]) expect(files.has(uri), uri).toBe(false);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain(dirOf('zz-a'));
    expect(warns[0]).toContain('<列不了>');
    expect(warns[1]).toContain(stuck);
    expect(warns[1]).toContain('<删不了>');
  });

  it('一份附件删掉之后它的元信息删不了（不是不在）：记一条告警写明是哪一份，元信息留着，别的照删，回执算上这一份', async () => {
    const files: MemoryFiles = new Map();
    const day = { receivedAt: midnight('2026-11-02') };
    const stuck = seed(files, 'zz-a', Buffer.from('<元信息删不了>'), day);
    const kept = seed(files, 'zz-a', Buffer.from('<不在这几天>'), { receivedAt: midnight('2026-11-01') });
    const other = seed(files, 'zz-b', Buffer.from('<别的会话>'), day);
    const warns: string[] = [];
    const { command } = await boot({
      files,
      store: refusing(files, { remove: [`${stuck}.json`] }),
      withCommands: true,
      logger: recordingLogger(warns),
    });
    expect(await cleanBy(command, '2026-11-02', '2026-11-02')).toBe(
      '已清掉 2026-11-02 到 2026-11-02 收到的会话附件 2 份，合计 34 B',
    );
    for (const uri of [stuck, other]) expect(files.has(uri), uri).toBe(false);
    for (const uri of [`${stuck}.json`, kept]) expect(files.has(uri), uri).toBe(true);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(`${stuck}.json`);
    expect(warns[0]).toContain('<删不了>');
  });

  it('收尾时删不掉空的会话目录（不是不在）：记一条告警写明是哪个会话，别的照删，回执照常', async () => {
    const files: MemoryFiles = new Map();
    const day = { receivedAt: midnight('2026-11-02') };
    // zz-a 列出时就只剩说明，zz-b 删完之后只剩说明
    files.set(`${dirOf('zz-a')}/README.txt`, '<说明>');
    files.set(`${dirOf('zz-b')}/README.txt`, '<说明>');
    const mine = seed(files, 'zz-b', Buffer.from('<同一会话>'), day);
    const other = seed(files, 'zz-c', Buffer.from('<别的会话>'), day);
    const warns: string[] = [];
    const { command } = await boot({
      files,
      store: refusing(files, { remove: [dirOf('zz-a'), dirOf('zz-b')] }),
      withCommands: true,
      logger: recordingLogger(warns),
    });
    expect(await cleanBy(command, '2026-11-02', '2026-11-02')).toBe(
      '已清掉 2026-11-02 到 2026-11-02 收到的会话附件 2 份，合计 28 B',
    );
    for (const uri of [mine, other]) expect(files.has(uri), uri).toBe(false);
    expect([...files.keys()].some(key => key.startsWith(`${dirOf('zz-c')}/`))).toBe(false);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain(dirOf('zz-a'));
    expect(warns[1]).toContain(dirOf('zz-b'));
    for (const warn of warns) expect(warn).toContain('<删不了>');
  });

  it('列完之后、删之前同一份又写进来（收到时间换成这一次的）：这一份不删，不算进回执', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold } = gated(files);
    const bytes = Buffer.from('<同一份>');
    const again = seed(files, 'zz-a', bytes, { receivedAt: midnight('2026-11-02') });
    const other = seed(files, 'zz-b', Buffer.from('<乙>'), { receivedAt: midnight('2026-11-02') });
    const { attachments, command } = await boot({ files, store, withCommands: true });
    const listing = hold('list', dirOf('zz-b'));
    const cleaning = cleanBy(command, '2026-11-02', '2026-11-02');
    await listing.reached;
    expect(await attachments.write('zz-a', { kind: 'file', name: 'file.bin', bytes }, { from: 'zz' })).toBe(again);
    listing.release();
    expect(await cleaning).toBe('已清掉 2026-11-02 到 2026-11-02 收到的会话附件 1 份，合计 5 B');
    expect(files.has(again)).toBe(true);
    expect(files.has(other)).toBe(false);
  });

  it('删的时候附件已经不在了（别处删掉的）：不算进回执', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold } = gated(files);
    const gone = seed(files, 'zz-a', Buffer.from('<别处删了>'), { receivedAt: midnight('2026-11-02') });
    const { command } = await boot({ files, store, withCommands: true });
    const deleting = hold('delete', gone);
    const cleaning = cleanBy(command, '2026-11-02', '2026-11-02');
    await deleting.reached;
    files.delete(gone);
    deleting.release();
    expect(await cleaning).toBe('已清掉 2026-11-02 到 2026-11-02 收到的会话附件 0 份，合计 0 B');
    expect([...files.keys()], '元信息与会话目录照样删掉').toEqual([]);
  });
});

describe('列出、取元信息、删一份', () => {
  it('list 只列附件（不含元信息与说明），收到得晚的在前；get 取元信息；remove 删掉附件与元信息，最后一份删掉时目录一并删', async () => {
    const { attachments, files, sm } = await boot();
    expect(await attachments.list('zz-none')).toEqual([]);
    const { id } = await sm.createSession({ name: '<占位会话>' }, { createdFrom: 'webui' });
    const first = await attachments.write(id, { kind: 'image', bytes: PNG, name: 'a.png' }, { from: 'webui' });
    await new Promise(r => setTimeout(r, 2));
    const second = await attachments.write(id, { kind: 'file', bytes: BLOB, name: 'b.dat' }, { from: 'webui' });
    expect(readmeOf(files, id)).toBeDefined();
    const listed = await attachments.list(id);
    expect(listed.map(a => a.uri)).toEqual([second, first]);
    expect(listed[1]).toMatchObject({ uri: first, name: 'a.png', kind: 'image', format: 'PNG', size: PNG.byteLength });
    expect(await attachments.get(first)).toEqual(listed[1]);
    expect(await attachments.get(`${first}.json`)).toBeUndefined();
    expect(await attachments.get(`${dirOf(id)}/README.txt`)).toBeUndefined();
    expect(await attachments.get('workspace:/a.png')).toBeUndefined();
    expect(await attachments.list('zz-none')).toEqual([]);
    expect(await attachments.remove(first)).toBe(true);
    expect(await attachments.remove(first)).toBe(false);
    expect(files.has(`${first}.json`)).toBe(false);
    expect(await attachments.remove(second)).toBe(true);
    expect([...files.keys()]).toEqual([]);
    expect(await attachments.list(id)).toEqual([]);
  });

  it('文件被移走后列表不再显示，仍能按地址取到旁边的元信息并清掉它', async () => {
    const { attachments, files } = await boot();
    const uri = seed(files, GROUP, BLOB, { name: 'notes.txt' });
    expect(await attachments.list(GROUP)).toHaveLength(1);
    files.delete(uri);
    expect(await attachments.list(GROUP)).toEqual([]);
    expect(await attachments.get(uri)).toMatchObject({ name: 'notes.txt' });
    expect(await attachments.remove(uri)).toBe(false);
    expect(files.size).toBe(0);
  });

  it('先列过的会话里再写一份，list 列得出', async () => {
    const { attachments } = await boot();
    expect(await attachments.list(GROUP)).toEqual([]);
    const uri = await attachments.write(GROUP, { kind: 'image', bytes: PNG }, { from: 'onebot' });
    expect((await attachments.list(GROUP)).map(a => a.uri)).toEqual([uri]);
  });

  it('列出目录里已有的附件时跳过元信息不合规的文件', async () => {
    const files: MemoryFiles = new Map();
    const good = seed(files, GROUP, Buffer.from('<好>'), { name: 'g.txt' });
    const bad = seed(files, GROUP, Buffer.from('<坏>'), { kind: 'nonsense' as never });
    const { attachments } = await boot({ files });
    expect((await attachments.list(GROUP)).map(a => a.uri)).toEqual([good]);
    expect(await attachments.get(bad)).toBeUndefined();
  });

  // 下面几条不按保留期清：激活时的那一遍也会读元信息，读的次数与先后只算用例里做的

  it('目录里已有很多份：元信息同时读，同时在读的有上限；只读附件的元信息', async () => {
    const files: MemoryFiles = new Map();
    for (let i = 0; i < 100; i++) seed(files, GROUP, Buffer.from(`<${i}>`), {});
    const { storage: store, stats } = metaReads(files, () => new Promise(r => setTimeout(r, 1)));
    const { attachments } = await boot({ files, store });
    expect(await attachments.list(GROUP)).toHaveLength(100);
    expect(stats.peak).toBeGreaterThan(1);
    expect(stats.peak).toBeLessThan(100);
    expect(stats.reads).toBe(100);
  });

  it('同一时刻收到的几份按目录里的次序列出，不随元信息读完的先后变', async () => {
    const files: MemoryFiles = new Map();
    const uris = Array.from({ length: 5 }, (_, i) => seed(files, GROUP, Buffer.from(`<${i}>`), { receivedAt: 1 }));
    // 排在前面的读得慢：先读完的是排在后面的
    const { storage: store } = metaReads(
      files,
      uri => new Promise(r => setTimeout(r, 5 * (uris.length - uris.indexOf(uri.slice(0, -'.json'.length))))),
    );
    const { attachments } = await boot({ files, store });
    expect((await attachments.list(GROUP)).map(a => a.uri)).toEqual(uris);
  });

  it('一份元信息读不了（不是不在）：list 抛这个错，别的不再开读', async () => {
    const files: MemoryFiles = new Map();
    const uris = Array.from({ length: 100 }, (_, i) => seed(files, GROUP, Buffer.from(`<${i}>`), {}));
    const { storage: store, stats } = metaReads(files, async uri => {
      if (uri === `${uris[0]}.json`) throw new Error('<读不了>');
      await new Promise(r => setTimeout(r, 5));
    });
    const { attachments } = await boot({ files, store });
    await expect(attachments.list(GROUP)).rejects.toThrow('<读不了>');
    await until(() => stats.inFlight === 0);
    expect(stats.reads).toBeLessThan(uris.length);
  });

  it('按种类清理重读元信息，保留改了种类的，清掉新放进来的', async () => {
    const { attachments, files, clear } = await boot();
    const changed = seed(files, GROUP, BLOB, {});
    expect((await attachments.list(GROUP))[0].kind).toBe('file');
    seed(files, GROUP, BLOB, { kind: 'video' });
    const late = seed(files, GROUP, PNG, {});
    await clear({ scope: 'session', sessionId: GROUP, types: ['file'] });
    expect(files.has(late)).toBe(false);
    expect((await attachments.list(GROUP)).map(a => [a.uri, a.kind])).toEqual([[changed, 'video']]);
  });

  it('附件写法的子目录不算附件：旁边有合规的元信息也不列', async () => {
    const files: MemoryFiles = new Map();
    const real = seed(files, GROUP, Buffer.from('<真的>'), {});
    const dir = seed(files, GROUP, Buffer.from('<目录>'), {});
    files.delete(dir);
    files.set(`${dir}/inner.txt`, '<目录里的文件>');
    const { attachments } = await boot({ files });
    expect((await attachments.list(GROUP)).map(a => a.uri)).toEqual([real]);
    expect(await attachments.get(dir)).toBeUndefined();
  });
});

describe('按会话目录排队的表', () => {
  it('删除报错后照常列出新放进来的附件', async () => {
    const files: MemoryFiles = new Map();
    const store = {
      ...memoryStorage(files),
      delete: async () => {
        throw new Error('<删不掉>');
      },
    } as StorageService;
    const { attachments } = await boot({ files, store });
    await expect(attachments.remove(`${dirOf(GROUP)}/file.${hash('<没有>')}.bin`)).rejects.toThrow('<删不掉>');
    const uri = seed(files, GROUP, BLOB, {});
    expect((await attachments.list(GROUP)).map(file => file.uri)).toEqual([uri]);
  });

  it('没有附件目录的会话建档、改名之后不留在表里', async () => {
    const { storage: store, calls } = gated(new Map());
    const { sm } = await boot({ store });
    const { id } = await sm.createSession({ name: '<没有附件>' }, { createdFrom: 'webui' });
    await until(() => calls('list', dirOf(id)) === 1);
    // 等建档时的那一次做完：排在它后面的改写照它看到的用，不另看
    await new Promise(r => setTimeout(r, 20));
    await sm.updateSession(id, { name: '<改名>' });
    await until(() => calls('list', dirOf(id)) === 2);
  });

  it('已有附件能反复列出，说明不变时只写一次', async () => {
    const files: MemoryFiles = new Map();
    seed(files, GROUP, Buffer.from('<上次启动>'), {});
    const { storage: store, calls } = gated(files);
    const { attachments, sm } = await boot({ files, store });
    expect(await attachments.list(GROUP)).toHaveLength(1);
    expect(await attachments.list(GROUP)).toHaveLength(1);

    const { id } = await sm.createSession({ name: '<占位会话>' }, { createdFrom: 'webui' });
    await attachments.write(id, { kind: 'image', bytes: PNG }, { from: 'webui' });
    await attachments.write(id, { kind: 'file', bytes: BLOB }, { from: 'webui' });
    expect(calls('writeFile', `${dirOf(id)}/README.txt`), '说明只写一次').toBe(1);
  });

  it('排着别的操作时不拿掉，拿掉之后再来的照常排：同一个目录上的操作一个接一个做', async () => {
    const files: MemoryFiles = new Map();
    const { storage: store, hold } = gated(files);
    const { attachments } = await boot({ files, store });
    const write = (tag: string) =>
      attachments.write(GROUP, { kind: 'image', bytes: Buffer.from(tag) }, { from: 'onebot' });
    const uriOf = (tag: string) => `${dirOf(GROUP)}/image.${hash(tag)}.bin`;
    // 写进来又删光：这个目录已不在表里
    expect(await attachments.remove(await write('<一>'))).toBe(true);

    const only = await write('<二>');
    const deleting = hold('delete', only);
    const removing = attachments.remove(only);
    await deleting.reached;
    const writingThird = hold('writeFile', `${uriOf('<三>')}.json`);
    let thirdStarted = false;
    void writingThird.reached.then(() => {
      thirdStarted = true;
    });
    const third = write('<三>');
    await new Promise(r => setTimeout(r, 20));
    expect(thirdStarted, '排在删除之后').toBe(false);

    // 删光目录的那一个做完时还排着写入：这一项留着，写入途中再来的排在它后面
    deleting.release();
    expect(await removing).toBe(true);
    await writingThird.reached;
    const fourth = write('<四>');
    await new Promise(r => setTimeout(r, 20));
    expect(files.has(`${uriOf('<四>')}.json`), '排在第三份之后').toBe(false);
    writingThird.release();
    expect(await Promise.all([third, fourth])).toEqual([uriOf('<三>'), uriOf('<四>')]);
    expect(files.has(uriOf('<三>')) && files.has(uriOf('<四>'))).toBe(true);
  });
});
