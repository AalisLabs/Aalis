import { closeSync, ftruncateSync, mkdirSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LocalFiles, LocalStat } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import toolSystemPlugin from '../../packages/plugin-tool-system/src/index.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { webStream } from '../fixtures/web-stream.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 文件工具读进内存的上限：
//
// 1. file_edit、file_append 写回的整份内容受 maxWriteSize 管，原文超过它时写回必然超过（追加）或只有删掉大段才不超（编辑）：
//    原文超过 maxWriteSize 的不读、拒绝。整份读完再判的话，窗口文件夹里一个几百 MB 的稀疏文件，追加一个字就让守护进程分配同样大的
//    内存，超过 V8 单个字符串的上限时回的是「Invalid string length」。
// 2. 判过大小之后文件可能变大（同一轮里并行的命令一直在写）：file_read 整份读与这两个工具读原文时只读到上限，读到超过上限就停下，
//    照超过上限的那一支回。
// ════════════════════════════════════════════════════════════

/** 上限与按流读的一块：读到超过上限之后，读流最多再预读几块 */
const LIMIT = 64;
const CHUNK = 16;
const READ_AHEAD = 3 * CHUNK;
const PATH = '/zz/f.txt';

/**
 * 一个文件（PATH）的本机文件视图替身：stat 交回此刻的大小，之后文件在末尾补 `a` 长到 grown 个字节（不给时不变）；readFile 与
 * createReadStream 都按读的那一刻的内容交，pulled 记一共从文件里读出了多少字节（按流读一块 CHUNK 字节），streams 记开过的读流，
 * writes 记写进的内容
 */
function oneFile(content: string, grown?: number) {
  let data = Buffer.from(content);
  const state = { pulled: 0, streams: [] as Readable[], writes: [] as string[] };
  async function* chunks() {
    for (let at = 0; at < data.length; at += CHUNK) {
      const chunk = data.subarray(at, at + CHUNK);
      state.pulled += chunk.length;
      yield chunk;
    }
  }
  const files: Partial<LocalFiles> = {
    stat: async path => {
      const size = data.length;
      if (grown !== undefined) data = Buffer.concat([data, Buffer.alloc(grown - data.length, 'a')]);
      return { path, isDirectory: false, size } as LocalStat;
    },
    readFile: async (_path, encoding) => {
      state.pulled += data.length;
      return encoding ? data.toString(encoding) : data;
    },
    createReadStream: async () => {
      const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: CHUNK });
      state.streams.push(stream);
      return webStream(stream);
    },
    writeFile: async (path, written) => {
      state.writes.push(String(typeof written === 'function' ? await written(path) : written));
      return path;
    },
  };
  return { files, state };
}

function setup(files: Partial<LocalFiles>, limits: { maxReadSize?: number; maxWriteSize?: number }) {
  const registered: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const svc = stubBoundTools({
    onRegister: t => {
      registered[t.definition.function.name] = t;
    },
  });
  registerFileTools(svc, {
    maxReadSize: limits.maxReadSize ?? 1048576,
    maxSearchBytes: 1048576,
    maxWriteSize: limits.maxWriteSize ?? 10485760,
    ...localDeps('/zz', files),
  });
  return async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await registered[name].handler({ path: PATH, ...args }, { sessionId: 's1' } as never)) as string);
}

const EDIT_TOO_LARGE = { error: `原文过大，超过限制 ${LIMIT} 字节，不能编辑` };
const APPEND_TOO_LARGE = { error: `原文过大，超过限制 ${LIMIT} 字节，不能追加` };

describe('file_edit、file_append：原文超过 maxWriteSize 的不读、拒绝', () => {
  it('原文刚好等于上限：照常读，编辑照常写，追加按写回的大小拒', async () => {
    const original = `${'x'.repeat(LIMIT - 3)}OLD`;
    const edit = oneFile(original);
    const editCall = setup(edit.files, { maxWriteSize: LIMIT });
    expect(await editCall('file_edit', { oldText: 'OLD', newText: 'NEW' })).toMatchObject({ message: '编辑成功' });
    expect(edit.state.writes).toEqual([`${'x'.repeat(LIMIT - 3)}NEW`]);

    const append = oneFile(original);
    const appendCall = setup(append.files, { maxWriteSize: LIMIT });
    expect(await appendCall('file_append', { content: 'z' })).toEqual({
      error: `追加后内容过大，超过限制 ${LIMIT} 字节`,
    });
    expect(append.state.pulled).toBe(LIMIT);
  });

  it('原文超过上限一个字节：不读，回原文过大，不写', async () => {
    for (const [name, args, expected] of [
      ['file_edit', { oldText: 'OLD', newText: 'NEW' }, EDIT_TOO_LARGE],
      ['file_append', { content: 'z' }, APPEND_TOO_LARGE],
    ] as const) {
      const { files, state } = oneFile(`${'x'.repeat(LIMIT - 2)}OLD`);
      const call = setup(files, { maxWriteSize: LIMIT });
      expect(await call(name, args), name).toEqual(expected);
      expect(state.pulled, name).toBe(0);
      expect(state.writes, name).toEqual([]);
    }
  });

  it('判过大小之后文件变大：读到超过上限就停下、关掉读流，同样回原文过大，不写', async () => {
    for (const [name, args, expected] of [
      ['file_edit', { oldText: 'OLD', newText: 'NEW' }, EDIT_TOO_LARGE],
      ['file_append', { content: 'z' }, APPEND_TOO_LARGE],
    ] as const) {
      const { files, state } = oneFile('OLD', LIMIT * 10);
      const call = setup(files, { maxWriteSize: LIMIT });
      expect(await call(name, args), name).toEqual(expected);
      expect(state.pulled, name).toBeGreaterThan(LIMIT);
      expect(state.pulled, name).toBeLessThanOrEqual(LIMIT + READ_AHEAD);
      expect(
        state.streams.every(stream => stream.destroyed),
        name,
      ).toBe(true);
      expect(state.writes, name).toEqual([]);
    }
  });
});

