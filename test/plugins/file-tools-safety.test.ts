import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalEntry, LocalFiles, LocalStat } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerFileTake, registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';

// ════════════════════════════════════════════════════════════
// file_* 三处「成功回执下的破坏」：
//
// 1. 无锁读—改—写：agent 同一轮把 tool call 丢进 Promise.all，两次改同一文件各读到
//    同一份原文、后写者盖掉前写者，两边都回「成功」——丢一次改动。
// 2. file_append 把「读原文失败」吞成空串再整篇写回：原文被静默截断成只剩追加部分。
// 3. file_search 的正则匹配同步回溯，`(a+)+$`、`.*foo.*bar` 在长行上超时与 abort 都打不断，整进程冻死：
//    匹配要有时限。
// 4. file_search 目录模式的续搜：截断后要能从断点原地接着扫，不重复也不遗漏。
// 5. file_search 目录模式的 exclude 由模型给，不是数组时用默认排除集，不报错。
// 6. 原文不是 UTF-8 时按文本解码再写回，没动的字节被改坏：file_append 按字节接，file_edit 拒绝。
// 7. 目录搜索与目录树的代价随整棵树涨：file_search 找够就停、续搜从断点接着走，file_tree 列到上限就截断。
// 场所的主目录是一个临时目录，用例给相对路径；判定一律放行，本机文件视图是替身。
// ════════════════════════════════════════════════════════════

/**
 * 在真实文件系统上按绝对路径读写的本机文件视图：只实现 file_* 用到的方法。
 * unreadable / ioFailing 里的路径模拟读失败的两类非 ENOENT 错误（权限不够 / 瞬时 IO 错）；
 * deniedNotFound 里的路径抛带 EACCES code、文案却含 not found 的错误（提供者措辞撞上判据文案）。
 * 不带 exclusive 地写一个在 gates 里的路径时，第一次写等它落定再写；exclusive 的写目标已存在时抛错。
 * 列过的目录按次序记进 listed。
 */
function fsFiles(unreadable: Set<string>, ioFailing: Set<string>, deniedNotFound: Set<string>): Partial<LocalFiles> {
  const readable = (path: string) => {
    if (unreadable.has(path)) throw new Error(`EACCES: permission denied, open '${path}'`);
    if (ioFailing.has(path)) throw new Error(`EIO: i/o error, read '${path}'`);
    if (deniedNotFound.has(path)) {
      throw Object.assign(new Error(`access denied: credentials not found for '${path}'`), { code: 'EACCES' });
    }
  };
  return {
    stat: async path => {
      const st = await stat(path);
      return { path, isDirectory: st.isDirectory(), size: st.size } as LocalStat;
    },
    writeFile: async (path, data, options) => {
      if (options?.exclusive) {
        if (existsSync(path)) throw new Error('目标已存在');
      } else {
        const gate = gates.get(path);
        gates.delete(path);
        await gate;
      }
      await writeFile(path, data);
      return path;
    },
    move: async (from, to) => {
      await rename(from, to);
      return { from, to };
    },
    // 读内容都走这个口子（file_read、file_search 与 file_edit、file_append 读原文），「存在但读不出来」在这里抛
    createReadStream: async path => {
      readable(path);
      return createReadStream(path);
    },
    // 照本机文件视图的约定先目录后文件、各按名字排：目录搜索的遍历次序与续搜的断点按它
    list: async path => {
      listed.push(path);
      const dirents = await readdir(path, { withFileTypes: true });
      return dirents
        .map(d => ({ name: d.name, path: join(path, d.name), isDirectory: d.isDirectory() }) as LocalEntry)
        .sort((a, b) => (a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name)));
    },
  };
}

