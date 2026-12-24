import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { prepareImages } from '../../packages/plugin-image-generation/src/prepare.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { completeImageSize, detectMediaFormat } from '../../packages/util-file-signature/src/index.js';
import { ascii, chunk, exifSegment, le32, riffChunk, segment, tiff, webp } from '../fixtures/file-heads.js';

// ════════════════════════════════════════════════════════════
// 交给图像服务之前重编码出来的图：真的 ffmpeg，素材也由它现做。接口只收标准的 PNG、JPEG、WebP，手机照片里的旋转标记、
// 拍摄地点与动图的后面几帧都不交出去
// ════════════════════════════════════════════════════════════

let base: string;
let proc: LocalProcessService;
let store: StorageService;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'aalis-image-generation-'));
  const local = (uri: string) => join(base, uri.replace('tmp:/', ''));
  store = {
    resolveLocalPath: async (uri: string) => local(uri),
    writeFile: async (uri: string, data: Uint8Array) => {
      mkdirSync(dirname(local(uri)), { recursive: true });
      writeFileSync(local(uri), data);
    },
    readFile: async (uri: string) => readFileSync(local(uri)),
    delete: async (uri: string) => rmSync(local(uri), { recursive: true, force: true }),
  } as unknown as StorageService;
  proc = new LocalProcessService(store);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: base });

/** 现做一张图：ffmpeg 的滤镜画，按扩展名编码 */
function made(name: string, filter: string, ...codec: string[]): Uint8Array {
  ffmpeg('-f', 'lavfi', '-i', filter, ...codec, name);
  return readFileSync(join(base, name));
}

/** 转一张，交回转出来的字节与类型 */
async function prepare(body: Uint8Array) {
  const [image] = await prepareImages(
    [{ body, contentType: detectMediaFormat(body)?.mime ?? '', width: 0, height: 0 }],
    proc,
    store,
    new AbortController().signal,
  );
  return image;
}

