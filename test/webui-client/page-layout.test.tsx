// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeclarativePageView } from '../../packages/api-webui/src/index.js';
import { stubViewport } from '../helpers/browser.js';
import { deferred } from '../helpers/deferred.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  type FakeRequest,
  type FakeRest,
  type Harness,
  lists,
  main,
  panelClosers,
  pluginRow,
  renderApp,
  restCalls,
  setupDesktop,
  setupDialogs,
  summary,
} from './harness.js';
import { backgroundTask, snapshot } from './items.js';
import {
  actionPath,
  BOARD,
  data,
  dataPath,
  FILES,
  hostTab,
  hostTabs,
  JOBS,
  layoutStore,
  NOTES,
  pagePath,
  pageTab,
  RELATIONS,
  ROSTER,
  refOf,
  SETTINGS_PAGE,
} from './pages.js';

// ════════════════════════════════════════════════════════════
// 页面在外壳里的位置：位置为插件详情的页面可以从标题栏固定到图标栏（记录跟着 owner 存在服务端，layout.changed 推来后重取），
// 图标栏按记录的顺序列出登记着的页面，所属插件停用时图标不出现、记录保留；手机上没有图标栏，固定的页面列在第一层。
// 会话面板：宿主标签与插件标签同一张表，按表的顺序排；开着的在标签栏里，关着的与适用、还没进表的插件页面在「+」里，
// 关闭按钮只关当前标签；记录在所有适用的会话里生效。适用与否按会话从服务端取，插件启停、相关的 page.invalidate 与每次管理连接建立后重取
// ════════════════════════════════════════════════════════════

let app: Harness | undefined;

setupDialogs();

beforeEach(setupDesktop);

