import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import type {} from '../../packages/api-message-archive/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryFiles from '../../packages/plugin-memory-files/src/index.js';
import memorySqlite from '../../packages/plugin-memory-sqlite/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import vectorstoreFlat from '../../packages/plugin-vectorstore-flat/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 向量没存进盘的那段时间：自带的平面向量库、SQLite 记忆与向量记忆装在一起，数据都在一个临时目录里，停下再启动读的是同一份。
// 盘写满由 storage 替身的 writeFile 报 ENOSPC（只管 vectors.json，SQLite 自己开文件）；向量化是定值替身。
// 看的都是 vectors.json 里最后有什么：它就是下次启动召回得到的
// ════════════════════════════════════════════════════════════

const S = 'webui:s';
const FILE = 'vectors.json';
const REWRITES = 'memory-vector-rewrites';

let dir: string;
const disk = { full: false, ms: 0, writes: 0 };
const apps: App[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zz-vector-disk-'));
  Object.assign(disk, { full: false, ms: 0, writes: 0 });
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  rmSync(dir, { recursive: true, force: true });
});

const local = (uri: string) => join(dir, uri.split('/').pop()!);
const diskStorage = {
  readFile: (uri: string) => readFile(local(uri), 'utf-8'),
  async writeFile(uri: string, data: string) {
    disk.writes++;
    if (disk.ms) await new Promise(resolve => setTimeout(resolve, disk.ms));
    if (disk.full) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    await writeFile(local(uri), data);
  },
  resolveLocalPath: async (uri: string) => local(uri),
} as unknown as StorageService;

/** 盘上各条向量的正文，按时间排 */
const saved = () =>
  (JSON.parse(readFileSync(join(dir, FILE), 'utf-8')) as { metadata: { timestamp: number; content: string } }[])
    .sort((a, b) => a.metadata.timestamp - b.metadata.timestamp)
    .map(({ metadata }) => metadata.content);

async function start(backend: typeof memorySqlite | typeof memoryFiles = memorySqlite) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, services, memory });
  host.provide.use(storage, diskStorage);
  await app.plugins.register(backend);
  const mem = host.services.use.get(memory)!;
  if (!(await mem.getMetadata('memory-vector', 'progress-floor')))
    await mem.saveMetadata('memory-vector', 'progress-floor', { at: 1 });
  host.provide.use(embedding, { modelId: 'zz:a', embed: async () => [1, 0] });
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(vectorstoreFlat);
  await app.plugins.register(memoryVector);
  const bus = host.events.use;
  /** 收录闲下来：后台的读写都落定 */
  const quiet = async () => {
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  await quiet();
  return {
    app,
    mem,
    quiet,
    async say(timestamp: number, content: string, sessionId = S) {
      const message = { role: 'assistant' as const, content, timestamp };
      await mem.saveMessage(sessionId, message);
      await bus.emit('message-archive:written', { sessionId, message });
      await quiet();
    },
    async rewrite(timestamp: number, content: string) {
      await mem.replaceMessageAt(S, timestamp, content, {});
      await bus.emit('memory:messages-rewritten', {
        sessionId: S,
        messages: [{ role: 'assistant', content, timestamp }],
      });
      await quiet();
    },
    async rollback(...timestamps: number[]) {
      await mem.deleteMessagesByTimestamps(S, timestamps);
      void bus.emit('memory:messages-deleted', { sessionId: S, timestamps });
      await quiet();
    },
    async clear(scope: 'all' | 'session') {
      const results: HookContextMap['memory:clear']['results'] = [];
      await host.hooks.use.run('memory:clear', { scope, sessionId: S, types: ['vector'], results });
      return results.map(({ success, message }) => ({ success, message: toSource(message) }));
    },
    /** 与会话管理删会话一样：先报删了，再清它的历史与向量，交回向量这一行 */
    async deleteSession() {
      await bus.emit('session:deleted', S);
      const results: HookContextMap['memory:clear']['results'] = [];
      await host.hooks.use.run('memory:clear', { scope: 'session', sessionId: S, results }, async () => {
        await mem.clearSession(S);
        results.push({ source: 'memory', type: 'context', success: true, message: '已清理' });
      });
      return results.find(({ type }) => type === 'vector')!;
    },
    async clearHistory(scope: 'all' | 'session') {
      const results: HookContextMap['memory:clear']['results'] = [];
      await host.hooks.use.run('memory:clear', { scope, sessionId: S, types: ['context'], results }, async () => {
        await (scope === 'all' ? mem.clearAll() : mem.clearSession(S));
        results.push({ source: 'memory', type: 'context', success: true, message: '已清理' });
      });
    },
    redos: async () => (await mem.listMetadata(REWRITES)).map(({ data }) => data),
    async stop() {
      await app.stop();
      apps.splice(apps.indexOf(app), 1);
    },
  };
}

