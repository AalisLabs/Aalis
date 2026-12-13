// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import { type Harness, installDialog, renderApp, restCalls } from './harness.js';

let app: Harness | undefined;
let restoreDialog: () => void;
beforeEach(() => {
  restoreDialog = installDialog();
  FakeWebSocket.install();
  stubPlatform('MacIntel');
  stubViewport(1440);
});
afterEach(() => {
  app?.close();
  app = undefined;
  restoreDialog();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const pkg = (name: string) => ({
  name,
  version: '1.0.0',
  description: '',
  installed: false,
  updatable: false,
  official: true,
  category: 'plugin',
  provides: [],
});
it('市场按服务端页翻页，并在刷新时重新请求当前页', async () => {
  const first = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
  const second = '/api/marketplace?q=&channel=stable&page=2&kind=plugin&status=all';
  const refreshed = `${second}&fresh=1`;
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('first')], total: 11, page: 1, pageSize: 10 },
      [second]: { packages: [pkg('second')], total: 11, page: 2, pageSize: 10 },
      [refreshed]: { packages: [pkg('second')], total: 11, page: 2, pageSize: 10 },
      '/api/system-components': { components: [] },
      '/api/marketplace/versions?name=first&version=1.0.0': {
        version: '1.0.0',
        publishedAt: '2026-05-01T00:00:00Z',
        dependencies: {},
        peerDependencies: {},
        optionalDependencies: {},
      },
      '/api/marketplace/versions?name=first': {
        versions: [
          { version: '1.1.0-beta.10', channel: 'beta', upgradable: true },
          { version: '1.0.0', channel: 'stable', upgradable: true },
        ],
      },
    },
  );
  expect(await screen.findByText('first')).toBeTruthy();
  expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
  expect((screen.getByRole('button', { name: '上一页' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '详情' }));
  expect(await screen.findByRole('dialog', { name: '「first」详情' })).toBeTruthy();
  await vi.waitFor(() => expect(document.querySelector('time[datetime="2026-05-01T00:00:00Z"]')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(await screen.findByText('second')).toBeTruthy();
  expect(screen.getByText('第 2 / 2 页')).toBeTruthy();
  expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(true);
  expect(restCalls().some(call => call.path === second)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await vi.waitFor(() => expect(restCalls().some(call => call.path === refreshed)).toBe(true));
});

it('翻页取数时保留导航并显示加载环，旧条目不可操作', async () => {
  const first = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
  const second = '/api/marketplace?q=&channel=stable&page=2&kind=plugin&status=all';
  let releaseSecond: ((value: unknown) => void) | undefined;
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('first')], total: 11, page: 1, pageSize: 10 },
      [second]: () =>
        new Promise(resolve => {
          releaseSecond = resolve;
        }),
      '/api/system-components': { components: [] },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  expect(await screen.findByRole('status', { name: '正在加载' })).toBeTruthy();
  expect(screen.getByRole('navigation', { name: '市场分页' })).toBeTruthy();
  expect(screen.getByText('first').closest('[inert]')).toBeTruthy();
  await vi.waitFor(() => expect(releaseSecond).toBeDefined());
  releaseSecond?.({ packages: [pkg('second')], total: 11, page: 2, pageSize: 10 });
  expect(await screen.findByText('second')).toBeTruthy();
  expect(screen.queryByRole('status', { name: '正在加载' })).toBeNull();
});

it('初次进入市场加载时显示加载环，取数失败后结束加载状态', async () => {
  const path = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
  let rejectLoad: ((error: Error) => void) | undefined;
  app = await renderApp(
    '/market',
    {},
    {
      [path]: () =>
        new Promise((_resolve, reject) => {
          rejectLoad = reject;
        }),
      '/api/system-components': { components: [] },
    },
  );
  expect(await screen.findByRole('status', { name: '正在加载' })).toBeTruthy();
  await vi.waitFor(() => expect(rejectLoad).toBeDefined());
  rejectLoad?.(new Error('market unavailable'));
  expect(await screen.findByText(/market unavailable/)).toBeTruthy();
  expect(screen.queryByRole('status', { name: '正在加载' })).toBeNull();
});

it('第二页加载失败后不能更新上一页的包', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all': {
        packages: [{ ...pkg('first'), installed: true, updatable: true }],
        total: 11,
      },
      '/api/marketplace?q=&channel=stable&page=2&kind=plugin&status=all': () =>
        Promise.reject(new Error('next page unavailable')),
      '/api/system-components': { components: [] },
    },
  );
  expect(await screen.findByRole('button', { name: '全选本页' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(await screen.findByText(/next page unavailable/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '全选本页' })).toBeNull();
});

it('版本详情取数时显示加载环', async () => {
  const path = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
  let releaseDetails: ((value: unknown) => void) | undefined;
  app = await renderApp(
    '/market',
    {},
    {
      [path]: { packages: [pkg('first')], total: 1, page: 1, pageSize: 10 },
      '/api/system-components': { components: [] },
      '/api/marketplace/versions?name=first': {
        versions: [{ version: '1.0.0', channel: 'stable', upgradable: true }],
      },
      '/api/marketplace/versions?name=first&version=1.0.0': () =>
        new Promise(resolve => {
          releaseDetails = resolve;
        }),
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '详情' }));
  expect(await within(screen.getByRole('dialog')).findByRole('status')).toBeTruthy();
  await vi.waitFor(() => expect(releaseDetails).toBeDefined());
  releaseDetails?.({ version: '1.0.0', dependencies: {}, peerDependencies: {}, optionalDependencies: {} });
  expect(await screen.findByText('此版本未声明 npm 包依赖')).toBeTruthy();
  expect(within(screen.getByRole('dialog')).queryByRole('status')).toBeNull();
});

