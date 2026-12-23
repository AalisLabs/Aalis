// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../helpers/deferred.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  choose,
  type Harness,
  language,
  lists,
  main,
  pluginRow,
  reconnectAdmin,
  renderApp,
  restCalls,
  setupDesktop,
  setupDialogs,
} from './harness.js';

let app: Harness | undefined;
setupDialogs();
beforeEach(setupDesktop);
afterEach(() => {
  app?.close();
  app = undefined;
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

const NO_DEPS = { dependencies: {}, peerDependencies: {}, optionalDependencies: {} };

const EMPTY_GRAPH = {
  missing: [],
  dependents: [],
  services: { required: [], provides: [] },
  serviceDependents: [],
};

/** 详情里「版本与依赖」那一页：打开时先是说明 */
const showVersion = async () => fireEvent.click(await screen.findByRole('tab', { name: '版本与依赖' }));

const first = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=all';
const second = first.replace('page=1', 'page=2');
const all = first.replace('kind=plugin', 'kind=all');
const ten = Array.from({ length: 10 }, (_, i) => pkg(`@aalis/zz-${i}`));

it('市场按服务端页翻页，并在刷新时重新请求当前页', async () => {
  const refreshed = `${second}&fresh=1`;
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('first')], total: 11, page: 1, pageSize: 10 },
      [second]: { packages: [pkg('second')], total: 11, page: 2, pageSize: 10 },
      [refreshed]: { packages: [pkg('second')], total: 11, page: 2, pageSize: 10 },
      '/api/marketplace/versions?name=first&channel=stable': {
        versions: [
          { version: '1.1.0-beta.10', maturity: 'beta', upgradable: true, ...NO_DEPS },
          {
            version: '1.0.0',
            maturity: 'stable',
            upgradable: true,
            publishedAt: '2026-05-01T00:00:00Z',
            ...NO_DEPS,
          },
        ],
      },
    },
  );
  expect(await screen.findByText('first')).toBeTruthy();
  expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
  expect((screen.getByRole('button', { name: '上一页' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '详情' }));
  expect(await screen.findByRole('dialog', { name: '「first」详情' })).toBeTruthy();
  await showVersion();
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
  const load = deferred<unknown>();
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('first')], total: 11, page: 1, pageSize: 10 },
      [second]: () => load.promise,
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  expect(await screen.findByRole('status', { name: '正在加载' })).toBeTruthy();
  expect(screen.getByRole('navigation', { name: '市场分页' })).toBeTruthy();
  expect(screen.getByText('first').closest('[inert]')).toBeTruthy();
  await vi.waitFor(() => expect(restCalls().some(call => call.path === second)).toBe(true));
  load.resolve({ packages: [pkg('second')], total: 11, page: 2, pageSize: 10 });
  expect(await screen.findByText('second')).toBeTruthy();
  expect(screen.queryByRole('status', { name: '正在加载' })).toBeNull();
});

it('初次进入市场加载时显示加载环，取数失败后结束加载状态', async () => {
  const load = deferred();
  app = await renderApp(
    '/market',
    {},
    {
      [first]: () => load.promise,
    },
  );
  expect(await screen.findByRole('status', { name: '正在加载' })).toBeTruthy();
  await vi.waitFor(() => expect(restCalls().some(call => call.path === first)).toBe(true));
  load.reject(new Error('market unavailable'));
  expect(await screen.findByText(/market unavailable/)).toBeTruthy();
  expect(screen.queryByRole('status', { name: '正在加载' })).toBeNull();
});

it('第二页加载失败后不能更新上一页的包', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      [first]: {
        packages: [{ ...pkg('first'), installed: true, updatable: true }],
        total: 11,
      },
      [second]: () => Promise.reject(new Error('next page unavailable')),
    },
  );
  expect(await screen.findByRole('button', { name: '全选本页' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  expect(await screen.findByText(/next page unavailable/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '全选本页' })).toBeNull();
});

it('版本表取数时显示加载环，取到后写所选那一版的依赖', async () => {
  const versions = deferred<unknown>();
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('first')], total: 1 },
      '/api/marketplace/versions?name=first&channel=stable': () => versions.promise,
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '详情' }));
  const dialog = within(screen.getByRole('dialog'));
  expect(await dialog.findByRole('status')).toBeTruthy();
  await act(async () =>
    versions.resolve({ versions: [{ version: '1.0.0', maturity: 'stable', upgradable: true, ...NO_DEPS }] }),
  );
  expect(dialog.getByRole('combobox', { name: '选择版本' })).toBeTruthy();
  await showVersion();
  expect(dialog.getByText('此版本未声明 npm 包依赖')).toBeTruthy();
  expect(dialog.queryByRole('status')).toBeNull();
});

