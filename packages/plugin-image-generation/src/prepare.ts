// ============================================================
// prepare.ts — 会话里的图交给图像服务之前，经 ffmpeg 重编码
//
// 每张都过：接口只收标准的 PNG、JPEG、WebP，手机照片常是几张接在一起的 JPEG，动图它不收；旋转标记先转正，拍摄地点这类信息不交
// 出去。走 api-process 的 makeTempDir 加 execFile，图经临时文件进出（标准输出按 UTF-8 解码，会把二进制解坏）。
// ============================================================

import { Buffer } from 'node:buffer';
import type { SourceImage } from '@aalis/api-media';
import type { ProcessService } from '@aalis/api-process';
import type { BoundStorage } from '@aalis/api-storage';
import { displayedOrientation } from '@aalis/util-file-signature';

/** 重编码好的一张：文件名按次序起，扩展名与内容一致 */
export interface PreparedImage {
  body: Buffer<ArrayBuffer>;
  contentType: string;
  name: string;
}

/** 长边至多 2048，比例不变；高不超过原来的高，所以小图不会放大 */
const FIT = "scale=w=2048:h='min(2048,ih)':force_original_aspect_ratio=decrease";
/**
 * 出 PNG 的：先转成带透明的 8 位，编码器收调色板与 1 位黑白，缩放直接出这两种会丢掉透明、把颜色并成固定的几种；末了把附带的
 * 数据全删掉，ffmpeg 8.1 起写 PNG 时照抄原图的 EXIF，里面可能有拍摄地点。JPEG 的编码器不写 EXIF
 */
const TO_PNG = `format=rgba,${FIT},sidedata=mode=delete`;
/** 显示时照着转的方向 1 到 8，各用什么滤镜转成显示出来的样子。ffmpeg 自己认哪些格式的旋转标记随版本变，不靠它 */
const TURNS = [
  'null',
  'hflip',
  'hflip,vflip',
  'vflip',
  'transpose=cclock_flip',
  'transpose=clock',
  'transpose=clock_flip',
  'transpose=cclock',
];

/** 逐张重编码，按次序交回：JPEG 出 JPEG，别的出 PNG（透明留着），动图取第一帧。有一张转不了就抛错，写明第几张；没有图时不碰 ffmpeg */
export async function prepareImages(
  images: readonly SourceImage[],
  proc: Pick<ProcessService, 'makeTempDir' | 'execFile'>,
  storage: Pick<BoundStorage, 'readFile' | 'writeFile'>,
  signal: AbortSignal,
): Promise<PreparedImage[]> {
  if (images.length === 0) return [];
  const tmp = await proc.makeTempDir('image-generation');
  try {
    const prepared: PreparedImage[] = [];
    for (const [i, image] of images.entries()) {
      const jpeg = image.contentType === 'image/jpeg';
      const name = `${i + 1}.${jpeg ? 'jpg' : 'png'}`;
      await storage.writeFile(`${tmp.uri}/source`, Buffer.from(image.body));
      const filters = `${jpeg ? FIT : TO_PNG},${TURNS[displayedOrientation(image.body) - 1]}`;
      const args = ['-v', 'error', '-y', '-noautorotate', '-i', `${tmp.path}/source`, '-frames:v', '1'];
      args.push('-vf', filters, ...(jpeg ? ['-q:v', '3'] : []), '-update', '1', `${tmp.path}/${name}`);
      try {
        await proc.execFile('ffmpeg', args, { timeout: 60_000, signal });
      } catch (err) {
        signal.throwIfAborted();
        if ((err as { code?: unknown }).code === 'ENOENT') {
          throw new Error('改图要先装 ffmpeg（Aalis 所在的机器上没有找到它），从零画不用');
        }
        throw new Error(`第 ${i + 1} 张转不了（${(err as Error).message}）`, { cause: err });
      }
      const body = Buffer.from((await storage.readFile(`${tmp.uri}/${name}`)) as Uint8Array);
      prepared.push({ body, contentType: jpeg ? 'image/jpeg' : 'image/png', name });
    }
    return prepared;
  } finally {
    await tmp.cleanup();
  }
}
