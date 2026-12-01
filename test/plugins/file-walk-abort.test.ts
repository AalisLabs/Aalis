import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { CwdState } from '../../packages/plugin-tool-system/src/tools/cwd-state.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { toolContext } from '../fixtures/tool-call.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 遍历目录的文件工具理会调用的中止信号，停下即以中止原因失败：
// - file_search 的目录搜索：目录遍历每进一层、逐文件扫描每扫一个文件之前都看一眼。
// - file_tree：每列一个目录之前看一眼。
// 遍历成环（指回祖先的符号链接）或目录树很大时，不停下就一直走下去。storage 是替身：list 经事件循环交回（同真实存储的 I/O）。
// ════════════════════════════════════════════════════════════

type Storage = Record<string, unknown>;

function fileTool(name: string, args: Record<string, unknown>, storage: Storage) {
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  registerFileTools(
    stubBoundTools({
      onRegister: t => {
        tools[t.definition.function.name] = t;
      },
    }),
    {
      maxReadSize: 1048576,
      maxSearchBytes: 1048576,
      maxWriteSize: 1048576,
      allowedRoots: ['workspace'],
      storage: { listRoots: () => [{ name: 'workspace', readable: true }], ...storage } as never,
      cwdState: new CwdState('workspace:/'),
    } as never,
  );
  return async (signal: AbortSignal) => {
    const out = await tools[name].handler(args, toolContext({ sessionId: 's1', signal }));
    return JSON.parse(out as string) as Record<string, unknown>;
  };
}

const fileSearch = (storage: Storage) => fileTool('file_search', { path: 'workspace:/zz', pattern: 'zz' }, storage);

/** 经事件循环交回 */
const later = <T>(value: T) => new Promise<T>(resolve => setImmediate(() => resolve(value)));

describe('file_search 理会停下', () => {
  it('目录遍历成环时停下即回，以中止原因失败', async () => {
    const search = fileSearch({
      stat: async () => ({ isDirectory: true }),
      // 每个目录下都有一个子目录 d：一直走不完
      list: (uri: string) => later({ entries: [{ name: 'd', uri: `${uri}/d`, isDirectory: true }] }),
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
      stat: async () => ({ isDirectory: true }),
      list: () =>
        later({
          entries: ['a.txt', 'b.txt', 'c.txt'].map(name => ({
            name,
            uri: `workspace:/zz/${name}`,
            isDirectory: false,
          })),
        }),
      createReadStream: async (uri: string) => {
        opened.push(uri);
        // 扫第一个文件时停下
        ac.abort(new Error('zz-停下'));
        return { stream: Readable.from(['zz-line\n']), stat: { isDirectory: false } };
      },
    });

    expect(await within(search(ac.signal), 500)).toEqual({ error: 'zz-停下' });
    expect(opened).toEqual(['workspace:/zz/a.txt']);
  });
});

describe('file_tree 理会停下', () => {
  it('每层 10 个子目录、深度上限 10：停下即回，以中止原因失败，不再列目录', async () => {
    let lists = 0;
    const tree = fileTool(
      'file_tree',
      { path: 'workspace:/zz', maxDepth: 10, exclude: [] },
      {
        list: (uri: string) => {
          lists++;
          return later({
            entries: Array.from({ length: 10 }, (_, i) => ({ name: `d${i}`, uri: `${uri}/d${i}`, isDirectory: true })),
          });
        },
      },
    );
    const ac = new AbortController();
    const pending = tree(ac.signal);
    setTimeout(() => ac.abort(new Error('zz-停下')), 50);

    expect(await within(pending, 500)).toEqual({ error: 'zz-停下' });
    const listed = lists;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(lists).toBe(listed);
  });
});