it('详情随所选版本展示发布时间和依赖，且不可升级版本仍可查看', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [{ ...pkg('first'), version: '1.1.0' }], total: 1, page: 1, pageSize: 10 },
      '/api/marketplace/versions?name=first&channel=stable': {
        versions: [
          {
            version: '1.1.0',
            maturity: 'stable',
            upgradable: true,
            publishedAt: '2026-12-01T00:00:00.000Z',
            dependencies: { react: '^19.0.0' },
            peerDependencies: { vite: '^6' },
            optionalDependencies: { sharp: '^0.34' },
            service: { required: ['storage'], optional: ['cache'], provides: ['search'] },
          },
          { version: '1.0.0', maturity: 'stable', upgradable: false, ...NO_DEPS },
        ],
      },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '详情' }));
  await showVersion();
  expect(await screen.findByText('react')).toBeTruthy();
  expect(screen.getByText('^19.0.0')).toBeTruthy();
  expect(screen.getByText('storage')).toBeTruthy();
  expect(screen.getByText('search')).toBeTruthy();
  expect(screen.getByText('cache')).toBeTruthy();
  expect(screen.getByText('sharp')).toBeTruthy();
  expect(screen.getByText('^0.34')).toBeTruthy();
  expect(screen.getByText(/2026/)).toBeTruthy();
  fireEvent.click(screen.getByRole('combobox', { name: '选择版本' }));
  expect(screen.getByRole('option', { name: '1.1.0，正式版' })).toBeTruthy();
  fireEvent.click(screen.getByRole('option', { name: '1.0.0，正式版，不可降级' }));
  expect(await screen.findByText('暂无发布时间')).toBeTruthy();
  expect(screen.getByText('此版本未声明 npm 包依赖')).toBeTruthy();
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: '安装' }).hasAttribute('disabled')).toBe(true);
});

it('详情按市场所选的档取版本表，从版本表装选中的版本时按这一档提交', async () => {
  const rc = '1.1.0-rc.1';
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [], total: 0 },
      [first.replace('stable', 'beta')]: { packages: [pkg('first')], total: 1, page: 1, pageSize: 10 },
      '/api/marketplace/versions?name=first&channel=beta': {
        versions: [
          { version: rc, maturity: 'rc', upgradable: true, ...NO_DEPS },
          { version: '1.0.0', maturity: 'stable', upgradable: true, ...NO_DEPS },
        ],
      },
      [`/api/marketplace/depgraph?name=first&version=${rc}`]: EMPTY_GRAPH,
      '/api/marketplace/install': { ok: true },
    },
  );
  choose(screen.getByRole('combobox', { name: '发行渠道' }), '含 RC、Beta');
  fireEvent.click(await screen.findByRole('button', { name: '详情' }));
  choose(await screen.findByRole('combobox', { name: '选择版本' }), `${rc}，RC 版`);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '安装' }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '安装「first」？' })).getByRole('button', { name: '安装' }),
  );
  await act(async () => {});
  expect(restCalls().find(call => call.path === '/api/marketplace/install')?.body).toEqual({
    name: 'first',
    version: rc,
    channel: 'beta',
  });
});

it('默认档的卡片是 latest 指着的预发布号认不出的版本时，详情默认选中它，装它时按默认档提交', async () => {
  const next = '1.3.0-next.1';
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [{ ...pkg('first'), version: next }], total: 1, page: 1, pageSize: 10 },
      '/api/marketplace/versions?name=first&channel=stable': {
        versions: [
          { version: next, maturity: 'other', upgradable: true, ...NO_DEPS },
          { version: '1.0.0', maturity: 'stable', upgradable: true, ...NO_DEPS },
        ],
      },
      [`/api/marketplace/depgraph?name=first&version=${next}`]: EMPTY_GRAPH,
      '/api/marketplace/install': { ok: true },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '详情' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect((await dialog.findByRole('combobox', { name: '选择版本' })).textContent).toBe(`${next}，其他预发布版`);
  fireEvent.click(dialog.getByRole('button', { name: '安装' }));
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: '安装「first」？' })).getByRole('button', { name: '安装' }),
  );
  await act(async () => {});
  expect(restCalls().find(call => call.path === '/api/marketplace/install')?.body).toEqual({
    name: 'first',
    version: next,
    channel: 'stable',
  });
});

it.each([
  [
    'zh-CN',
    '详情',
    [
      '1.0.0，正式版',
      '1.1.0-rc.1，RC 版',
      '1.1.0-beta.1，Beta 版',
      '1.1.0-alpha.1，Alpha 版',
      '1.1.0-next.1，其他预发布版',
    ],
  ],
  [
    'en',
    'Details',
    ['1.0.0, stable', '1.1.0-rc.1, RC', '1.1.0-beta.1, beta', '1.1.0-alpha.1, alpha', '1.1.0-next.1, other prerelease'],
  ],
])('详情版本下拉里每一版的成熟度按界面语言（%s）写，不写原样的标识', async (chain, open, labels) => {
  const maturities = ['stable', 'rc', 'beta', 'alpha', 'other'];
  const versions = ['1.0.0', '1.1.0-rc.1', '1.1.0-beta.1', '1.1.0-alpha.1', '1.1.0-next.1'];
  app = await renderApp(
    '/market',
    {},
    {
      ...language([chain]),
      [first]: { packages: [pkg('first')], total: 1 },
      '/api/marketplace/versions?name=first&channel=stable': {
        versions: versions.map((version, i) => ({ version, maturity: maturities[i], upgradable: true, ...NO_DEPS })),
      },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: open }));
  fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('combobox'));
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(labels);
});

