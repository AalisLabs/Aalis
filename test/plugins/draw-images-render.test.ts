import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import type { LifecycleCap } from '../../packages/core/src/index.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import { checkImages, type DrawCaps, renderRequest, resolveCanvas } from '../../packages/plugin-draw/src/plan.js';
import { detectMediaFormat, displayedImageSize } from '../../packages/util-file-signature/src/index.js';
import { OfflineRenderer } from '../../packages/util-node-chromium/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { ascii, segment } from '../fixtures/file-heads.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 画图引用会话里的图，真的渲出来（真 Chromium）：四种格式在 HTML 的 img、CSS 的 url()、SVG 的 image 里都画得出；带旋转标记的转过来，
// 占的地方与 displayedImageSize 报的宽高一致；伸出画布右边的量得出，自己用 overflow 裁图、从右边滑进来的不算；页面要过的网址里有本机文件，没有浏览器自己要的与同文档里的引用；工具说明里教的叠字
// 写法可用。
// 取像素用 ffmpeg 把截图解成 RGB。
// ════════════════════════════════════════════════════════════

const caps: DrawCaps = { defaultWidth: 800, maxWidth: 1600, maxPixels: 4_000_000, maxSourceBytes: 262144, scale: 2 };
const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger: silentLogger() });
afterAll(() => renderer.dispose());

const base64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
/** 32×16，左上红、右上绿、左下蓝、右下黄 */
const PNG = base64(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAIAAAD4YuoOAAAALElEQVR42mO4IydHEpLbQhpiGLVg1IIhYIGczR2S0LNLciShUQtGLRgCFgAAeaiKH0Q61dsAAAAASUVORK5CYII=',
);
const JPEG = base64(
  '/9j/2wBDAAgGBgcGBwgICAgICAkJCQoKCgkJCQkKCgoKCgoMDAwKCgoKCgoKDAwMDA0ODQ0NDA0ODg8PDxISEREVFRUZGR//xABOAAEBAQAAAAAAAAAAAAAAAAAFBwYBAQEBAAAAAAAAAAAAAAAAAAcGCBABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAIAMBEgACEgADEgD/2gAMAwEAAhEDEQA/AMsNT51L4EJDQUdT2BGxU1nhKJwsJkpqrSgnLD//2Q==',
);
const GIF = base64(
  'R0lGODlhIAAQAHAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQEBAAfACwAAAAAIAAQAIEePNwetB7cHh7m0h4IYQAFCBxIsKCAAAgTKlwYwKDDgQwjJnz4UKJEig4tRsRoUCNDjgU9LgRJUKRCkhBNIgTAsqXLlwAGyJxJs+YAmDhb2tw5M2dOnjx94gS6UyhMojaNvkRaU6lLpjSd6oQqMyAAOw==',
);
const WEBP = base64(
  'UklGRkQAAABXRUJQVlA4TDcAAAAvH8ADAB8gECBO9ApSpEpIQMgW+b/DGIFAEsn+FLPNf3CTQwaCbJtJTnKSB7hARP8DoOq3bao/AA==',
);
/** 同一张 PNG，eXIf 块写着转 90 度 */
const TURNED_PNG = base64(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAIAAAD4YuoOAAAAGmVYSWZNTQAqAAAACAABARIAAwAAAAEABgAAAAAAANZnS2kAAAAsSURBVHjaY7gjJ0cSkttCGmIYtWDUgiFggZzNHZLQs0tyJKFRC0YtGAIWAAB5qIofRDrV2wAAAABJRU5ErkJggg==',
);
/** 同一张 JPEG，EXIF 写着转 90 度 */
const TURNED_JPEG = Uint8Array.from([
  ...JPEG.subarray(0, 2),
  ...segment(0xe1, [
    ...ascii('Exif'),
    ...[0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0],
  ]),
  ...JPEG.subarray(2),
]);
/** 同一张 GIF，逻辑屏幕写成 1×1 */
const SMALL_SCREEN_GIF = GIF.slice();
SMALL_SCREEN_GIF.set([1, 0, 1, 0], 6);

