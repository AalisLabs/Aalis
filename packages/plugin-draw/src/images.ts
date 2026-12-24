// ============================================================
// images.ts — 画图时引用的会话里的图：判过、读齐、核对过才交给渲染
//
// 能引用哪些与看图工具同一个判据（api-media 的 takeAttachments）。画图人人能用，而一张图解码后占多少内存由文件里写的宽高定，与文件
// 大小无关：张数、字节与像素都有上限，字节在读之前按大小算，像素从读到的字节里取、不解码。
// ============================================================

import { type attachmentScopeOf, takeAttachments } from '@aalis/api-media';
import { type BoundStorage, isStorageNotFound } from '@aalis/api-storage';
import type { ToolCallContext } from '@aalis/api-tools';
import type { RenderResource } from '@aalis/util-chromium';
import {
  detectMediaFormat,
  displayedImageSize,
  FILE_HEAD_BYTES,
  type ImageSize,
  type MediaFormatName,
} from '@aalis/util-file-signature';

/** 一次引用的图至多几张、合计多少字节与像素 */
export const MAX_IMAGES = 10;
const MIB = 1024 * 1024;
const MAX_BYTES = 40 * MIB;
const MAX_PIXELS = 64_000_000;
/** 浏览器画得出、又核得出完整与宽高的格式 */
const FORMATS: readonly MediaFormatName[] = ['PNG', 'JPEG', 'GIF', 'WebP'];

/** 一张引用的图：交给页面的内容与类型，显示出来的宽高 */
export type SourceImage = RenderResource & ImageSize;

/**
 * 读齐 refs 引用的图，按次序交回。有一张不行就抛错，写明是第几张与为什么，不留下缺图的画。refs 为空时照样交一次取用判定：工具声明了
 * touches，守卫在那时才过
 */
export async function readImages(
  refs: readonly string[] = [],
  callCtx: ToolCallContext,
  services: Parameters<typeof attachmentScopeOf>[1] & { storage: Pick<BoundStorage, 'stat' | 'readFile'> },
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
