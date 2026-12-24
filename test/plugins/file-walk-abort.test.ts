import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { LocalEntry, LocalFiles, LocalStat } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';
import { toolContext } from '../fixtures/tool-call.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 会做一阵的文件工具理会调用的中止信号，停下即以中止原因失败：
// - file_search：目录遍历每进一层、逐文件扫描每扫一个文件之前、扫一个文件时每一行之前都看一眼。
// - file_tree：每列一个目录之前看一眼。
// - file_move：交给视图的 move。
// 遍历成环（指回祖先的符号链接）或目录树很大时，不停下就一直走下去。本机文件视图是替身：list 经事件循环交回（同真实存储的 I/O）。
// ════════════════════════════════════════════════════════════

function fileTool(name: string, args: Record<string, unknown>, files: Partial<LocalFiles>) {
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  registerFileTools(
    stubBoundTools({
      onRegister: t => {
        tools[t.definition.function.name] = t;
      },
    }),
    { maxReadSize: 1048576, maxSearchBytes: 1048576, maxWriteSize: 1048576, ...localDeps('/', files) },
  );
  return async (signal: AbortSignal) => {
    const out = await tools[name].handler(args, toolContext({ sessionId: 's1', signal }));
    return JSON.parse(out as string) as Record<string, unknown>;
  };
}

const fileSearch = (files: Partial<LocalFiles>) => fileTool('file_search', { path: '/zz', pattern: 'zz' }, files);

/** 经事件循环交回 */
const later = <T>(value: T) => new Promise<T>(resolve => setImmediate(() => resolve(value)));

/** 目录 dir 下名为 name 的一项 */
const entry = (dir: string, name: string, isDirectory: boolean) =>
  ({ name, path: `${dir}/${name}`, isDirectory }) as LocalEntry;

describe('file_search 理会停下', () => {
  it('目录遍历成环时停下即回，以中止原因失败', async () => {
    const search = fileSearch({
      stat: async path => ({ path, isDirectory: true }) as LocalStat,
      // 每个目录下都有一个子目录 d：一直走不完
      list: path => later([entry(path, 'd', true)]),
    });
    const ac = new AbortController();
    const pending = search(ac.signal);
    setTimeout(() => ac.abort(new Error('zz-停下')), 50);

    expect(await within(pending, 500)).toEqual({ error: 'zz-停下' });
  });

  it('逐文件扫描时停下：不再扫后面的文件', async () => {
    const ac = new AbortController();
    const opened: string[] = [];
    const search = fileSearch({
      stat: async path => ({ path, isDirectory: true }) as LocalStat,
      list: path => later(['a.txt', 'b.txt', 'c.txt'].map(name => entry(path, name, false))),
      createReadStream: async path => {
        opened.push(path);
        // 扫第一个文件时停下
        ac.abort(new Error('zz-停下'));
        return Readable.from(['zz-line\n']);
      },
    });

    expect(await within(search(ac.signal), 500)).toEqual({ error: 'zz-停下' });
    expect(opened).toEqual(['/zz/a.txt']);
  });

  it.each([
    ['目录里唯一的文件', '/zz', true],
    ['直接搜一个文件', '/zz/a.txt', false],
  ])('%s扫到一半停下：不再往下扫，以中止原因失败', async (_, path, isDirectory) => {
    const ac = new AbortController();
    let read = 0;
    const search = fileTool(
      'file_search',
      { path, pattern: 'zz' },
      {
        stat: async at => ({ path: at, isDirectory: at === '/zz' && isDirectory }) as LocalStat,
        list: at => later([entry(at, 'a.txt', false)]),
        // 读到第 3 行时停下，之后还有 1000 行
        createReadStream: async () =>
          Readable.from(
            (function* () {
              for (let line = 1; line <= 1003; line++) {
                read = line;
                if (line === 3) ac.abort(new Error('zz-停下'));
                yield `zz-${line}\n`;
              }
            })(),
            { highWaterMark: 1 },
          ),
      },
    );

    expect(await within(search(ac.signal), 500)).toEqual({ error: 'zz-停下' });
    expect(read).toBeLessThan(10);
  });
});

describe('file_tree 理会停下', () => {
  it('每层 10 个子目录、深度上限 10：停下即回，以中止原因失败，不再列目录', async () => {
    const ac = new AbortController();
    let lists = 0;
    const tree = fileTool(
      'file_tree',
      { path: '/zz', maxDepth: 10, exclude: [] },
      {
        stat: async path => ({ path, isDirectory: true }) as LocalStat,
        list: path => {
          // 列第 3 个目录时停下
          if (++lists === 3) ac.abort(new Error('zz-停下'));
          return later(Array.from({ length: 10 }, (_, i) => entry(path, `d${i}`, true)));
        },
      },
    );

    expect(await within(tree(ac.signal), 500)).toEqual({ error: 'zz-停下' });
    expect(lists).toBe(3);
  });
});

it('file_move 移到一半停下：视图收得到中止，以中止原因失败', async () => {
  const ac = new AbortController();
  const move = fileTool(
    'file_move',
    { from: '/zz/a', to: '/zz/b' },
    {
      move: (_from, _to, { signal } = {}) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
          ac.abort(new Error('zz-停下'));
        }),
    },
  );
  expect(await within(move(ac.signal), 500)).toEqual({ error: 'zz-停下' });
});