let base: string;
let unreadable: Set<string>;
let ioFailing: Set<string>;
let deniedNotFound: Set<string>;
let gates: Map<string, Promise<void>>;
let listed: string[];
let call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'aalis-file-safety-'));
  unreadable = new Set<string>();
  ioFailing = new Set<string>();
  deniedNotFound = new Set<string>();
  gates = new Map();
  listed = [];
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const svc = stubBoundTools({
    onRegister: t => {
      tools[t.definition.function.name] = t;
    },
  });
  const deps = localDeps(base, fsFiles(unreadable, ioFailing, deniedNotFound));
  registerFileTools(svc, { maxReadSize: 1048576, maxSearchBytes: 1048576, maxWriteSize: 10485760, ...deps });
  // 取文件读的会话附件是替身：调用所在会话（s1）收到的一份
  registerFileTake(svc, {
    ...deps,
    storage: { ...deps.storage, stat: async () => ({ size: 3 }), readFile: async () => Buffer.from('PDF') } as never,
    received: { sessionManager: { present: false } as never, history: async () => [] },
    maxWriteSize: 10485760,
    // 只取调用所在会话的，用不到这一轮是不是 owner
    isOwner: () => false,
  });
  call = async (name, args) => JSON.parse((await tools[name].handler(args, { sessionId: 's1' } as never)) as string);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const diskText = (name: string) => readFileSync(join(base, name), 'utf-8');

describe('改动类工具按路径串行：并发改同一文件不丢改动', () => {
  it('两次并发 file_edit 同一文件：两处改动都落盘', async () => {
    writeFileSync(join(base, 'a.ts'), 'head\nAAA\nBBB\ntail\n');
    const [r1, r2] = await Promise.all([
      call('file_edit', { path: 'a.ts', oldText: 'AAA', newText: 'A1' }),
      call('file_edit', { path: 'a.ts', oldText: 'BBB', newText: 'B1' }),
    ]);
    expect(r1.error).toBeUndefined();
    expect(r2.error).toBeUndefined();
    expect(diskText('a.ts')).toBe('head\nA1\nB1\ntail\n');
  });

  it('两次并发 file_append 同一文件：两段内容都在，原文不丢', async () => {
    writeFileSync(join(base, 'log.txt'), 'orig\n');
    const [r1, r2] = await Promise.all([
      call('file_append', { path: 'log.txt', content: 'x\n' }),
      call('file_append', { path: 'log.txt', content: 'y\n' }),
    ]);
    expect(r1.error).toBeUndefined();
    expect(r2.error).toBeUndefined();
    const text = diskText('log.txt');
    expect(text.startsWith('orig\n')).toBe(true);
    expect(text).toContain('x\n');
    expect(text).toContain('y\n');
    expect(text.length).toBe('orig\nx\ny\n'.length);
  });

  it('file_append 与 file_move 并发：移动不落在追加的读与写之间，不留两份', async () => {
    writeFileSync(join(base, 'm.txt'), 'orig\n');
    const [r1, r2] = await Promise.all([
      call('file_append', { path: 'm.txt', content: 'x\n' }),
      call('file_move', { from: 'm.txt', to: 'n.txt' }),
    ]);
    expect(r1.error).toBeUndefined();
    expect(r2.error).toBeUndefined();
    expect(existsSync(join(base, 'm.txt'))).toBe(false);
    expect(diskText('n.txt')).toBe('orig\nx\n');
  });

  it('file_append 与 file_take 并发写同一个新文件：取文件不落在追加的读与写之间，已存在就不取', async () => {
    let release!: () => void;
    gates.set(join(base, 'new.txt'), new Promise<void>(resolve => (release = resolve)));
    const appended = call('file_append', { path: 'new.txt', content: 'x\n' });
    const taken = call('file_take', { ref: 'attachments:/s1/r.pdf', path: 'new.txt' });
    // 追加停在写之前：给取文件时间（不排队的话它这时已经写下，随后被追加盖掉）
    await Promise.race([taken, new Promise(resolve => setTimeout(resolve, 100))]);
    release();
    expect((await appended).error).toBeUndefined();
    expect((await taken).error).toContain('目标已存在');
    expect(diskText('new.txt')).toBe('x\n');
  });

  it('file_edit 与 file_write 并发：write 不落在 edit 的读与写之间', async () => {
    writeFileSync(join(base, 'b.ts'), 'keep\nOLD\n');
    const [r1, r2] = await Promise.all([
      call('file_edit', { path: 'b.ts', oldText: 'OLD', newText: 'NEW' }),
      call('file_write', { path: 'b.ts', content: 'whole\n' }),
    ]);
    expect(r1.error).toBeUndefined();
    expect(r2.error).toBeUndefined();
    // 先到先排队：edit 整段走完后 write 才整篇覆盖，落盘就是 write 的内容。
    // 无闸时 edit 的写会跑在 write 之后，把 write 的内容静默吞掉（两边仍都回成功）。
    expect(diskText('b.ts')).toBe('whole\n');
  });
});