it('已安装且无可升级版本时，首次打开详情显示已装版本', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [{ ...pkg('first'), version: '2.0.0', installed: true }], total: 1, page: 1, pageSize: 10 },
      '/api/marketplace/versions?name=first&channel=stable': {
        installed: '1.0.0',
        versions: [
          { version: '0.9.0', maturity: 'stable', upgradable: false, ...NO_DEPS },
          { version: '1.0.0', maturity: 'stable', upgradable: false, ...NO_DEPS, dependencies: { lodash: '^4' } },
        ],
      },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '详情' }));
  await showVersion();
  expect(await screen.findByText('lodash')).toBeTruthy();
  expect(
    within(screen.getByRole('dialog')).getByRole('button', { name: '更新到此版本' }).hasAttribute('disabled'),
  ).toBe(true);
  fireEvent.click(screen.getByRole('combobox', { name: '选择版本' }));
  expect(screen.getByRole('option', { name: '1.0.0，正式版，已安装' })).toBeTruthy();
  expect(screen.getByRole('option', { name: '0.9.0，正式版，不可降级' })).toBeTruthy();
});

it('第二页切换发布来源时，从第一页查默认档的第三方插件；空结果仍可清除筛选', async () => {
  const third = '/api/marketplace?q=&channel=stable&page=1&kind=plugin&status=available&publisher=third-party';
  const community = { ...pkg('@community/plugin-budget'), official: false };
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('@aalis/plugin-first')], total: 11 },
      [second]: { packages: [pkg('@aalis/plugin-last')], total: 11 },
      [first.replace('status=all', 'status=available')]: { packages: [pkg('@aalis/plugin-first')], total: 11 },
      [third.replace('page=1', 'page=2').replace('&publisher=third-party', '')]: {
        packages: [pkg('@aalis/plugin-last')],
        total: 11,
      },
      [third]: { packages: [community], total: 1 },
      [third.replace('third-party', 'official')]: { packages: [], total: 0 },
      [all]: {
        packages: [pkg('@aalis/plugin-first'), community],
        total: 2,
      },
    },
  );
  await screen.findByText('@aalis/plugin-first');
  choose(screen.getByRole('combobox', { name: '状态' }), '没装');
  await vi.waitFor(() =>
    expect(restCalls().some(call => call.path === first.replace('status=all', 'status=available'))).toBe(true),
  );
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  await screen.findByText('@aalis/plugin-last');
  choose(screen.getByRole('combobox', { name: '发布来源' }), '第三方');
  expect(await screen.findByText('@community/plugin-budget')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
  choose(screen.getByRole('combobox', { name: '发布来源' }), '官方');
  expect(await screen.findByText('没有符合筛选的包')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
  expect(await screen.findByText('@community/plugin-budget')).toBeTruthy();
  expect(screen.getByText('@aalis/plugin-first')).toBeTruthy();
});

it('默认档查不到最新版（卡片版本为空）时不能安装，详情仍可打开', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [{ ...pkg('zz-preview'), version: '', official: false }], total: 1 },
    },
  );
  expect(await screen.findByText('zz-preview')).toBeTruthy();
  expect((screen.getByRole('button', { name: '安装' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole('button', { name: '详情' })).toBeTruthy();
});

it('市场刷新后总页数缩小，用户仍能回到有内容的第一页', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: ten, total: 11 },
      [second]: { packages: [pkg('@aalis/zz-last')], total: 11 },
      [`${second}&fresh=1`]: { packages: [], total: 10 },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '下一页' }));
  await screen.findByText('@aalis/zz-last');
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect(await screen.findByText('@aalis/zz-0')).toBeTruthy();
  expect(restCalls().some(call => call.path === `${second}&fresh=1`)).toBe(true);
});

it('由依赖管理的契约包在版本详情里也不提供独立安装', async () => {
  const api = { ...pkg('@aalis/api-zz'), category: 'api' };
  const versions = '/api/marketplace/versions?name=%40aalis%2Fapi-zz';
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: ten, total: 10 },
      [all]: { packages: [api], total: 1 },
      [`${versions}&channel=stable`]: {
        versions: [{ version: '1.0.0', maturity: 'stable', upgradable: true, ...NO_DEPS }],
      },
    },
  );
  await screen.findByText('@aalis/zz-0');
  choose(screen.getByRole('combobox', { name: '类型' }), '全部');
  await screen.findByText('随依赖管理');
  fireEvent.click(screen.getByRole('button', { name: '详情' }));
  await showVersion();
  await screen.findByText('此版本未声明 npm 包依赖');
  const install = within(screen.getByRole('dialog')).queryByRole('button', { name: '安装' });
  expect(install?.matches(':enabled') ?? false).toBe(false);
});

it('按类型关键词搜索不丢掉服务端已经匹配的包', async () => {
  const path = first.replace('q=', 'q=aalis-plugin');
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: ten, total: 10 },
      [path]: { packages: [{ ...pkg('@aalis/zz-result'), keywords: [] }], total: 1 },
    },
  );
  await screen.findByText('@aalis/zz-0');
  fireEvent.change(main().getByRole('searchbox'), { target: { value: 'aalis-plugin' } });
  expect(await screen.findByText('@aalis/zz-result', {}, { timeout: 2000 })).toBeTruthy();
});