afterEach(() => {
  app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const admin = () => FakeWebSocket.at('/admin');
const HOST_ENTRIES = ['页面', '运行状况', '插件', '设置'];
const rail = () => within(screen.getByRole('navigation', { name: '图标栏' }));
const railLinks = () =>
  rail()
    .getAllByRole('link')
    .map(link => link.getAttribute('aria-label'));
const posts = (path: string) => restCalls().filter(call => call.method === 'POST' && call.path === path);
const gets = (path: string) => restCalls().filter(call => call.method === 'GET' && call.path === path).length;
const header = (title: string) => within(screen.getByRole('heading', { name: title }).closest('header') as HTMLElement);

function pageRest(layout: ReturnType<typeof layoutStore>, extra: FakeRest = {}): FakeRest {
  return {
    '/api/pages': { pages: [JOBS, RELATIONS, SETTINGS_PAGE, NOTES, FILES] },
    '/api/layout': layout.route,
    [dataPath(JOBS, 'summary')]: data([]),
    [dataPath(JOBS, 'list')]: data([]),
    [dataPath(RELATIONS, 'about')]: data('说明'),
    ...extra,
  };
}

function failingLayout(pinned = [refOf(JOBS)], error = '存储服务不在，布局记录读写不了') {
  const state = { fail: true };
  const layout = layoutStore({ pinned });
  const rest = pageRest(layout, {
    '/api/layout': (request: FakeRequest) =>
      state.fail ? Response.json({ error }, { status: 503 }) : layout.route(request),
  });
  return { state, rest };
}

describe('页面入口', () => {
  it('三种位置依次分段，段内照登记顺序，列出图标、实例名、所属插件与插件前端的宿主数据能力', async () => {
    const pages = [ROSTER, SETTINGS_PAGE, JOBS, NOTES, BOARD, RELATIONS];
    app = await renderApp(
      '/pages',
      {},
      {
        '/api/pages': { pages },
        '/api/plugins': { plugins: pages.map(page => pluginRow(page.instance, { displayName: `插件${page.title}` })) },
      },
    );
    expect(
      main()
        .getAllByRole('heading')
        .map(h => h.textContent),
    ).toEqual(['页面', '插件页面', '设置里的页面', '会话面板的页面']);
    const rows = main().getAllByRole('listitem');
    expect(rows.map(row => row.querySelector('a')?.getAttribute('href'))).toEqual([
      pagePath(JOBS),
      pagePath(BOARD),
      pagePath(RELATIONS),
      '/settings/p/zz-auth/auth',
      undefined,
      undefined,
    ]);
    const ordered = [JOBS, BOARD, RELATIONS, SETTINGS_PAGE, ROSTER, NOTES];
    rows.forEach((row, i) => {
      expect(row.querySelector('svg')).toBeTruthy();
      expect(row.textContent).toContain(`插件${ordered[i].title}`);
      expect(Boolean(within(row).queryByRole('button', { name: '固定到图标栏' }))).toBe(i < 3);
    });
    expect(rows[0].textContent).toContain('计划（night）');
    expect(rows[0].textContent).not.toContain('插件前端');
    expect(rows[1].textContent).toContain('插件前端，不申请宿主数据');
    expect(rows[4].textContent).toContain('插件前端，申请宿主数据：读会话树与状态、停止会话的回合');
    expect(main().getByText(/在会话右侧面板/)).toBeTruthy();
    await vi.waitFor(() => expect(rows[0].querySelector('svg')?.classList).toContain('lucide-clock'));
    fireEvent.click(main().getByRole('link', { name: '权限' }));
    expect(app.where()).toBe('/settings/p/zz-auth/auth');
  });

  it('「页面」没有左栏，再点不折叠，打开插件页面不占任何一区，返回与最近地址都是 /pages', async () => {
    app = await renderApp('/pages', {}, pageRest(layoutStore()));
    const entry = rail().getByRole('link', { name: '页面' });
    expect(entry.getAttribute('aria-current')).toBe('page');
    expect(screen.getAllByRole('navigation')).toHaveLength(1);
    fireEvent.click(entry);
    expect(document.querySelector('.shell')?.hasAttribute('data-left')).toBe(false);
    fireEvent.click(main().getByRole('link', { name: /计划（night）/ }));
    expect(app.where()).toBe(pagePath(JOBS));
    expect(
      rail()
        .getAllByRole('link')
        .some(link => link.hasAttribute('aria-current')),
    ).toBe(false);
    expect(entry.getAttribute('href')).toBe('/pages');
    expect(JSON.parse(sessionStorage.getItem('aalis.lastAddress') ?? '{}').pages).toBe('/pages');
    fireEvent.click(header('计划').getByRole('button', { name: '返回' }));
    expect(app.where()).toBe('/pages');
  });

  it('手机从第一层进入空的页面表，只显示空态，不列空段；页面撤下后的返回也到页面表', async () => {
    stubViewport(390);
    app = await renderApp('/', {});
    fireEvent.click(within(screen.getByRole('list', { name: '入口' })).getByRole('link', { name: '页面' }));
    expect(app.where()).toBe('/pages');
    expect(main().getByText('还没有插件登记页面')).toBeTruthy();
    expect(main().queryByRole('list')).toBeNull();
    fireEvent.click(header('页面').getByRole('button', { name: '返回' }));
    expect(app.where()).toBe('/');
    app.close();
    app = await renderApp(pagePath(JOBS), {});
    fireEvent.click(header('页面').getByRole('button', { name: '返回' }));
    expect(app.where()).toBe('/pages');
  });

  it('在列表里固定和取消，只有固定时能跳到外观里的快捷栏', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    app = await renderApp('/pages', {}, pageRest(layoutStore(), { '/api/pages': { pages: [JOBS] } }));
    const order = () => main().queryByRole('link', { name: '调整固定页面的顺序' });
    expect(order()).toBeNull();
    expect(main().getAllByRole('list')).toHaveLength(1);
    expect(main().queryByText(/在会话右侧面板/)).toBeNull();
    expect(main().getByText(JOBS.instance)).toBeTruthy();
    const pin = main().getByRole('button', { name: '固定到图标栏' });
    fireEvent.click(pin);
    await rail().findByRole('link', { name: '计划（night）' });
    expect(pin.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pin);
    await vi.waitFor(() => expect(order()).toBeNull());
    expect(posts('/api/layout').map(call => call.body)).toEqual([
      { op: 'pin', page: refOf(JOBS) },
      { op: 'unpin', page: refOf(JOBS) },
    ]);
    fireEvent.click(pin);
    fireEvent.click(await main().findByRole('link', { name: '调整固定页面的顺序' }));
    expect(app.where()).toBe('/settings/appearance#pinned');
    expect(scroll.mock.contexts).toContain(main().getByRole('region', { name: '快捷栏' }));
  });

  it('单独缺布局记录时照常列页面，原地只提示一次，重试成功后可以固定', async () => {
    const { state, rest } = failingLayout([], '暂时读不了');
    app = await renderApp('/pages', {}, rest);
    expect(main().getByText('布局记录没取到：暂时读不了')).toBeTruthy();
    expect(main().getByRole('link', { name: '计划（night）' })).toBeTruthy();
    expect(main().queryByRole('button', { name: /固定到图标栏|暂时读不了/ })).toBeNull();
    state.fail = false;
    fireEvent.click(main().getByRole('button', { name: '重试' }));
    await vi.waitFor(() => expect(main().getAllByRole('button', { name: '固定到图标栏' })).toHaveLength(2));
  });

  it('页面表和布局记录没取到各自写原因，可以原地重试，重取失败保留已显示的页面与固定记录', async () => {
    let fail = true;
    const layout = layoutStore({ pinned: [refOf(RELATIONS)] });
    app = await renderApp(
      '/pages',
      {},
      {
        '/api/pages': () => (fail ? Response.json({ error: '页面不可用' }, { status: 503 }) : { pages: [RELATIONS] }),
        '/api/layout': () => (fail ? Response.json({ error: '布局不可用' }, { status: 503 }) : layout.records),
      },
    );
    expect(main().getByText('页面没取到：页面不可用')).toBeTruthy();
    expect(main().getByText('布局记录没取到：布局不可用')).toBeTruthy();
    expect(main().queryByText('还没有插件登记页面')).toBeNull();
    expect(main().getAllByRole('button', { name: '重试' })).toHaveLength(2);
    fail = false;
    fireEvent.click(main().getAllByRole('button', { name: '重试' })[0]);
    await main().findByRole('link', { name: '调整固定页面的顺序' });
    expect(main().queryByRole('alert')).toBeNull();
    fail = true;
    act(() => admin().push({ type: 'plugins.changed' }));
    act(() => admin().push({ type: 'layout.changed' }));
    await main().findByText('页面没刷新成功：页面不可用');
    await main().findByText('布局记录没刷新成功：布局不可用');
    expect(main().getByRole('link', { name: /关系/ })).toBeTruthy();
    expect(main().getByRole('button', { name: '固定到图标栏' }).getAttribute('aria-pressed')).toBe('true');
  });
});

describe('固定到图标栏', () => {
  it('从标题栏固定与取消：按操作写入，图标栏跟着出现与消失；在固定的页面上它是当前项', async () => {
    const layout = layoutStore();
    app = await renderApp(pagePath(JOBS), {}, pageRest(layout));
    const pin = await header('计划').findByRole('button', { name: '固定到图标栏' });
    expect(railLinks()).toEqual(['会话', ...HOST_ENTRIES]);
    expect(rail().getByRole('link', { name: '会话' }).getAttribute('aria-current')).toBeNull();

    fireEvent.click(pin);
    await vi.waitFor(() => expect(railLinks()).toEqual(['会话', '计划（night）', ...HOST_ENTRIES]));
    expect(posts('/api/layout').map(call => call.body)).toEqual([{ op: 'pin', page: refOf(JOBS) }]);
    expect(pin.getAttribute('aria-pressed')).toBe('true');
    expect(rail().getByRole('link', { name: '计划（night）' }).getAttribute('aria-current')).toBe('page');

    fireEvent.click(pin);
    await vi.waitFor(() => expect(railLinks()).toEqual(['会话', ...HOST_ENTRIES]));
    expect(posts('/api/layout').at(-1)?.body).toEqual({ op: 'unpin', page: refOf(JOBS) });
  });

  it('写不进去时出错 Toast 写原因，固定的样子不变', async () => {
    const layout = layoutStore();
    app = await renderApp(
      pagePath(JOBS),
      {},
      pageRest(layout, {
        '/api/layout': (request: Parameters<typeof layout.route>[0]) =>
          request.method === 'POST'
            ? Response.json({ error: '最多 50 条，先取消一些' }, { status: 409 })
            : layout.route(request),
      }),
    );
    const pin = await header('计划').findByRole('button', { name: '固定到图标栏' });
    fireEvent.click(pin);
    expect((await screen.findByRole('alert')).textContent).toContain('固定失败：最多 50 条，先取消一些');
    expect(pin.getAttribute('aria-pressed')).toBe('false');
    expect(railLinks()).toEqual(['会话', ...HOST_ENTRIES]);
  });

  it('图标栏按记录的顺序列出登记着、位置为插件详情的页面；页面不在时图标不出现、记录保留，回来后出现', async () => {
    const layout = layoutStore({ pinned: [refOf(RELATIONS), refOf(SETTINGS_PAGE), refOf(JOBS)] });
    let pages = [JOBS, RELATIONS, SETTINGS_PAGE];
    app = await renderApp('/', {}, pageRest(layout, { '/api/pages': () => ({ pages }) }));
    await vi.waitFor(() => expect(railLinks()).toEqual(['会话', '关系', '计划（night）', ...HOST_ENTRIES]));
    expect(rail().getByRole('link', { name: '关系' }).getAttribute('href')).toBe(pagePath(RELATIONS));

    pages = [JOBS];
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(railLinks()).toEqual(['会话', '计划（night）', ...HOST_ENTRIES]));
    pages = [JOBS, RELATIONS];
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(railLinks()).toEqual(['会话', '关系', '计划（night）', ...HOST_ENTRIES]));
  });

  it('不认识的图标名用通用图标', async () => {
    const layout = layoutStore({ pinned: [refOf(RELATIONS), refOf(JOBS)] });
    app = await renderApp('/', {}, pageRest(layout));
    await vi.waitFor(() => expect(railLinks()).toEqual(['会话', '关系', '计划（night）', ...HOST_ENTRIES]));
    await vi.waitFor(() =>
      expect(rail().getByRole('link', { name: '计划（night）' }).querySelector('svg')?.classList).toContain(
        'lucide-clock',
      ),
    );
    expect(rail().getByRole('link', { name: '关系' }).querySelector('svg')?.classList).toContain('lucide-layout-grid');
  });

  it('layout.changed：别的设备改了记录，这里重取', async () => {
    const layout = layoutStore();
    app = await renderApp('/', {}, pageRest(layout));
    await vi.waitFor(() => expect(gets('/api/layout')).toBe(1));
    layout.records.pinned.push(refOf(RELATIONS));
    act(() => admin().push({ type: 'layout.changed' }));
    await vi.waitFor(() => expect(railLinks()).toEqual(['会话', '关系', ...HOST_ENTRIES]));
  });

  it('重取布局途中固定没写进去：照样换上别的设备改过的记录', async () => {
    const layout = layoutStore();
    let reads = 0;
    const reread = deferred<void>();
    app = await renderApp(
      pagePath(JOBS),
      {},
      pageRest(layout, {
        '/api/layout': async (request: Parameters<typeof layout.route>[0]) => {
          if (request.method === 'POST') return Response.json({ error: '存储服务不在' }, { status: 503 });
          if (++reads === 2) await reread.promise;
          return layout.route(request);
        },
      }),
    );
    const pin = await header('计划').findByRole('button', { name: '固定到图标栏' });
    layout.records.pinned.push(refOf(RELATIONS));
    act(() => admin().push({ type: 'layout.changed' }));
    await vi.waitFor(() => expect(reads).toBe(2));
    fireEvent.click(pin);
    expect((await screen.findByRole('alert')).textContent).toContain('固定失败：存储服务不在');
    reread.resolve();
    await vi.waitFor(() => expect(railLinks()).toEqual(['会话', '关系', ...HOST_ENTRIES]));
  });

  it('点「会话」回到刚才的会话地址；只有位置为插件详情的页面有「固定」', async () => {
    const layout = layoutStore({ pinned: [refOf(RELATIONS)] });
    app = await renderApp(
      '/s/a',
      { 'sessions/list': lists(() => [summary('a')]), 'session/subscribe': () => snapshot([]) },
      pageRest(layout),
    );
    fireEvent.click(await rail().findByRole('link', { name: '关系' }));
    expect(app.where()).toBe(pagePath(RELATIONS));
    expect(screen.queryByRole('navigation', { name: '会话' })).toBeNull();
    fireEvent.click(rail().getByRole('link', { name: '会话' }));
    expect(app.where()).toBe('/s/a');
    expect(rail().getByRole('link', { name: '会话' }).getAttribute('aria-current')).toBe('page');
  });

  it('布局记录没取到：「固定」写明原因，点它重试', async () => {
    const { state, rest } = failingLayout([]);
    app = await renderApp(pagePath(JOBS), {}, rest);
    const retry = await header('计划').findByRole('button', { name: /布局记录没取到：存储服务不在/ });
    state.fail = false;
    fireEvent.click(retry);
    expect(await header('计划').findByRole('button', { name: '固定到图标栏' })).toBeTruthy();
  });

  it('首页先收到固定记录，页面表到达后才在图标栏列出对应页面', async () => {
    const pages = deferred<unknown>();
    const rest = pageRest(layoutStore({ pinned: [refOf(JOBS)] }), { '/api/pages': () => pages.promise });
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, rest);
    expect(rail().queryByRole('link', { name: '计划（night）' })).toBeNull();
    await act(async () => pages.resolve({ pages: [JOBS] }));
    expect(await rail().findByRole('link', { name: '计划（night）' })).toBeTruthy();
  });

  it('布局记录没取到：首页的图标栏写明原因，点它重试', async () => {
    const { state, rest } = failingLayout();
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, rest);
    const retry = await rail().findByRole('button', { name: /固定的页面没取到：存储服务不在/ });
    state.fail = false;
    fireEvent.click(retry);
    expect(await rail().findByRole('link', { name: '计划（night）' })).toBeTruthy();
    expect(rail().queryByRole('button', { name: /没取到/ })).toBeNull();
  });

  it('布局记录没取到：手机第一层的固定区写出原因，带「重试」', async () => {
    stubViewport(390);
    const { state, rest } = failingLayout();
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, rest);
    const pinned = within(await screen.findByRole('region', { name: '固定的页面' }));
    expect((await pinned.findByRole('alert')).textContent).toContain('存储服务不在，布局记录读写不了');
    state.fail = false;
    fireEvent.click(pinned.getByRole('button', { name: '重试' }));
    expect(await pinned.findByRole('link', { name: /计划（night）/ })).toBeTruthy();
    expect(pinned.queryByRole('alert')).toBeNull();
  });

  it('页面表重取失败：打开着的页面与对话框里填了一半的表单不丢，图标栏照旧并写明没取到', async () => {
    let fail = false;
    const layout = layoutStore({ pinned: [refOf(JOBS)] });
    app = await renderApp(
      pagePath(JOBS),
      {},
      pageRest(layout, {
        '/api/pages': () =>
          fail ? Response.json({ error: '页面表读不了' }, { status: 500 }) : { pages: [JOBS, RELATIONS] },
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: '新建' }));
    fireEvent.change(within(screen.getByRole('dialog', { name: '新建' })).getByLabelText('名称'), {
      target: { value: '晨报' },
    });
    fail = true;
    act(() => admin().push({ type: 'plugins.changed' }));
    expect(await rail().findByRole('button', { name: /固定的页面没取到：页面表读不了/ })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '计划' }), '一次重取失败把打开着的页面卸掉了').toBeTruthy();
    expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('晨报');
    expect(railLinks()).toEqual(['会话', '计划（night）', ...HOST_ENTRIES]);
  });

  it('布局记录重取失败：图标栏留着上一次的固定项，并写明没取到', async () => {
    const { state, rest } = failingLayout();
    state.fail = false;
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, rest);
    await rail().findByRole('link', { name: '计划（night）' });
    state.fail = true;
    act(() => admin().push({ type: 'layout.changed' }));
    expect(await rail().findByRole('button', { name: /固定的页面没取到：存储服务不在/ })).toBeTruthy();
    expect(railLinks()).toEqual(['会话', '计划（night）', ...HOST_ENTRIES]);
  });

  it('实例与页面键拼起来一样的两个页面之间切换：进行中的动作不带到另一页', async () => {
    const pageOf = (instance: string, key: string, title: string): typeof JOBS => ({
      instance,
      key,
      title,
      placement: 'plugin',
      actions: { run: { label: '执行', effect: 'write', row: true } },
      content: [
        {
          type: 'table',
          id: 'list',
          rowKey: 'id',
          columns: [{ key: 'id', label: '编号', primary: true }],
          rowActions: [{ action: 'run' }],
        },
      ],
    });
    const first = pageOf('zz-a', 'bc', '甲');
    const second = pageOf('zz-ab', 'c', '乙');
    const layout = layoutStore({ pinned: [refOf(first), refOf(second)] });
    app = await renderApp(
      pagePath(first),
      {},
      {
        '/api/pages': { pages: [first, second] },
        '/api/layout': layout.route,
        [dataPath(first, 'list')]: data([{ id: 'r1' }]),
        [dataPath(second, 'list')]: data([{ id: 'r1' }]),
        [actionPath(first, 'run')]: () => new Promise(() => {}),
      },
    );
    const region = (name: string) => within(screen.getByRole('region', { name }));
    fireEvent.click(await region('甲').findByRole('button', { name: '执行' }));
    expect(region('甲').getByRole('status', { name: '进行中' })).toBeTruthy();
    fireEvent.click(rail().getByRole('link', { name: '乙' }));
    expect(await region('乙').findByRole('button', { name: '执行' })).toBeTruthy();
  });

  it('手机：没有图标栏，固定的页面列在第一层的会话列表上面，点进去占满一屏的是主区', async () => {
    stubViewport(390);
    const layout = layoutStore({ pinned: [refOf(JOBS)] });
    app = await renderApp('/', { 'sessions/list': lists(() => []) }, pageRest(layout));
    const pinned = within(await screen.findByRole('region', { name: '固定的页面' }));
    fireEvent.click(await pinned.findByRole('link', { name: /计划（night）/ }));
    expect(app.where()).toBe(pagePath(JOBS));
    expect((document.querySelector('[data-phone]') as HTMLElement).dataset.phone).toBe('main');
  });
});

