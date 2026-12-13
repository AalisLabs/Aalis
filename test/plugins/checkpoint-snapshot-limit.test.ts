import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import type { LocalStat } from '../../packages/api-storage/src/index.js';
import { t } from '../../packages/plugin-checkpoint/src/texts.js';
import { blobOf, makeCheckpointService } from '../fixtures/checkpoint-disk.js';

// 写前快照读原文件只读到 maxFileSize：判过大小之后文件变大的（同一轮里并行的命令一直在写），读到超过上限就停下，照「过大」只记为
// 跳过，不把整份读进内存

/** 夹具的 maxFileSize 与按流读的一块：读到超过上限之后，读流最多再预读几块 */
const MAX = 1024 * 1024;
const CHUNK = 64 * 1024;

it('原文件刚好等于 maxFileSize：照常备份', async () => {
  const { svc, disk, files } = makeCheckpointService();
  disk.set('/w/edge.bin', 'a'.repeat(MAX));
  await svc.runTurn('t1', 's', () => files.writeFile('/w/edge.bin', 'b'));

  const [entry] = (await svc.getManifest('s', 't1'))?.files ?? [];
  expect(entry).toMatchObject({ path: '/w/edge.bin', action: 'write', originalSize: MAX });
  expect(blobOf(disk, 's', 't1', '/w/edge.bin')).toBe('a'.repeat(MAX));
});

it('判过大小之后原文件变大：读到超过 maxFileSize 就停下、关掉读流，记为过大跳过，不留备份', async () => {
  const { svc } = makeCheckpointService();
  // 本机文件视图替身：stat 交回此刻的大小，之后文件长到 4 MiB；两种读法都按读的那一刻的内容交，pulled 记读出了多少字节
  let data = Buffer.alloc(100, 'a');
  let pulled = 0;
  const streams: Readable[] = [];
  async function* chunks() {
    for (let at = 0; at < data.length; at += CHUNK) {
      const chunk = data.subarray(at, at + CHUNK);
      pulled += chunk.length;
      yield chunk;
    }
  }
  const view = {
    stat: async (path: string) => {
      const size = data.length;
      data = Buffer.alloc(4 * MAX, 'a');
      return { path, isDirectory: false, size, mode: 0o644 } as LocalStat;
    },
    readFile: async () => {
      pulled += data.length;
      return data;
    },
    createReadStream: async () => {
      const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: CHUNK });
      streams.push(stream);
      return stream;
    },
  };

  let pulledBySnapshot = 0;
  await svc.runTurn('t1', 's', async () => {
    await svc.beforeMutate('/w/big.log', 'write', view);
    pulledBySnapshot = pulled;
  });

  const [entry] = (await svc.getManifest('s', 't1'))?.files ?? [];
  expect(entry).toMatchObject({ path: '/w/big.log', action: 'write' });
  expect(entry?.blob).toBeUndefined();
  const size = entry?.originalSize as number;
  expect(size).toBeGreaterThan(MAX);
  expect(entry?.skipped).toEqual(t('tooLarge', { size, max: MAX }));
  expect(pulledBySnapshot).toBeLessThanOrEqual(MAX + 3 * CHUNK);
  expect(streams.every(stream => stream.destroyed)).toBe(true);
});