describe('file_search 目录模式：读不出来的文件不得被静默跳过', () => {
  // 跳过此前完全无痕：该文件一行未扫，返回体却照常给 matchCount、truncated 仍为 false，
  // 模型拿着这个「非截断」的可信信号断言「不存在」。
  it('跳过的文件被计数并写进 advice，命中集只来自读得到的文件', async () => {
    mkdirSync(join(base, 'dir'), { recursive: true });
    writeFileSync(join(base, 'dir/ok.txt'), 'needle here\n');
    writeFileSync(join(base, 'dir/blocked.txt'), 'needle there\n');
    unreadable.add(join(base, 'dir/blocked.txt'));

    const r = await call('file_search', { path: 'dir', pattern: 'needle' });

    expect(r.skippedFiles, '读不出来的文件必须被计数').toBe(1);
    expect(r.matchCount, '只应有读得到的那个文件的命中').toBe(1);
    expect(String(r.advice ?? ''), '要明确提示别据此断言找不到').toMatch(/未能读取|不要根据本次结果断言/);
  });

  it('全部可读时不出现 skippedFiles 字段', async () => {
    mkdirSync(join(base, 'clean'), { recursive: true });
    writeFileSync(join(base, 'clean/a.txt'), 'needle\n');
    const r = await call('file_search', { path: 'clean', pattern: 'needle' });
    expect(r.skippedFiles).toBeUndefined();
    expect(r.matchCount).toBe(1);
  });
});

describe('file_search 目录模式：排除与白名单的缺省', () => {
  it('不给 exclude 照默认跳过 node_modules，给 [] 才搜进去；include 给 [] 等于没给', async () => {
    mkdirSync(join(base, 'proj/node_modules/x'), { recursive: true });
    writeFileSync(join(base, 'proj/a.txt'), 'needle\n');
    writeFileSync(join(base, 'proj/node_modules/x/b.txt'), 'needle\n');
    const search = (args: object) => call('file_search', { path: 'proj', pattern: 'needle', ...args });
    expect(await search({ include: [] })).toMatchObject({ matchCount: 1 });
    expect(await search({ exclude: [] })).toMatchObject({ matchCount: 2 });
  });
});

describe('file_edit 与 file_append：原文不是 UTF-8', () => {
  /** 「名称=测试」的 GBK 字节加一个换行 */
  const GBK = Buffer.from([0xc3, 0xfb, 0xb3, 0xc6, 0x3d, 0xb2, 0xe2, 0xca, 0xd4, 0x0a]);

  it('file_append 按字节接在原文后面，原文一个字节不变', async () => {
    writeFileSync(join(base, 'gbk.log'), GBK);
    const r = await call('file_append', { path: 'gbk.log', content: 'tail\n' });
    expect(r).toMatchObject({ message: '内容追加成功', size: GBK.length + 5 });
    expect(readFileSync(join(base, 'gbk.log'))).toEqual(Buffer.concat([GBK, Buffer.from('tail\n')]));
  });

  it('file_edit 拒绝，回说明，文件不动', async () => {
    writeFileSync(join(base, 'gbk.ini'), Buffer.concat([GBK, Buffer.from('port=80\n')]));
    const r = await call('file_edit', { path: 'gbk.ini', oldText: 'port=80', newText: 'port=81' });
    expect(r.error).toBe('文件不是 UTF-8 编码，不能按文本编辑；整份重写用 file_write');
    expect(readFileSync(join(base, 'gbk.ini'))).toEqual(Buffer.concat([GBK, Buffer.from('port=80\n')]));
  });
});