describe('会话面板', () => {
  const sessions = [summary('a', { title: '整理周报' }), summary('b', { title: '读书笔记' })];
  const handlers = {
    'sessions/list': lists(() => sessions),
    'session/subscribe': ({ sessionId }: { sessionId: string }) =>
      snapshot([], { session: summary(sessionId, { title: sessionId === 'a' ? '整理周报' : '读书笔记' }) }),
    'session/config/get': () => ({ items: [] }),
  };
  const panel = () => within(screen.getByRole('complementary', { name: '会话面板' }));
  const tabs = () =>
    panel()
      .queryAllByRole('tab')
      .map(tab => tab.textContent);
  /** 点开「+」，回菜单里的各项 */
  const addMenu = async () => {
    fireEvent.click(await panel().findByRole('button', { name: '打开标签' }));
    return screen.getAllByRole('menuitem').map(item => item.textContent);
  };
  const notesPath = `/s/a/p/${NOTES.instance}/${NOTES.key}`;

  function panelRest(
    layout: ReturnType<typeof layoutStore>,
    applicable: Record<string, unknown[]>,
    extra: FakeRest = {},
  ) {
    return pageRest(layout, {
      '/api/session-pages?sessionId=a': () => ({ pages: applicable.a }),
      '/api/session-pages?sessionId=b': () => ({ pages: applicable.b }),
      [dataPath(NOTES, 'notes', { sessionId: 'a' })]: data([{ id: 'n1', text: '周一交' }]),
      [dataPath(NOTES, 'notes', { sessionId: 'b' })]: data([{ id: 'n2', text: '第三章' }]),
      [actionPath(NOTES, 'drop')]: {},
      ...extra,
    });
  }

  it('「+」里没东西时不出现：宿主标签都开着，也没有适用的插件页面', async () => {
    app = await renderApp('/s/a', handlers, panelRest(layoutStore(), { a: [] }));
    await vi.waitFor(() => expect(gets('/api/session-pages?sessionId=a')).toBe(1));
    expect(tabs()).toEqual(['设置']);
    expect(panel().queryByRole('button', { name: '打开标签' })).toBeNull();
  });

  it('插件标签默认不在表里：「+」按页面的先后列出适用的；打开后追加在末尾并切过去，数据源拿到当前会话；别的适用会话里也出现，不适用的会话里没有', async () => {
    const layout = layoutStore();
    app = await renderApp('/s/a', handlers, panelRest(layout, { a: [refOf(NOTES), refOf(FILES)], b: [refOf(NOTES)] }));
    expect(await addMenu()).toEqual(['笔记', '上传的文件']);
    fireEvent.click(screen.getByRole('menuitem', { name: '笔记' }));
    await vi.waitFor(() => expect(tabs()).toEqual(['设置', '笔记']));
    expect(posts('/api/layout').map(call => call.body)).toEqual([{ op: 'open-tab', tab: refOf(NOTES) }]);
    await vi.waitFor(() => expect(app?.where()).toBe(notesPath));
    expect(await panel().findByText('周一交')).toBeTruthy();
    expect(panel().queryByRole('button', { name: '固定到图标栏' })).toBeNull();
    expect(panel().getByRole('button', { name: '刷新' })).toBeTruthy();

    expect(await addMenu()).toEqual(['上传的文件']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    fireEvent.click(screen.getByRole('link', { name: /读书笔记/ }));
    await vi.waitFor(() => expect(tabs()).toEqual(['设置', '笔记']));
    fireEvent.click(panel().getByRole('tab', { name: '笔记' }));
    expect(await panel().findByText('第三章')).toBeTruthy();
    expect(panel().queryByRole('button', { name: '打开标签' })).toBeNull();
  });

  it('宿主标签与插件标签同一套：按表的顺序排，关着的进「+」，表里关着的在前、没进过表的按页面的先后在后；标签都关了时只剩「+」', async () => {
    const layout = layoutStore({
      panelTabs: [pageTab(FILES, false), hostTab('settings', false), hostTab('plan'), hostTab('usage')],
    });
    app = await renderApp('/s/a', handlers, panelRest(layout, { a: [refOf(NOTES), refOf(FILES)] }));
    expect(await addMenu()).toEqual(['上传的文件', '设置', '笔记']);
    expect(tabs()).toEqual([]);
    expect(panel().queryByRole('tabpanel')).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '设置' }));
    await vi.waitFor(() => expect(tabs()).toEqual(['设置']));
    expect(posts('/api/layout').map(call => call.body)).toEqual([{ op: 'open-tab', tab: { host: 'settings' } }]);
    await vi.waitFor(() => expect(app?.where()).toBe('/s/a/settings'));
    expect(await panel().findByText('这个会话没有可以设置的项')).toBeTruthy();
  });

  it('「+」里与宿主标签同名的插件页面各是一项：不报重复，点哪项开哪个', async () => {
    const twin = { ...NOTES, title: '设置' };
    const errors = vi.spyOn(console, 'error');
    const layout = layoutStore({ panelTabs: [hostTab('plan'), hostTab('settings', false), hostTab('usage')] });
    app = await renderApp('/s/a', handlers, {
      ...panelRest(layout, { a: [refOf(twin)] }),
      '/api/pages': { pages: [twin] },
    });
    expect(await addMenu()).toEqual(['设置', '设置']);
    expect(errors.mock.calls.flat().join('\n')).not.toMatch(/same key/);
    fireEvent.click(screen.getAllByRole('menuitem')[1]);
    await vi.waitFor(() => expect(app?.where()).toBe(notesPath));
    expect(tabs()).toEqual(['设置']);
  });

  it('写不进去时出错 Toast 写原因，不切过去，标签栏不变', async () => {
    const layout = layoutStore();
    app = await renderApp(
      '/s/a',
      handlers,
      panelRest(
        layout,
        { a: [refOf(NOTES)] },
        {
          '/api/layout': (request: Parameters<typeof layout.route>[0]) =>
            request.method === 'POST'
              ? Response.json({ error: '会话面板最多记 50 个标签' }, { status: 409 })
              : layout.route(request),
        },
      ),
    );
    await addMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: '笔记' }));
    expect((await screen.findByRole('alert')).textContent).toContain('打开标签失败：会话面板最多记 50 个标签');
    expect(app.where()).toBe('/s/a');
    expect(tabs()).toEqual(['设置']);
  });

  it.each([true, false])('打开笔记期间转向文件，笔记的回执不抢回当前标签，文件标签已开为 %s', async open => {
    const layout = layoutStore({ panelTabs: [...hostTabs(), pageTab(FILES, open)] });
    const writes = open ? [deferred()] : [deferred(), deferred()];
    const filesPath = `/s/a/p/${FILES.instance}/${FILES.key}`;
    app = await renderApp(
      '/s/a',
      handlers,
      panelRest(
        layout,
        { a: [refOf(NOTES), refOf(FILES)] },
        {
          '/api/layout': async (request: FakeRequest) => {
            if (request.method === 'POST') await writes[posts('/api/layout').length - 1].promise;
            return layout.route(request);
          },
          [dataPath(FILES, 'files', { sessionId: 'a' })]: data([]),
        },
      ),
    );
    await addMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: '笔记' }));
    if (!open) await addMenu();
    fireEvent.click(screen.getByRole(open ? 'tab' : 'menuitem', { name: '上传的文件' }));
    expect(posts('/api/layout')).toHaveLength(open ? 1 : 2);
    const [first, second] = writes;
    await act(async () => first.resolve());
    if (second) {
      expect(app.where()).toBe('/s/a');
      await act(async () => second.resolve());
    }
    expect(app.where()).toBe(filesPath);
  });

  it('写入还没回来就切到别的会话：回来后不把人拉回原来的会话', async () => {
    const layout = layoutStore();
    let release: () => void = () => {};
    app = await renderApp(
      '/s/a',
      handlers,
      panelRest(
        layout,
        { a: [refOf(NOTES)], b: [] },
        {
          '/api/layout': (request: Parameters<typeof layout.route>[0]) =>
            request.method === 'GET'
              ? layout.route(request)
              : new Promise(resolve => {
                  release = () => resolve(layout.route(request));
                }),
        },
      ),
    );
    await addMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: '笔记' }));
    await vi.waitFor(() => expect(posts('/api/layout')).toHaveLength(1));
    fireEvent.click(screen.getByRole('link', { name: /读书笔记/ }));
    await vi.waitFor(() => expect(app?.where()).toBe('/s/b'));
    await act(async () => release());
    await vi.waitFor(() => expect(gets('/api/session-pages?sessionId=b')).toBeGreaterThan(0));
    expect(app.where()).toBe('/s/b');
    app.back();
    expect(app.where(), '切换会话那一条历史被替换掉了').toBe('/s/a');
  });

  it('面板所属的插件停用：标签栏末尾留着「已停用」，内容是占位并链到插件详情，关掉回会话；插件回来后回到原位', async () => {
    let pages = [JOBS, RELATIONS, SETTINGS_PAGE, NOTES, FILES];
    const layout = layoutStore({ panelTabs: [...hostTabs(), pageTab(NOTES)] });
    app = await renderApp(
      notesPath,
      handlers,
      panelRest(layout, { a: [refOf(NOTES)] }, { '/api/pages': () => ({ pages }) }),
    );
    await panel().findByText('周一交');
    pages = pages.filter(page => page !== NOTES);
    act(() => admin().push({ type: 'plugins.changed' }));
    expect(await panel().findByText('这个页面所属的插件已停用')).toBeTruthy();
    expect(tabs()).toEqual(['设置', '已停用']);
    expect(panel().getByRole('tab', { name: '已停用' }).getAttribute('aria-selected')).toBe('true');
    expect(panel().getByRole('link', { name: '去插件详情' }).getAttribute('href')).toBe(`/plugins/${NOTES.instance}`);
    expect(app.where()).toBe(notesPath);

    pages = [...pages, NOTES];
    act(() => admin().push({ type: 'plugins.changed' }));
    expect(await panel().findByText('周一交')).toBeTruthy();
    expect(tabs()).toEqual(['设置', '笔记']);

    pages = pages.filter(page => page !== NOTES);
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() =>
      expect(panelClosers().map(button => button.getAttribute('aria-label'))).toEqual(['关闭「已停用」']),
    );
    fireEvent.click(panelClosers()[0] as HTMLElement);
    await vi.waitFor(() => expect(app?.where()).toBe('/s/a'));
    expect(posts('/api/layout').map(call => call.body)).toEqual([{ op: 'close-tab', tab: refOf(NOTES) }]);
  });

  it('会话面板里的页面：刷新在标签栏里，不另占一行，按了整页重取；宿主自己的标签没有刷新', async () => {
    const layout = layoutStore({ panelTabs: [...hostTabs(), pageTab(NOTES)] });
    app = await renderApp(notesPath, handlers, panelRest(layout, { a: [refOf(NOTES)] }));
    await panel().findByText('周一交');
    const count = () => gets(dataPath(NOTES, 'notes', { sessionId: 'a' }));
    expect(within(panel().getByRole('tabpanel')).queryByRole('button', { name: '刷新' })).toBeNull();
    fireEvent.click(panel().getByRole('button', { name: '刷新' }));
    await vi.waitFor(() => expect(count()).toBe(2));

    fireEvent.click(panel().getByRole('tab', { name: '设置' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/s/a/settings'));
    expect(panel().queryByRole('button', { name: '刷新' })).toBeNull();
  });

  it('行动作带上当前会话；关闭按钮只关当前标签，关了留在表里标为关、进「+」，回到第一个标签；再打开回到原位', async () => {
    const layout = layoutStore({ panelTabs: [hostTab('plan'), pageTab(NOTES), hostTab('settings'), hostTab('usage')] });
    app = await renderApp(notesPath, handlers, panelRest(layout, { a: [refOf(NOTES), refOf(FILES)] }));
    await panel().findByText('周一交');
    expect(tabs()).toEqual(['笔记', '设置']);
    const closeButtons = () => panelClosers().map(button => button.getAttribute('aria-label'));
    expect(closeButtons()).toEqual(['关闭「笔记」']);
    fireEvent.click(panel().getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除？' })).getByRole('button', { name: '删除' }));
    await vi.waitFor(() => expect(posts(actionPath(NOTES, 'drop'))).toHaveLength(1));
    expect(posts(actionPath(NOTES, 'drop'))[0].body).toEqual({ sessionId: 'a', rowKey: 'n1' });

    fireEvent.keyDown(panel().getByRole('tab', { name: '笔记' }), { key: 'Delete' });
    await vi.waitFor(() => expect(tabs()).toEqual(['设置']));
    expect(posts('/api/layout').map(call => call.body)).toEqual([{ op: 'close-tab', tab: refOf(NOTES) }]);
    await vi.waitFor(() => expect(app?.where()).toBe('/s/a'));
    expect(closeButtons()).toEqual(['关闭「设置」']);
    expect(await addMenu()).toEqual(['笔记', '上传的文件']);
    fireEvent.click(screen.getByRole('menuitem', { name: '笔记' }));
    await vi.waitFor(() => expect(tabs()).toEqual(['笔记', '设置']));
    expect(posts('/api/layout').at(-1)?.body).toEqual({ op: 'open-tab', tab: refOf(NOTES) });
    await vi.waitFor(() => expect(app?.where()).toBe(notesPath));
  });

  it('适用的页面没取到：「+」旁写明原因、点按重试，关着的宿主标签照样能从「+」打开', async () => {
    let fail = true;
    const layout = layoutStore({ panelTabs: [hostTab('plan'), hostTab('settings', false), hostTab('usage')] });
    app = await renderApp(
      '/s/a',
      handlers,
      panelRest(
        layout,
        { a: [refOf(NOTES)] },
        {
          '/api/session-pages?sessionId=a': () =>
            fail ? Response.json({ error: '会话服务不在' }, { status: 503 }) : { pages: [refOf(NOTES)] },
        },
      ),
    );
    const retry = await panel().findByRole('button', { name: '面板的标签没取全：会话服务不在（点按重试）' });
    expect(await addMenu()).toEqual(['设置']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fail = false;
    fireEvent.click(retry);
    await vi.waitFor(() => expect(panel().queryByRole('button', { name: /没取全/ })).toBeNull());
    expect(await addMenu()).toEqual(['设置', '笔记']);
  });

  it('布局记录没取到：宿主的标签按都开着显示，「+」旁写明原因、点按重试', async () => {
    let fail = true;
    const layout = layoutStore({ panelTabs: [hostTab('plan'), hostTab('settings', false), hostTab('usage')] });
    app = await renderApp(
      '/s/a',
      handlers,
      panelRest(
        layout,
        { a: [] },
        {
          '/api/layout': (request: Parameters<typeof layout.route>[0]) =>
            fail ? Response.json({ error: '存储服务不在，布局记录读写不了' }, { status: 503 }) : layout.route(request),
        },
      ),
    );
    const retry = await panel().findByRole('button', { name: /面板的标签没取全：存储服务不在/ });
    expect(tabs()).toEqual(['设置']);
    fail = false;
    fireEvent.click(retry);
    await vi.waitFor(() => expect(tabs()).toEqual([]));
    expect(await addMenu()).toEqual(['设置']);
  });

  it('适用与否重取：插件启停、适用与否随会话而定的会话面板页不带会话或带本会话的 invalidate、重连；别的会话的与适用于全部会话的页面的 invalidate 不重取', async () => {
    const layout = layoutStore({ panelTabs: [...hostTabs(), pageTab(NOTES)] });
    const applicable: Record<string, unknown[]> = { a: [] };
    const everywhere: DeclarativePageView = {
      instance: 'zz-everywhere',
      key: 'everywhere',
      title: '到处',
      placement: 'session',
      content: [{ type: 'markdown', id: 'about' }],
    };
    app = await renderApp(
      '/s/a',
      handlers,
      panelRest(layout, applicable, {
        '/api/pages': { pages: [JOBS, RELATIONS, SETTINGS_PAGE, NOTES, FILES, everywhere] },
      }),
    );
    const count = () => gets('/api/session-pages?sessionId=a');
    await vi.waitFor(() => expect(count()).toBe(1));
    expect(tabs()).toEqual(['设置']);

    applicable.a = [refOf(NOTES)];
    act(() => admin().push({ type: 'page.invalidate', instance: NOTES.instance, pageKey: NOTES.key, sessionId: 'b' }));
    act(() => admin().push({ type: 'page.invalidate', instance: JOBS.instance, pageKey: JOBS.key }));
    act(() => admin().push({ type: 'page.invalidate', instance: everywhere.instance, pageKey: everywhere.key }));
    act(() => admin().push({ type: 'page.invalidate', instance: NOTES.instance, pageKey: NOTES.key, sessionId: 'a' }));
    await vi.waitFor(() => expect(tabs()).toEqual(['设置', '笔记']));
    expect(count()).toBe(2);

    act(() => admin().push({ type: 'page.invalidate', instance: FILES.instance, pageKey: FILES.key }));
    await vi.waitFor(() => expect(count()).toBe(3));
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(count()).toBe(4));
    act(() => admin().drop());
    act(() => FakeWebSocket.at('/admin').open());
    await vi.waitFor(() => expect(count()).toBe(5));
  });

  it('带会话的 page.invalidate 只让打开着这个会话的面板重取', async () => {
    const layout = layoutStore({ panelTabs: [...hostTabs(), pageTab(NOTES)] });
    app = await renderApp(notesPath, handlers, panelRest(layout, { a: [refOf(NOTES)] }));
    await panel().findByText('周一交');
    const count = () => gets(dataPath(NOTES, 'notes', { sessionId: 'a' }));
    expect(count()).toBe(1);
    act(() => admin().push({ type: 'page.invalidate', instance: NOTES.instance, pageKey: NOTES.key, sessionId: 'b' }));
    act(() => admin().push({ type: 'page.invalidate', instance: NOTES.instance, pageKey: NOTES.key, sessionId: 'a' }));
    await vi.waitFor(() => expect(count()).toBe(2));
  });
});

it('先关「计划」再关「设置」，先发出的布局写入回执不能把设置重新打开', async () => {
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  const layout = (plan: boolean, settings: boolean) => ({
    pinned: [],
    panelTabs: [hostTab('plan', plan), hostTab('settings', settings)],
  });
  let writes = 0;
  app = await renderApp(
    '/settings/appearance',
    {},
    {
      '/api/layout': (req: FakeRequest) =>
        req.method === 'GET' ? layout(true, true) : (++writes === 1 ? first : second).promise,
    },
  );
  const settings = await screen.findByRole('switch', { name: '显示设置' });
  act(() => FakeWebSocket.at('/admin').drop());
  fireEvent.click(screen.getByRole('switch', { name: '显示计划' }));
  fireEvent.click(settings);
  expect(writes).toBe(2);
  await act(async () => second.resolve(layout(false, false)));
  expect(settings.getAttribute('aria-checked')).toBe('false');
  await act(async () => first.resolve(layout(false, true)));
  expect(settings.getAttribute('aria-checked')).toBe('false');
});

it.each([
  { pinned: [null], panelTabs: [] },
  { pinned: [{}], panelTabs: [] },
  { pinned: [{ instance: 'zz' }], panelTabs: [] },
  { pinned: [], panelTabs: [null] },
  { pinned: [], panelTabs: [{ open: true }] },
  { pinned: [], panelTabs: [{ open: true, tab: { host: 3 } }] },
  { pinned: [], panelTabs: [{ open: true, tab: { pageKey: 'zz' } }] },
  { pinned: [], panelTabs: [{ open: 1, tab: { host: 'settings' } }] },
])('布局记录不完整时提示取数失败，仍能使用会话页 %#', async layout => {
  const pending = deferred<unknown>();
  app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) }, { '/api/layout': () => pending.promise });
  const input = await screen.findByRole('textbox', { name: '消息' });
  await act(async () => pending.resolve(layout));
  expect(input.isConnected).toBe(true);
  expect(rail().getByRole('button', { name: /布局记录的回应不是预期的形状/ })).toBeTruthy();
  expect(
    rail()
      .getByText(/布局记录的回应不是预期的形状/)
      .getAttribute('aria-live'),
  ).toBe('polite');
});

