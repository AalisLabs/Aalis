import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../packages/schema-message/src/index.js';
import { openFilesMemory } from '../fixtures/files-memory.js';

// ════════════════════════════════════════════════════════════
// 文件记忆读文件的次数：两个文件都只在内存里留位置表，第一次用到与文件变了时整份读一遍建表；写入与重写的同时改好表，不为写而
// 重建。消息按位置只读要的那几行，相近的几行并成一次读，凑够条数就停。记下插件经 node:fs/promises 的整份读（readFile）与按位置
// 读（FileHandle.read 与它读的字节数，追加前看末尾有没有换行也算；经 FileHandle.readFile 的整份读与不给位置、一块块接着读完的
// FileHandle.read 也记作 readFile，后者一个句柄记一次），其余照真实实现。onOpen 在打开文件之前调，用来在某一步之前手改文件。
// ════════════════════════════════════════════════════════════

const calls = vi.hoisted(
  () => [] as Array<{ kind: 'open' | 'close' | 'readFile' | 'read'; path: string; bytes: number }>,
);
const hooks = vi.hoisted(() => ({ onOpen: undefined as ((path: string, flags: unknown) => void) | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    readFile: (async (path: string, ...rest: [never]) => {
      calls.push({ kind: 'readFile', path, bytes: 0 });
      return fs.readFile(path, ...rest);
    }) as typeof fs.readFile,
    open: (async (path: string, ...rest: [never]) => {
      hooks.onOpen?.(path, rest[0]);
      const handle = await fs.open(path, ...rest);
      calls.push({ kind: 'open', path, bytes: 0 });
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        calls.push({ kind: 'close', path, bytes: 0 });
      };
      const readAll = handle.readFile.bind(handle);
      handle.readFile = ((...args: [never]) => {
        calls.push({ kind: 'readFile', path, bytes: 0 });
        return readAll(...args);
      }) as typeof handle.readFile;
      const read = handle.read.bind(handle);
      let scanned = false;
      handle.read = ((buffer: Buffer, offset: number, length: number, position: number | null) => {
        // 不给位置、从头往后一块块接着读的是整份读一遍：一个句柄记一次 readFile
        if (position !== null) calls.push({ kind: 'read', path, bytes: length });
        else if (!scanned) calls.push({ kind: 'readFile', path, bytes: 0 });
        scanned ||= position === null;
        return read(buffer, offset, length, position);
      }) as typeof handle.read;
      return handle;
    }) as typeof fs.open,
  };
});

let opened: Awaited<ReturnType<typeof openFilesMemory>> | undefined;
afterEach(async () => {
  await opened?.stop();
  opened = undefined;
  calls.length = 0;
  hooks.onOpen = undefined;
});

async function open(config?: Record<string, unknown>) {
  opened = await openFilesMemory(config);
  return opened;
}

/** 这个文件发生了几次指定操作 */
const count = (kind: (typeof calls)[number]['kind'], file: string) =>
  calls.filter(c => c.kind === kind && c.path === file).length;
/** 从 calls 的第 from 项起，按位置读这个文件的各次读了多少字节 */
const readsSince = (from: number, file: string) =>
  calls.slice(from).flatMap(c => (c.kind === 'read' && c.path === file ? [c.bytes] : []));
const msg = (content: string, timestamp: number): Message => ({ role: 'user', content, timestamp });
const contents = (messages: Message[]) => messages.map(m => m.content);
/** n 行消息的文件内容：第 i 行是 msg(`${prefix}${i}`, ts(i)) */
const jsonl = (n: number, prefix: string, ts: (i: number) => number) =>
  Array.from({ length: n }, (_, i) => `${JSON.stringify(msg(`${prefix}${i}`, ts(i)))}\n`);
/** 几行连着按位置读时读的字节数：各行连同中间的换行，不含最后一行的换行 */
const span = (lines: string[]) => Buffer.byteLength(lines.join('')) - 1;

