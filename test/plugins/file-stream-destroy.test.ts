import { createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LocalFiles, LocalStat } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';

// file_search 与按行范围的 file_read 读到末尾、提前停下或中途抛错时，读流都关掉：按行切分的生成器在自己的 finally 里关读流，
// 每种停下方式都经过它。

let base: string;
let opened: Readable[];
let call: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'aalis-file-stream-'));
  opened = [];
  const files: Partial<LocalFiles> = {
    stat: async path => {
      const st = await stat(path);
      return { path, isDirectory: st.isDirectory(), size: st.size } as LocalStat;
    },
    createReadStream: async path => {
      const stream = createReadStream(path, { highWaterMark: 64 });
      opened.push(stream);
      return stream;
    },
  };
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const svc = stubBoundTools({
    onRegister: t => {
      tools[t.definition.function.name] = t;
    },
  });
  registerFileTools(svc, {
    maxReadSize: 1048576,
    maxSearchBytes: 1048576,
    maxWriteSize: 10485760,
    ...localDeps(base, files),
  });
  call = async (name, args, signal) =>
    JSON.parse((await tools[name].handler(args, { sessionId: 's1', signal } as never)) as string);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const lines = Array.from({ length: 2000 }, (_, i) => `hit ${i}`).join('\n');

describe('读流在各种停下方式下都关掉', () => {
  it('file_search 命中数到上限提前停下', async () => {
    writeFileSync(join(base, 'a.txt'), lines);
    const r = await call('file_search', { path: 'a.txt', pattern: 'hit', maxResults: 1 });
    expect(r).toMatchObject({ matchCount: 1 });
    expect(opened.length).toBe(1);
    expect(opened.every(s => s.destroyed)).toBe(true);
  });

  it('file_search 读到文件末尾', async () => {
    writeFileSync(join(base, 'b.txt'), 'x\ny\nz\n');
    await call('file_search', { path: 'b.txt', pattern: 'nothing' });
    expect(opened.length).toBe(1);
    expect(opened.every(s => s.destroyed)).toBe(true);
  });

  it('file_search 中途收到停下信号抛错', async () => {
    writeFileSync(join(base, 'c.txt'), lines);
    // 第 5 行之前开始抛：流已经打开、读了几块之后才停
    let checks = 0;
    const signal = {
      aborted: false,
      throwIfAborted() {
        if (++checks > 5) throw new Error('stop');
      },
    } as unknown as AbortSignal;
    // 工具把抛出的原因放进结果的 error 里交回
    const r = await call('file_search', { path: 'c.txt', pattern: 'nothing' }, signal);
    expect(checks).toBeGreaterThan(5);
    expect(r).toMatchObject({ error: 'stop' });
    expect(opened.length).toBe(1);
    expect(opened.every(s => s.destroyed)).toBe(true);
  });

  it('file_read 按行范围读到区间之后停下', async () => {
    writeFileSync(join(base, 'd.txt'), lines);
    const r = await call('file_read', { path: 'd.txt', startLine: 1, endLine: 2 });
    expect(JSON.stringify(r)).toContain('hit 1');
    expect(opened.length).toBe(1);
    expect(opened.every(s => s.destroyed)).toBe(true);
  });
});
