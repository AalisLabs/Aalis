// @vitest-environment jsdom

import { act, fireEvent, screen, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionInputFields, DeclarativePageView } from '../../packages/api-webui/src/index.js';
import { Cell } from '../../packages/plugin-webui-client/src/pages/cells.js';
import { expectProcessTimeZoneDistinct } from '../fixtures/process-time-zone.js';
import { deferred } from '../helpers/deferred.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  choose,
  type FakeRest,
  type Harness,
  language,
  main,
  optionsOf,
  pluginRow,
  renderApp,
  restCalls,
  setupDesktop,
  setupDialogs,
} from './harness.js';
import {
  actionPath,
  data,
  dataPath,
  JOB_ROWS,
  JOBS,
  layoutStore,
  pagePath,
  RELATIONS,
  refOf,
  SETTINGS_PAGE,
} from './pages.js';

// ════════════════════════════════════════════════════════════
// 声明式页面：/p/:instance/:pageKey 的标题栏（标题、实例名、刷新、固定）；四样组件按声明取数并显示，单元格按显示种类；
// 表格在客户端排序与搜索，行动作按 visibleWhen 显示；带详情的表选中后在详情里看，
// 选中写进地址；动作按 effect 推出按钮与确认，带输入的弹表单（行动作按行预填）；收到 page.invalidate、手动刷新与每次管理连接建立后重取；
// 一块取数失败只影响这一块；页面所属的插件停用时显示占位，回来后自动回到原页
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

const SUMMARY = [
  { label: '任务数', value: 2 },
  { label: '最近一次', value: '周报' },
];

/** 定时任务页的 REST：页面表、布局记录、各组件的数据；extra 覆盖或补充 */
function jobsRest(extra: FakeRest = {}): FakeRest {
  return {
    '/api/pages': { pages: [JOBS, RELATIONS, SETTINGS_PAGE] },
    '/api/layout': layoutStore().route,
    [dataPath(JOBS, 'summary')]: data(SUMMARY),
    [dataPath(JOBS, 'list')]: data(JOB_ROWS),
    [dataPath(JOBS, 'log', { rowKey: '周报' })]: data('上周一 **成功**'),
    ...extra,
  };
}

const page = () => within(screen.getByRole('region', { name: '计划' }));
/** 页面的标题栏 */
const header = () => within(page().getByRole('heading', { name: '计划' }).closest('header') as HTMLElement);
const table = () => within(page().getByRole('table', { name: '计划' }));
const rowOf = (name: string) => within(table().getByText(name).closest('tr') as HTMLElement);
const gets = (path: string) => restCalls().filter(call => call.method === 'GET' && call.path === path).length;
const posts = (path: string) => restCalls().filter(call => call.method === 'POST' && call.path === path);
const admin = () => FakeWebSocket.at('/admin');

describe('标题栏与取数', () => {
  it('标题、实例名、刷新与固定；概况、表格与按钮组按声明取数显示', async () => {
    app = await renderApp(pagePath(JOBS), {}, jobsRest());
    expect(await page().findByText('任务数')).toBeTruthy();
    expect(header().getByText('night')).toBeTruthy();
    expect(header().getByRole('button', { name: '刷新' })).toBeTruthy();
    expect(header().getByRole('button', { name: '固定到图标栏' }).getAttribute('aria-pressed')).toBe('false');

    expect(page().getByText('概况')).toBeTruthy();
    expect(page().getByText('2').closest('dd')).toBeTruthy();
    expect(await table().findByText('周报')).toBeTruthy();
    expect(page().getByRole('button', { name: '新建' })).toBeTruthy();
    expect(page().getByRole('button', { name: '清空' }).dataset.danger).toBe('true');
    expect(gets(dataPath(JOBS, 'summary'))).toBe(1);
    expect(gets(dataPath(JOBS, 'list'))).toBe(1);
  });

  it('地址里的页面不在页面表里（插件停用）时显示占位，链到插件详情；页面重新登记后自动回到原页', async () => {
    let pages = [RELATIONS];
    app = await renderApp(pagePath(JOBS), {}, jobsRest({ '/api/pages': () => ({ pages }) }));
    expect(await screen.findByText('这个页面所属的插件已停用')).toBeTruthy();
    expect(screen.getByRole('link', { name: '去插件详情' }).getAttribute('href')).toBe('/plugins/zz-jobs%3Anight');
    pages = [JOBS];
    act(() => admin().push({ type: 'plugins.changed' }));
    await screen.findByRole('region', { name: '计划' });
    expect(await page().findByText('任务数')).toBeTruthy();
    expect(app.where()).toBe(pagePath(JOBS));
    pages = [];
    act(() => admin().push({ type: 'plugins.changed' }));
    expect(await screen.findByText('这个页面所属的插件已停用')).toBeTruthy();
  });

  it('设置里的一节不在 /p/ 下显示', async () => {
    app = await renderApp(pagePath(SETTINGS_PAGE), {}, jobsRest());
    expect(await screen.findByText('这个页面所属的插件已停用')).toBeTruthy();
    expect(restCalls().some(call => call.path.includes('/data/'))).toBe(false);
  });

  it('页面表没取到：主区写明原因，可以重试', async () => {
    let fail = true;
    app = await renderApp(
      pagePath(JOBS),
      {},
      jobsRest({
        '/api/pages': () => (fail ? Response.json({ error: '页面表读不了' }, { status: 500 }) : { pages: [JOBS] }),
      }),
    );
    expect(await screen.findByText('页面表读不了')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByRole('region', { name: '计划' });
    expect(await page().findByText('任务数')).toBeTruthy();
  });
});

describe('重取', () => {
  it('page.invalidate：带组件 id 只重取这个组件，不带的整页重取，别的页面不重取；手动刷新与重连都整页重取', async () => {
    app = await renderApp(pagePath(JOBS), {}, jobsRest());
    await table().findByText('周报');
    const counts = () => [gets(dataPath(JOBS, 'summary')), gets(dataPath(JOBS, 'list'))];
    expect(counts()).toEqual([1, 1]);

    act(() => admin().push({ type: 'page.invalidate', instance: JOBS.instance, pageKey: 'jobs', componentId: 'list' }));
    await vi.waitFor(() => expect(counts()).toEqual([1, 2]));
    act(() => admin().push({ type: 'page.invalidate', instance: JOBS.instance, pageKey: 'jobs' }));
    await vi.waitFor(() => expect(counts()).toEqual([2, 3]));
    act(() => admin().push({ type: 'page.invalidate', instance: 'zz-jobs', pageKey: 'jobs' }));
    act(() => admin().push({ type: 'page.invalidate', instance: JOBS.instance, pageKey: 'graph' }));
    act(() =>
      admin().push({ type: 'page.invalidate', instance: JOBS.instance, pageKey: 'jobs', sessionId: 'someone' }),
    );

    fireEvent.click(header().getByRole('button', { name: '刷新' }));
    await vi.waitFor(() => expect(counts()).toEqual([3, 4]));

    act(() => admin().drop());
    act(() => FakeWebSocket.at('/admin').open());
    await vi.waitFor(() => expect(counts()).toEqual([4, 5]));
  });

  it('一块取数失败只影响这一块：写明原因、可以重试、可以看页面所属实例的日志，别的块照常', async () => {
    let fail = true;
    app = await renderApp(
      pagePath(JOBS),
      {},
      jobsRest({
        [dataPath(JOBS, 'summary')]: () =>
          fail ? Response.json({ error: '数据源 summary 返回的数据不对' }, { status: 500 }) : data(SUMMARY),
      }),
    );
    const alert = await page().findByRole('alert');
    expect(alert.textContent).toContain('数据源 summary 返回的数据不对');
    expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-jobs%3Anight',
    );
    expect(await table().findByText('周报')).toBeTruthy();
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(await page().findByText('任务数')).toBeTruthy();
    expect(page().queryByRole('alert')).toBeNull();
  });
});

