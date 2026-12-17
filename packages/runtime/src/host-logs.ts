import { open } from 'node:fs/promises';
import type { HostLogSource } from '@aalis/core';
import { type LogEntry, parseLogLine } from '@aalis/schema-log';
import type { FileLoggerHandle } from './file-logger.js';

/** 从文件末尾往前最多扫这么多字节：筛得很窄、往前翻得很深时也有界，更早的去看 logs/latest.log 本体 */
const SCAN_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

/**
 * 文件末尾往前分块读，返回最后 limit 条符合 accept 的日志（文件内的先后）。latest.log 可能几百 MB，不整个载入。
 * 按字节切行：UTF-8 的多字节序列里没有 0x0A，在换行处切劈不开字符；块边界上的半行并进前一块再切。文件不在时没有历史
 */
async function readTail(path: string, limit: number, accept: (entry: LogEntry) => boolean): Promise<LogEntry[]> {
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  try {
    const { size } = await file.stat();
    const batches: LogEntry[][] = [];
    let count = 0;
    let pos = size;
    // 已读、开头可能是半行的字节：留着与前一块拼起来
    let carry = Buffer.alloc(0);
    while (pos > 0 && count < limit && size - pos < SCAN_BYTES) {
      const start = Math.max(0, pos - CHUNK_BYTES);
      const chunk = Buffer.alloc(pos - start);
      await file.read(chunk, 0, chunk.length, start);
      pos = start;
      const bytes = Buffer.concat([chunk, carry]);
      const cut = pos > 0 ? bytes.indexOf(0x0a) + 1 : 0;
      if (pos > 0 && cut === 0) {
        carry = bytes;
        continue;
      }
      carry = bytes.subarray(0, cut);
      const batch = bytes
        .subarray(cut)
        .toString('utf8')
        .split('\n')
        .map(parseLogLine)
        .filter((entry): entry is LogEntry => entry !== null && accept(entry));
      batches.push(batch);
      count += batch.length;
    }
    return batches.reverse().flat().slice(-limit);
  } finally {
    await file.close();
  }
}

/**
 * 交给 core 的日志历史（{@link HostLogSource.readRecent}）：先等文件日志把已记下的写完，再从文件末尾往前读
 */
export function readRecentFrom(
  file: Pick<FileLoggerHandle, 'path' | 'flush'>,
): NonNullable<HostLogSource['readRecent']> {
  return async (limit, accept) => {
    await file.flush();
    return readTail(file.path, limit, accept);
  };
}