describe('file_append：读原文失败不当空串', () => {
  it('读原文失败（存在但不可读）→ 报错，原文一字不动', async () => {
    writeFileSync(join(base, 'c.md'), 'l1\nl2\nl3\n');
    unreadable.add(join(base, 'c.md'));
    const r = await call('file_append', { path: 'c.md', content: 'l4\n' });
    expect(r.error).toMatch(/EACCES/);
    expect(r.message).toBeUndefined();
    expect(diskText('c.md')).toBe('l1\nl2\nl3\n');
  });

  it('read 以非 ENOENT 失败（瞬时 IO 错）→ 不截断、报错，不当成新建', async () => {
    writeFileSync(join(base, 'd.md'), 'k1\nk2\nk3\n');
    ioFailing.add(join(base, 'd.md'));
    const r = await call('file_append', { path: 'd.md', content: 'k4\n' });
    expect(r.error).toMatch(/EIO/);
    expect(r.message).toBeUndefined();
    expect(diskText('d.md')).toBe('k1\nk2\nk3\n');
  });

  it('读原文报错带非 ENOENT 的 code、文案却含 not found → 报错，不当成新建', async () => {
    writeFileSync(join(base, 'e.md'), 'm1\nm2\n');
    deniedNotFound.add(join(base, 'e.md'));
    const r = await call('file_append', { path: 'e.md', content: 'm3\n' });
    expect(r.error).toMatch(/access denied/);
    expect(r.message).toBeUndefined();
    expect(diskText('e.md')).toBe('m1\nm2\n');
  });

  it('文件不存在 → 仍按创建处理', async () => {
    const r = await call('file_append', { path: 'new.md', content: 'first\n' });
    expect(r.error).toBeUndefined();
    expect(diskText('new.md')).toBe('first\n');
  });
});

describe('file_search：正则匹配的时限', () => {
  /** 调用一次并量用了多久（毫秒） */
  async function timed(args: Record<string, unknown>) {
    const t0 = performance.now();
    const r = await call('file_search', args);
    return { r, ms: performance.now() - t0 };
  }

  it('.*foo.*bar 对一行 200 KB 的长文本（回溯按平方涨）：在 1 秒的时限附近停下，回说明是哪一行太慢', async () => {
    writeFileSync(join(base, 'min.js'), `ok\n${'a'.repeat(200_000)}\nfoo bar\n`);
    const { r, ms } = await timed({ path: 'min.js', pattern: '.*foo.*bar', isRegex: true });
    expect(ms).toBeGreaterThan(800);
    expect(ms).toBeLessThan(2500);
    expect(r).toMatchObject({ matchCount: 0, truncated: true, nextStartLine: 2 });
    expect(String(r.advice)).toMatch(/第 2 行.*太慢.*isRegex:false/);
  });

  it('嵌套量词 (a+)+$ 照样编译、照样在时限处停下，不卡住进程', async () => {
    writeFileSync(join(base, 'evil.txt'), `${'a'.repeat(40)}b\n`);
    const { r, ms } = await timed({ path: 'evil.txt', pattern: '(a+)+$', isRegex: true });
    expect(ms).toBeLessThan(2500);
    expect(r.error).toBeUndefined();
    expect(String(r.advice)).toMatch(/第 1 行.*太慢/);
  });

  it('时限是一次调用里匹配的总时长：目录里几个文件各有一行慢的，合计到时限就停，断点落在停下的那一行', async () => {
    mkdirSync(join(base, 'slow'));
    writeFileSync(join(base, 'slow', 'a.txt'), 'foo bar\n');
    for (const name of ['b', 'c', 'd', 'e', 'f'])
      writeFileSync(join(base, 'slow', `${name}.txt`), `${'a'.repeat(40_000)}\n`);
    const { r, ms } = await timed({ path: 'slow', pattern: '.*foo.*bar', isRegex: true });
    expect(ms).toBeLessThan(2000);
    expect(r).toMatchObject({ matchCount: 1, truncated: true, nextStartLine: 1 });
    expect(String(r.nextStartFile)).toMatch(/^[b-f]\.txt$/);
    expect(String(r.advice)).toContain(`停在 ${r.nextStartFile} 的第 1 行`);
  });

  it('一批跑完时余量正好用完（没被打断）：下一批不再跑，停在它的头一行', async () => {
    writeFileSync(join(base, 'edge.txt'), Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n'));
    // 头一批量出来正好用了 1 秒
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1000);
    try {
      const r = await call('file_search', { path: 'edge.txt', pattern: 'nothing', isRegex: true });
      expect(r).toMatchObject({ matchCount: 0, truncated: true, nextStartLine: 257 });
      expect(String(r.advice)).toContain('停在第 257 行');
    } finally {
      now.mockRestore();
    }
  });

  const ok: Array<[string, string]> = [
    ['锚点 + 通配', '^import .*from'],
    ['字符类 + 单层量词', '[A-Za-z_]+\\('],
    ['有界量词', '\\d{4}-\\d{2}-\\d{2}'],
    ['未加量词的分组与分支', '(TODO|FIXME):'],
    ['分组加量词、内部无量词', '(ab)+'],
    ['可选分组', '(\\w+)?end'],
    ['多个通配段', '.*foo.*bar.*'],
    ['行注释', '^\\s*//.*$'],
    ['多个通配段（更多）', '.*a.*b.*c.*d.*'],
    ['多个有界量词', '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}'],
    ['全有界嵌套（IPv4）', '(?:[0-9]{1,3}\\.){3}[0-9]{1,3}'],
    ['全有界嵌套（时分秒）', '(\\d{2}:){3}'],
    ['全有界嵌套（最小形）', '(a{2}){3}'],
  ];
  for (const [label, pattern] of ok) {
    it(`常见写法照常命中：${label}`, async () => {
      writeFileSync(
        join(base, 'src.ts'),
        'import { x } from "y"\nfoo(bar)\n2026-09-12T10:20:30\nTODO: t\nababend\n  // note a b c d\n192.168.1.1 10:20:30:40 aaaaaa\n',
      );
      const r = await call('file_search', { path: 'src.ts', pattern, isRegex: true });
      expect(r.error).toBeUndefined();
      expect(Array.isArray(r.matches)).toBe(true);
      expect((r.matches as unknown[]).length).toBeGreaterThan(0);
    });
  }

  it('纯文本搜索：pattern 里的 (a+)+ 按字面找，只有 a 的行不算', async () => {
    writeFileSync(join(base, 'lit.txt'), 'aaa\npattern (a+)+ here\n');
    const r = await call('file_search', { path: 'lit.txt', pattern: '(a+)+' });
    expect(r.error).toBeUndefined();
    expect((r.matches as Array<{ line: number }>).map(m => m.line)).toEqual([2]);
  });
});

