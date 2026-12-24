import { afterEach, describe, expect, it, vi } from 'vitest';
import { OfflineRenderer, type RenderClip } from '../../packages/util-chromium/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 离线渲染的截图范围：高过限高的裁到限高，结果里带上原来的高，内容伸出右边的带上内容的宽；元素比视口宽的，限高按同样的面积
// 折低，截出的像素不超过视口宽 × 限高。动画的探测结果随帧一起交回，页面要过的网址也是。浏览器是替身（换掉启动）：量元素与量整页交回用例给的尺寸，
// 截图记下收到的范围，页面要什么网址由用例给。
// ════════════════════════════════════════════════════════════

const fake = vi.hoisted(() => ({
  /** 量到的：元素的框，或整页的高 */
  measured: undefined as unknown,
  /** 量到的内容的宽，按先后；用完了是视口宽 */
  contentWidths: [] as number[],
  /** 探测到的，几时停在最后的样子 */
  settledMs: [] as number[],
  /** 定格交来的脚本，按先后 */
  seeks: [] as string[],
  /** 截图收到的范围 */
  clips: [] as Array<Record<string, number>>,
  /** 页面要的网址：加载时的，与每次定格时的 */
  loads: [] as string[],
  seekLoads: [] as string[],
  /** 加载时页面的控制台消息 */
  says: [] as string[],
}));
vi.mock('../../packages/util-chromium/src/launch.js', async original => ({
  ...(await original<object>()),
  launchChromium: async () => {
    const on: Record<string, (event: unknown) => void> = {};
    const ask = (url: string) =>
      on.request({ url: () => url, continue: async () => {}, respond: async () => {}, abort: async () => {} });
    const page = {
      setJavaScriptEnabled: async () => {},
      setRequestInterception: async () => {},
      on: (event: string, handler: (event: unknown) => void) => {
        on[event] = handler;
      },
      setViewport: async () => {},
      goto: async () => {
        fake.loads.forEach(ask);
        for (const text of fake.says) on.console({ text: () => text });
      },
      // 等字体与定格交来的是字符串；量尺寸交来的是函数
      evaluate: async (work: unknown) => {
        if (typeof work !== 'string') return fake.measured;
        fake.seeks.push(work);
        fake.seekLoads.forEach(ask);
        if (work.includes('scrollWidth')) return fake.contentWidths.shift() ?? 800;
        return { count: 3, durationMs: 500, settledMs: fake.settledMs, inexactCount: 2 };
      },
      screenshot: async ({ clip }: { clip: Record<string, number> }) => {
        fake.clips.push(clip);
        return new Uint8Array([1]);
      },
    };
    return {
      connected: true,
      on: () => {},
      close: async () => {},
      createBrowserContext: async () => ({ newPage: async () => page, close: async () => {} }),
    };
  },
}));

const ENTRY = 'https://render.invalid/1/';
const renderers: OfflineRenderer[] = [];
afterEach(async () => {
  for (const renderer of renderers.splice(0)) await renderer.dispose();
  fake.clips.length = 0;
  fake.contentWidths = [];
  fake.settledMs = [];
  fake.seeks.length = 0;
  fake.loads = [];
  fake.seekLoads = [];
  fake.says = [];
});

function request(clip: RenderClip, measured: unknown) {
  fake.measured = measured;
  const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger: silentLogger() });
  renderers.push(renderer);
  const resources = new Map([[ENTRY, { body: new Uint8Array(), contentType: 'text/html' }]]);
  return { renderer, req: { entry: ENTRY, resources, viewport: { width: 800, height: 600 }, clip } };
}

/** 按元素截，限高 1250（视口宽 800，合一百万像素） */
const ELEMENT: RenderClip = { kind: 'element', selector: '#c', maxHeight: 1250 };