describe('表格', () => {
  it('行动作只剩删除时从更多菜单操作，没有可见动作时不显示菜单', async () => {
    const jobs: typeof JOBS = {
      ...JOBS,
      content: [
        {
          type: 'table',
          id: 'list',
          rowKey: 'name',
          columns: [{ key: 'name', label: '名称' }],
          rowActions: [{ action: 'remove', visibleWhen: 'pausable' }],
        },
      ],
    };
    app = await renderApp(pagePath(jobs), {}, jobsRest({ '/api/pages': { pages: [jobs] } }));
    await table().findByText('周报');
    expect(rowOf('备份').queryByRole('button', { name: '更多' })).toBeNull();
    fireEvent.click(rowOf('周报').getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '删除' }).dataset.danger).toBe('true');
  });

  it('行动作：第一个不是 destructive 的是文字按钮，其余进「更多」，窄时全部进「更多」；visibleWhen 为假的不显示', async () => {
    app = await renderApp(pagePath(JOBS), {}, jobsRest());
    await table().findByText('周报');
    const weekly = rowOf('周报');
    const wide = weekly.getByText('执行').closest('[data-wide]') as HTMLElement;
    expect(within(wide).getByRole('button', { name: '执行' })).toBeTruthy();

    const menuItems = (scope: HTMLElement) => {
      fireEvent.click(within(scope).getByRole('button', { name: '更多' }));
      const items = screen.getAllByRole('menuitem').map(item => [item.textContent, item.dataset.danger ?? null]);
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      return items;
    };
    const wideMenu = weekly.getAllByRole('button', { name: '更多' })[0].closest('[data-wide]') as HTMLElement;
    expect(menuItems(wideMenu)).toEqual([
      ['暂停', null],
      ['编辑', null],
      ['删除', 'true'],
    ]);
    const narrow = (row: typeof weekly) =>
      row
        .getAllByRole('button', { name: '更多' })
        .find(button => button.closest('[data-narrow]'))
        ?.closest('[data-narrow]') as HTMLElement;
    expect(menuItems(narrow(weekly))).toEqual([
      ['执行', null],
      ['暂停', null],
      ['编辑', null],
      ['删除', 'true'],
    ]);
    expect(menuItems(narrow(rowOf('备份'))).map(([label]) => label)).toEqual(['执行', '编辑', '删除']);
  });

  it('列：primary 的标出（窄时只留它们）；数字右对齐、按千位分组；状态按 state 着色', async () => {
    app = await renderApp(pagePath(JOBS), {}, jobsRest());
    await table().findByText('周报');
    const headers = table().getAllByRole('columnheader');
    expect(headers.map(h => [h.textContent, h.dataset.primary ?? null])).toEqual([
      ['名称', 'true'],
      ['间隔', null],
      ['状态', 'true'],
      ['操作', null],
    ]);
    expect(rowOf('周报').getByText('3,600').closest('td')?.dataset.numeric).toBe('true');
    expect(rowOf('备份').getByText('执行中').closest('[data-state]')?.getAttribute('data-state')).toBe('running');
  });

  it('同一列的数字按这一列最多的小数位补齐（最多 3 位），整数列照旧', async () => {
    const COSTS: typeof JOBS = {
      ...JOBS,
      actions: {},
      content: [
        {
          type: 'table',
          id: 'list',
          rowKey: 'name',
          columns: [
            { key: 'name', label: '名称' },
            { key: 'tokens', label: '输入' },
            { key: 'cost', label: '费用' },
            { key: 'ratio', label: '比例' },
          ],
        },
      ],
    };
    const rows = [
      { name: '一', tokens: 1200, cost: 1.5, ratio: 0.12345 },
      { name: '二', tokens: 80, cost: 1.83, ratio: 2 },
      { name: '三', tokens: 5, cost: 2, ratio: null },
    ];
    app = await renderApp(
      pagePath(COSTS),
      {},
      jobsRest({ '/api/pages': { pages: [COSTS] }, [dataPath(COSTS, 'list')]: data(rows) }),
    );
    await table().findByText('一');
    const shown = (name: string) =>
      rowOf(name)
        .getAllByRole('cell')
        .slice(1)
        .map(cell => cell.textContent);
    expect(shown('一')).toEqual(['1,200', '1.50', '0.123']);
    expect(shown('二')).toEqual(['80', '1.83', '2.000']);
    expect(shown('三')).toEqual(['5', '2.00', '']);
  });

  it('真假按界面的语言写：中文界面是、否，英文界面 Yes、No', async () => {
    const FLAGS: typeof JOBS = {
      ...JOBS,
      actions: {},
      content: [
        {
          type: 'table',
          id: 'list',
          rowKey: 'name',
          columns: [
            { key: 'name', label: '名称' },
            { key: 'on', label: '开着' },
          ],
        },
      ],
    };
    const rest = (extra: FakeRest = {}) =>
      jobsRest({
        '/api/pages': { pages: [FLAGS] },
        [dataPath(FLAGS, 'list')]: data([
          { name: '一', on: true },
          { name: '二', on: false },
        ]),
        ...extra,
      });
    const shown = async () => {
      await table().findByText('一');
      return ['一', '二'].map(name => rowOf(name).getAllByRole('cell')[1].textContent);
    };
    app = await renderApp(pagePath(FLAGS), {}, rest());
    expect(await shown()).toEqual(['是', '否']);
    app.close();
    app = await renderApp(pagePath(FLAGS), {}, rest(language(['en'])));
    expect(await shown()).toEqual(['Yes', 'No']);
  });

  it('都没标 primary 时窄时留第一列；选中用的链接列总留着', async () => {
    const PLAIN: typeof JOBS = {
      ...JOBS,
      actions: {},
      content: [
        {
          type: 'table',
          id: 'list',
          rowKey: 'name',
          columns: [
            { key: 'name', label: '名称' },
            { key: 'at', label: '时间', kind: 'time' },
          ],
        },
        {
          type: 'table',
          id: 'albums',
          label: '相册',
          rowKey: 'id',
          columns: [
            { key: 'cover', label: '封面', kind: 'image', primary: true },
            { key: 'title', label: '标题' },
          ],
          detail: [{ type: 'markdown', id: 'log' }],
        },
      ],
    };
    app = await renderApp(
      pagePath(PLAIN),
      {},
      jobsRest({
        '/api/pages': { pages: [PLAIN] },
        [dataPath(PLAIN, 'list')]: data([{ name: '周报', at: 0 }]),
        [dataPath(PLAIN, 'albums')]: data([{ id: 'w1', title: '水彩小镇' }]),
      }),
    );
    const primaries = (name: string) =>
      within(page().getByRole('table', { name }))
        .getAllByRole('columnheader')
        .map(h => [h.textContent, h.dataset.primary ?? null]);
    await table().findByText('周报');
    expect(primaries('计划')).toEqual([
      ['名称', 'true'],
      ['时间', null],
    ]);
    await page().findByRole('link', { name: '水彩小镇' });
    expect(primaries('相册')).toEqual([
      ['封面', 'true'],
      ['标题', 'true'],
    ]);
  });

  it('点表头排序；不超过一页没有搜索框，超过一页才出现搜索与分页，搜索按各列的文字', async () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      name: `任务${String(i).padStart(2, '0')}`,
      every: i,
      status: { text: i === 7 ? '暂停' : '就绪' },
      pausable: false,
    }));
    app = await renderApp(pagePath(JOBS), {}, jobsRest());
    await table().findByText('周报');
    expect(page().queryByRole('searchbox')).toBeNull();
    fireEvent.click(table().getByRole('button', { name: /间隔/ }));
    expect(table().getAllByRole('row')[1].textContent).toContain('备份');
    expect(table().getByRole('columnheader', { name: /间隔/ }).getAttribute('aria-sort')).toBe('ascending');
    app.close();

    app = await renderApp(pagePath(JOBS), {}, jobsRest({ [dataPath(JOBS, 'list')]: data(many) }));
    await table().findByText('任务00');
    expect(page().getByRole('navigation', { name: '分页' })).toBeTruthy();
    fireEvent.change(page().getByRole('searchbox'), { target: { value: '暂停' } });
    expect(
      table()
        .getAllByRole('row')
        .slice(1)
        .map(row => row.textContent?.slice(0, 4)),
    ).toEqual(['任务07']);
  });

  it('没有行时写声明的空状态', async () => {
    app = await renderApp(pagePath(JOBS), {}, jobsRest({ [dataPath(JOBS, 'list')]: data([]) }));
    expect(await table().findByText('还没有任务')).toBeTruthy();
  });
});