it('安装回执读不出来、无法确认成功时保留对话框并提示原因', async () => {
  const item = pkg('zz-package');
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [item], total: 1 },
      [`${first}&fresh=1`]: { packages: [{ ...item, description: '刷新后的包说明' }], total: 1 },
      '/api/marketplace/depgraph?name=zz-package&version=1.0.0': EMPTY_GRAPH,
      '/api/marketplace/install': () => new Response('{"ok":fal', { status: 200 }),
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '安装' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '安装' }));
  await act(async () => {});
  expect(restCalls().some(call => call.path === '/api/marketplace/install')).toBe(true);
  expect(screen.queryByText('已安装 zz-package')).toBeNull();
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByText(/结果未确认/)).toBeTruthy();
  expect(await screen.findByText('刷新后的包说明')).toBeTruthy();
});

const marketRow = (name: string, origin = 'registry') => ({
  ...pkg(name),
  version: '2.0.0',
  resolved: '1.0.0',
  origin,
  installed: true,
  updatable: origin === 'registry',
});
const versions = {
  installed: '1.0.0',
  versions: [
    { version: '2.0.0', maturity: 'stable', upgradable: true, ...NO_DEPS },
    { version: '1.0.0', maturity: 'stable', upgradable: false, ...NO_DEPS },
  ],
};
const versionsOf = (name: string) => ({
  [`/api/marketplace/versions?name=${name}&channel=stable`]: versions,
});
async function openUpgrade() {
  fireEvent.click((await screen.findAllByRole('button', { name: '详情' }))[0]);
  choose(await screen.findByRole('combobox', { name: '选择版本' }), /2\.0\.0/);
  return screen.getByRole('button', { name: '更新到此版本' }) as HTMLButtonElement;
}

it('安装期间关掉确认框并返回其他页面，成功回执不跳回插件区', async () => {
  const post = deferred<unknown>();
  const name = 'zz-package';
  app = await renderApp(
    ['/health', '/market'],
    {},
    {
      [first]: {
        packages: [pkg(name)],
        total: 1,
      },
      '/api/marketplace/depgraph?name=zz-package&version=1.0.0': EMPTY_GRAPH,
      '/api/marketplace/install': () => post.promise,
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '安装' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('button', { name: '安装' }));
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  app.back();
  await vi.waitFor(() => expect(app?.where()).toBe('/health'));
  await act(async () => post.resolve({ ok: true, plugin: name, message: '已安装' }));
  expect(app.where()).toBe('/health');
});

it.each(['pkg-a', 'pkg-b'])('更新甲时关掉详情再打开 %s，回执保留新开的详情', async name => {
  const updating = deferred<unknown>();
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [marketRow('pkg-a'), marketRow('pkg-b')] },
      ...versionsOf('pkg-a'),
      ...versionsOf('pkg-b'),
      '/api/marketplace/update': () => updating.promise,
    },
  );
  fireEvent.click(await openUpgrade());
  expect(restCalls().some(call => call.path === '/api/marketplace/update')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getAllByRole('button', { name: '详情' })[name === 'pkg-a' ? 0 : 1]);
  await screen.findByRole('dialog', { name: `「${name}」详情` });
  await act(async () => updating.resolve({ ok: false, message: '甲更新失败' }));
  expect(screen.queryByRole('dialog')?.textContent ?? '').toContain(name);
});

it('已装的包从详情更新时按市场所选的档提交', async () => {
  const name = 'pkg-a';
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [], total: 0 },
      [first.replace('stable', 'prerelease')]: { packages: [marketRow(name)], total: 1 },
      [`/api/marketplace/versions?name=${name}&channel=prerelease`]: versions,
      '/api/marketplace/update': { ok: true },
    },
  );
  choose(screen.getByRole('combobox', { name: '发行渠道' }), '含全部预发布');
  fireEvent.click(await openUpgrade());
  await act(async () => {});
  expect(restCalls().find(call => call.path === '/api/marketplace/update')?.body).toEqual({
    channel: 'prerelease',
    targets: [{ name, version: '2.0.0' }],
  });
});

it('非 registry 来源即使源上有新版本，详情也不提供不可用的更新按钮', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [marketRow('pkg-a', 'link')] },
      ...versionsOf('pkg-a'),
    },
  );
  const update = await openUpgrade();
  expect(update.disabled).toBe(true);
});

it('从详情指定版本更新，预检失败时应能逐条看到冲突', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [marketRow('pkg-a')] },
      ...versionsOf('pkg-a'),
      '/api/marketplace/update': { ok: false, message: '预检失败', conflicts: ['依赖甲版本不符', '依赖乙版本不符'] },
    },
  );
  fireEvent.click(await openUpgrade());
  await screen.findByText('预检失败');
  expect(document.body.textContent).toContain('依赖甲版本不符');
  expect(document.body.textContent).toContain('依赖乙版本不符');
});

