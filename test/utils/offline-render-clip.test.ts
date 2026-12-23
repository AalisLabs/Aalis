import { afterEach, describe, expect, it, vi } from 'vitest';
import { OfflineRenderer, type RenderClip } from '../../packages/util-chromium/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 离线渲染的截图范围：高过限高的裁到限高，结果里带上原来的高；元素比视口宽的，限高按同样的面积折低，截出的像素不超过
// 视口宽 × 限高。动画的探测结果随帧一起交回。浏览器是替身（换掉启动）：量元素与量整页交回用例给的尺寸，截图记下收到的范围。
// ════════════════════════════════════════════════════════════

const fake = vi.hoisted(() => ({
  /** 量到的：元素的框，或整页的高 */
  measured: undefined as unknown,
  /** 探测到的，几时停在最后的样子 */
  settledMs: [] as number[],
  /** 定格交来的脚本，按先后 */
  seeks: [] as string[],
  /** 截图收到的范围 */
  clips: [] as Array<Record<string, number>>,
}));
vi.mock('../../packages/util-chromium/src/launch.js', async original => ({
  ...(await original<object>()),
  launchChromium: async () => {
    const page = {
      setJavaScriptEnabled: async () => {},
      setRequestInterception: async () => {},
      on: () => {},
      setViewport: async () => {},
      goto: async () => {},
      // 等字体与定格交来的是字符串；量尺寸交来的是函数
      evaluate: async (work: unknown) => {
        if (typeof work !== 'string') return fake.measured;
        fake.seeks.push(work);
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
  fake.settledMs = [];
  fake.seeks.length = 0;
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

  it('动画的个数、时长与没算上的个数照探测到的交回，被上限截短的带上原来的时长', async () => {
    const { renderer, req } = request({ kind: 'viewport' }, undefined);
    const { frames: _, ...drawn } = await renderer.renderFrames(req, { fps: 4, maxFrames: 9, maxDurationMs: 1000 });
    expect(drawn).toEqual({ animationCount: 3, durationMs: 500, inexactCount: 2 });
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
});