it.each(['成功', '失败'])('固定成功后，先发起的布局读取%s都不影响已固定的页面', async outcome => {
  const old = deferred<unknown>();
  const page: DeclarativePageView = { instance: 'zz', key: 'demo', title: '示例', placement: 'plugin', content: [] };
  const layout = { pinned: [], panelTabs: hostTabs() };
  let count = 0;
  app = await renderApp(
    pagePath(page),
    {},
    {
      '/api/pages': { pages: [page] },
      '/api/layout': (r: FakeRequest) =>
        r.method === 'POST' ? { ...layout, pinned: [refOf(page)] } : ++count === 1 ? layout : old.promise,
    },
  );
  await act(async () => admin().push({ type: 'layout.changed' }));
  expect(count).toBe(2);
  const pin = screen.getByRole('button', { name: '固定到图标栏' });
  await act(async () => fireEvent.click(pin));
  expect(pin.getAttribute('aria-pressed')).toBe('true');
  await act(async () =>
    old.resolve(outcome === '成功' ? layout : Response.json({ error: '取不到布局' }, { status: 500 })),
  );
  expect(screen.queryByText(/取不到布局/)).toBeNull();
  expect(screen.getByRole('button', { name: '固定到图标栏' }).getAttribute('aria-pressed')).toBe('true');
});