it('从含 RC、Beta 渠道发起安装，确认时提交该渠道与选中版本', async () => {
  const item = { ...pkg('zz-package'), version: '1.1.0-beta.1' };
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [], total: 0 },
      [first.replace('stable', 'beta')]: { packages: [item], total: 1 },
      '/api/marketplace/depgraph?name=zz-package&version=1.1.0-beta.1': EMPTY_GRAPH,
      '/api/marketplace/install': { ok: true, plugin: item.name },
    },
  );
  choose(screen.getByRole('combobox', { name: '发行渠道' }), '含 RC、Beta');
  fireEvent.click(await screen.findByRole('button', { name: '安装' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '安装' }));
  await act(async () => {});
  expect(restCalls().find(call => call.path === '/api/marketplace/install')?.body).toMatchObject({
    name: item.name,
    version: item.version,
    channel: 'beta',
  });
});

it('换渠道后按新渠道重取，内核的卡片与「更新所选」用这一档的版本', async () => {
  const core = { ...marketRow('@aalis/core'), category: 'core' };
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [], total: 0 },
      [all]: { packages: [{ ...core, version: '1.0.0', updatable: false }], total: 1 },
      [all.replace('stable', 'beta')]: { packages: [{ ...core, version: '1.1.0-rc.1' }], total: 1 },
      '/api/marketplace/update': { ok: true },
    },
  );
  choose(screen.getByRole('combobox', { name: '类型' }), '全部');
  expect(await screen.findByText('@aalis/core')).toBeTruthy();
  expect(screen.queryByRole('checkbox')).toBeNull();
  choose(screen.getByRole('combobox', { name: '发行渠道' }), '含 RC、Beta');
  fireEvent.click(await screen.findByRole('checkbox', { name: /1\.1\.0-rc\.1/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '更新所选（1）' }));
  });
  expect(restCalls().find(call => call.path === '/api/marketplace/update')?.body).toEqual({
    channel: 'beta',
    targets: [{ name: '@aalis/core', version: '1.1.0-rc.1' }],
  });
});

it('在含 RC、Beta 档点更新全部：按这一档预览，摘要写这一档，确认按这一档提交', async () => {
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [], total: 0 },
      [first.replace('stable', 'beta')]: { packages: [], total: 0 },
      '/api/marketplace/updates?channel=beta': {
        targets: [{ name: 'zz-demo', from: '1.0.0', version: '1.1.0-rc.1', category: 'plugin' }],
      },
      '/api/marketplace/update': { ok: true },
    },
  );
  choose(screen.getByRole('combobox', { name: '发行渠道' }), '含 RC、Beta');
  fireEvent.click(screen.getByRole('button', { name: '更新全部' }));
  const dialog = within(await screen.findByRole('dialog', { name: '更新全部' }));
  expect(await dialog.findByText(/当前渠道：含 RC、Beta/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(dialog.getByRole('button', { name: '确认更新全部' }));
  });
  expect(restCalls().find(call => call.path === '/api/marketplace/update')?.body).toEqual({
    channel: 'beta',
    targets: [{ name: 'zz-demo', version: '1.1.0-rc.1' }],
  });
});

it('刷新后只取消目标版本变化的勾选，更新所选只提交仍被选中的版本', async () => {
  const target = (name: string, version: string) => ({ ...marketRow(name), version });
  const page = (version: string, updatable = true) => ({
    packages: [target('zz-demo', version), target('zz-other', '2.1.0'), { ...target('zz-third', '2.2.0'), updatable }],
    total: 3,
  });
  let fresh = page('3.0.0', false);
  const path = '/api/marketplace/update';
  app = await renderApp(
    '/market',
    {},
    { [first]: page('2.0.0'), [`${first}&fresh=1`]: () => fresh, [path]: { ok: true } },
  );
  fireEvent.click(await screen.findByRole('checkbox', { name: /2.0.0/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: /2.1.0/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: /2.2.0/ }));
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: /3.0.0/ })).checked).toBe(false);
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /2.1.0/ }).checked).toBe(true);
  fresh = page('3.0.0');
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: /2.2.0/ })).checked).toBe(false);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '更新所选（1）' }));
  });
  expect(restCalls().find(call => call.path === path)?.body).toEqual({
    channel: 'stable',
    targets: [{ name: 'zz-other', version: '2.1.0' }],
  });
});

async function startUpdate() {
  const result = deferred<unknown>();
  const target = marketRow('zz-example');
  app = await renderApp(
    ['/pages', '/market'],
    {},
    {
      [first]: { packages: [target], total: 1 },
      [`${first}&fresh=1`]: { packages: [{ ...target, description: '已更新的包说明' }], total: 1 },
      '/api/marketplace/update': () => result.promise,
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '全选本页' }));
  fireEvent.click(screen.getByRole('button', { name: '更新所选（1）' }));
  expect(restCalls().some(r => r.path === '/api/marketplace/update')).toBe(true);
  return { result, market: app };
}

it('更新所选后离开市场，失败原因仍须可见', async () => {
  const { result, market } = await startUpdate();
  market.back();
  await act(async () => {});
  expect(market.where()).toBe('/pages');
  await act(async () => result.resolve({ ok: false, message: '更新预检失败', conflicts: ['依赖版本不符'] }));
  const notice = screen.getByRole('region', { name: '通知' });
  expect(notice.textContent).toContain('更新预检失败');
  expect(notice.textContent).toContain('依赖版本不符');
});