/** 停下，数据目录换成此刻的拷贝：它就是这时崩溃留下的样子 */
async function crash(w: Awaited<ReturnType<typeof start>>) {
  const crashed = mkdtempSync(join(tmpdir(), 'zz-vector-crash-'));
  cpSync(dir, crashed, { recursive: true });
  await w.stop();
  rmSync(dir, { recursive: true, force: true });
  dir = crashed;
  disk.ms = 0;
}

it('盘写满时说的话：停下、腾出空间再启动，补进向量库，补完不留重做记录', async () => {
  const w = await start();
  await w.say(2, '写满前');
  disk.full = true;
  await w.say(3, '写满时');
  await w.stop();
  expect(saved()).toEqual(['写满前']);

  disk.full = false;
  const again = await start();
  expect(saved()).toEqual(['写满前', '写满时']);
  expect(await again.redos()).toEqual([]);
});

it('盘写满时改写的一条：停下、腾出空间再启动，换成改写后的正文', async () => {
  const w = await start();
  await w.say(2, '原文');
  disk.full = true;
  await w.rewrite(2, '改写后');
  await w.stop();
  expect(saved()).toEqual(['原文']);

  disk.full = false;
  await start();
  expect(saved()).toEqual(['改写后']);
});

it('盘写满时说的话，不重启就腾出了空间：下一句收录时一起存下，不重复', async () => {
  const w = await start();
  disk.full = true;
  await w.say(2, '写满时');
  disk.full = false;
  await w.say(3, '腾出之后');
  expect(saved()).toEqual(['写满时', '腾出之后']);
  expect(await w.redos()).toEqual([]);
});

it('盘写满时说的话，腾出空间之后直接停下：停下时存进盘，再启动不重复', async () => {
  const w = await start();
  disk.full = true;
  await w.say(2, '写满时');
  disk.full = false;
  await w.stop();
  expect(saved()).toEqual(['写满时']);
  const again = await start();
  expect(await again.redos()).toEqual([]);
  expect(saved()).toEqual(['写满时']);
});

it.each(['all', 'session'] as const)('盘写满时清空向量（%s）：报没清成，写明原因', async scope => {
  const w = await start();
  await w.say(2, '原文');
  disk.full = true;
  expect(await w.clear(scope)).toEqual([
    { success: false, message: '向量清空失败：ENOSPC: no space left on device, write' },
  ]);
  expect(saved()).toEqual(['原文']);
});

it.each([
  ['sqlite', memorySqlite],
  // 元数据一条一个文件，读历史按会话排队：各条落定的时刻错开
  ['files', memoryFiles],
])('一次回滚许多条，向量库只存盘一次（%s 记忆）', async (_, backend) => {
  const w = await start(backend);
  const timestamps = Array.from({ length: 200 }, (_, i) => i + 2);
  for (const timestamp of timestamps)
    await w.mem.saveMessage(S, { role: 'assistant', content: `第 ${timestamp} 句`, timestamp });
  await w.say(300, '留着的');
  await vi.waitFor(() => expect(saved()).toHaveLength(201), 5000);
  await w.quiet();
  Object.assign(disk, { ms: 5, writes: 0 });
  await w.rollback(...timestamps);
  await vi.waitFor(() => expect(saved()).toEqual(['留着的']), 5000);
  await vi.waitFor(async () => expect(await w.redos()).toEqual([]), 5000);
  expect(disk.writes).toBe(1);
});

it.each(['停下', '崩溃'])('盘写满时回滚许多条、随后%s：腾出空间再启动，一次删完，只存盘一次', async action => {
  const w = await start();
  const timestamps = Array.from({ length: 200 }, (_, i) => i + 2);
  for (const timestamp of timestamps)
    await w.mem.saveMessage(S, { role: 'assistant', content: `第 ${timestamp} 句`, timestamp });
  await w.say(300, '留着的');
  await vi.waitFor(() => expect(saved()).toHaveLength(201), 5000);
  disk.full = true;
  await w.rollback(...timestamps);
  await (action === '停下' ? w.stop() : crash(w));
  expect(saved()).toHaveLength(201);

  Object.assign(disk, { full: false, writes: 0 });
  const again = await start();
  await vi.waitFor(async () => expect(await again.redos()).toEqual([]));
  expect(saved()).toEqual(['留着的']);
  expect(disk.writes).toBe(1);
});

