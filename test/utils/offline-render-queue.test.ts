import { expect, it, vi } from 'vitest';
import { OfflineRenderer } from '../../packages/util-node-chromium/src/engine.js';
import { launchChromium } from '../../packages/util-node-chromium/src/launch.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

vi.mock('../../packages/util-node-chromium/src/launch.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../packages/util-node-chromium/src/launch.js')>()),
  launchChromium: vi.fn(),
}));
const entry = 'https://render.invalid/sample/';
const req = {
  entry,
  resources: new Map([[entry, { body: new Uint8Array(), contentType: 'text/html' }]]),
  viewport: { width: 1, height: 1 },
  clip: { kind: 'viewport' as const },
};
function setup(idleShutdownSec = 0) {
  const closed = deferred(),
    closing = deferred();
  let active = 0,
    peak = 0,
    created = 0;
  const order: number[] = [];
  const page = {
    on() {},
    async setJavaScriptEnabled() {},
    async setRequestInterception() {},
    async setViewport({ width }: { width: number }) {
      order.push(width);
    },
    async goto() {},
    async evaluate() {
      return true;
    },
    async screenshot() {
      return new Uint8Array(1);
    },
  };
  const browser = {
    connected: true,
    on() {},
    async close() {},
    async createBrowserContext() {
      peak = Math.max(peak, ++active);
      const id = ++created;
      return {
        async newPage() {
          return page;
        },
        close() {
          active--;
          if (id !== 1) return Promise.resolve();
          closing.resolve();
          return closed.promise;
        },
      };
    },
  };
  vi.mocked(launchChromium).mockResolvedValue(browser as never);
  const renderer = new OfflineRenderer({ sandbox: true, logger: silentLogger(), maxConcurrency: 1, idleShutdownSec });
  return { renderer, order, peak: () => peak, closing: closing.promise, closed };
}
it('名额交给排队者时新来的渲染也要遵守并发上限', async () => {
  const { renderer, peak, closing, closed, order } = setup();
  const first = renderer.renderPng(req);
  await closing;
  const ac = new AbortController();
  const render = (width: number, signal?: AbortSignal) =>
    renderer.renderPng({ ...req, viewport: { width, height: 1 }, signal });
  const second = render(2, ac.signal).then(() => ac.abort());
  const third = render(3);
  closed.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const fourth = render(4);
  await Promise.all([first, second, third, fourth]);
  expect(order).toEqual([1, 2, 3, 4]);
  await renderer.dispose();
  expect(peak()).toBe(1);
});
it('排队时取消的立即以取消的原因失败，不占名额：排在后面的照常渲染', async () => {
  const { renderer, order, closing, closed } = setup();
  const first = renderer.renderPng(req);
  await closing;
  const reason = new Error('已取消');
  const ac = new AbortController();
  const render = (width: number, signal?: AbortSignal) =>
    renderer.renderPng({ ...req, viewport: { width, height: 1 }, signal });
  const queued = [render(2, ac.signal), render(3, AbortSignal.abort(reason))];
  const next = render(4);
  ac.abort(reason);
  for (const rendering of queued) await expect(rendering).rejects.toBe(reason);
  closed.resolve();
  await first;
  expect((await next).png).toHaveLength(1);
  expect(order).toEqual([1, 4]);
  await renderer.dispose();
});
it('停用后才收尾的渲染不应重新设置空闲定时器', async () => {
  vi.useFakeTimers();
  try {
    const { renderer, closing, closed } = setup(300);
    const first = renderer.renderPng(req);
    await closing;
    const queued = renderer.renderPng(req);
    const stopped = expect(queued).rejects.toThrow(/停用/);
    await renderer.dispose();
    const before = vi.getTimerCount();
    closed.resolve();
    await first;
    await stopped;
    await expect(renderer.renderPng(req)).rejects.toThrow(/停用/);
    expect(vi.getTimerCount() - before).toBe(0);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it.each([0, 300])('空闲时限为 %s 秒时，多次渲染只保留需要的计时器', async seconds => {
  vi.useFakeTimers();
  try {
    const { renderer, closed } = setup(seconds);
    closed.resolve();
    await renderer.renderPng(req);
    await renderer.renderPng(req);
    expect(vi.getTimerCount()).toBe(seconds === 0 ? 0 : 1);
    await renderer.dispose();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});