it.each([true, false])('运行状况直达会话后台，按标签开关决定是否写入布局，已打开为 %s', async open => {
  const panelTabs = hostTabs();
  for (const t of panelTabs) if (t.tab.host === 'background') t.open = open;
  const job = summary('s1', { title: '整理周报', background: 1 });
  app = await renderApp(
    '/health',
    {
      'sessions/list': lists(p => (p.background || (!p.parentId && !p.archived) ? [job] : [])),
      'background/list': () => ({ tasks: [backgroundTask('job')] }),
      'session/subscribe': () => snapshot([], { session: job }),
      'session/config/get': () => ({ items: [] }),
    },
    {
      '/api/platforms': { platforms: [] },
      '/api/plugins': {
        plugins: [pluginRow('zz-session', { providing: { 'session-protocol': 1 } })],
        secretRefCounts: {},
      },
      '/api/layout': layoutStore({ panelTabs }).route,
    },
  );
  const link = await main().findByRole('link', { name: /整理周报/ });
  for (const options of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    document.addEventListener('click', e => e.preventDefault(), { once: true });
    fireEvent.click(link, options);
  }
  await act(async () => {});
  expect(posts('/api/layout')).toEqual([]);
  expect(app.where()).toBe('/health');
  fireEvent.click(link);
  await act(async () => {});
  expect(posts('/api/layout').map(r => r.body)).toEqual(open ? [] : [{ op: 'open-tab', tab: { host: 'background' } }]);
  expect(app.where()).toBe('/s/s1/background');
  expect(screen.queryByRole('tab', { selected: true })?.textContent).toBe('后台');
});