describe('盘写满时删会话：报没清成，之后照样清掉', () => {
  const OTHER = 'webui:other';
  async function setup() {
    const w = await start();
    await w.say(2, '删掉的');
    await w.say(3, '别的会话的', OTHER);
    disk.full = true;
    expect(await w.deleteSession()).toMatchObject({ success: false });
    expect(saved()).toEqual(['删掉的', '别的会话的']);
    return w;
  }

  it('停下、腾出空间再启动：只清它的', async () => {
    const w = await setup();
    await w.stop();
    disk.full = false;
    const again = await start();
    expect(saved()).toEqual(['别的会话的']);
    expect(await again.redos()).toEqual([]);
  });

  it('同名会话还满着时说了话，腾出空间之后又说了一句：旧的清掉，新说的都在，再启动也一样', async () => {
    const w = await setup();
    await w.say(4, '满着时说的');
    disk.full = false;
    await w.say(5, '腾出之后说的');
    await vi.waitFor(async () => expect(await w.redos()).toEqual([]));
    expect(saved()).toEqual(['别的会话的', '满着时说的', '腾出之后说的']);
    await w.stop();
    await start();
    expect(saved()).toEqual(['别的会话的', '满着时说的', '腾出之后说的']);
  });
});

describe.each(['all', 'session'] as const)('盘写满时回滚与改写，随后清空向量（%s）', scope => {
  async function setup() {
    const w = await start();
    await w.say(2, '回滚的');
    await w.say(3, '原文');
    disk.full = true;
    await w.rollback(2);
    await w.rewrite(3, '改写后');
    return w;
  }

  it('没清成：停下、腾出空间再启动，回滚的照样删掉，改写的换成新正文', async () => {
    const w = await setup();
    expect(await w.clear(scope)).toMatchObject([{ success: false }]);
    await w.stop();
    expect(saved()).toEqual(['回滚的', '原文']);

    disk.full = false;
    const again = await start();
    await vi.waitFor(async () => expect(await again.redos()).toEqual([]));
    expect(saved()).toEqual(['改写后']);
  });

  it('没清成，这次运行里腾出了空间：又有收录成功时照记录做完', async () => {
    const w = await setup();
    await w.clear(scope);
    disk.full = false;
    await w.say(4, '之后');
    await vi.waitFor(async () => expect(await w.redos()).toEqual([]));
    expect(saved()).toEqual(['改写后', '之后']);
  });

  it('清成了：记录一并去掉，再启动也不收回来', async () => {
    const w = await setup();
    disk.full = false;
    expect(await w.clear(scope)).toMatchObject([{ success: true }]);
    expect(await w.redos()).toEqual([]);
    await w.stop();
    await start();
    expect(saved()).toEqual([]);
  });

  it('清空还在写盘时崩溃：再启动，回滚的照样删掉，改写的换成新正文', async () => {
    const w = await setup();
    Object.assign(disk, { full: false, ms: 300, writes: 0 });
    const clearing = w.clear(scope);
    await vi.waitFor(() => expect(disk.writes).toBe(1));
    await crash(w);
    await clearing;
    const again = await start();
    await vi.waitFor(async () => expect(await again.redos()).toEqual([]));
    expect(saved()).toEqual(['改写后']);
  });
});

it.each([
  ['sqlite', memorySqlite],
  ['files', memoryFiles],
])('清空向量还在写盘时重载向量记忆：清成之后，收录失败过的一句不收回来（%s 记忆）', async (_, backend) => {
  const w = await start(backend);
  disk.full = true;
  await w.say(2, '写满时');
  await vi.waitFor(async () => expect(await w.redos()).toHaveLength(1));
  Object.assign(disk, { full: false, ms: 200, writes: 0 });
  const clearing = w.clear('all');
  await vi.waitFor(() => expect(disk.writes).toBe(1));
  await w.app.plugins.reload(memoryVector.name);
  await pluginsSettled(w.app);
  expect(await clearing).toMatchObject([{ success: true }]);
  await w.quiet();
  await w.stop();
  expect(saved()).toEqual([]);
});