describe('文件记忆读文件的次数', () => {
  it('原文替换为原文计零条，不打开或改写消息文件', async () => {
    const { mem, dir } = await open();
    await mem.saveMessage('s', msg('原文', 1));
    const file = join(dir, 'messages', 's.jsonl');
    const before = statSync(file);
    calls.length = 0;
    const changed = await mem.updateMessageContent('s', '原文', '原文');
    expect(statSync(file).ino).toBe(before.ino);
    expect(changed).toBe(0);
    expect(calls).toEqual([]);
    expect(contents(await mem.getHistory('s'))).toEqual(['原文']);
  });

  it('活跃文件只在第一次用到与文件变了时整份读一遍建表；取历史按位置只读要的那几行，数条数不读', async () => {
    const { mem, dir } = await open();
    const active = join(dir, 'messages', 's.jsonl');
    mkdirSync(join(dir, 'messages'));
    const lines = jsonl(1000, 'm', i => i + 1);
    writeFileSync(active, lines.join(''));

    expect(await mem.countHistory('s')).toBe(1000);
    const from = calls.length;
    expect(contents(await mem.getHistory('s', 3))).toEqual(['m997', 'm998', 'm999']);
    expect(await mem.countHistory('s')).toBe(1000);

    expect(readsSince(from, active)).toEqual([span(lines.slice(997))]);
    expect(count('readFile', active)).toBe(1);
    expect(count('close', active)).toBe(count('open', active));
  });

  it('追加、归档、改正文、按时间戳换与删的同时改好位置表，不重建：每次重写整份读一遍拼出新文件，之后的读不整份读', async () => {
    const { mem, dir } = await open();
    const active = join(dir, 'messages', 's.jsonl');
    const archive = join(dir, 'archive', 's.jsonl');

    // 文件还不在时打不开、不读；之后第一条追加、第一次归档建出文件
    expect(await mem.getFullHistory('s')).toEqual([]);
    for (let i = 0; i < 6; i++) await mem.saveMessage('s', msg(`m${i}`, 1000 * (i + 1)));
    expect(await mem.countHistory('s')).toBe(6);
    // 重写活跃文件四次、归档文件三次
    await mem.archiveSpan('s', { count: 2, keep: [] });
    await mem.replaceMessageAt('s', 1000, 'n0', {});
    await mem.replaceMessageAt('s', 3000, 'n2', {});
    await mem.updateMessageContent('s', 'm1', 'n1');
    await mem.updateMessageContent('s', 'm3', 'n3');
    await mem.deleteMessagesByTimestamps('s', [2000, 6000]);

    expect(contents(await mem.getFullHistory('s'))).toEqual(['n0', 'n2', 'n3', 'm4']);
    expect(contents(await mem.getHistory('s'))).toEqual(['n2', 'n3', 'm4']);
    expect(await mem.countHistory('s')).toBe(3);
    expect(count('readFile', active)).toBe(4);
    expect(count('readFile', archive)).toBe(3);
  });

  it('按位置读归档：相隔不到 64 KiB 的几行并成一次读，隔得远的分开读；范围查询按完整历史的次序一批批读，凑够条数就停', async () => {
    const { mem, dir } = await open({ rangeQueryLimit: 3 });
    const archive = join(dir, 'archive', 's.jsonl');
    // 归档文件不按时间排：时间相邻的 a、b 中间隔着 100 行约 1 KB 的，c0 到 c9 挨着
    const filler = Array.from({ length: 100 }, (_, i) => msg(`f${i}${'填'.repeat(330)}`, 5000 + i));
    const c = Array.from({ length: 10 }, (_, i) => msg(`c${i}`, 2000 + i));
    mkdirSync(join(dir, 'archive'));
    writeFileSync(
      archive,
      `${[msg('a', 1000), ...filler, msg('b', 1001), ...c].map(m => JSON.stringify(m)).join('\n')}\n`,
    );
    expect(contents(await mem.getFullHistory('s', 1))).toEqual([filler[99].content]);

    let before = count('read', archive);
    expect(contents(await mem.getMessagesBySessionRange('s', 1000, 1001))).toEqual(['a', 'b']);
    expect(count('read', archive) - before).toBe(2);

    before = count('read', archive);
    expect(contents(await mem.getMessagesBySessionRange('s', 2000, 2009))).toEqual(['c0', 'c1', 'c2']);
    expect(count('read', archive) - before).toBe(1);
  });

  it('改正文在归档里从末尾往前一批批找，找够条数就停', async () => {
    const { mem, dir } = await open();
    const archive = join(dir, 'archive', 's.jsonl');
    mkdirSync(join(dir, 'archive'));
    writeFileSync(archive, Array.from({ length: 2500 }, (_, i) => `${JSON.stringify(msg(`x${i}`, i + 1))}\n`).join(''));
    expect(await mem.getFullHistory('s', 0)).toEqual([]);

    const before = count('read', archive);
    expect(await mem.updateMessageContent('s', 'x', 'y', 1)).toBe(1);
    expect(count('read', archive) - before).toBe(1);
    expect(contents(await mem.getFullHistory('s', 2))).toEqual(['x2498', 'y2499']);
  });
  it('跨会话从各会话活跃文件的末尾往前按位置读，凑够条数就停；早于 sinceTs 的不读', async () => {
    const { mem, dir } = await open();
    mkdirSync(join(dir, 'messages'));
    const a = join(dir, 'messages', 'a.jsonl');
    const b = join(dir, 'messages', 'b.jsonl');
    const linesA = jsonl(1000, 'a', i => 2 * i + 1);
    const linesB = jsonl(1000, 'b', i => 2 * i + 2);
    writeFileSync(a, linesA.join(''));
    writeFileSync(b, linesB.join(''));
    expect(await mem.countHistory('a')).toBe(1000);
    expect(await mem.countHistory('b')).toBe(1000);

    let from = calls.length;
    const recent = await mem.getRecentMessagesAcrossSessions({ limit: 2 });
    expect(recent.map(r => [r.sessionId, r.message.content])).toEqual([
      ['a', 'a999'],
      ['b', 'b999'],
    ]);
    expect(readsSince(from, a)).toEqual([span(linesA.slice(998))]);
    expect(readsSince(from, b)).toEqual([span(linesB.slice(998))]);

    from = calls.length;
    expect(await mem.getRecentMessagesAcrossSessions({ limit: 2, sinceTs: 5000 })).toEqual([]);
    expect(calls.length).toBe(from);
  });
});