it.each([false, true])('更新回执要求等待重启时不能重复提交，ok=%s', async ok => {
  const { result } = await startUpdate();
  act(() => FakeWebSocket.at('/admin').drop());
  await act(async () => result.resolve({ ok, restarting: true, message: '正在重启应用' }));
  expect(document.body.textContent).toContain('正在重启应用');
  expect(screen.getByText('服务端已关闭，连上后自动刷新页面')).toBeTruthy();
  const update = screen.getByRole<HTMLButtonElement>('button', { name: '更新所选（1）' });
  expect(update.disabled).toBe(true);
  fireEvent.click(update);
  await act(async () => {});
  expect(restCalls().filter(r => r.path === '/api/marketplace/update')).toHaveLength(1);
});

it('在市场里关掉甲的安装确认并打开乙详情，甲的成功回执不能带走乙详情', async () => {
  const post = deferred<unknown>();
  let installed = false;
  app = await renderApp(
    '/market',
    {},
    {
      [first]: { packages: [pkg('zz-a'), pkg('zz-b')], total: 2 },
      '/api/marketplace/depgraph?name=zz-a&version=1.0.0': EMPTY_GRAPH,
      ...versionsOf('zz-b'),
      '/api/marketplace/install': () => post.promise,
      '/api/plugins': () => ({ plugins: installed ? [pluginRow('zz-a')] : [], secretRefCounts: {} }),
    },
  );
  fireEvent.click((await screen.findAllByRole('button', { name: '安装' }))[0]);
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('button', { name: '安装' }));
  expect(restCalls().some(r => r.path === '/api/marketplace/install')).toBe(true);
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getAllByRole('button', { name: '详情' })[1]);
  await screen.findByRole('dialog', { name: '「zz-b」详情' });
  installed = true;
  await act(async () => post.resolve({ ok: true, plugin: 'zz-a', message: '已安装' }));
  expect(app.where()).toBe('/market');
  expect(screen.queryByRole('dialog', { name: '「zz-b」详情' })).toBeTruthy();
});

it.each([true, false])('离开市场后只将失败回执写进通知，更新成功为 %s', async ok => {
  const { market, result } = await startUpdate();
  market.back();
  await act(async () => {});
  const message = '更新请求已处理';
  await act(async () => result.resolve(ok ? { ok, message } : Response.json({ error: message }, { status: 500 })));
  expect(screen.queryByText(new RegExp(message)) !== null).toBe(!ok);
});

it('更新成功且无需重启时显示刷新后的包信息', async () => {
  const { result } = await startUpdate();
  await act(async () => result.resolve({ ok: true, message: '更新成功' }));
  expect(await screen.findByText('已更新的包说明')).toBeTruthy();
});

it('更新期间离开再回市场，更新按钮保持忙碌，回执后刷新', async () => {
  const { result, market } = await startUpdate();
  market.back();
  expect(market.where()).toBe('/pages');
  market.forward();
  const select = await screen.findByRole<HTMLButtonElement>('button', { name: '全选本页' });
  fireEvent.click(select);
  const update = screen.getByRole<HTMLButtonElement>('button', { name: /更新所选/ });
  expect(update.getAttribute('aria-busy')).toBe('true');
  expect(select.disabled).toBe(true);
  fireEvent.click(update);
  expect(restCalls().filter(r => r.path === '/api/marketplace/update')).toHaveLength(1);
  await act(async () => result.resolve({ ok: true, message: '更新成功' }));
  expect(await main().findByText('已更新的包说明')).toBeTruthy();
  expect(main().getByText('更新成功')).toBeTruthy();
});

it.each(['安装', '卸载'])('%s期间离开再回市场，回执到达前不能重复操作', async label => {
  const installing = label === '安装';
  const pending = deferred<unknown>();
  const path = `/api/marketplace/${installing ? 'install' : 'uninstall'}`;
  const name = 'pkg-a';
  const list = { packages: [installing ? pkg(name) : marketRow(name)], total: 1 };
  app = await renderApp(
    ['/pages', '/market'],
    {},
    {
      [first]: list,
      [`${first}&fresh=1`]: list,
      [`/api/marketplace/depgraph?name=pkg-a${installing ? '&version=1.0.0' : ''}`]: EMPTY_GRAPH,
      [path]: () => pending.promise,
    },
  );
  const button = () => main().findByRole<HTMLButtonElement>('button', { name: label });
  fireEvent.click(await button());
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: label }));
  expect(restCalls().filter(r => r.path === path)).toHaveLength(1);
  app.back();
  expect(app.where()).toBe('/pages');
  app.forward();
  expect((await button()).disabled).toBe(true);
  await act(async () => pending.resolve({ ok: true, message: '包操作完成' }));
  expect(await screen.findByText('包操作完成')).toBeTruthy();
  expect((await button()).disabled).toBe(false);
});