// 数据文件读不懂的这次运行：文件原样留着等人修，这段时间说的、改的都要在修好重载之后补上
const BROKEN = '[{"vector":[1,0';
async function unreadable() {
  const before = await start();
  await before.say(2, '原有的');
  await before.say(3, '要改写的');
  await before.stop();
  const intact = readFileSync(join(dir, FILE), 'utf-8');
  writeFileSync(join(dir, FILE), BROKEN);
  const w = await start();
  return {
    w,
    /** 把文件修好，重载向量库（向量记忆随之重来），等重做做完 */
    async repair() {
      writeFileSync(join(dir, FILE), intact);
      await w.app.plugins.reload(vectorstoreFlat.name);
      await pluginsSettled(w.app);
      await vi.waitFor(async () => expect(await w.redos()).toEqual([]));
    },
  };
}

it('盘写满时回滚的一条：停下、腾出空间再启动，盘上也没有它了', async () => {
  const w = await start();
  await w.say(2, '留着的');
  await w.say(3, '回滚的');
  disk.full = true;
  await w.rollback(3);
  await w.stop();
  expect(saved()).toEqual(['留着的', '回滚的']);

  disk.full = false;
  const again = await start();
  expect(saved()).toEqual(['留着的']);
  expect(await again.redos()).toEqual([]);
});

it.each([
  'all',
  'session',
] as const)('盘写满时回滚、随后只清消息历史（%s）：停下、腾出空间再启动，回滚的照样删掉，别的向量留着', async scope => {
  const w = await start();
  await w.say(2, '留着的');
  await w.say(3, '回滚的');
  disk.full = true;
  await w.rollback(3);
  await w.clearHistory(scope);
  await w.stop();

  disk.full = false;
  const again = await start();
  expect(saved()).toEqual(['留着的']);
  expect(await again.redos()).toEqual([]);
});

it('盘写满时改写、随后只清消息历史：停下、腾出空间再启动，盘上原有的向量留着，不留重做记录', async () => {
  const w = await start();
  await w.say(2, '原文');
  disk.full = true;
  await w.rewrite(2, '改写后');
  await w.clearHistory('session');
  await w.stop();

  disk.full = false;
  const again = await start();
  expect(saved()).toEqual(['原文']);
  expect(await again.redos()).toEqual([]);
});

it.each(['停下', '重载'])('回滚之后还在写盘就%s、这次又没写成：腾出空间再启动，盘上也没有它了', async action => {
  const w = await start();
  await w.say(2, '留着的');
  await w.say(3, '回滚的');
  Object.assign(disk, { full: true, ms: 100 });
  await w.rollback(3);
  if (action === '重载') {
    await w.app.plugins.reload(memoryVector.name);
    await pluginsSettled(w.app);
  }
  await w.stop();
  expect(saved()).toEqual(['留着的', '回滚的']);

  Object.assign(disk, { full: false, ms: 0 });
  const again = await start();
  expect(saved()).toEqual(['留着的']);
  expect(await again.redos()).toEqual([]);
});

it('回滚之后还在写盘时崩溃：再启动，盘上也没有它了', async () => {
  const w = await start();
  await w.say(2, '留着的');
  await w.say(3, '回滚的');
  disk.ms = 100;
  await w.rollback(3);
  await crash(w);
  expect(saved()).toEqual(['留着的', '回滚的']);

  await start();
  expect(saved()).toEqual(['留着的']);
});

it.each([
  '',
  '、随后只清消息历史',
])('数据文件读不懂期间回滚旧消息%s：修好文件重载之后，它的向量一并删掉', async cleared => {
  const { w, repair } = await unreadable();
  await w.rollback(3);
  if (cleared) await w.clearHistory('session');
  await repair();
  expect(saved()).toEqual(['原有的']);
});

it('数据文件读不懂期间说的与改写的：修好文件重载之后都补上', async () => {
  const { w, repair } = await unreadable();
  await w.say(4, '期间说的');
  await w.rewrite(3, '改写后');
  expect(readFileSync(join(dir, FILE), 'utf-8')).toBe(BROKEN);
  await repair();
  expect(saved()).toEqual(['原有的', '改写后', '期间说的']);
});

it.each(['all', 'session'] as const)('数据文件读不懂时清空向量（%s）：报没清成，不报成功', async scope => {
  const { w } = await unreadable();
  expect(await w.clear(scope)).toEqual([
    {
      success: false,
      message: '向量清空失败：向量库文件 data:/vectorstore/vectors.json 读不出来，里面的内容没有加载',
    },
  ]);
  expect(readFileSync(join(dir, FILE), 'utf-8')).toBe(BROKEN);
});