describe('重写之前文件被改过', () => {
  it('建表之后、重写之前活跃文件被手改时报错、不写：手改的留着，归档文件截回原样；再做一次按改过的文件来', async () => {
    const { mem, dir } = await open();
    const active = join(dir, 'messages', 's.jsonl');
    const archive = join(dir, 'archive', 's.jsonl');
    for (let i = 0; i < 4; i++) await mem.saveMessage('s', msg(`m${i}`, 1000 * (i + 1)));
    expect(await mem.countHistory('s')).toBe(4);
    const handEdited = `${JSON.stringify(msg('手加的', 500))}\n${readFileSync(active, 'utf8')}`;
    // 归档先把要搬的行追加到归档文件，再重写活跃文件：追加的时候活跃文件被手改（前面加了一行，各行都挪了位置）
    hooks.onOpen = (path, flags) => {
      if (path === archive && flags === 'a+') writeFileSync(active, handEdited);
    };

    await expect(mem.archiveSpan('s', { count: 1, keep: [] })).rejects.toThrow(
      `消息文件 ${active} 在改动途中被改过，这次改动没有写入`,
    );
    hooks.onOpen = undefined;
    expect(readFileSync(active, 'utf8')).toBe(handEdited);
    expect(readFileSync(archive, 'utf8')).toBe('');

    expect(await mem.archiveSpan('s', { count: 1, keep: [] })).toBe(1);
    expect(contents(await mem.getFullHistory('s'))).toEqual(['手加的', 'm0', 'm1', 'm2', 'm3']);
    expect(contents(await mem.getHistory('s'))).toEqual(['m0', 'm1', 'm2', 'm3']);
  });
});

it('两张位置表建好后批量追加，读回完整历史不必重新扫描任一文件', async () => {
  const { mem } = await open();
  const batch = (n: number) => [
    { message: msg('归档', n), archived: true },
    { message: msg('活跃', n + 1), archived: false },
  ];
  await mem.appendEntries('s', batch(1));
  await mem.getFullHistory('s');
  calls.length = 0;
  await mem.appendEntries('s', batch(3));
  expect(await mem.readEntries('s', { limit: 4 })).toEqual([...batch(1), ...batch(3)]);
  expect(calls.filter(c => c.kind === 'readFile')).toEqual([]);
});

it.each([1000, 4000])('连续取完 %i 条记录，每页只打开和读取一次，按序交回全部记录', async n => {
  const { mem, dir } = await open({ rangeQueryLimit: 100 });
  const file = join(dir, 'messages', 's.jsonl');
  const rows = Array.from({ length: n }, (_, i) => msg('字', i + 1));
  await mem.appendEntries(
    's',
    rows.map(message => ({ message, archived: false })),
  );
  calls.length = 0;
  for (let i = 0; i < n; i += 100) {
    expect(await mem.getMessagesBySessionRange('s', i + 1, n)).toEqual(rows.slice(i, i + 100));
  }
  expect(count('open', file)).toBe(n / 100);
  expect(count('read', file)).toBe(n / 100);
  expect(count('close', file)).toBe(n / 100);
});

it.each([1000, 4000])('筛选稀疏时跨过 %i 行仍只打开一次，按满批读取，够数就停', async n => {
  const { mem, dir } = await open({ rangeQueryLimit: 4 });
  const file = join(dir, 'messages', 's.jsonl');
  const rows = Array.from(
    { length: n + 12 },
    (_, i): Message => ({
      ...msg('字', i + 1),
      role: i < 3 || (i >= n && i < n + 3) ? 'assistant' : 'user',
    }),
  );
  await mem.appendEntries(
    's',
    rows.map(message => ({ message, archived: false })),
  );
  calls.length = 0;
  const result = await mem.getMessagesBySessionRange('s', 1, n + 12, ['assistant']);
  expect(result.map(m => m.timestamp)).toEqual([1, 2, 3, n + 1]);
  expect({ opens: count('open', file), reads: count('read', file), closes: count('close', file) }).toEqual({
    opens: 1,
    reads: n / 4 + 1,
    closes: 1,
  });
});

it('范围查询打开第二个文件失败时也关闭第一个文件', async () => {
  const { mem, dir } = await open({ rangeQueryLimit: 1 });
  await mem.appendEntries('s', [
    { message: msg('归档', 1), archived: true },
    { message: msg('活跃', 2), archived: false },
  ]);
  await mem.getFullHistory('s');
  calls.length = 0;
  hooks.onOpen = file => {
    if (file === join(dir, 'messages', 's.jsonl')) throw new Error('无法打开活跃文件');
  };
  await expect(mem.getMessagesBySessionRange('s', 1, 2, ['assistant'])).rejects.toThrow('无法打开活跃文件');
  expect(count('close', join(dir, 'archive', 's.jsonl'))).toBe(1);
});
