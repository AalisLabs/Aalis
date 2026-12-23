import { describe, expect, it } from 'vitest';
import { type LocalFiles, type LocalStat, readLocalFileWithin } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';
import { webStream } from '../fixtures/web-stream.js';

// ════════════════════════════════════════════════════════════
// file_edit / file_read 的两类静默改坏与死胡同：
//
// 1. file_edit 曾用 `content.replace(oldText, newText)` 落盘——String.replace 的第二参
//    是**替换模式**，newText 里的 `$$` / `$&` / `` $` `` / `$'` 会被展开成别的内容，
//    写进文件的和模型给的不是同一份，且不报错。
// 2. 行尾归一（CRLF→LF）本只为定位，却原样写回：一次改一行的编辑把整篇文件行尾改掉，
//    diff 全红。
// 3. editedLines 用 `newContent.indexOf(newText)` 定位——newText 若是前文已出现过的片段，
//    行号会指到前面那处。
// 4. file_read 的 maxReadSize 闸在读取前且不看 startLine/endLine：错误提示让模型
//    「用 startLine/endLine 读部分内容」，模型照做后撞上同一个闸——死胡同。
// 5. file_write 的结果同 file_edit 写明写进的行（writtenLines），工具卡据此给差异编行号。
// ════════════════════════════════════════════════════════════

/** 内存里的本机文件视图：只实现 file_* 用到的几个方法，键是绝对路径（场所的主目录是 /zz，用例给相对路径） */
function memoryFiles(files: Record<string, string>): Partial<LocalFiles> {
  const content = (path: string) => {
    const data = files[path];
    if (data === undefined) throw Object.assign(new Error(`不存在: ${path}`), { code: 'ENOENT' });
    return data;
  };
  const createReadStream = async (path: string) => webStream([Buffer.from(content(path), 'utf-8')]);
  return {
    stat: async path => ({ isDirectory: false, size: Buffer.byteLength(content(path), 'utf-8'), path }) as LocalStat,
    writeFile: async (path, data) => {
      files[path] = String(
        typeof data === 'function'
          ? await data(limit => readLocalFileWithin({ createReadStream }, path, limit), path)
          : data,
      );
      return path;
    },
    createReadStream,
  };
}

function setup(files: Record<string, string>, maxReadSize = 1048576) {
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const svc = stubBoundTools({
    onRegister: t => {
      tools[t.definition.function.name] = t;
    },
  });
  registerFileTools(svc, {
    maxReadSize,
    maxSearchBytes: 1048576,
    maxWriteSize: 10485760,
    ...localDeps('/zz', memoryFiles(files)),
  });
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse((await tools[name].handler(args, { sessionId: 's1' } as never)) as string);
  return { call, files };
}

describe('file_edit：newText 按字面写入，不当替换模式展开', () => {
  // 这四个序列是 String.replace 的全部无捕获组替换模式；`$1`/`$@` 等不受影响，
  // 故只有这四条能抓住 bug——测别的序列会得到「恒绿」的假安全。
  const cases: Array<[string, string]> = [
    ['$$ 转义美元号', 'const price = "$$10"'],
    ['$& 整段匹配', 'log("$& matched")'],
    ['$` 匹配前文本', 'log("$` before")'],
    ["$' 匹配后文本", 'log("$\' after")'],
  ];

  for (const [label, newText] of cases) {
    it(`${label} 原样落盘`, async () => {
      const files = { '/zz/a.ts': 'head\nOLD\ntail\n' };
      const { call } = setup(files);
      const r = await call('file_edit', { path: 'a.ts', oldText: 'OLD', newText });
      expect(r.error).toBeUndefined();
      expect(files['/zz/a.ts']).toBe(`head\n${newText}\ntail\n`);
    });
  }
});

describe('file_edit：行尾与行号', () => {
  it('CRLF 文件改一行，其余行的行尾不变', async () => {
    const files = { '/zz/crlf.txt': 'a\r\nOLD\r\nc\r\nd\r\n' };
    const { call } = setup(files);
    const r = await call('file_edit', { path: 'crlf.txt', oldText: 'OLD', newText: 'NEW' });
    expect(r.error).toBeUndefined();
    expect(files['/zz/crlf.txt']).toBe('a\r\nNEW\r\nc\r\nd\r\n');
  });

  it('LF 文件不会被插入 CR', async () => {
    const files = { '/zz/lf.txt': 'a\nOLD\nc\n' };
    const { call } = setup(files);
    await call('file_edit', { path: 'lf.txt', oldText: 'OLD', newText: 'NEW' });
    expect(files['/zz/lf.txt']).toBe('a\nNEW\nc\n');
  });

  it('混合行尾：只改命中的那一段，其它行的行尾原样保留', async () => {
    const files = { '/zz/mixed.txt': 'a\r\nb\nOLD\nd\r\n' };
    const { call } = setup(files);
    await call('file_edit', { path: 'mixed.txt', oldText: 'OLD', newText: 'NEW' });
    expect(files['/zz/mixed.txt']).toBe('a\r\nb\nNEW\nd\r\n');
    // 命中的是 CRLF 行：多行 newText 按 CRLF 写入，LF 行仍不动
    await call('file_edit', { path: 'mixed.txt', oldText: 'a', newText: 'X\nY' });
    expect(files['/zz/mixed.txt']).toBe('X\r\nY\r\nb\nNEW\nd\r\n');
  });

  it('oldText 用 CRLF 写、文件是 LF：照样命中，newText 按 LF 写入', async () => {
    const files = { '/zz/lf2.txt': 'a\nOLD\nc\n' };
    const { call } = setup(files);
    const r = await call('file_edit', { path: 'lf2.txt', oldText: 'OLD\r\nc', newText: 'NEW\r\nZ' });
    expect(r.error).toBeUndefined();
    expect(files['/zz/lf2.txt']).toBe('a\nNEW\nZ\n');
  });

  it('newText 是前文出现过的片段时，editedLines 仍指向真正的改动处', async () => {
    // 「foo」在第 1 行已出现：按 indexOf(newText) 定位会得出 start=1
    const files = { '/zz/dup.ts': 'foo\nbar\nbaz\nMARK\n' };
    const { call } = setup(files);
    const r = await call('file_edit', { path: 'dup.ts', oldText: 'MARK', newText: 'foo' });
    expect(r.editedLines).toEqual({ start: 4, count: 1 });
  });
});