/** 整张解成 RGBA，每个像素 4 字节 */
function decoded(body: Uint8Array): Buffer {
  writeFileSync(join(base, 'look'), body);
  return ffmpeg('-i', 'look', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-');
}

/** 某一处的颜色 [r, g, b, a] */
function pixelAt(body: Uint8Array, x: number, y: number): number[] {
  const at = (y * (completeImageSize(body)?.width ?? 0) + x) * 4;
  return [...decoded(body).subarray(at, at + 4)];
}

/** 左半红、右半蓝，40×20 */
const HALVES = 'color=red:size=40x20,drawbox=x=20:w=20:color=blue:t=fill';
const RED = [expect.closeTo(255, -1), expect.closeTo(0, -1), expect.closeTo(0, -1), 255];
const BLUE = [expect.closeTo(0, -1), expect.closeTo(0, -1), expect.closeTo(255, -1), 255];

it('手机照片：按旋转标记转正，拍摄地点这类信息去掉，还是 JPEG', async () => {
  const plain = made('halves.jpg', HALVES, '-frames:v', '1', '-q:v', '2');
  // EXIF 写着转 90 度，另带一段厂商写的文字
  const exif = segment(0xe1, [
    ...[...ascii('Exif'), 0, 0, ...ascii('MM'), 0, 42, 0, 0, 0, 8, 0, 2],
    ...[0x01, 0x0f, 0, 2, 0, 0, 0, 9, 0, 0, 0, 38, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0],
    ...[...ascii('zz-place'), 0],
  ]);
  const photo = Buffer.concat([plain.subarray(0, 2), Buffer.from(exif), plain.subarray(2)]);
  expect(photo.includes('zz-place')).toBe(true);

  const { body, contentType, name } = await prepare(photo);
  expect([contentType, name]).toEqual(['image/jpeg', '1.jpg']);
  expect(completeImageSize(body)).toEqual({ width: 20, height: 40 });
  expect(pixelAt(body, 10, 5)).toEqual(RED);
  expect(pixelAt(body, 10, 35)).toEqual(BLUE);
  expect(Buffer.from(body).includes('zz-place')).toBe(false);
  expect(Buffer.from(body).includes('Exif')).toBe(false);
});

// 四个角各一色，40×20。八种方向显示出来的四角（左上、右上、左下、右下）按 EXIF 的定义写；WebP 的旋转标记浏览器不理，照原样
const CORNERS =
  'color=red:size=40x20,drawbox=x=20:w=20:color=lime:t=fill,drawbox=y=10:h=10:w=20:color=blue:t=fill,' +
  'drawbox=x=20:y=10:color=yellow:t=fill';
const cornersOf = (body: Uint8Array) => {
  const { width, height } = completeImageSize(body) ?? { width: 0, height: 0 };
  const pixels = decoded(body);
  const near = (x: number, y: number) => {
    const at = (y * width + x) * 4;
    const [r, g, b] = [...pixels.subarray(at, at + 3)].map(v => v > 128);
    return b ? '蓝' : r && g ? '黄' : r ? '红' : g ? '绿' : '黑';
  };
  const [left, right, top, bottom] = [width / 4, (width * 3) / 4, height / 4, (height * 3) / 4].map(Math.floor);
  return `${width}×${height} ${near(left, top)}${near(right, top)}${near(left, bottom)}${near(right, bottom)}`;
};
const insert = (body: Uint8Array, at: number, part: number[]) =>
  Buffer.concat([body.subarray(0, at), Buffer.from(part), body.subarray(at)]);
it.each([
  [1, '40×20 红绿蓝黄'],
  [2, '40×20 绿红黄蓝'],
  [3, '40×20 黄蓝绿红'],
  [4, '40×20 蓝黄红绿'],
  [5, '20×40 红蓝绿黄'],
  [6, '20×40 蓝红黄绿'],
  [7, '20×40 黄绿蓝红'],
  [8, '20×40 绿黄红蓝'],
])('旋转标记写 %i 的：JPEG、PNG 转成显示出来的样子，WebP 照原样', async (orientation, turned) => {
  const jpeg = made('corners.jpg', CORNERS, '-frames:v', '1', '-q:v', '2');
  const png = made('corners.png', CORNERS, '-frames:v', '1');
  const lossless = made('corners.webp', CORNERS, '-frames:v', '1', '-c:v', 'libwebp', '-lossless', '1');
  const photos = {
    JPEG: insert(jpeg, 2, exifSegment(orientation)),
    PNG: insert(png, 33, chunk('eXIf', tiff(orientation))),
    // 带 EXIF 的 WebP 开头要有 VP8X：标志位、保留的 3 字节、画布的宽减一与高减一
    WebP: webp(
      riffChunk('VP8X', [0x08, 0, 0, 0, ...le32(39).slice(0, 3), ...le32(19).slice(0, 3)]),
      [...lossless.subarray(12)],
      riffChunk('EXIF', tiff(orientation)),
    ),
  };
  const seen: Record<string, string> = {};
  for (const [format, body] of Object.entries(photos)) seen[format] = cornersOf((await prepare(body)).body);
  expect(seen).toEqual({ JPEG: turned, PNG: turned, WebP: '40×20 红绿蓝黄' });
});

it('细节多的照片不压糊：与原图的峰值信噪比在 35 dB 以上（按 ffmpeg 缺省的码率压只有 30）', async () => {
  const filter = 'testsrc2=size=1200x800,noise=alls=20:all_seed=1';
  const { body } = await prepare(made('detailed.jpg', filter, '-frames:v', '1', '-q:v', '2'));
  writeFileSync(join(base, 'prepared.jpg'), body);
  ffmpeg('-i', 'prepared.jpg', '-i', 'detailed.jpg', '-lavfi', 'psnr=stats_file=psnr.log', '-f', 'null', '-');
  const average = Number(/psnr_avg:([\d.]+)/.exec(readFileSync(join(base, 'psnr.log'), 'utf8'))?.[1]);
  expect(average).toBeGreaterThan(35);
});

it('动图取第一帧，交 PNG', async () => {
  const moving = made(
    'moving.gif',
    "color=red:size=40x20:rate=2:duration=1,drawbox=color=blue:t=fill:enable='gte(n,1)'",
  );
  const { body, contentType, name } = await prepare(moving);
  expect([contentType, name]).toEqual(['image/png', '1.png']);
  expect(completeImageSize(body)).toEqual({ width: 40, height: 20 });
  expect(pixelAt(body, 5, 5)).toEqual(RED);
});

it('PNG 里附带的数据一样都不带出去', async () => {
  const plain = made('plain.png', HALVES, '-frames:v', '1');
  const extra = [
    chunk('eXIf', [...ascii('MM'), 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x0f, 0, 2, 0, 0, 0, 9, 0, 0, 0, 26, 0, 0, 0, 0]),
    chunk('tEXt', [...ascii('Comment'), 0, ...ascii('zz-place')]),
    chunk('iCCP', [...ascii('zz-profile'), 0, 0, ...deflateSync(Buffer.alloc(200))]),
  ].flat();
  const { body } = await prepare(Buffer.concat([plain.subarray(0, 33), Buffer.from(extra), plain.subarray(33)]));
  expect(completeImageSize(body)).toEqual({ width: 40, height: 20 });
  for (const type of ['eXIf', 'tEXt', 'iCCP']) expect(Buffer.from(body).includes(type), type).toBe(false);
});

// 编码器收什么写什么：不先转成 8 位的 RGBA，调色板的贴纸丢掉透明、颜色并成固定的 256 种，1 位黑白的缩小后只剩黑白两色
it.each([
  [
    '透明底的调色板贴纸',
    'color=white@0.0:size=40x20,format=rgba,drawbox=x=20:w=20:color=0xfadcc8:replace=1:t=fill',
    'pal8',
    3,
  ],
  ['颜色多于固定调色板的调色板截图', "nullsrc=size=320x20,format=gray,geq=lum='40+6*floor(X/10)'", 'pal8', 3],
  ['1 位黑白', 'color=white:size=40x20,drawbox=x=20:w=20:color=black:t=fill', 'monob', 0],
  ['灰度', "nullsrc=size=320x20,format=gray,geq=lum='40+6*floor(X/10)'", 'gray', 0],
  ['16 位', 'color=0xfadcc8:size=40x20', 'rgb48be', 2],
])('%s：出 8 位带透明的 PNG，颜色与透明都同原图', async (_label, filter, format, colorType) => {
  const palette = `${filter},trim=end_frame=1,split[a][b];[a]palettegen=reserve_transparent=1[p];[b][p]paletteuse=dither=none`;
  const source = made('source.png', format === 'pal8' ? palette : filter, '-frames:v', '1', '-pix_fmt', format);
  // 第 25 字节是颜色类型：3 是调色板，0 是灰度，2 是真彩，6 是真彩带透明；第 24 字节是位深
  expect(source[25]).toBe(colorType);
  const { body } = await prepare(source);
  expect(decoded(body).equals(decoded(source))).toBe(true);
  expect([body[24], body[25]]).toEqual([8, 6]);
});

it('透明的 PNG 留着透明', async () => {
  const { body } = await prepare(made('clear.png', 'color=red@0.0:size=40x20,format=rgba', '-frames:v', '1'));
  expect(pixelAt(body, 5, 5)[3]).toBe(0);
});

it.each([
  ['3000x1500', { width: 2048, height: 1024 }],
  ['1500x3000', { width: 1024, height: 2048 }],
  ['2048x100', { width: 2048, height: 100 }],
])('长边至多 2048：%s', async (size, expected) => {
  const { body } = await prepare(made('big.png', `color=red:size=${size}`, '-frames:v', '1'));
  expect(completeImageSize(body)).toEqual(expected);
});

it('转不了的点名第几张、带上 ffmpeg 说的原因，临时目录照样清掉', async () => {
  const good = made('good.png', HALVES, '-frames:v', '1');
  const broken = Buffer.concat([good.subarray(0, 33), Buffer.alloc(40)]);
  const images = [good, broken].map(body => ({ body, contentType: 'image/png', width: 40, height: 20 }));
  await expect(prepareImages(images, proc, store, new AbortController().signal)).rejects.toThrow(
    /^第 2 张转不了（.*(?:Invalid|Error|error)/s,
  );
  expect(readdirSync(base).sort()).toEqual(['good.png']);
});
