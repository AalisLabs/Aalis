// ============================================================
// images.ts — 工具引用的会话里的图：判过、读齐、核对过才交回
//
// 能引用哪些照附件判据（scope.ts 的 takeAttachments）。一张图解码后占多少内存由文件里写的宽高定，与文件大小无关：张数、字节与像素都有
// 上限，字节在读之前按大小算，像素从读到的字节里取、不解码。
// ============================================================

import { type BoundStorage, isStorageNotFound } from '@aalis/api-storage';
import {
  detectMediaFormat,
  displayedImageSize,
  FILE_HEAD_BYTES,
  type ImageSize,
  type MediaFormatName,
} from '@aalis/util-file-signature';
import { takeAttachments } from './scope.js';

/** 一次引用的图至多几张 */
export const MAX_IMAGES = 10;
const MIB = 1024 * 1024;
/** 合计至多多少字节与像素 */
const MAX_BYTES = 40 * MIB;
const MAX_PIXELS = 64_000_000;
/** 核得出完整与宽高的格式 */
const FORMATS: readonly MediaFormatName[] = ['PNG', 'JPEG', 'GIF', 'WebP'];

/** 一张读齐的图：内容与按内容认出的类型，宽高是显示出来的（EXIF 写着转 90 度的已换过） */
export interface SourceImage extends ImageSize {
  body: Uint8Array;
  contentType: string;
}

/**
 * 读齐 refs 引用的图，按次序交回。有一张不行就抛错，写明是第几张与为什么。refs 为空时照样交一次空的判定（见
 * {@link takeAttachments}）
 */
export async function readImages(
  refs: readonly string[] = [],
  callCtx: Parameters<typeof takeAttachments>[1] & { signal?: AbortSignal },
  services: Parameters<typeof takeAttachments>[2] & { storage: Pick<BoundStorage, 'stat' | 'readFile'> },
): Promise<SourceImage[]> {
  if (refs.length > MAX_IMAGES) throw new Error(`一次最多 ${MAX_IMAGES} 张图，给了 ${refs.length} 张`);
  const uris = await takeAttachments(
    refs,
    callCtx,
    services,
    i =>
      `第 ${i + 1} 张取不了：只认会话里的附件引用（工具结果或历史里的 ref），网址、本机路径与认不出是哪个会话的都不收`,
  );

  let total = 0;
  for (const [i, uri] of uris.entries()) {
    try {
      total += (await services.storage.stat(uri)).size;
    } catch (err) {
      if (!isStorageNotFound(err)) throw err;
      throw new Error(`第 ${i + 1} 张找不到：没有 ${uri} 这份文件`);
    }
    if (total > MAX_BYTES) {
      throw new Error(`第 ${i + 1} 张太大：到它一共 ${(total / MIB).toFixed(1)} MiB，一次最多 ${MAX_BYTES / MIB} MiB`);
    }
  }

  const images: SourceImage[] = [];
  let pixels = 0;
  for (const [i, uri] of uris.entries()) {
    callCtx.signal?.throwIfAborted();
    const body = (await services.storage.readFile(uri)) as Uint8Array;
    const format = detectMediaFormat(body.subarray(0, FILE_HEAD_BYTES));
    if (format?.kind !== 'image') throw new Error(`第 ${i + 1} 张不是图片`);
    if (!FORMATS.includes(format.format))
      throw new Error(`第 ${i + 1} 张是 ${format.format}，只收 ${FORMATS.join('、')}`);
    const size = displayedImageSize(body);
    if (!size) throw new Error(`第 ${i + 1} 张不完整（可能下载或保存时被截断），或读不出宽高`);
    pixels += size.width * size.height;
    if (pixels > MAX_PIXELS) {
      throw new Error(
        `第 ${i + 1} 张太大：它 ${size.width}×${size.height}，到它一共超过 ${MAX_PIXELS / 10_000} 万像素，一次最多这么多`,
      );
    }
    images.push({ body, contentType: format.mime, ...size });
  }
  return images;
}
