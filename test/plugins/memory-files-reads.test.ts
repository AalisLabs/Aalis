import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../packages/schema-message/src/index.js';
import { openFilesMemory } from '../fixtures/files-memory.js';

// ════════════════════════════════════════════════════════════
// 文件记忆读文件的次数：读过的记在内存里，写入的同时更新，不为写而重读；归档的按位置只读要的那几行，相近的几行并成一次读，
// 凑够条数就停。记下插件经 node:fs/promises 的整份读（readFile）与按位置读（FileHandle.read，追加前看末尾有没有换行也算），
// 其余照真实实现。
// ════════════════════════════════════════════════════════════

const calls = vi.hoisted(() => [] as string[]);
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    readFile: (async (path: string, ...rest: [never]) => {
      calls.push(`readFile ${path}`);
      return fs.readFile(path, ...rest);
    }) as typeof fs.readFile,
    open: (async (path: string, ...rest: [never]) => {
      const handle = await fs.open(path, ...rest);
      const read = handle.read.bind(handle);
      handle.read = ((...args: [never]) => {
        calls.push(`read ${path}`);
        return read(...args);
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
});

async function open(config?: Record<string, unknown>) {
  opened = await openFilesMemory(config);
  return opened;
}

/** 这个文件被 kind（readFile 或 read）读了几次 */
const count = (kind: 'readFile' | 'read', file: string) => calls.filter(c => c === `${kind} ${file}`).length;
const msg = (content: string, timestamp: number): Message => ({ role: 'user', content, timestamp });
const contents = (messages: Message[]) => messages.map(m => m.content);

describe('文件记忆读文件的次数', () => {
  it('活跃文件只在第一次用到与文件变了时整份读：追加、归档、改正文、按时间戳换与删之后不重读', async () => {
    const { mem, dir } = await open();
    const active = join(dir, 'messages', 's.jsonl');

    // 文件还不在时读一次；之后第一条追加建出文件
    expect(await mem.getHistory('s')).toEqual([]);
    for (const m of [msg('m0', 1000), msg('m1', 2000), msg('m2', 3000), msg('m3', 4000)]) await mem.saveMessage('s', m);
    expect(await mem.countHistory!('s')).toBe(4);
    await mem.archiveSpan('s', { count: 1, keep: [] });
    await mem.replaceMessageAt!('s', 2000, 'n1', {});
    await mem.updateMessageContent!('s', 'm2', 'n2');
    await mem.deleteMessagesByTimestamps!('s', [4000]);

    expect(contents(await mem.getHistory('s'))).toEqual(['n1', 'n2']);
    expect(count('readFile', active)).toBe(1);
  });

  it('归档文件只在第一次用到与文件变了时读一遍建索引：归档追加的行并进索引，不重读', async () => {
    const { mem, dir } = await open();
    const archive = join(dir, 'archive', 's.jsonl');

    // 文件还不在时读一次；之后第一次归档建出文件
    expect(await mem.getFullHistory!('s')).toEqual([]);
    for (let i = 0; i < 6; i++) await mem.saveMessage('s', msg(`m${i}`, 1000 * (i + 1)));
    await mem.archiveSpan('s', { count: 2, keep: [] });
    await mem.archiveSpan('s', { count: 2, keep: [] });

    expect(contents(await mem.getFullHistory!('s'))).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
    expect(contents(await mem.getMessagesBySessionRange!('s', 2000, 3000))).toEqual(['m1', 'm2']);
    expect(count('readFile', archive)).toBe(1);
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
    expect(contents(await mem.getFullHistory!('s', 1))).toEqual([filler[99].content]);

    let before = count('read', archive);
    expect(contents(await mem.getMessagesBySessionRange!('s', 1000, 1001))).toEqual(['a', 'b']);
    expect(count('read', archive) - before).toBe(2);

    before = count('read', archive);
    expect(contents(await mem.getMessagesBySessionRange!('s', 2000, 2009))).toEqual(['c0', 'c1', 'c2']);
    expect(count('read', archive) - before).toBe(1);
  });

  it('改正文在归档里从末尾往前一批批找，找够条数就停', async () => {
    const { mem, dir } = await open();
    const archive = join(dir, 'archive', 's.jsonl');
    mkdirSync(join(dir, 'archive'));
    writeFileSync(archive, Array.from({ length: 2500 }, (_, i) => `${JSON.stringify(msg(`x${i}`, i + 1))}\n`).join(''));
    expect(await mem.getFullHistory!('s', 0)).toEqual([]);

    const before = count('read', archive);
    expect(await mem.updateMessageContent!('s', 'x', 'y', 1)).toBe(1);
    expect(count('read', archive) - before).toBe(1);
    expect(contents(await mem.getFullHistory!('s', 2))).toEqual(['x2498', 'y2499']);
  });
});