describe('离线渲染的截图范围', () => {
  it.each([
    ['正好到限高的不裁', ELEMENT, { width: 800, height: 1250 }, { width: 800, height: 1250 }, undefined],
    ['不是整数的向上取整', ELEMENT, { width: 99.2, height: 1250.4 }, { width: 100, height: 1250 }, 1251],
    ['没有高度的留一行', ELEMENT, { width: 0, height: 0 }, { width: 1, height: 1 }, undefined],
    ['比视口窄的照限高裁', ELEMENT, { width: 100, height: 3000 }, { width: 100, height: 1250 }, 3000],
    ['比视口宽的按同样的面积折低', ELEMENT, { width: 20_000, height: 600 }, { width: 20_000, height: 50 }, 600],
    ['宽过整份面积的，宽也收', ELEMENT, { width: 5e6, height: 40 }, { width: 1e6, height: 1 }, 40],
    ['整页高过限高的裁', { kind: 'page', maxHeight: 400 }, 401, { width: 800, height: 400 }, 401],
    ['整页没到限高的不裁', { kind: 'page', maxHeight: 400 }, 250, { width: 800, height: 250 }, undefined],
  ] as const)('%s，裁了的带上原来的高', async (_label, clip, measured, size, clippedFrom) => {
    const { renderer, req } = request(clip, typeof measured === 'number' ? measured : { x: 0, y: 0, ...measured });
    expect((await renderer.renderPng(req)).clippedFrom).toBe(clippedFrom);
    expect((await renderer.renderFrames(req, { fps: 1, maxFrames: 2, maxDurationMs: 1000 })).clippedFrom).toBe(
      clippedFrom,
    );
    expect(fake.clips).toEqual(Array.from({ length: 3 }, () => ({ x: 0, y: 0, ...size })));
  });

  it.each<[string, RenderClip, object | undefined, number, number | undefined]>([
    ['伸出右边的', ELEMENT, { width: 800, height: 9 }, 1080, 1080],
    ['正好铺满的', ELEMENT, { width: 800, height: 9 }, 800, undefined],
    ['元素自己撑宽了、都截进去的', ELEMENT, { width: 1080, height: 9 }, 1080, undefined],
    ['元素比视口窄，内容没出视口的', ELEMENT, { width: 100, height: 9 }, 800, undefined],
    ['按视口截、伸出右边的', { kind: 'viewport' }, undefined, 801, 801],
  ])('内容的宽只在伸出截图范围右边时带上：%s', async (_label, clip, measured, content, clippedFromWidth) => {
    const { renderer, req } = request(clip, { x: 0, y: 0, ...measured });
    fake.contentWidths = [content];
    expect((await renderer.renderPng(req)).clippedFromWidth).toBe(clippedFromWidth);
  });

  it('动画里每一帧都伸出右边的才算，写最窄的那一帧：滑进来又滑出去的不算', async () => {
    const { renderer, req } = request({ kind: 'viewport' }, undefined);
    const anim = { fps: 1, maxFrames: 3, maxDurationMs: 3000, durationMs: 3000 };
    fake.contentWidths = [1700, 1080, 1200];
    expect((await renderer.renderFrames(req, anim)).clippedFromWidth).toBe(1080);
    fake.contentWidths = [1700, 800, 1200];
    expect((await renderer.renderFrames(req, anim)).clippedFromWidth).toBeUndefined();
  });

  it('动画的个数、时长与没算上的个数照探测到的交回，被上限截短的带上原来的时长', async () => {
    const { renderer, req } = request({ kind: 'viewport' }, undefined);
    const { frames: _, ...drawn } = await renderer.renderFrames(req, { fps: 4, maxFrames: 9, maxDurationMs: 1000 });
    expect(drawn).toEqual({ animationCount: 3, durationMs: 500, inexactCount: 2, requested: [] });
    const cut = await renderer.renderFrames(req, { fps: 4, maxFrames: 9, maxDurationMs: 400 });
    expect(cut).toMatchObject({ durationMs: 400, truncatedFrom: 500 });
  });

  it.each([
    ['照每秒几帧定格', [], ['0.000000', '0.250000']],
    ['帧数上限去掉结束那一刻的一帧时，末一帧定格在那一刻', [500], ['0.000000', '0.500000']],
  ])('%s', async (_label, settledMs, at) => {
    const { renderer, req } = request({ kind: 'viewport' }, undefined);
    fake.settledMs = settledMs;
    await renderer.renderFrames(req, { fps: 4, maxFrames: 2, maxDurationMs: 1000 });
    expect(fake.seeks.slice(-2).map(script => /\(([\d.]+)\)$/.exec(script)?.[1])).toEqual(at);
  });

  it('页面要过的网址随结果交回：列出的与没列出的都在，每个一次，动画定格时才要的也在；data: 与 blob: 不算', async () => {
    const { renderer, req } = request({ kind: 'viewport' }, undefined);
    fake.loads = [
      ENTRY,
      `${ENTRY}a.png`,
      `${ENTRY}a.png`,
      'data:image/png;base64,AA==',
      'blob:https://render.invalid/x',
    ];
    expect((await renderer.renderPng(req)).requested).toEqual([ENTRY, `${ENTRY}a.png`]);
    fake.loads = [ENTRY];
    fake.seekLoads = ['https://example.invalid/b.png'];
    const { requested } = await renderer.renderFrames(req, { fps: 4, maxFrames: 2, maxDurationMs: 1000 });
    expect(requested).toEqual([ENTRY, 'https://example.invalid/b.png']);
  });

  it('浏览器不交给拦截、自己挡掉的本机文件也算要过的，别的控制台消息不算', async () => {
    const { renderer, req } = request({ kind: 'viewport' }, undefined);
    fake.loads = [ENTRY];
    fake.says = [
      'Not allowed to load local resource: file:///zz/a.png',
      'Failed to load resource: net::ERR_FILE_NOT_FOUND',
    ];
    expect((await renderer.renderPng(req)).requested).toEqual([ENTRY, 'file:///zz/a.png']);
  });
});