describe('file_search 目录模式：截断后按 nextStartFile + nextStartLine 续搜', () => {
  /** 反复调用直到不再截断，把命中按顺序摊平成 `<相对路径>:<行号>`，并记下每一跳的断点 */
  async function drain(dir: string, args: Record<string, unknown>) {
    const hits: string[] = [];
    const breakpoints: Array<{ file: string; line: number }> = [];
    let startFile: string | undefined;
    let startLine: number | undefined;
    for (let round = 0; round < 60; round++) {
      const r = await call('file_search', {
        path: dir,
        pattern: 'hit',
        ...args,
        ...(startFile ? { startFile, startLine } : {}),
      });
      expect(r.error).toBeUndefined();
      for (const m of r.matches as Array<{ path: string; line: number }>) {
        hits.push(`${m.path.slice(`${join(base, dir)}/`.length)}:${m.line}`);
      }
      if (!r.truncated) return { hits, breakpoints };
      expect(typeof r.nextStartFile).toBe('string');
      expect(typeof r.nextStartLine).toBe('number');
      expect(r.advice).toContain(`startFile=${r.nextStartFile}, startLine=${r.nextStartLine}`);
      // 断点只对同一组检索参数有效：advice 必须点名要原样重传的那几个
      expect(r.advice).toContain('pattern / isRegex / ignoreCase / exclude / include 原样重传');
      startFile = r.nextStartFile as string;
      startLine = r.nextStartLine as number;
      breakpoints.push({ file: startFile, line: startLine });
    }
    throw new Error('续搜未收敛');
  }

  it('maxResults 耗尽：断点=同文件最后一条命中行 +1，续搜零重复零遗漏', async () => {
    // 遍历序由 walkFiles 定：目录优先、字典序 → sub/d.txt, a.txt, b.txt, c.txt
    mkdirSync(join(base, 'dir', 'sub'), { recursive: true });
    writeFileSync(join(base, 'dir', 'sub', 'd.txt'), 'hit 1\nx\nhit 2\n');
    writeFileSync(join(base, 'dir', 'a.txt'), 'hit a1\nhit a2\nx\nhit a3\n');
    writeFileSync(join(base, 'dir', 'b.txt'), 'x\nhit b1\n');
    writeFileSync(join(base, 'dir', 'c.txt'), 'nothing here\n');

    const one = await call('file_search', { path: 'dir', pattern: 'hit', maxResults: 2 });
    expect(one.truncated).toBe(true);
    // 第一段只取到 sub/d.txt 的两条命中，断点落在同文件的下一行（3 + 1）
    expect(one.nextStartFile).toBe('sub/d.txt');
    expect(one.nextStartLine).toBe(4);

    const { hits } = await drain('dir', { maxResults: 2 });
    expect(hits).toEqual(['sub/d.txt:1', 'sub/d.txt:3', 'a.txt:1', 'a.txt:2', 'a.txt:4', 'b.txt:2']);
    expect(new Set(hits).size).toBe(hits.length);
  });

  it('maxSearchBytes 中途耗尽：断点=同文件最后扫描行 +1，续搜零重复零遗漏', async () => {
    // 每行 ~66 字节 × 40 行 ≈ 2.6KB，配 1024 字节预算 → 必然停在 big.txt 中途
    mkdirSync(join(base, 'dir2'), { recursive: true });
    const big = Array.from({ length: 40 }, (_, i) => `hit ${'y'.repeat(58)} ${i + 1}`).join('\n');
    writeFileSync(join(base, 'dir2', 'big.txt'), `${big}\n`);
    writeFileSync(join(base, 'dir2', 'tail.txt'), 'x\nhit tail\n');

    const one = await call('file_search', { path: 'dir2', pattern: 'hit', maxSearchBytes: 1024 });
    expect(one.truncated).toBe(true);
    expect(one.nextStartFile).toBe('big.txt');
    // 停在文件中途：断点行号 = 本次最后扫描行 +1，正好接着上次的最后一条命中
    const firstBatch = one.matches as Array<{ line: number }>;
    expect(firstBatch.length).toBeGreaterThan(0);
    expect(firstBatch.length).toBeLessThan(40);
    expect(one.nextStartLine).toBe(firstBatch[firstBatch.length - 1].line + 1);

    const { hits } = await drain('dir2', { maxSearchBytes: 1024 });
    expect(hits).toEqual([...Array.from({ length: 40 }, (_, i) => `big.txt:${i + 1}`), 'tail.txt:2']);
    expect(new Set(hits).size).toBe(hits.length);
  });

  it('预算在两个文件之间只剩几个字节：下一个文件的头一行照整行搜，续搜到底不漏', async () => {
    mkdirSync(join(base, 'dir4'), { recursive: true });
    writeFileSync(join(base, 'dir4', 'a.txt'), `${'x'.repeat(1000)}\n`);
    writeFileSync(join(base, 'dir4', 'b.txt'), 'const description = "some text before"; const hit = 1;\nsecond\n');
    const { hits } = await drain('dir4', { maxSearchBytes: 1024 });
    expect(hits).toEqual(['b.txt:1']);
  });

  it('超过单行上限的行只搜开头：结果写明是哪一行，advice 提醒不要据此断言找不到', async () => {
    mkdirSync(join(base, 'dir5'), { recursive: true });
    writeFileSync(join(base, 'dir5', 'a.txt'), `short\n${'y'.repeat(2000)} hit\nhit after\n`);
    const one = await call('file_search', { path: 'dir5', pattern: 'hit', maxSearchBytes: 1024 });
    expect(one).toMatchObject({ matchCount: 0, truncated: true, cutFile: 'a.txt', cutLine: 2, nextStartLine: 3 });
    expect(String(one.advice)).toMatch(/a\.txt 的第 2 行超过单行上限 1024 字节，只搜了开头/);
    expect(String(one.advice)).toContain('不要根据本次结果断言');
    const file = await call('file_search', { path: 'dir5/a.txt', pattern: 'hit', maxSearchBytes: 1024 });
    expect(file).toMatchObject({ matchCount: 0, cutLine: 2, nextStartLine: 3 });
    expect(String(file.advice)).toMatch(/第 2 行超过单行上限 1024 字节，只搜了开头/);
  });

  it('startFile 不在该目录下 → 直接报错，不静默从头重扫', async () => {
    mkdirSync(join(base, 'dir3'), { recursive: true });
    writeFileSync(join(base, 'dir3', 'a.txt'), 'hit\n');
    const r = await call('file_search', { path: 'dir3', pattern: 'hit', startFile: 'nope.txt' });
    expect(r.error).toMatch(/startFile/);
    // 最常见的成因是续搜漏传 exclude/include 把断点文件排除掉了，错误里要说出来
    expect(r.error).toMatch(/exclude/);
    expect(r.matches).toBeUndefined();
  });

  it.each([
    ['所在目录在、文件不在', 'sub/nope.txt'],
    ['是目录', 'sub'],
    ['被默认排除', 'node_modules/x.txt'],
  ])('startFile %s → 直接报错，不从后面别的文件接着扫', async (_label, startFile) => {
    mkdirSync(join(base, 'dir6', 'sub'), { recursive: true });
    mkdirSync(join(base, 'dir6', 'node_modules'));
    writeFileSync(join(base, 'dir6', 'sub', 'a.txt'), 'hit\n');
    writeFileSync(join(base, 'dir6', 'node_modules', 'x.txt'), 'hit\n');
    writeFileSync(join(base, 'dir6', 'z.txt'), 'hit\n');
    const r = await call('file_search', { path: 'dir6', pattern: 'hit', startFile });
    expect(r.error).toMatch(/startFile/);
    expect(r.matches).toBeUndefined();
  });
});

