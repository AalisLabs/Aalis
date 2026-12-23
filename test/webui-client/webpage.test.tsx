// @vitest-environment jsdom

import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeclarativePageView } from '../../packages/api-webui/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { type FakeRest, type Harness, renderApp, restCalls, setupDesktop, setupDialogs } from './harness.js';
import { data, dataPath, layoutStore, pagePath } from './pages.js';

// ════════════════════════════════════════════════════════════
// 网页组件：不随详情自动画，点开才向宿主要地址、画进隔离的框架（沙箱值与插件前端同一份）；关掉、换一行、离开页面与关标签页时
// 告诉宿主这个地址作废
// ════════════════════════════════════════════════════════════

const PAGE: DeclarativePageView = {
  instance: 'zz-shelf',
  key: 'shelf',
  title: '书架',
  placement: 'plugin',
  content: [
    {
      type: 'table',
      id: 'list',
      rowKey: 'name',
      columns: [{ key: 'name', label: '名称' }],
      detail: [{ type: 'webpage', id: 'look', label: '样子' }],
    },
  ],
};
const OPEN = '/api/pages/zz-shelf/shelf/webpages/look';
const released = () =>
  restCalls()
    .filter(call => call.method === 'DELETE')
    .map(call => call.path);
const opened = () => restCalls().filter(call => call.path === OPEN);

declare const jsdom: { reconfigure(options: { url: string }): void };

let app: Harness | undefined;
setupDialogs();
beforeEach(setupDesktop);
afterEach(() => {
  app?.close();
  app = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** 打开第一行的详情；每次点开给一个新的 token */
async function detail(extra: FakeRest = {}) {
  let count = 0;
  app = await renderApp(
    pagePath(PAGE),
    {},
    {
      '/api/pages': { pages: [PAGE] },
      '/api/layout': layoutStore().route,
      [dataPath(PAGE, 'list')]: data([{ name: '甲' }, { name: '乙' }]),
      [OPEN]: () => {
        const token = `t${++count}`;
        return { token, src: `/webpages/${token}/index.html` };
      },
      '/api/webpages/t1': { ok: true },
      '/api/webpages/t2': { ok: true },
      ...extra,
    },
  );
  await select('甲');
}
const select = async (name: string) => {
  fireEvent.click(await screen.findByRole('link', { name }));
  await screen.findByRole('heading', { name });
};
const openIt = async () => {
  fireEvent.click(await screen.findByRole('button', { name: '打开网页' }));
  return (await screen.findByTitle('样子')) as HTMLIFrameElement;
};

describe('网页组件', () => {
  it('不自动画；点开才要地址，框架的沙箱只许脚本、不带来源地址', async () => {
    await detail();
    expect(await screen.findByRole('button', { name: '打开网页' })).toBeTruthy();
    expect(opened()).toEqual([]);
    expect(document.querySelector('iframe')).toBeNull();
    const frame = await openIt();
    expect(opened().map(call => call.body)).toEqual([{ rowKey: '甲' }]);
    expect(frame.getAttribute('src')).toBe('/webpages/t1/index.html');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(released()).toEqual([]);
  });

  it('关掉后框架拿走、地址作废，可以再点开', async () => {
    await detail();
    await openIt();
    fireEvent.click(screen.getByRole('button', { name: '关闭网页' }));
    expect(document.querySelector('iframe')).toBeNull();
    expect(released()).toEqual(['/api/webpages/t1']);
    expect((await openIt()).getAttribute('src')).toBe('/webpages/t2/index.html');
  });

  it('换一行、关标签页都作废这个地址', async () => {
    await detail();
    await openIt();
    fireEvent(window, new Event('pagehide'));
    expect(released()).toEqual(['/api/webpages/t1']);
    const last = vi.mocked(fetch).mock.calls.at(-1)?.[1];
    expect(last?.keepalive, '页面关掉之后请求照样发完').toBe(true);
    await select('乙');
    expect(document.querySelector('iframe')).toBeNull();
    expect(released()).toEqual(['/api/webpages/t1', '/api/webpages/t1']);
  });

  it('点开过网页之后关详情，换掉当前这条历史、不后退：框架里的跳转也占历史，后退退的可能是框架那一步', async () => {
    await detail();
    await openIt();
    fireEvent.click(screen.getByRole('button', { name: '关闭详情' }));
    expect(screen.queryByRole('heading', { name: '甲' })).toBeNull();
    app?.forward();
    expect(screen.queryByRole('heading', { name: '甲' }), '当前这条之后没有别的').toBeNull();
  });

  it('地址还没要到就换了行：要到时当即作废，不画', async () => {
    const reply = deferred<object>();
    await detail({ [OPEN]: () => reply.promise });
    fireEvent.click(await screen.findByRole('button', { name: '打开网页' }));
    await select('乙');
    await act(async () => reply.resolve({ token: 't1', src: '/webpages/t1/index.html' }));
    expect(document.querySelector('iframe')).toBeNull();
    expect(released()).toEqual(['/api/webpages/t1']);
  });

  it('没要到地址时原地写明原因，可以重试', async () => {
    let fail = true;
    await detail({
      [OPEN]: () =>
        fail
          ? Response.json({ error: '<页面不在了>' }, { status: 404 })
          : { token: 't1', src: '/webpages/t1/index.html' },
    });
    fireEvent.click(await screen.findByRole('button', { name: '打开网页' }));
    const alert = within(await screen.findByRole('alert'));
    expect(alert.getByText('<页面不在了>')).toBeTruthy();
    fail = false;
    fireEvent.click(alert.getByRole('button', { name: '重试' }));
    expect(await screen.findByTitle('样子')).toBeTruthy();
  });

  it('经 IPv6 字面地址打开界面时不给点开，写明怎么访问', async () => {
    jsdom.reconfigure({ url: 'http://[::1]:3000/' });
    try {
      await detail();
      expect(await screen.findByText('用主机名或 IPv4 地址访问才能打开网页')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '打开网页' })).toBeNull();
    } finally {
      jsdom.reconfigure({ url: 'http://localhost:3000/' });
    }
  });
});