it('详情随所选版本展示发布时间和依赖，且不可升级版本仍可查看', async () => {
  const path = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
  app = await renderApp(
    '/market',
    {},
    {
      [path]: { packages: [{ ...pkg('first'), version: '1.1.0' }], total: 1, page: 1, pageSize: 10 },
      '/api/system-components': { components: [] },
      '/api/marketplace/versions?name=first': {
        versions: [
          { version: '1.1.0', channel: 'stable', upgradable: true },
          { version: '1.0.0', channel: 'stable', upgradable: false },
        ],
      },
      '/api/marketplace/versions?name=first&version=1.1.0': {
        version: '1.1.0',
        publishedAt: '2026-12-01T00:00:00.000Z',
        dependencies: { react: '^19.0.0' },
        peerDependencies: { vite: '^6' },
        optionalDependencies: { sharp: '^0.34' },
        service: { required: ['storage'], optional: ['cache'], provides: ['search'] },
      },
      '/api/marketplace/versions?name=first&version=1.0.0': {
        version: '1.0.0',
        dependencies: {},
        peerDependencies: {},
        optionalDependencies: {},
      },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '详情' }));
  expect(await screen.findByText('react')).toBeTruthy();
  expect(screen.getByText('^19.0.0')).toBeTruthy();
  expect(screen.getByText('storage')).toBeTruthy();
  expect(screen.getByText('search')).toBeTruthy();
  expect(screen.getByText('cache')).toBeTruthy();
  expect(screen.getByText('sharp')).toBeTruthy();
  expect(screen.getByText('^0.34')).toBeTruthy();
  expect(screen.getByText(/2026/)).toBeTruthy();
  fireEvent.click(screen.getByRole('combobox', { name: '选择版本' }));
  expect(screen.getByRole('option', { name: '1.1.0，stable' })).toBeTruthy();
  fireEvent.click(screen.getByRole('option', { name: '1.0.0，stable，不可降级' }));
  expect(await screen.findByText('暂无发布时间')).toBeTruthy();
  expect(screen.getByText('此版本未声明 npm 包依赖')).toBeTruthy();
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: '安装' }).hasAttribute('disabled')).toBe(true);
});

it('已安装且无可升级版本时，首次打开详情显示已装版本', async () => {
  const path = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
  app = await renderApp(
    '/market',
    {},
    {
      [path]: { packages: [{ ...pkg('first'), version: '2.0.0', installed: true }], total: 1, page: 1, pageSize: 10 },
      '/api/system-components': { components: [] },
      '/api/marketplace/versions?name=first': {
        installed: '1.0.0',
        versions: [
          { version: '0.9.0', channel: 'stable', upgradable: false },
          { version: '1.0.0', channel: 'stable', upgradable: false },
        ],
      },
      '/api/marketplace/versions?name=first&version=1.0.0': {
        version: '1.0.0',
        dependencies: { lodash: '^4' },
        peerDependencies: {},
        optionalDependencies: {},
      },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '详情' }));
  expect(await screen.findByText('lodash')).toBeTruthy();
  expect(restCalls().some(call => call.path === '/api/marketplace/versions?name=first&version=1.0.0')).toBe(true);
  expect(
    within(screen.getByRole('dialog')).getByRole('button', { name: '更新到此版本' }).hasAttribute('disabled'),
  ).toBe(true);
  fireEvent.click(screen.getByRole('combobox', { name: '选择版本' }));
  expect(screen.getByRole('option', { name: '1.0.0，stable，已安装' })).toBeTruthy();
  expect(screen.getByRole('option', { name: '0.9.0，stable，不可降级' })).toBeTruthy();
});

it('第二页切换发布来源时，从第一页查第三方稳定插件；空结果仍可清除筛选', async () => {
  const first = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
  const third = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=available&publisher=third-party';
  const community = { ...pkg('@community/plugin-budget'), official: false };
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('@aalis/plugin-first')], total: 11 },
      [first.replace('page=1', 'page=2')]: { packages: [pkg('@aalis/plugin-last')], total: 11 },
      [first.replace('status=all', 'status=available')]: { packages: [pkg('@aalis/plugin-first')], total: 11 },
      [third.replace('page=1', 'page=2').replace('&publisher=third-party', '')]: {
        packages: [pkg('@aalis/plugin-last')],
        total: 11,
      },
      [third]: { packages: [community], total: 1 },
      [third.replace('third-party', 'official')]: { packages: [], total: 0 },
      [first.replace('kind=plugin', 'kind=all')]: { packages: [pkg('@aalis/plugin-first'), community], total: 2 },
      '/api/system-components': { components: [] },
    },
  );
  const choose = (label: string, option: string) => {
    fireEvent.click(screen.getByRole('combobox', { name: label }));
    fireEvent.click(screen.getByRole('option', { name: option }));
  };
  await screen.findByText('@aalis/plugin-first');
  choose('状态', '没装');
  await vi.waitFor(() =>
    expect(restCalls().some(call => call.path === first.replace('status=all', 'status=available'))).toBe(true),
  );
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  await screen.findByText('@aalis/plugin-last');
  choose('发布来源', '第三方');
  expect(await screen.findByText('@community/plugin-budget')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  expect(restCalls().some(call => call.path === '/api/system-components')).toBe(false);
  choose('发布来源', '官方');
  expect(await screen.findByText('没有符合筛选的包')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  expect(await screen.findByText('@community/plugin-budget')).toBeTruthy();
  expect(screen.getByText('@aalis/plugin-first')).toBeTruthy();
});