it('管理连接断开期间别处装上的包，恢复后显示卸载', async () => {
  let installed = false;
  const name = 'zz-demo';
  const page = () => ({ packages: [installed ? marketRow(name) : pkg(name)] });
  app = await renderApp(
    '/market',
    {},
    {
      '/api/plugins': () => ({ plugins: installed ? [pluginRow(name)] : [] }),
      [first]: page,
      [`${first}&fresh=1`]: page,
    },
  );
  await main().findByRole('button', { name: '安装' });
  act(() => FakeWebSocket.at('/admin').drop());
  installed = true;
  await reconnectAdmin();
  expect(await main().findByRole('button', { name: '卸载' })).toBeTruthy();
  expect(restCalls().filter(call => call.path.startsWith(first))).toHaveLength(2);
  expect(restCalls().filter(call => call.path === '/api/plugins')).toHaveLength(2);
});

it('从首页安装的包还没收到回执时，回到市场不能重复提交同一项安装', async () => {
  const page = { packages: [{ ...pkg('zz-demo'), provides: ['llm'] }] };
  const pending = deferred<unknown>();
  const install = '/api/marketplace/install';
  app = await renderApp(
    ['/market', '/'],
    { 'sessions/list': lists(() => []) },
    {
      '/api/models/llm': { providers: [] },
      '/api/marketplace?q=': page,
      [first]: page,
      [install]: () => pending.promise,
    },
  );
  const confirm = async () => {
    fireEvent.click(await main().findByRole('button', { name: '安装' }));
    const dialog = screen.queryByRole('dialog');
    if (dialog) fireEvent.click(within(dialog).getByRole('button', { name: '安装' }));
  };
  await confirm();
  expect(restCalls().filter(call => call.path === install)).toHaveLength(1);
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
  app.back();
  await confirm();
  const posted = restCalls().filter(call => call.path === install);
  await act(async () => pending.resolve({ ok: true }));
  expect(posted).toHaveLength(1);
});

it('切换市场包时只取新包的版本表', async () => {
  const packages = [pkg('zz-a'), { ...pkg('zz-b'), version: '2.0.0' }];
  const route = '/api/marketplace/versions?name=';
  const rest: Record<string, unknown> = {
    [first]: { packages },
  };
  for (const { name, version } of packages) {
    rest[`${route}${name}&channel=stable`] = {
      versions: [
        { version, maturity: 'stable', upgradable: true, ...NO_DEPS, dependencies: { [`${name}-dep`]: '^1' } },
      ],
    };
  }
  app = await renderApp('/market', {}, rest);
  fireEvent.click((await screen.findAllByRole('button', { name: '详情' }))[0]);
  await showVersion();
  await screen.findByText('zz-a-dep');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getAllByRole('button', { name: '详情' })[1]);
  await showVersion();
  await screen.findByText('zz-b-dep');
  const paths = restCalls().map(call => call.path);
  expect(paths.filter(path => path.startsWith(route))).toEqual(
    ['zz-a', 'zz-b'].map(name => `${route}${name}&channel=stable`),
  );
});