describe('目录搜索与目录树只走要走的部分', () => {
  /** dir 下 d0 至 d9 各有一个 f.txt，两行都命中 */
  function tenDirs(dir: string) {
    for (let i = 0; i < 10; i++) {
      mkdirSync(join(base, dir, `d${i}`), { recursive: true });
      writeFileSync(join(base, dir, `d${i}`, 'f.txt'), 'hit\nhit\n');
    }
  }

  it('file_search 命中数够了就停：后面的目录不再列', async () => {
    tenDirs('walk');
    const r = await call('file_search', { path: 'walk', pattern: 'hit', maxResults: 2 });
    expect(r).toMatchObject({ matchCount: 2, truncated: true, nextStartFile: 'd0/f.txt', nextStartLine: 3 });
    expect(listed).toEqual([join(base, 'walk'), join(base, 'walk', 'd0')]);
  });

  it('file_search 扫描字节用完就停：后面的目录不再列', async () => {
    tenDirs('walk');
    writeFileSync(join(base, 'walk', 'd0', 'f.txt'), `${'x\n'.repeat(600)}hit\n`);
    const r = await call('file_search', { path: 'walk', pattern: 'hit', maxSearchBytes: 1024 });
    expect(r).toMatchObject({ matchCount: 0, truncated: true, nextStartFile: 'd0/f.txt' });
    expect(listed).toEqual([join(base, 'walk'), join(base, 'walk', 'd0')]);
  });

  it('续搜从断点接着走：断点之前的目录不再列，命中从断点那一行起', async () => {
    tenDirs('walk');
    writeFileSync(join(base, 'walk', 'd6', 'a.txt'), 'hit\n');
    const r = await call('file_search', {
      path: 'walk',
      pattern: 'hit',
      maxResults: 3,
      startFile: 'd5/f.txt',
      startLine: 2,
    });
    expect(r.matches).toEqual([
      { path: join(base, 'walk', 'd5', 'f.txt'), line: 2, content: 'hit' },
      { path: join(base, 'walk', 'd6', 'a.txt'), line: 1, content: 'hit' },
      { path: join(base, 'walk', 'd6', 'f.txt'), line: 1, content: 'hit' },
    ]);
    expect(listed).toEqual([join(base, 'walk'), join(base, 'walk', 'd5'), join(base, 'walk', 'd6')]);
  });

  it('file_tree 至多列 500 项：超过的截断并写明，后面的目录不再列', async () => {
    mkdirSync(join(base, 'many', 'a'), { recursive: true });
    mkdirSync(join(base, 'many', 'b'));
    for (let i = 0; i < 600; i++) writeFileSync(join(base, 'many', 'a', `f${String(i).padStart(3, '0')}.txt`), '');
    const r = await call('file_tree', { path: 'many' });
    expect(r).toMatchObject({ truncated: true, summary: '1 个目录，499 个文件' });
    const lines = String(r.tree).split('\n');
    expect(lines).toHaveLength(501);
    expect(lines.at(-1)).toBe('│   ├── f498.txt');
    expect(String(r.advice)).toContain('只列了前 500 项');
    expect(listed).toEqual([join(base, 'many'), join(base, 'many', 'a')]);
  });

  it('file_tree 正好 500 项：照常列全，不算截断', async () => {
    mkdirSync(join(base, 'full', 'a'), { recursive: true });
    for (let i = 0; i < 499; i++) writeFileSync(join(base, 'full', 'a', `f${String(i).padStart(3, '0')}.txt`), '');
    const r = await call('file_tree', { path: 'full' });
    expect(r).toMatchObject({ summary: '1 个目录，499 个文件' });
    expect(r.truncated).toBeUndefined();
    expect(r.advice).toBeUndefined();
  });
});