describe('详情', () => {
  it('点一行：选中写进地址，详情按 rowKey 取数；详情里的按钮作用于选中的行；关闭后回到列表，后退也回到列表', async () => {
    app = await renderApp(pagePath(JOBS), {}, jobsRest({ [actionPath(JOBS, 'run')]: { message: '已执行 周报' } }));
    await table().findByText('周报');
    fireEvent.click(table().getByRole('link', { name: '周报' }));
    expect(app.where()).toBe(`${pagePath(JOBS)}?detail=list&row=${encodeURIComponent('周报')}`);
    const detail = within(await page().findByRole('region', { name: '周报' }));
    expect(await detail.findByText('成功')).toBeTruthy();
    expect(rowOf('周报').getByRole('link', { name: '周报' }).getAttribute('aria-current')).toBe('true');

    fireEvent.click(detail.getByRole('button', { name: '执行' }));
    await vi.waitFor(() => expect(posts(actionPath(JOBS, 'run'))).toHaveLength(1));
    expect(posts(actionPath(JOBS, 'run'))[0].body).toEqual({ rowKey: '周报' });
    expect(await screen.findByText('已执行 周报')).toBeTruthy();

    fireEvent.click(table().getByRole('link', { name: '备份' }));
    expect(app.where()).toContain('row=%E5%A4%87%E4%BB%BD');
    app.back();
    expect(app.where()).toBe(pagePath(JOBS));
    expect(page().queryByRole('region', { name: '备份' })).toBeNull();

    fireEvent.click(table().getByRole('link', { name: '周报' }));
    fireEvent.click(within(page().getByRole('region', { name: '周报' })).getByRole('button', { name: '关闭详情' }));
    expect(app.where()).toBe(pagePath(JOBS));
  });

  it('选中的链接放在写字的列上：第一列是图片时放到后面的文字列，详情的标题也取它', async () => {
    const GALLERY: typeof JOBS = {
      ...JOBS,
      actions: {},
      content: [
        {
          type: 'table',
          id: 'list',
          rowKey: 'id',
          columns: [
            { key: 'cover', label: '封面', kind: 'image', primary: true },
            { key: 'title', label: '标题', primary: true },
          ],
          detail: [{ type: 'markdown', id: 'log' }],
        },
      ],
    };
    app = await renderApp(
      pagePath(GALLERY),
      {},
      jobsRest({
        '/api/pages': { pages: [GALLERY] },
        [dataPath(GALLERY, 'list')]: data([
          { id: 'w1', cover: '/api/media?uri=workspace%3A%2Fa.png', title: '水彩小镇' },
        ]),
        [dataPath(GALLERY, 'log', { rowKey: 'w1' })]: data('说明'),
      }),
    );
    fireEvent.click(await table().findByRole('link', { name: '水彩小镇' }));
    expect(await page().findByRole('region', { name: '水彩小镇' })).toBeTruthy();
  });

  it('地址里选中的行已不在：不显示详情', async () => {
    app = await renderApp(`${pagePath(JOBS)}?detail=list&row=gone`, {}, jobsRest());
    await table().findByText('周报');
    expect(restCalls().some(call => call.path.includes('/data/log'))).toBe(false);
    expect(page().queryByRole('button', { name: '关闭详情' })).toBeNull();
  });
});

