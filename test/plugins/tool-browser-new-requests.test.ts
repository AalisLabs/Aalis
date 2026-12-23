import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newRequests } from '../../packages/plugin-tool-browser/src/new-requests.js';
import { settledFlag } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 点击、输入之后等网络空闲：只数开始记之后新发出的请求。页面是替身，事件由用例发；真的 puppeteer 报出哪些事件、浏览器替网页
// 提前取的请求报成什么类型，由 tool-browser-cdp.test.ts 守。
// ════════════════════════════════════════════════════════════

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  // 开始等的时刻不是零
  vi.advanceTimersByTime(60_000);
});
afterEach(() => void vi.useRealTimers());

const request = (type = 'fetch') => ({ resourceType: () => type });

/** 开始记、再开始等；done 看等完了没有，after 让时间过去这么久 */
function waiting(before: (page: EventEmitter) => void = () => {}) {
  const page = Object.assign(new EventEmitter(), { closed: false, isClosed: () => page.closed });
  const requests = newRequests(page as never);
  before(page);
  const done = settledFlag(requests.quiet());
  const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { page, requests, done, after };
}

it('没有新的请求：连着半秒没有就算空闲', async () => {
  const { done, after } = waiting();
  await after(499);
  expect(done()).toBe(false);
  await after(1);
  expect(done()).toBe(true);
});

it('等之前发出的、等的途中发出的都等到有回音，之后还要连着半秒没有新的', async () => {
  const [first, second] = [request(), request()];
  const { page, done, after } = waiting(page => page.emit('request', first));
  await after(700);
  page.emit('request', second);
  page.emit('response', { request: () => first });
  await after(700);
  expect(done()).toBe(false);
  page.emit('requestfailed', second);
  await after(450);
  expect(done()).toBe(false);
  await after(50);
  expect(done()).toBe(true);
});

it.each(['requestfinished', 'requestfailed'])('没有应答、直接报 %s 的也算有了回音', async event => {
  const only = request();
  const { page, done, after } = waiting(page => page.emit('request', only));
  page.emit(event, only);
  await after(500);
  expect(done()).toBe(true);
});

it('开始记之前发出的请求有了回音，不从头再等', async () => {
  const { page, done, after } = waiting();
  await after(400);
  page.emit('requestfinished', request());
  await after(100);
  expect(done()).toBe(true);
});

it('浏览器替网页提前取的不等', async () => {
  const { done, after } = waiting(page => page.emit('request', request('prefetch')));
  await after(500);
  expect(done()).toBe(true);
});

it('一直没有回音的，满 5 秒就不再等', async () => {
  const { done, after } = waiting(page => page.emit('request', request()));
  await after(4950);
  expect(done()).toBe(false);
  await after(50);
  expect(done()).toBe(true);
});

it('页面关掉了就不再等', async () => {
  const { page, done, after } = waiting(page => page.emit('request', request()));
  page.closed = true;
  await after(50);
  expect(done()).toBe(true);
});

it('用完不在页面上留下监听', () => {
  const { page, requests } = waiting();
  requests[Symbol.dispose]();
  expect(page.eventNames()).toEqual([]);
});