describe('file_read：整份读只读到 maxReadSize', () => {
  it('刚好等于上限：整份读出', async () => {
    const { files } = oneFile(`${'x'.repeat(LIMIT - 4)}\nend`);
    const call = setup(files, { maxReadSize: LIMIT });
    expect(await call('file_read', {})).toMatchObject({
      totalLines: 2,
      content: `1\t${'x'.repeat(LIMIT - 4)}\n2\tend`,
    });
    expect(await call('file_read', { encoding: 'base64' })).toMatchObject({
      content: Buffer.from(`${'x'.repeat(LIMIT - 4)}\nend`).toString('base64'),
    });
  });

  it('判大小时已超过上限：不读，报出大小', async () => {
    for (const encoding of [undefined, 'base64']) {
      const { files, state } = oneFile('x'.repeat(LIMIT + 1));
      const call = setup(files, { maxReadSize: LIMIT });
      const r = await call('file_read', { encoding });
      expect(r.error).toMatch(`文件过大 (${LIMIT + 1} 字节)，超过限制 ${LIMIT} 字节。`);
      expect(r).toMatchObject({ size: LIMIT + 1, path: PATH });
      expect(state.pulled).toBe(0);
    }
  });

  it('判过大小之后文件变大：读到超过上限就停下、关掉读流，按文件过大回，报读到的字节数', async () => {
    for (const encoding of [undefined, 'base64']) {
      const { files, state } = oneFile('small\n', LIMIT * 10);
      const call = setup(files, { maxReadSize: LIMIT });
      const r = await call('file_read', { encoding });
      // 读到第一块超过上限的为止
      expect(r, encoding).toMatchObject({ size: LIMIT + CHUNK, path: PATH });
      expect(r.error, encoding).toMatch(`文件过大 (${LIMIT + CHUNK} 字节)，超过限制 ${LIMIT} 字节。`);
      expect(r.content, encoding).toBeUndefined();
      expect(state.pulled, encoding).toBeLessThanOrEqual(LIMIT + READ_AHEAD);
      expect(
        state.streams.every(stream => stream.destroyed),
        encoding,
      ).toBe(true);
    }
  });
});

describe('真实的本机文件视图：窗口文件夹里的大文件', () => {
  let dirs: ReachDirs;
  let savedHome: string | undefined;
  const apps: App[] = [];
  beforeEach(() => {
    dirs = reachDirs();
    savedHome = process.env.HOME;
    process.env.HOME = dirs.user;
  });
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop();
    process.env.HOME = savedHome;
    removeDirs(dirs);
  });

  it('600 MB 的稀疏文件：file_append、file_edit 不读、按 maxWriteSize 拒，文件不动', async () => {
    const { app, host } = await startReach(dirs);
    apps.push(app);
    const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
    host.provide.use(tools, {
      register: (tool: Omit<RegisteredTool, 'pluginName'>) => {
        registered.set(tool.definition.function.name, tool);
        return () => registered.delete(tool.definition.function.name);
      },
      registerGroup: () => () => {},
    } as never);
    await registerNetwork(app);
    await app.plugins.register(toolSystemPlugin, {});
    await pluginsSettled(app);
    const project = join(dirs.base, 'proj');
    mkdirSync(project);
    const session = await projectSession(host.sessionManager.use, project);

    // 稀疏文件不占磁盘；整份读成字符串会超过 V8 单个字符串的上限（约 512 MB）
    const big = join(project, 'big.log');
    const size = 600 * 1024 * 1024;
    const fd = openSync(big, 'w');
    ftruncateSync(fd, size);
    closeSync(fd);

    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(
        String(
          await registered
            .get(name)
            ?.handler({ path: big, ...args }, { ...ownerTurn(session), approveFor: async () => ({ ok: true }) }),
        ),
      );
    // 默认 maxWriteSize 10 MB
    expect(await call('file_append', { content: 'x' })).toEqual({
      error: '原文过大，超过限制 10485760 字节，不能追加',
    });
    expect(await call('file_edit', { oldText: 'needle', newText: 'x' })).toEqual({
      error: '原文过大，超过限制 10485760 字节，不能编辑',
    });
    expect(statSync(big).size).toBe(size);
  });
});