/** 按绘图的渲染请求画，交回截图与没用上的图的提示；用了没给的抛错 */
async function draw(source: string, width: number, images: readonly Uint8Array[], scale = 1) {
  const given = images.map(body => ({ body, contentType: detectMediaFormat(body)?.mime ?? '' }));
  const request = renderRequest(resolveCanvas(source, width, caps), scale, caps.maxPixels, undefined, given);
  const { png, requested } = await renderer.renderPng(request);
  return { png, warnings: checkImages(request, requested) };
}

/** 截图宽 width 时某一点的颜色 */
function pixels(png: Uint8Array, width: number) {
  const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
    input: png,
    maxBuffer: 64 * 1024 * 1024,
  });
  return (x: number, y: number) => {
    const at = (y * width + x) * 3;
    const near = Object.entries(COLORS).find(([, c]) => c.every((v, i) => Math.abs(v - rgb[at + i]) < 24));
    return near?.[0] ?? [...rgb.subarray(at, at + 3)].join(',');
  };
}
const COLORS = {
  红: [220, 30, 30],
  绿: [30, 180, 30],
  蓝: [30, 60, 220],
  黄: [230, 210, 30],
  白: [255, 255, 255],
};
const UPRIGHT = ['红', '绿', '蓝', '黄'];
/** 顺时针转 90 度之后 */
const TURNED = ['蓝', '红', '黄', '绿'];

describe('引用的图画得出来（真浏览器）', () => {
  it.each([
    ['PNG', PNG, UPRIGHT],
    ['JPEG', JPEG, UPRIGHT],
    ['GIF', GIF, UPRIGHT],
    ['WebP', WEBP, UPRIGHT],
    ['带旋转标记的 JPEG', TURNED_JPEG, TURNED],
    ['带旋转标记的 PNG', TURNED_PNG, TURNED],
    ['第一帧超出逻辑屏幕的 GIF', SMALL_SCREEN_GIF, UPRIGHT],
  ])('%s：img、url()、image 都画得出，占的地方就是报的宽高', async (_label, image, corners) => {
    const { png, warnings } = await draw(
      '<img src="img1" style="display:block">' +
        '<div style="width:40px;height:40px;background:url(img1) 0 0/100% 100%"></div>' +
        '<svg width="40" height="40" style="display:block"><image href="img1" width="40" height="40" preserveAspectRatio="none"/></svg>',
      100,
      [image],
    );
    expect(warnings).toEqual([]);
    const size = displayedImageSize(image) ?? { width: 0, height: 0 };
    expect(Buffer.from(png).readUInt32BE(20)).toBe(size.height + 80);
    const at = pixels(png, 100);
    /** 左上角在 (0, top)、宽高给出的一块四个象限中心的颜色 */
    const quadrants = (top: number, w: number, h: number) =>
      [0.25, 0.75].flatMap(y => [0.25, 0.75].map(x => at(Math.floor(w * x), top + Math.floor(h * y))));
    expect(quadrants(0, size.width, size.height)).toEqual(corners);
    expect(quadrants(size.height, 40, 40)).toEqual(corners);
    expect(quadrants(size.height + 40, 40, 40)).toEqual(corners);
    expect(at(size.width + 1, 1)).toBe('白');
  });

  it('本机文件浏览器在拦截之前就挡掉，照样算用了没给的：img、url()、image 三种写法', async () => {
    const source =
      '<img src="file:///zz/a.png"><div style="width:40px;height:40px;background:url(file:///zz/b.png)"></div>' +
      '<svg width="40" height="40"><image href="file:///zz/c.png" width="40" height="40"/></svg>';
    const drawn = draw(source, 100, []);
    for (const name of ['a', 'b', 'c']) await expect(drawn).rejects.toThrow(`file:///zz/${name}.png`);
  });

  it('同文档里的引用与浏览器自己要的不算用了没给的，懒加载的图照样画', async () => {
    const source =
      '<a href="#r">x</a><svg width="40" height="40"><defs><linearGradient id="g"/><clipPath id="c"><rect width="9" height="9"/></clipPath>' +
      '<filter id="f"><feImage href="#r"/><feGaussianBlur stdDeviation="1"/></filter><mask id="m"/><path id="p" d="M0 0H9"/><marker id="k"/></defs>' +
      '<rect id="r" width="9" height="9" fill="url(#g)" clip-path="url(#c)" filter="url(#f)" mask="url(#m)"/><use href="#r"/>' +
      '<path d="M0 0H9" marker-end="url(#k)"/><text><textPath href="#p">x</textPath></text><circle r="1"><animateMotion dur="1s"><mpath href="#p"/></animateMotion></circle></svg>' +
      '<div style="height:2000px"></div><img loading="lazy" src="img1" style="display:block">';
    const { png, warnings } = await draw(source, 100, [PNG]);
    expect(warnings).toEqual([]);
    expect(pixels(png, 100)(4, Buffer.from(png).readUInt32BE(20) - 12)).toBe('红');
  });
});