describe('详情里的说明', () => {
  const readmeOf = (version: string, name = 'pkg-a') => `/api/marketplace/readme?name=${name}&version=${version}`;
  const dialog = () => within(screen.getByRole('dialog'));
  const tab = (name: string) => dialog().getByRole('tab', { name });
  /** 打开 pkg-a 的详情：已装 1.0.0，另有 2.0.0 */
  async function open(readmes: Record<string, unknown>) {
    app = await renderApp(
      '/market',
      {},
      {
        [first]: { packages: [marketRow('pkg-a'), marketRow('pkg-b')], total: 2 },
        ...versionsOf('pkg-a'),
        ...versionsOf('pkg-b'),
        ...readmes,
      },
    );
    fireEvent.click((await screen.findAllByRole('button', { name: '详情' }))[0]);
    await dialog().findByRole('combobox', { name: '选择版本' });
  }
  const readmeCalls = () =>
    vi.mocked(fetch).mock.calls.filter(([input]) => String(input).startsWith('/api/marketplace/readme'));

  it('打开时先是说明，取所选的那一版：开头的标题去掉，其余接在对话框的标题下面；切到「版本与依赖」再切回来不重取', async () => {
    await open({ [readmeOf('1.0.0')]: { markdown: '# 甲插件\n\n一句话\n\n## 要填什么\n\n密钥' } });
    expect(await dialog().findByRole('heading', { level: 3, name: '要填什么' })).toBeTruthy();
    expect(dialog().queryByText('甲插件')).toBeNull();
    expect(tab('说明').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(tab('版本与依赖'));
    expect(await dialog().findByText('此版本未声明 npm 包依赖')).toBeTruthy();
    expect(dialog().queryByText('密钥')).toBeNull();
    expect(dialog().getByRole('button', { name: '更新到此版本' })).toBeTruthy();
    fireEvent.click(tab('说明'));
    expect(dialog().getByText('密钥')).toBeTruthy();
    expect(readmeCalls()).toHaveLength(1);
  });

  it('换版本：上一版还在取的作废，只显示新的一版', async () => {
    const slow = deferred<unknown>();
    await open({ [readmeOf('1.0.0')]: () => slow.promise, [readmeOf('2.0.0')]: { markdown: '新的一版' } });
    expect(dialog().getByRole('status').textContent).toBe('正在加载');
    await vi.waitFor(() => expect(readmeCalls()).toHaveLength(1));
    const [[, init]] = readmeCalls();
    choose(dialog().getByRole('combobox', { name: '选择版本' }), /2\.0\.0/);
    expect(await dialog().findByText('新的一版')).toBeTruthy();
    expect(init?.signal?.aborted).toBe(true);
    await act(async () => slow.resolve({ markdown: '旧的一版' }));
    expect(dialog().queryByText('旧的一版')).toBeNull();
    expect(dialog().queryByRole('status')).toBeNull();
  });

  it.each([
    ['没有 README', {}, '这个包没有说明'],
    ['README 是空白的', { markdown: ' \n' }, '这个包没有说明'],
    ['README 里没有能显示的', { markdown: '# 甲插件\n' }, '说明里没有能在这里显示的内容：只有标题、HTML 或包里的图片'],
  ])('%s：说明那一页写明', async (_name, reply, text) => {
    await open({ [readmeOf('1.0.0')]: reply });
    expect((await dialog().findByText(text)).closest('[role=tabpanel]')?.textContent).toBe(text);
  });

  it('只给了开头一段的，末尾写明；完整的不写', async () => {
    await open({
      [readmeOf('1.0.0')]: { markdown: '开头一段', truncated: true },
      [readmeOf('2.0.0')]: { markdown: '完整的' },
    });
    const note = await dialog().findByText('说明太长，只显示了前一部分');
    expect(note.compareDocumentPosition(dialog().getByText('开头一段'))).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    choose(dialog().getByRole('combobox', { name: '选择版本' }), /2\.0\.0/);
    await dialog().findByText('完整的');
    expect(dialog().queryByText('说明太长，只显示了前一部分')).toBeNull();
  });

  it('取不到：写明原因，可以重试', async () => {
    const replies = [Response.json({ error: '这个包的压缩包已损坏' }, { status: 503 }), { markdown: '好了' }];
    await open({ [readmeOf('1.0.0')]: () => replies.shift() });
    const alert = within(await dialog().findByRole('alert'));
    expect(alert.getByText('说明没取到')).toBeTruthy();
    expect(alert.getByText('这个包的压缩包已损坏')).toBeTruthy();
    expect(dialog().queryByRole('status')).toBeNull();
    fireEvent.click(dialog().getByRole('button', { name: '重试' }));
    expect(await dialog().findByText('好了')).toBeTruthy();
    expect(dialog().queryByRole('alert')).toBeNull();
  });

  it('管理连接断开重连后重取，没取到时留着上一次的、另写一行原因', async () => {
    const replies = [{ markdown: '上一次的' }, Response.json({ error: '安装源连不上' }, { status: 503 })];
    await open({ [readmeOf('1.0.0')]: () => replies.shift() });
    await dialog().findByText('上一次的');
    act(() => FakeWebSocket.at('/admin').drop());
    await reconnectAdmin();
    expect((await dialog().findByRole('alert')).textContent).toContain('说明没刷新成功：安装源连不上');
    expect(dialog().getByText('上一次的')).toBeTruthy();
  });

  it('打开另一个包时回到说明那一页，取它的', async () => {
    await open({
      [readmeOf('1.0.0')]: { markdown: '甲的' },
      [readmeOf('1.0.0', 'pkg-b')]: { markdown: '乙的' },
    });
    fireEvent.click(tab('版本与依赖'));
    fireEvent.click(dialog().getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[1]);
    expect(await dialog().findByText('乙的')).toBeTruthy();
    expect(dialog().queryByText('甲的')).toBeNull();
  });
});

it('在插件详情里发起卸载后回到市场，回执到达前不能再提交；回执只写通知，不带走当前页', async () => {
  const name = 'zz-demo';
  const pending = deferred<unknown>();
  const path = '/api/marketplace/uninstall';
  const page = () => ({ packages: [marketRow(name)] });
  app = await renderApp(
    ['/market', `/plugins/${name}`],
    {},
    {
      '/api/plugins': { plugins: [pluginRow(name)] },
      [first]: page,
      [`${first}&fresh=1`]: page,
      [`/api/marketplace/depgraph?name=${name}`]: EMPTY_GRAPH,
      [path]: () => pending.promise,
    },
  );
  fireEvent.click(await main().findByRole('button', { name: '卸载' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '卸载' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
  expect(main().getByRole<HTMLButtonElement>('button', { name: '卸载' }).disabled).toBe(true);
  app.back();
  expect((await main().findByRole<HTMLButtonElement>('button', { name: '卸载' })).disabled).toBe(true);
  const listed = () => restCalls().filter(call => call.path.startsWith(first)).length;
  const before = listed();
  await act(async () => pending.resolve({ ok: true, message: '已卸载' }));
  expect(screen.getByText('已卸载')).toBeTruthy();
  expect(app.where()).toBe('/market');
  // 市场的重取排在定时器上（与搜索词的防抖同一处），act 不等定时器：等到重取发出
  await vi.waitFor(() => expect(listed()).toBe(before + 1));
  expect(restCalls().filter(call => call.path === path)).toHaveLength(1);
});
