// ============================================================
// readme.ts — 取一个包根目录的 README：本机的读包目录，源上的从压缩包（gzip 过的 tar）里边下边解
//
// 源上的压缩包不可信：下载量与解开后的量都有上限，每个 tar 头都核校验和，对不上、断在半途都报错；时限与客户端断开由调用方经请求的
// signal 管。读到要的那一份就断开下载，不写盘。
// ============================================================

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type { WebuiRestRoutes } from '@aalis/api-webui';
import { TextError } from '@aalis/schema-i18n';
import { t } from './texts.js';

type Readme = WebuiRestRoutes['GET /api/marketplace/readme']['response'];

const MAX_README_BYTES = 256 * 1024;
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const TAR_BLOCK = 512;

/** 认作 README 的文件名（不分大小写），几个都有时取排在前面的 */
const NAMES = ['readme.md', 'readme.markdown', 'readme'];
const rankOf = (name: string) => NAMES.indexOf(name.toLowerCase());

/** 超过上限的只给开头一段：切在整行上，这一段里没有换行时切在整个字上 */
function readmeOf(content: Uint8Array): Readme {
  const truncated = content.length > MAX_README_BYTES;
  // stream 时末尾不完整的字不写出来
  const text = new TextDecoder().decode(content.subarray(0, MAX_README_BYTES), { stream: truncated });
  return truncated ? { markdown: text.slice(0, text.lastIndexOf('\n') + 1) || text, truncated } : { markdown: text };
}

/** 本机一个包目录里的 README */
export async function readmeInDir(dir: string): Promise<Readme> {
  const [name] = (await readdir(dir, { withFileTypes: true }))
    .filter(file => file.isFile() && rankOf(file.name) >= 0)
    .map(file => file.name)
    .sort((a, b) => rankOf(a) - rankOf(b));
  return name === undefined ? {} : readmeOf(await readFile(join(dir, name)));
}

/** 过手的字节超过 max 时报 tooLarge，两头随之断开 */
function capped(max: number, tooLarge: Error): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.length;
      if (total > max) throw tooLarge;
      controller.enqueue(chunk);
    },
  });
}

const damaged = () => new TextError(t('marketPackageDamaged'));

/** 从一份 npm 压缩包里取 README：只认包根目录（第一段路径之下）的普通文件 */
export async function readmeInTarball(tarball: ReadableStream<Uint8Array>): Promise<Readme> {
  const tooLarge = new TextError(t('marketPackageTooLarge'));
  const reader = tarball
    .pipeThrough(capped(MAX_DOWNLOAD_BYTES, tooLarge))
    // 几段 gzip 接起来的也要读得出，npm 照样装得上；DecompressionStream 只认一段
    .pipeThrough(Duplex.toWeb(createGunzip()) as TransformStream<Uint8Array, Uint8Array>)
    .pipeThrough(capped(MAX_UNPACKED_BYTES, tooLarge))
    .getReader();
  let rest = Buffer.alloc(0);
  /** 往下读 size 字节，交回开头的 keep 字节 */
  const read = async (size: number, keep = size): Promise<Buffer> => {
    const kept: Buffer[] = [];
    for (let at = 0; at < size; ) {
      if (rest.length === 0) {
        const { value, done } = await reader.read();
        if (done) throw damaged();
        rest = Buffer.from(value);
      }
      const part = rest.subarray(0, size - at);
      if (at < keep) kept.push(part.subarray(0, keep - at));
      at += part.length;
      rest = rest.subarray(part.length);
    }
    return Buffer.concat(kept);
  };
  let best: { rank: number; content: Buffer } | undefined;
  try {
    while (true) {
      const header = await read(TAR_BLOCK);
      // 全零的一块是归档的结尾
      if (header.every(byte => byte === 0)) return best ? readmeOf(best.content) : {};
      const text = (from: number, to: number) => header.toString('utf8', from, to).split('\0', 1)[0];
      const size = Number.parseInt(text(124, 136), 8);
      // 校验和是整个头的字节之和，它自己那 8 个字节按空格算
      const sum = header.reduce((total, byte, at) => total + (at >= 148 && at < 156 ? 0x20 : byte), 0);
      if (sum !== Number.parseInt(text(148, 156), 8) || !(size >= 0)) throw damaged();
      // 超过 100 字节的路径，前一段在 prefix 里；别的 tar 格式在这个位置放别的
      const prefix = header.toString('latin1', 257, 265) === 'ustar\x0000' ? text(345, 500) : '';
      const [, name] = /^[^/]+\/([^/]+)$/.exec(prefix ? `${prefix}/${text(0, 100)}` : text(0, 100)) ?? [];
      const isFile = header[156] === 0x30 || header[156] === 0;
      const rank = name && isFile ? rankOf(name) : -1;
      if (rank === 0) return readmeOf(await read(Math.min(size, MAX_README_BYTES + 1)));
      const isBetter = rank > 0 && rank < (best?.rank ?? NAMES.length);
      const content = await read(size, isBetter ? MAX_README_BYTES + 1 : 0);
      if (isBetter) best = { rank, content };
      // 内容补齐到整块
      await read((TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK);
    }
  } catch (err) {
    // 往后找排在前面的文件名时到了上限：给已经读到的这一份
    if (best && err === tooLarge) return readmeOf(best.content);
    // 解 gzip 出的错没有说明，只有 zlib 的代码
    throw String((err as { code?: unknown }).code).startsWith('Z_') ? damaged() : err;
  } finally {
    // 已经出错的流取消时又以那个错拒绝
    reader.cancel().catch(() => {});
  }
}