describe('动作', () => {
  it('不带输入的直接调：进行中不能再点，成功时 Toast 写处理函数给的结果；失败时出错 Toast 写原因', async () => {
    let release: () => void = () => {};
    let fail = false;
    app = await renderApp(
      pagePath(JOBS),
      {},
      jobsRest({
        [actionPath(JOBS, 'run')]: () =>
          new Promise(resolve => {
            release = () =>
              resolve(
                fail ? Response.json({ error: '任务 周报 不存在' }, { status: 500 }) : { message: '已执行 周报' },
              );
          }),
      }),
    );
    await table().findByText('周报');
    fireEvent.click(rowOf('周报').getByRole('button', { name: '执行' }), { detail: 2 });
    expect(posts(actionPath(JOBS, 'run'))).toHaveLength(0);
    fireEvent.click(rowOf('周报').getByRole('button', { name: '执行' }));
    await vi.waitFor(() => expect(posts(actionPath(JOBS, 'run'))).toHaveLength(1));
    expect(rowOf('周报').getByRole('status', { name: '进行中' })).toBeTruthy();
    expect(rowOf('周报').queryByRole('button', { name: '执行' })).toBeNull();
    act(() => release());
    expect(await screen.findByText('已执行 周报')).toBeTruthy();
    expect(posts(actionPath(JOBS, 'run'))[0].body).toEqual({ rowKey: '周报' });

    fail = true;
    fireEvent.click(rowOf('周报').getByRole('button', { name: '执行' }));
    act(() => release());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('执行失败：任务 周报 不存在');
  });

  it('destructive：宿主弹确认框，写插件给的确认文案，焦点在「返回」；返回不调，确认后调', async () => {
    app = await renderApp(
      pagePath(JOBS),
      {},
      jobsRest({ [actionPath(JOBS, 'remove')]: {}, [actionPath(JOBS, 'purge')]: {} }),
    );
    await table().findByText('周报');
    const wideMenu = rowOf('周报').getAllByRole('button', { name: '更多' })[0];
    fireEvent.click(wideMenu);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    const dialog = within(screen.getByRole('dialog', { name: '删除？' }));
    expect(dialog.getByText('删除这个任务？删除后不能恢复。')).toBeTruthy();
    expect(document.activeElement).toBe(dialog.getByRole('button', { name: '返回' }));
    fireEvent.click(dialog.getByRole('button', { name: '返回' }));
    expect(posts(actionPath(JOBS, 'remove'))).toHaveLength(0);

    fireEvent.click(rowOf('周报').getAllByRole('button', { name: '更多' })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除？' })).getByRole('button', { name: '删除' }));
    await vi.waitFor(() => expect(posts(actionPath(JOBS, 'remove'))).toHaveLength(1));
    expect(posts(actionPath(JOBS, 'remove'))[0].body).toEqual({ rowKey: '周报' });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(page().getByRole('button', { name: '清空' }));
    expect(within(screen.getByRole('dialog', { name: '清空？' })).getByText('这个操作不能撤销。')).toBeTruthy();
  });

  it('英文界面：标题栏的按钮、宿主的确认框与动作失败的说法按英文', async () => {
    app = await renderApp(
      pagePath(JOBS),
      {},
      jobsRest({
        ...language(['en']),
        [actionPath(JOBS, 'purge')]: () => Response.json({ error: '没清掉' }, { status: 500 }),
      }),
    );
    await table().findByText('周报');
    expect(header().getByRole('button', { name: 'Pin to icon bar' })).toBeTruthy();
    expect(rowOf('周报').getAllByRole('button', { name: 'More' })).not.toHaveLength(0);
    fireEvent.click(page().getByRole('button', { name: '清空' }));
    const dialog = within(screen.getByRole('dialog', { name: '清空?' }));
    expect(dialog.getByText('This action cannot be undone.')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '清空' }));
    expect(await screen.findByText('清空 failed: 没清掉')).toBeTruthy();
  });

  it('带输入的弹表单：控件按字段类型，必填写明；提交时按类型转换，空着的可选项不送；服务端逐项的问题写在字段下，表单不关', async () => {
    let reject = true;
    app = await renderApp(
      pagePath(JOBS),
      {},
      jobsRest({
        [actionPath(JOBS, 'create')]: () =>
          reject
            ? Response.json(
                {
                  error: '输入没过校验：every 不能小于 5',
                  issues: [{ path: 'every', message: '不能小于 5', kind: 'invalid', code: 'min' }],
                },
                { status: 400 },
              )
            : { message: '已保存任务 晨报' },
      }),
    );
    await table().findByText('周报');
    fireEvent.click(page().getByRole('button', { name: '新建' }));
    const dialog = within(screen.getByRole('dialog', { name: '新建' }));
    const name = dialog.getByLabelText('名称') as HTMLInputElement;
    expect(document.activeElement).toBe(name);
    expect(name.closest('.field-row')?.textContent).toContain('必填');
    expect(dialog.getByText('不小于 5')).toBeTruthy();
    expect((dialog.getByLabelText('启用') as HTMLInputElement).checked).toBe(true);
    expect(optionsOf(dialog.getByRole('combobox', { name: '方式' }))).toEqual(['不选', '周期', '一次']);

    fireEvent.change(name, { target: { value: '晨报' } });
    fireEvent.change(dialog.getByLabelText('间隔（秒）'), { target: { value: '3' } });
    fireEvent.change(dialog.getByLabelText('标签'), { target: { value: '早上\n\n日报' } });
    choose(dialog.getByRole('combobox', { name: '方式' }), '一次');
    fireEvent.click(dialog.getByRole('button', { name: '新建' }));
    await vi.waitFor(() => expect(posts(actionPath(JOBS, 'create'))).toHaveLength(1));
    expect(posts(actionPath(JOBS, 'create'))[0].body).toEqual({
      input: { name: '晨报', every: 3, mode: 'once', enabled: true, tags: ['早上', '日报'] },
    });
    const issue = await dialog.findByText('不能小于 5');
    expect(issue.closest('.field-row')?.querySelector('input')?.getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(dialog.getByLabelText('间隔（秒）'), { target: { value: '很久' } });
    fireEvent.click(dialog.getByRole('button', { name: '新建' }));
    expect(await dialog.findByText('要填一个数')).toBeTruthy();
    expect(posts(actionPath(JOBS, 'create'))).toHaveLength(1);

    reject = false;
    fireEvent.change(dialog.getByLabelText('间隔（秒）'), { target: { value: '' } });
    choose(dialog.getByRole('combobox', { name: '方式' }), '不选');
    fireEvent.click(dialog.getByRole('button', { name: '新建' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(actionPath(JOBS, 'create'))[1].body).toEqual({
      input: { name: '晨报', enabled: true, tags: ['早上', '日报'] },
    });
    expect(await screen.findByText('已保存任务 晨报')).toBeTruthy();
  });

  it('对话框发出后关掉：这一行显示「进行中」、不能再点；回来时不关之后打开的对话框，失败改用 Toast 报、链到宿主的日志', async () => {
    const held: Record<string, () => void> = {};
    const hold = (name: string, reply: unknown) => () =>
      new Promise(resolve => {
        held[name] = () => resolve(reply);
      });
    app = await renderApp(
      pagePath(JOBS),
      {},
      jobsRest({
        [actionPath(JOBS, 'remove')]: hold('remove', { message: '已删除 周报' }),
        [actionPath(JOBS, 'edit')]: hold('edit', Response.json({ error: '任务 备份 不存在' }, { status: 500 })),
        '/api/plugins': { plugins: [pluginRow('zz-jobs:night'), pluginRow('zz-ui', { self: true })] },
      }),
    );
    await table().findByText('周报');
    fireEvent.click(rowOf('周报').getAllByRole('button', { name: '更多' })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除？' })).getByRole('button', { name: '删除' }));
    await vi.waitFor(() => expect(posts(actionPath(JOBS, 'remove'))).toHaveLength(1));
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除？' })).getByRole('button', { name: '返回' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(rowOf('周报').getByRole('status', { name: '进行中' })).toBeTruthy();
    expect(rowOf('周报').queryByRole('button', { name: '更多' }), '删除还在进行，同一行不能再发一次').toBeNull();

    fireEvent.click(page().getByRole('button', { name: '新建' }));
    const form = within(screen.getByRole('dialog', { name: '新建' }));
    fireEvent.change(form.getByLabelText('名称'), { target: { value: '晨报' } });
    act(() => held.remove());
    expect(await screen.findByText('已删除 周报')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '新建' }), '先发出的删除回来时把后打开的表单关掉了').toBeTruthy();
    expect((form.getByLabelText('名称') as HTMLInputElement).value).toBe('晨报');
    expect(rowOf('周报').queryByRole('status', { name: '进行中' })).toBeNull();
    fireEvent.click(form.getByRole('button', { name: '返回' }));

    fireEvent.click(rowOf('备份').getAllByRole('button', { name: '更多' })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '编辑' })).getByRole('button', { name: '编辑' }));
    await vi.waitFor(() => expect(posts(actionPath(JOBS, 'edit'))).toHaveLength(1));
    fireEvent.click(within(screen.getByRole('dialog', { name: '编辑' })).getByRole('button', { name: '返回' }));
    act(() => held.edit());
    const failed = await screen.findByRole('alert');
    expect(failed.textContent).toContain('编辑失败：任务 备份 不存在');
    expect(
      within(failed).getByRole('link', { name: '查看日志' }).getAttribute('href'),
      '动作没做成由宿主记告警，出错 Toast 链到宿主的日志',
    ).toBe('/health/logs?plugin=zz-ui');
  });

  it('带输入的 destructive 动作：表单里同样写警示，插件没写确认文案时是宿主的默认警示', async () => {
    const ARCHIVE: typeof JOBS = {
      ...JOBS,
      actions: {
        archive: { label: '归档', effect: 'destructive', input: { reason: { type: 'string', label: '原因' } } },
      },
      content: [{ type: 'actions', actions: ['archive'] }],
    };
    app = await renderApp(pagePath(ARCHIVE), {}, { '/api/pages': { pages: [ARCHIVE] } });
    fireEvent.click(await page().findByRole('button', { name: '归档' }));
    expect(within(screen.getByRole('dialog', { name: '归档' })).getByText('这个操作不能撤销。')).toBeTruthy();
  });

  it('行动作的表单：与行字段同名的输入项用这一行的值预填（编辑）', async () => {
    app = await renderApp(pagePath(JOBS), {}, jobsRest({ [actionPath(JOBS, 'edit')]: {} }));
    await table().findByText('周报');
    fireEvent.click(rowOf('周报').getAllByRole('button', { name: '更多' })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: '编辑' }));
    const dialog = within(screen.getByRole('dialog', { name: '编辑' }));
    expect((dialog.getByLabelText('间隔（秒）') as HTMLInputElement).value).toBe('3600');
    expect((dialog.getByLabelText('备注') as HTMLTextAreaElement).value).toBe('每周一');
    fireEvent.click(dialog.getByRole('button', { name: '编辑' }));
    await vi.waitFor(() => expect(posts(actionPath(JOBS, 'edit'))).toHaveLength(1));
    expect(posts(actionPath(JOBS, 'edit'))[0].body).toEqual({ rowKey: '周报', input: { every: 3600, note: '每周一' } });
  });

  it('行动作的表单：多选与列表字段用这一行的字符串数组预填，其余字段用标量；类型对不上的与逐行写不出的列表不预填', async () => {
    const RETAG: typeof JOBS = {
      ...JOBS,
      actions: {
        retag: {
          label: '改标签',
          effect: 'write',
          row: true,
          input: {
            tags: {
              type: 'multiselect',
              label: '标签',
              options: [
                { label: '甲', value: 'a' },
                { label: '乙', value: 'b' },
              ],
            },
            steps: { type: 'list', label: '步骤' },
            note: { type: 'string', label: '备注' },
            detail: { type: 'textarea', label: '说明' },
            rank: {
              type: 'select',
              label: '优先级',
              options: [
                { label: '高', value: 1 },
                { label: '低', value: 'low' },
              ],
            },
          },
        },
      },
      content: [
        {
          type: 'table',
          id: 'list',
          rowKey: 'name',
          columns: [{ key: 'name', label: '名称', primary: true }],
          rowActions: [{ action: 'retag' }],
        },
      ],
    };
    const rows = [
      {
        name: '周报',
        tags: ['b', 'zz-gone'],
        steps: ['汇总', '发出'],
        note: ['不是一句'],
        detail: '每周一次',
        rank: 1,
      },
      { name: '备份', tags: 'a', steps: '一步', note: '每天', detail: 2, rank: true },
      { name: '月报', steps: ['汇总', ''], note: '每月', rank: 'low' },
    ];
    app = await renderApp(
      pagePath(RETAG),
      {},
      jobsRest({
        '/api/pages': { pages: [RETAG] },
        [dataPath(RETAG, 'list')]: data(rows),
        [actionPath(RETAG, 'retag')]: {},
      }),
    );
    await table().findByText('周报');
    const open = (name: string) => {
      fireEvent.click(rowOf(name).getByRole('button', { name: '改标签' }));
      return within(screen.getByRole('dialog', { name: '改标签' }));
    };
    const checked = (dialog: ReturnType<typeof open>) =>
      dialog
        .getAllByRole('checkbox')
        .filter(box => (box as HTMLInputElement).checked)
        .map(box => box.closest('label')?.textContent);

    let dialog = open('周报');
    expect(checked(dialog), '不在可选项里的取值也列出来、勾着').toEqual(['乙', 'zz-gone']);
    expect((dialog.getByLabelText('步骤') as HTMLTextAreaElement).value).toBe('汇总\n发出');
    expect((dialog.getByLabelText('备注') as HTMLInputElement).value).toBe('');
    fireEvent.click(dialog.getByRole('button', { name: '改标签' }));
    await vi.waitFor(() => expect(posts(actionPath(RETAG, 'retag'))).toHaveLength(1));
    expect(posts(actionPath(RETAG, 'retag'))[0].body).toEqual({
      rowKey: '周报',
      input: { tags: ['b', 'zz-gone'], steps: ['汇总', '发出'], detail: '每周一次', rank: 1 },
    });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    dialog = open('备份');
    expect((dialog.getByLabelText('说明') as HTMLTextAreaElement).value).toBe('');
    expect(checked(dialog)).toEqual([]);
    expect((dialog.getByLabelText('步骤') as HTMLTextAreaElement).value).toBe('');
    expect((dialog.getByLabelText('备注') as HTMLInputElement).value).toBe('每天');
    fireEvent.click(dialog.getByRole('button', { name: '改标签' }));
    await vi.waitFor(() => expect(posts(actionPath(RETAG, 'retag'))).toHaveLength(2));
    expect(posts(actionPath(RETAG, 'retag'))[1].body).toEqual({ rowKey: '备份', input: { note: '每天' } });
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 空白项逐行写不出：照旧可以编辑，不预填
    dialog = open('月报');
    const steps = dialog.getByLabelText('步骤') as HTMLTextAreaElement;
    expect([steps.readOnly, steps.value]).toEqual([false, '']);
    fireEvent.change(steps, { target: { value: '汇总\n发出' } });
    fireEvent.click(dialog.getByRole('button', { name: '改标签' }));
    await vi.waitFor(() => expect(posts(actionPath(RETAG, 'retag'))).toHaveLength(3));
    expect(posts(actionPath(RETAG, 'retag'))[2].body).toEqual({
      rowKey: '月报',
      input: { steps: ['汇总', '发出'], note: '每月', rank: 'low' },
    });
  });
});