it('地址栏访问关闭的后台标签只回退到可用标签，不写布局', async () => {
  app = await renderApp(
    '/s/s1/background',
    {
      'session/subscribe': () => snapshot([]),
      'background/list': () => ({ tasks: [backgroundTask('job')] }),
    },
    { '/api/layout': layoutStore({ panelTabs: [hostTab('settings'), hostTab('background', false)] }).route },
  );
  expect(screen.getByRole('tab', { selected: true }).textContent).toBe('设置');
  expect(posts('/api/layout')).toEqual([]);
});

it.each([
  { target: NOTES, refresh: false },
  { target: JOBS, refresh: false },
  { target: NOTES, refresh: true },
  { target: JOBS, refresh: true },
])('页面表晚到时仅按条件会话面板的失效通知更新标签，页面为 $target.key，重取为 $refresh', async ({
  target,
  refresh,
}) => {
  let waiting = !refresh;
  const pending = deferred<unknown>();
  let applicable = false;
  const path = '/api/session-pages?sessionId=s1';
  app = await renderApp(
    '/s/s1',
    {
      'sessions/list': lists(() => [summary('s1')]),
      'session/subscribe': () => snapshot([]),
      'session/config/get': () => ({ items: [] }),
    },
    {
      '/api/layout': { pinned: [], panelTabs: [...hostTabs(), pageTab(NOTES)] },
      '/api/pages': () => (waiting ? pending.promise : { pages: [] }),
      [path]: () => ({ pages: applicable ? [refOf(NOTES)] : [] }),
    },
  );
  if (refresh) {
    waiting = true;
    await act(async () => admin().push({ type: 'plugins.changed' }));
  }
  const initial = refresh ? 2 : 1;
  expect(gets(path)).toBe(initial);
  applicable = true;
  await act(async () =>
    admin().push({
      type: 'page.invalidate',
      instance: target.instance,
      pageKey: target.key,
      sessionId: 's1',
    }),
  );
  await act(async () => pending.resolve({ pages: [NOTES, JOBS] }));
  expect(gets(path)).toBe(target === NOTES ? initial + 1 : initial);
  expect(screen.getAllByRole('tab').some(tab => tab.textContent === '笔记')).toBe(target === NOTES);
});