describe('右边没画进去的（真浏览器）', () => {
  const SLIDE_IN =
    '<style>@keyframes in{from{transform:translateX(90px)}}b{display:block;width:9px;height:9px;animation:in 1s both}</style>';
  it.each<[string, string, number | undefined]>([
    ['图照原样大小放，伸出右边', '<img src="img1">', 32],
    ['图铺满画布', '<img src="img1" style="width:100%">', undefined],
    [
      '自己裁图，框里只露一块',
      '<div style="width:16px;height:8px;overflow:hidden"><img src="img1" style="margin-left:-8px"></div>',
      undefined,
    ],
    ['从右边滑进来', `${SLIDE_IN}<b></b>`, undefined],
    ['从右边滑进来，底下的图伸出右边', `${SLIDE_IN}<b></b><img src="img1">`, 32],
  ])('%s', async (_label, source, width) => {
    const image = { body: PNG, contentType: 'image/png' };
    const request = renderRequest(resolveCanvas(source, 20, caps), 1, caps.maxPixels, undefined, [image]);
    const { clippedFromWidth } = await renderer.renderFrames(request, { fps: 2, maxFrames: 3, maxDurationMs: 1000 });
    expect(clippedFromWidth).toBe(width);
    if (!source.startsWith('<style>')) expect((await renderer.renderPng(request)).clippedFromWidth).toBe(width);
  });
});

it('工具说明里教的叠字写法：图铺满画布，字叠在图上', async () => {
  const registered: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  await drawPlugin.apply({
    tools: fixedRef(
      stubBoundTools({
        onRegister: t => {
          registered[t.definition.function.name] = t;
        },
      }),
    ),
    storage: ref(),
    processService: ref(),
    attachments: ref(),
    sessionManager: ref(),
    memory: ref(),
    logger: fixedRef(silentLogger()),
    lifecycle: fixedRef({ signal: new AbortController().signal, onDispose: () => () => {} } as unknown as LifecycleCap),
    config: fixedRef({}),
  });
  const example = /<div style="position:relative">.*<\/div>/.exec(
    registered.draw_image.definition.function.description,
  )?.[0];
  const { png } = await draw(example ?? '', 320, [PNG]);
  expect(Buffer.from(png).readUInt32BE(20)).toBe(160);
  const at = pixels(png, 320);
  expect([at(8, 8), at(312, 8), at(8, 152), at(312, 152)]).toEqual(UPRIGHT);
  const middle = Array.from({ length: 320 * 160 }, (_, i) => at(i % 320, Math.floor(i / 320)));
  expect(middle.filter(color => color === '白').length).toBeGreaterThan(50);
});