describe('单元格', () => {
  const CELLS: typeof JOBS = {
    ...JOBS,
    actions: {},
    content: [
      {
        type: 'table',
        id: 'list',
        rowKey: 'id',
        columns: [
          { key: 'id', label: '编号', primary: true },
          { key: 'at', label: '时刻', kind: 'time' },
          { key: 'next', label: '下次', kind: 'countdown' },
          { key: 'url', label: '网址', kind: 'link' },
          { key: 'code', label: '代码', kind: 'code' },
          { key: 'text', label: '原文', kind: 'long-text' },
          { key: 'cover', label: '封面', kind: 'image' },
          { key: 'file', label: '文件', kind: 'file' },
        ],
      },
    ],
  };

  it('时间、倒计时、链接、代码、长文本、图片与文件按显示种类显示；不安全的链接与不是媒体地址的图片按文字；图片取不到时显示替代', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const now = new Date(2026, 9, 3, 10, 0).getTime();
    vi.setSystemTime(now);
    const rows = [
      {
        id: 'a',
        at: new Date(2026, 9, 3, 9, 5).getTime(),
        next: now + 90_000,
        url: 'https://example.invalid/a',
        code: 'make weekly',
        text: '很长的一段原文',
        cover: '/api/media?uri=workspace%3A%2Fa.png',
        file: { name: 'a.zip', handle: 'h.1' },
      },
      {
        id: 'b',
        url: 'javascript:alert(1)',
        cover: 'https://img.example.invalid/b.png',
        file: { name: 'b.log' },
      },
    ];
    app = await renderApp(
      pagePath(CELLS),
      {},
      jobsRest({ '/api/pages': { pages: [CELLS] }, [dataPath(CELLS, 'list')]: data(rows) }),
    );
    await table().findByText('a');
    const a = rowOf('a');
    expect(a.getByText('09:05').tagName).toBe('TIME');
    expect(a.getByText('1 分 30 秒后')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(a.getByText('59 秒后')).toBeTruthy();
    const link = a.getByRole('link', { name: 'https://example.invalid/a' });
    expect([link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['_blank', 'noopener noreferrer']);
    expect(a.getByText('make weekly').tagName).toBe('CODE');
    const expand = a.getByRole('button', { name: '很长的一段原文' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(expand);
    expect(expand.getAttribute('aria-expanded')).toBe('true');
    const image = a.getByRole('img') as HTMLImageElement;
    expect([image.getAttribute('src'), image.getAttribute('loading')]).toEqual([
      '/api/media?uri=workspace%3A%2Fa.png',
      'lazy',
    ]);
    const download = a.getByRole('link', { name: /a\.zip/ });
    expect(download.getAttribute('href')).toBe('/api/page-file?handle=h.1');
    expect(download.hasAttribute('download')).toBe(true);
    // 取不到的图片换成替代，不留破图
    fireEvent.error(image);
    expect(a.getByRole('img', { name: '封面（取不到）' }).textContent).toBe('图片取不到');
    expect(a.queryByRole('img', { name: '封面' })).toBeNull();

    const b = rowOf('b');
    expect(b.queryByRole('link')).toBeNull();
    expect(b.getByText('javascript:alert(1)')).toBeTruthy();
    expect(b.queryByRole('img')).toBeNull();
    expect(b.getByText('b.log')).toBeTruthy();
  });

  it('字符串数组按界面的语言连成一句列出：代码列整句等宽，长文本可展开，别的种类按文字（链接列不成链接），空数组按空值；键值与搜索同样用这一句', async () => {
    const LISTS: typeof JOBS = {
      ...CELLS,
      content: [
        { type: 'info', id: 'summary', label: '概况' },
        {
          type: 'table',
          id: 'list',
          rowKey: 'id',
          columns: [
            { key: 'id', label: '编号', primary: true },
            { key: 'tags', label: '标签' },
            { key: 'code', label: '代码', kind: 'code' },
            { key: 'url', label: '网址', kind: 'link' },
            { key: 'text', label: '原文', kind: 'long-text' },
          ],
        },
      ],
    };
    const rows = [
      {
        id: 'a',
        tags: ['甲', '乙'],
        code: ['tool:web_*', 'command:restart'],
        url: ['https://example.invalid/1', 'https://example.invalid/2'],
        text: ['很长的一段', '另一段'],
      },
      { id: 'b', tags: ['丙'], code: [] },
      // 超过一页才有搜索框
      ...Array.from({ length: 49 }, (_, i) => ({ id: `c${i}`, tags: ['甲', `丁${i}`] })),
    ];
    app = await renderApp(
      pagePath(LISTS),
      {},
      jobsRest({
        '/api/pages': { pages: [LISTS] },
        [dataPath(LISTS, 'summary')]: data([{ label: '常用标签', value: ['戊', '己'] }]),
        [dataPath(LISTS, 'list')]: data(rows),
      }),
    );
    expect((await table().findByText('a')).closest('tr')?.hasAttribute('tabindex')).toBe(false);
    expect((await page().findByText('戊、己')).closest('dd')).toBeTruthy();
    const a = rowOf('a');
    expect(a.getByText('甲、乙')).toBeTruthy();
    expect(a.getByText('tool:web_*、command:restart').tagName).toBe('CODE');
    expect(a.queryByRole('link')).toBeNull();
    expect(a.getByText('https://example.invalid/1、https://example.invalid/2')).toBeTruthy();
    expect(table().getByText('b').closest('tr')?.querySelector('code')).toBeNull();
    const expand = a.getByRole('button', { name: '很长的一段、另一段' });
    fireEvent.click(expand);
    expect(expand.getAttribute('aria-expanded')).toBe('true');

    fireEvent.change(page().getByRole('searchbox'), { target: { value: '甲、乙' } });
    expect(
      table()
        .getAllByRole('row')
        .slice(1)
        .map(row => row.querySelector('td')?.textContent),
    ).toEqual(['a']);
  });

  it('时间按服务进程的时区写；字符串只认带时区偏移（Z 或 ±HH:MM）的 ISO 串，不带偏移的按文字显示', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(Date.parse('2026-10-17T12:00:00+09:00'));
    expectProcessTimeZoneDistinct(Date.parse('2026-10-17T10:00:00+09:00'));
    const TIMES: typeof JOBS = {
      ...CELLS,
      content: [
        {
          type: 'table',
          id: 'list',
          rowKey: 'id',
          columns: [
            { key: 'id', label: '编号', primary: true },
            { key: 'at', label: '时刻', kind: 'time' },
          ],
        },
      ],
    };
    const rows = [
      { id: 'a', at: '2026-10-17T09:00:00+08:00' },
      { id: 'b', at: '2026-10-17T01:00:00Z' },
      { id: 'c', at: '2026-10-17T09:00:00' },
    ];
    const tokyo = { languages: [], chain: ['zh-CN'], timeZone: 'Asia/Tokyo' };
    app = await renderApp(
      pagePath(TIMES),
      {},
      jobsRest({
        '/api/pages': { pages: [TIMES] },
        [dataPath(TIMES, 'list')]: data(rows),
        '/api/i18n/languages': tokyo,
      }),
    );
    await table().findByText('c');
    const cell = (id: string) => rowOf(id).getAllByRole('cell')[1];
    expect(['a', 'b', 'c'].map(id => [cell(id).textContent, cell(id).querySelector('time') !== null])).toEqual([
      ['10:00', true],
      ['10:00', true],
      ['2026-10-17T09:00:00', false],
    ]);
  });
});

describe('标签页', () => {
  const relationsRest = () =>
    jobsRest({
      [dataPath(RELATIONS, 'about')]: data('关系的说明'),
      [dataPath(RELATIONS, 'members')]: data([{ label: '名字', value: '小明' }]),
    });
  const relationsPage = () => within(screen.getByRole('region', { name: '关系' }));

  it('标签写进地址：切换用替换，不认识的标签落第一个', async () => {
    app = await renderApp(['/', `${pagePath(RELATIONS)}?tab=nope`], {}, relationsRest());
    expect(await relationsPage().findByText('关系的说明')).toBeTruthy();
    expect(relationsPage().getByRole('tab', { name: '说明' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(relationsPage().getByRole('tab', { name: '成员' }));
    expect(app.where()).toBe(`${pagePath(RELATIONS)}?tab=members`);
    expect(await relationsPage().findByText('小明')).toBeTruthy();
    app.back();
    expect(app.where()).toBe('/');
  });
});

async function openSaveForm(input: ActionInputFields, reply: unknown = {}, history: string[] = []) {
  const page: DeclarativePageView = {
    instance: 'zz',
    key: 'demo',
    title: '示例',
    placement: 'plugin',
    content: [{ type: 'actions', actions: ['save'] }],
    actions: { save: { label: '应用', effect: 'write', input } },
  };
  const path = actionPath(page, 'save');
  app = await renderApp([...history, pagePath(page)], {}, { '/api/pages': { pages: [page] }, [path]: reply });
  fireEvent.click(await screen.findByRole('button', { name: '应用' }));
  return { app, dialog: within(screen.getByRole('dialog')), path };
}

it('页面动作显式选了空字符串选项，提交时不能省略成默认项', async () => {
  const { dialog, path } = await openSaveForm({
    mode: {
      type: 'select',
      label: '模式',
      options: [
        { value: '', label: '自动' },
        { value: 'x', label: '固定' },
      ],
      default: 'x',
    },
  });
  choose(dialog.getByRole('combobox'), '自动');
  fireEvent.click(dialog.getByRole('button', { name: '应用' }));
  expect(posts(path)[0]?.body).toEqual({ input: { mode: '' } });
});

it('页面动作在提交期间锁定输入，成功后关闭表单', async () => {
  const saving = deferred<unknown>();
  const { dialog, path } = await openSaveForm({ name: { type: 'string', label: '名称' } }, () => saving.promise);
  const field = dialog.getByRole<HTMLInputElement>('textbox');
  fireEvent.change(field, { target: { value: '第一版' } });
  fireEvent.click(dialog.getByRole('button', { name: '应用' }));
  expect(posts(path)[0]?.body).toEqual({ input: { name: '第一版' } });
  expect(field.matches(':disabled')).toBe(true);
  await act(async () => saving.resolve({}));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['time', 'countdown'] as const)('时间字段 %s 收到超出日期范围的有限数字时按文字显示', kind => {
  expect(renderToStaticMarkup(<Cell kind={kind} value={1e18} label="时间" />)).toContain('1000000000000000000');
});

it('页面动作在提交后离开页面，失败仍应有提示', async () => {
  const save = deferred<unknown>();
  const {
    app: opened,
    dialog,
    path,
  } = await openSaveForm({ name: { type: 'string', label: '名称' } }, () => save.promise, ['/']);
  fireEvent.change(dialog.getByRole('textbox'), { target: { value: '记录' } });
  fireEvent.click(dialog.getByRole('button', { name: '应用' }));
  expect(posts(path)).toHaveLength(1);
  opened.back();
  await vi.waitFor(() => expect(opened.where()).toBe('/'));
  await act(async () => save.resolve(Response.json({ error: '操作失败了' }, { status: 500 })));
  expect(document.body.textContent).toContain('操作失败了');
});

it('行字段与数字控件类型不符，空白的可选项不能暗中提交原字符串', async () => {
  const path = actionPath(JOBS, 'edit');
  app = await renderApp(
    pagePath(JOBS),
    {},
    jobsRest({
      [dataPath(JOBS, 'summary')]: data([]),
      [dataPath(JOBS, 'list')]: data([{ name: '周报', every: '一小时' }]),
      [path]: {},
    }),
  );
  await screen.findByText('周报');
  fireEvent.click(screen.getAllByRole('button', { name: '更多' })[0]);
  fireEvent.click(screen.getByRole('menuitem', { name: '编辑' }));
  const dialog = within(screen.getByRole('dialog', { name: '编辑' }));
  expect((dialog.getByLabelText('间隔（秒）') as HTMLInputElement).value).toBe('');
  await act(async () => {
    fireEvent.click(dialog.getByRole('button', { name: '编辑' }));
  });
  expect(posts(path)[0]?.body).toEqual({ rowKey: '周报', input: {} });
});

it('重载时保留声明相同的动作表单和输入，声明变化时关闭并提示重新打开', async () => {
  let version = 1;
  const page = () => ({
    ...RELATIONS,
    title: `关系版本${version}`,
    actions: {
      interval: {
        label: '设置刷新间隔',
        effect: 'write',
        input: { every: { type: 'number', label: version === 1 ? '间隔（秒）' : '间隔（分）' } },
      },
    },
    content: [
      { type: 'markdown', id: 'about' },
      { type: 'actions', actions: ['interval'] },
    ],
  });
  const path = actionPath(RELATIONS, 'interval');
  app = await renderApp(
    pagePath(RELATIONS),
    {},
    {
      '/api/pages': () => ({ pages: [page()] }),
      [dataPath(RELATIONS, 'about')]: () => data(`说明版本${version}`),
    },
  );
  await main().findByText('说明版本1');
  fireEvent.click(main().getByRole('button', { name: '设置刷新间隔' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByRole('textbox', { name: '间隔（秒）' }), { target: { value: '60' } });
  const reload = () => act(async () => admin().push({ type: 'plugins.changed' }));
  await reload();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '间隔（秒）' }).value).toBe('60');
  version++;
  await act(async () =>
    admin().push({ type: 'page.invalidate', instance: RELATIONS.instance, pageKey: RELATIONS.key }),
  );
  await reload();
  expect(main().getByText('关系版本2')).toBeTruthy();
  expect(main().queryByText('说明版本2')?.textContent).toBe('说明版本2');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('region', { name: '通知' }).textContent).toContain('「设置刷新间隔」已变更，请重新打开');
  expect(posts(path)).toEqual([]);
  fireEvent.click(main().getByRole('button', { name: '设置刷新间隔' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: '间隔（分）' }).value).toBe('');
});

it('只有长文本列时用第一列链接详情，其余列可展开', async () => {
  const page: DeclarativePageView = {
    ...JOBS,
    content: [
      {
        type: 'table',
        id: 'list',
        rowKey: 'id',
        columns: [
          { key: 'text', label: '摘要', kind: 'long-text' },
          { key: 'more', label: '备注', kind: 'long-text' },
        ],
        detail: [{ type: 'markdown', id: 'log', label: '日志' }],
      },
    ],
  };
  app = await renderApp(
    pagePath(page),
    {},
    {
      '/api/pages': { pages: [page] },
      [dataPath(page, 'list')]: data([{ id: 'a', text: '每周计划', more: '补充' }]),
      [dataPath(page, 'log', { rowKey: 'a' })]: data('完整记录'),
    },
  );
  const link = await screen.findByRole('link', { name: '每周计划' });
  expect(link.closest('tr')?.tabIndex).toBe(-1);
  expect(link.querySelector('button')).toBeNull();
  const more = screen.getByRole('button', { name: '补充' });
  fireEvent.click(more);
  expect(more.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(link);
  expect(await screen.findByText('完整记录')).toBeTruthy();
});

it('行动作未返回时，即使重取后原动作不再可见，同一行也应保持进行中', async () => {
  const reply = deferred<unknown>();
  let pausable = true;
  app = await renderApp(
    pagePath(JOBS),
    {},
    jobsRest({
      [dataPath(JOBS, 'list')]: () => data([{ ...JOB_ROWS[0], pausable }]),
      [actionPath(JOBS, 'pause')]: () => reply.promise,
    }),
  );
  const line = rowOf('周报');
  fireEvent.click(line.getAllByRole('button', { name: '更多' })[0]);
  fireEvent.click(screen.getByRole('menuitem', { name: '暂停' }));
  expect(line.getByRole('status', { name: '进行中' })).toBeTruthy();
  pausable = false;
  await act(async () => admin().push({ type: 'page.invalidate', ...refOf(JOBS), componentId: 'list' }));
  expect(line.getByRole('status', { name: '进行中' })).toBeTruthy();
  expect(line.queryAllByRole('button')).toEqual([]);
  await act(async () => reply.resolve({}));
  expect(line.getByRole('button', { name: '执行' })).toBeTruthy();
});

it('只有外部链接列的表格也应能用键盘打开行详情', async () => {
  const page: DeclarativePageView = {
    ...JOBS,
    content: [
      {
        type: 'table',
        id: 'list',
        rowKey: 'id',
        columns: [{ key: 'url', label: '网址', kind: 'link' }],
        detail: [{ type: 'markdown', id: 'log', label: '日志' }],
      },
    ],
  };
  const url = 'https://example.invalid/project';
  app = await renderApp(
    pagePath(page),
    {},
    {
      '/api/pages': { pages: [page] },
      [dataPath(page, 'list')]: data([{ id: 'a', url }]),
      [dataPath(page, 'log', { rowKey: 'a' })]: data('完整记录'),
    },
  );
  const line = (await main().findByRole('link', { name: url })).closest('tr') as HTMLElement;
  const link = within(line).getByRole('link');
  fireEvent.keyDown(link, { key: 'Enter' });
  expect(gets(dataPath(page, 'log', { rowKey: 'a' }))).toBe(0);
  expect(line.tabIndex).toBe(0);
  line.focus();
  expect(document.activeElement).toBe(line);
  fireEvent.keyDown(line, { key: 'Enter' });
  expect(await main().findByText('完整记录')).toBeTruthy();
});

it('同一行到期一小时后改设为十秒后，首次显示的剩余时间也按当前时钟算', async () => {
  vi.useFakeTimers();
  const start = Date.UTC(2026, 9, 4);
  vi.setSystemTime(start);
  let at = start + 1000;
  const page: DeclarativePageView = {
    ...JOBS,
    content: [
      {
        type: 'table',
        id: 'list',
        rowKey: 'id',
        columns: [{ key: 'next', label: '下次', kind: 'countdown' }],
      },
    ],
  };
  app = await renderApp(
    pagePath(page),
    {},
    {
      '/api/pages': { pages: [page] },
      [dataPath(page, 'list')]: () => data([{ id: 'a', next: at }]),
    },
  );
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(main().getByText('已到时间')).toBeTruthy();
  vi.setSystemTime(Date.now() + 3600000);
  at = Date.now() + 10000;
  await act(async () => admin().push({ type: 'page.invalidate', ...refOf(page), componentId: 'list' }));
  const time = main().getByRole('table').querySelector('time');
  expect(time?.dateTime).toBe(new Date(at).toISOString());
  const first = time?.textContent;
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect([first, time?.textContent]).toEqual(['10 秒后', '9 秒后']);
});

it('链接所在的列在这一行没有值时，链接写这一行的标识', async () => {
  const page: DeclarativePageView = {
    ...JOBS,
    content: [
      {
        type: 'table',
        id: 'list',
        rowKey: 'id',
        columns: [
          { key: 'note', label: '备注', primary: true },
          { key: 'name', label: '名称' },
        ],
        detail: [{ type: 'markdown', id: 'log' }],
      },
    ],
  };
  app = await renderApp(
    pagePath(page),
    {},
    {
      '/api/pages': { pages: [page] },
      [dataPath(page, 'list')]: data([
        { id: 'weekly', note: null, name: '周报' },
        { id: 'daily', note: '每天', name: '日报' },
      ]),
    },
  );
  const table = within(await main().findByRole('table'));
  expect(table.getAllByRole('link').map(link => link.textContent)).toEqual(['weekly', '每天']);
});