describe('file_write：结果写明写进的行', () => {
  it('整份内容从第 1 行起，行数按换行数（同 editedLines）', async () => {
    const files: Record<string, string> = {};
    const { call } = setup(files);
    const r = await call('file_write', { path: 'w.txt', content: 'a\r\nb\nc' });
    expect(r).toMatchObject({ path: '/zz/w.txt', writtenLines: { start: 1, count: 3 } });
    expect(files['/zz/w.txt']).toBe('a\r\nb\nc');
  });
});

describe('file_read：超限文件给了行范围仍可读', () => {
  const big = Array.from({ length: 500 }, (_, i) => `line-${i + 1}`).join('\n');

  it('不给行范围 → 仍按 maxReadSize 拦下', async () => {
    const { call } = setup({ '/zz/big.log': big }, 64);
    const r = await call('file_read', { path: 'big.log' });
    expect(r.error).toMatch(/文件过大/);
    expect(r.content).toBeUndefined();
  });

  it('给了行范围 → 按行流式读，不再撞闸', async () => {
    const { call } = setup({ '/zz/big.log': big }, 64);
    const r = await call('file_read', { path: 'big.log', startLine: 100, endLine: 103 });
    expect(r.error).toBeUndefined();
    expect(r.startLine).toBe(100);
    expect(r.endLine).toBe(103);
    expect(r.content).toBe('100\tline-100\n101\tline-101\n102\tline-102\n103\tline-103');
  });

  it('行范围内容超过字节上限 → 截断并给出提示，而非报错', async () => {
    const { call } = setup({ '/zz/big.log': big }, 30);
    const r = await call('file_read', { path: 'big.log', startLine: 1, endLine: 500 });
    expect(r.error).toBeUndefined();
    expect(r.truncated).toBe(true);
    expect(r.endLine).toBeLessThan(500);
  });

  it('单行本身超过上限 → 按字节截断返回该行并说明，而非空内容加无效建议', async () => {
    const files = { '/zz/min.js': `${'x'.repeat(5000)}\n` };
    const { call } = setup(files, 100);
    const r = await call('file_read', { path: 'min.js', startLine: 1, endLine: 1 });
    expect(r.error).toBeUndefined();
    expect(r.truncated).toBe(true);
    expect(r.content).toBe(`1\t${'x'.repeat(100)}`);
    expect(r.advice).toContain('第 1 行本身超过');
  });

  it('小文件按行范围读时仍给出准确 totalLines', async () => {
    const { call } = setup({ '/zz/small.txt': 'a\nb\nc\nd' });
    const r = await call('file_read', { path: 'small.txt', startLine: 2, endLine: 3 });
    expect(r.totalLines).toBe(4);
    expect(r.content).toBe('2\tb\n3\tc');
  });
});

describe('file_read：整篇与行范围两条路径同一行数口径', () => {
  it('结尾换行不算多一行：整篇 totalLines / endLine 与行范围一致', async () => {
    const { call } = setup({ '/zz/nl.txt': 'a\nb\n' });
    const whole = await call('file_read', { path: 'nl.txt' });
    const ranged = await call('file_read', { path: 'nl.txt', startLine: 1, endLine: 10 });
    expect(ranged.totalLines).toBe(2);
    expect(whole.totalLines).toBe(2);
    expect(whole.endLine).toBe(2);
    expect(whole.content).toBe('1\ta\n2\tb');
  });

  it('CRLF 文件整篇读：行内容不带 \\r，行数与行范围一致', async () => {
    const { call } = setup({ '/zz/crlf.txt': 'a\r\nb\r\nc' });
    const whole = await call('file_read', { path: 'crlf.txt' });
    const ranged = await call('file_read', { path: 'crlf.txt', startLine: 1, endLine: 10 });
    expect(whole.totalLines).toBe(3);
    expect(ranged.totalLines).toBe(3);
    expect(whole.content).toBe('1\ta\n2\tb\n3\tc');
    expect(ranged.content).toBe('1\ta\n2\tb\n3\tc');
  });

  it('空文件：整篇与行范围都是 0 行（此前整篇会报 1 行、内容为一个空行）', async () => {
    const { call } = setup({ '/zz/empty.txt': '' });
    const whole = await call('file_read', { path: 'empty.txt' });
    const ranged = await call('file_read', { path: 'empty.txt', startLine: 1, endLine: 10 });
    expect(whole.totalLines).toBe(0);
    expect(whole.endLine).toBe(0);
    expect(whole.content).toBe('');
    expect(ranged.totalLines).toBe(0);
    expect(ranged.content).toBe('');
  });
});
