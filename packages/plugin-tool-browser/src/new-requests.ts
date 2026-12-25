import type { Page } from '@aalis/util-node-chromium';

/** 请求都有了回音、连着这么久没有新的（毫秒），算网络空闲 */
const QUIET_MS = 500;
/** 最多等这么久（毫秒） */
const LIMIT_MS = 5000;
const POLL_MS = 50;

/**
 * 从这时起记下这一页新发出的请求；quiet 等到它们都有了回音（应答、完成或失败）、网络空闲，页面关掉或到了时限就不再等。
 * 不用 puppeteer 的 waitForNetworkIdle：它从开页起一直数，上一页、拿掉的子框架留下的没应答的请求浏览器不再报结果，它一直当成
 * 在途，这一页之后每次都等满时限。浏览器替网页提前取的（prefetch）不算：同样等不到结果，网页也不靠它
 */
export function newRequests(page: Page): { quiet(): Promise<void> } & Disposable {
  const waiting = new Set<object>();
  /** 最近一次有回音的时刻 */
  let answeredAt = 0;
  const sent = (request: { resourceType(): string }) => {
    if (request.resourceType() !== 'prefetch') waiting.add(request);
  };
  const answered = (request: object) => {
    if (waiting.delete(request)) answeredAt = performance.now();
  };
  const responded = (response: { request(): object }) => answered(response.request());
  page.on('request', sent);
  page.on('response', responded);
  page.on('requestfinished', answered);
  page.on('requestfailed', answered);
  return {
    async quiet() {
      const from = performance.now();
      answeredAt = from;
      for (let now = from; now - from < LIMIT_MS && !page.isClosed(); now = performance.now()) {
        if (!waiting.size && now - answeredAt >= QUIET_MS) return;
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
      }
    },
    [Symbol.dispose]() {
      page.off('request', sent);
      page.off('response', responded);
      page.off('requestfinished', answered);
      page.off('requestfailed', answered);
    },
  };
}
