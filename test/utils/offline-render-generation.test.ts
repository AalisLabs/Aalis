import { afterEach, describe, expect, it, vi } from 'vitest';
import { OfflineRenderer, type RenderRequest } from '../../packages/util-chromium/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 离线渲染的换代：
// - 启动完成时已经 dispose：这一代关掉、不交给渲染，在等的渲染报「离线渲染已停用」；
// - 浏览器自己断开（进程崩溃、被杀）：当场换下这一代、照 closeChromium 关它，不等下一次渲染；下一次渲染启动新的一代；在途的
//   渲染当场报断开，不占着并发槽。
// 浏览器是替身（换掉启动），启动等用例放行。
// ════════════════════════════════════════════════════════════

const fake = vi.hoisted(() => ({
  /** 每次启动的替身浏览器：断开事件的监听、关了几次、开了几个上下文 */
  browsers: [] as Array<{ connected: boolean; disconnect(): void; closes: number; contexts: number }>,
  /** 不为空时启动等它放行 */
  launching: null as Promise<void> | null,
  /** 开页等不到新页报上来 */
  pageHangs: false,
  /** 加载入口时跑它 */
  onGoto: undefined as (() => void) | undefined,
}));
vi.mock('../../packages/util-chromium/src/launch.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  launchChromium: async () => {
    await fake.launching;
    const listeners: Array<() => void> = [];
    const page = {
      setJavaScriptEnabled: async () => {},
      setRequestInterception: async () => {},
      on: () => {},
      setViewport: async () => {},
      goto: async () => fake.onGoto?.(),
      evaluate: async () => true,
      screenshot: async () => new Uint8Array([1]),
    };
    const state = {
      connected: true,
      closes: 0,
      contexts: 0,
      disconnect() {
        state.connected = false;
        for (const listener of listeners) listener();
      },
    };
    fake.browsers.push(state);
    return {
      get connected() {
        return state.connected;
      },
      on: (event: string, listener: () => void) => {
        if (event === 'disconnected') listeners.push(listener);
      },
      createBrowserContext: async () => {
        state.contexts++;
        return { newPage: async () => (fake.pageHangs ? new Promise(() => {}) : page), close: async () => {} };
      },
      close: async () => {
        state.closes++;
      },
    };
  },
}));

const ENTRY = 'https://render.invalid/1/';
const request: RenderRequest = {
  entry: ENTRY,
  resources: new Map([[ENTRY, { body: new Uint8Array(), contentType: 'text/html' }]]),
  viewport: { width: 10, height: 10 },
  clip: { kind: 'viewport' },
};
const logger = { debug() {}, info() {}, warn() {} };

afterEach(() => {
  fake.browsers.length = 0;
  fake.launching = null;
  fake.pageHangs = false;
  fake.onGoto = undefined;
});

describe('离线渲染的换代', () => {
  it('启动完成时已经 dispose：这一代关掉、不交给渲染，渲染报「离线渲染已停用」', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
    const launching = deferred();
    fake.launching = launching.promise;
    const rendering = renderer.renderPng(request).then(
      () => 'rendered',
      (err: Error) => err.message,
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    const disposing = renderer.dispose();
    launching.resolve();

    await disposing;
    expect(await rendering).toBe('离线渲染已停用');
    expect(fake.browsers[0].contexts).toBe(0);
    expect(fake.browsers[0].closes).toBe(1);
  });

  it('浏览器自己断开：当场关这一代，不等下一次渲染；下一次渲染启动新的一代', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
    await renderer.renderPng(request);
    fake.browsers[0].disconnect();

    await vi.waitFor(() => expect(fake.browsers[0].closes).toBe(1));
    await renderer.renderPng(request);
    expect(fake.browsers).toHaveLength(2);
    await renderer.dispose();
  });

  it('正在开页时浏览器断开：这次渲染当场失败，腾出并发槽', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, maxConcurrency: 1, logger });
    fake.pageHangs = true;
    const rendering = renderer.renderPng(request);
    await vi.waitFor(() => expect(fake.browsers[0]?.contexts).toBe(1));
    fake.browsers[0].disconnect();
    await expect(within(rendering, 500)).rejects.toThrow('浏览器已断开，下次渲染时重新启动');
    fake.pageHangs = false;
    await renderer.renderPng(request);
    await renderer.dispose();
  });

  it('加载时浏览器断开：报断开，不报 puppeteer 的原话；没断开的照报原话', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
    fake.onGoto = () => {
      throw new Error('zz-加载失败');
    };
    await expect(renderer.renderPng(request)).rejects.toThrow('zz-加载失败');
    fake.onGoto = () => {
      fake.browsers[0].disconnect();
      throw new Error('Navigating frame was detached');
    };
    await expect(renderer.renderPng(request)).rejects.toThrow('浏览器已断开，下次渲染时重新启动');
    await renderer.dispose();
  });
});
