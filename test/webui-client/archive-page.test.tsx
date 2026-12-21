// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DateGroup, SessionMethodParams } from '../../packages/api-session-protocol/src/index.js';
import { placeText } from '../../packages/plugin-webui-client/src/sessions/workspaces.js';
import {
  archiveDates,
  choose,
  type Harness,
  HOME_WORKSPACE,
  listRequests,
  local,
  NOW,
  optionsOf,
  placeIn,
  renderApp,
  requests,
  room,
  server,
  setupDesktop,
  setupDialogs,
  summary,
  workspace,
} from './harness.js';

// ════════════════════════════════════════════════════════════
// 归档页（/archive）：已归档的根会话一次取全（翻页取完），按最后一次对话从新到旧；时间、种类与场所的筛选写进地址，时间按
// 会话服务给的日期组（与左栏归档区同一份），场所是会话所在的工作区或聊天窗口（没有场所的算默认工作区）；按标题搜；批量动作
// 只有恢复与删除，全选只作用于筛选结果。左栏归档区展开后底下有「全部归档」进这一页
// ════════════════════════════════════════════════════════════

const DATES = archiveDates();
const PROJECT = workspace('proj');
const WORKSPACES = [HOME_WORKSPACE, PROJECT];
const ARCHIVED = [
  summary('a1', {
    title: '周报',
    archived: true,
    lastTurn: { outcome: 'replied', endedAt: NOW - 2 * 60 * 60_000 },
    updatedAt: NOW,
  }),
  summary('a2', {
    title: '重构计划',
    archived: true,
    place: placeIn(PROJECT),
    lastTurn: { outcome: 'replied', endedAt: local(2026, 10, 2, 10) },
  }),
  room('g1', 'im-a', { title: '读书会', archived: true, createdAt: local(2025, 12, 20) }),
  // 空记录：没有场所，算在默认工作区
  summary('a4', { title: '旧草稿', archived: true, place: undefined, createdAt: local(2026, 8, 15) }),
];

/** 假的 sessions/list：已归档的一页两条、翻页取完，按最后一次对话从新到旧给（与服务端同序），带日期组 */
function serve(rows = ARCHIVED, dates = DATES) {
  return (params: SessionMethodParams<'sessions/list'>) => {
    if (!params.archived) return { sessions: [], groups: [], workspaces: WORKSPACES };
    const offset = Number(params.cursor ?? 0);
    const next = offset + (params.limit === 1 ? 1 : 2);
    return {
      sessions: rows.slice(offset, next),
      nextCursor: next < rows.length ? String(next) : undefined,
      groups: [],
      workspaces: WORKSPACES,
      dates,
    };
  };
}

let app: Harness | undefined;

setupDialogs();

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  setupDesktop();
});

afterEach(() => {
  app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const names = () =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map(row => row.querySelector('td[data-column="name"]')?.textContent);
const cells = (name: string) =>
  [...screen.getByRole('row', { name: new RegExp(name) }).querySelectorAll('td[data-column]')].map(
    td => td.textContent,
  );

describe('左栏的「全部归档」', () => {
  it('归档区展开后底下有「全部归档」，进归档页；没有归档的会话时没有', async () => {
    app = await renderApp('/', { 'sessions/list': serve() });
    const left = within(screen.getByRole('navigation', { name: '会话' }));
    fireEvent.click(await left.findByRole('button', { name: '已归档' }));
    const area = within(left.getByRole('region', { name: '已归档' }));
    fireEvent.click(await area.findByRole('link', { name: '全部归档' }));
    expect(app.where()).toBe('/archive');
    expect(within(screen.getByRole('main')).getByRole('heading', { name: '全部归档' })).toBeTruthy();
    app.close();

    app = await renderApp('/', { 'sessions/list': serve([], []) });
    fireEvent.click(await screen.findByRole('button', { name: '已归档' }));
    expect(await screen.findByText('没有归档的会话')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '全部归档' })).toBeNull();
  });
});

describe('归档页', () => {
  it('翻页取全已归档的根会话，按最后一次对话从新到旧；列是名称、种类、所在与最后一次对话，窄时留名称与时间；行链到会话', async () => {
    app = await renderApp('/archive', { 'sessions/list': serve() });
    await vi.waitFor(() => expect(names()).toEqual(['周报', '重构计划', '旧草稿', '读书会']));
    expect(listRequests().filter(p => p.archived && p.limit !== 1)).toEqual([
      { archived: true, limit: 200 },
      { archived: true, limit: 200, cursor: '2' },
    ]);
    expect(screen.getAllByRole('columnheader').map(th => [th.textContent, th.hasAttribute('data-primary')])).toEqual([
      ['', false],
      ['名称', true],
      ['种类', false],
      ['所在', false],
      ['最后一次对话', true],
    ]);
    expect(cells('周报')).toEqual(['周报', '我的', '默认工作区', '13:00']);
    expect(cells('重构计划')).toEqual(['重构计划', '我的', 'proj', '10/2']);
    expect(cells('旧草稿')).toEqual(['旧草稿', '我的', '默认工作区', '8/15']);
    expect(cells('读书会')).toEqual(['读书会', '房间', '读书会', '2025/12/20']);
    const row = within(screen.getByRole('row', { name: /周报/ }));
    expect(row.getByRole('link', { name: '周报' }).getAttribute('href')).toBe('/s/a1');
    // 名称与最后一次对话两列能排序（名称按页面语言，中文页面是拼音序）
    fireEvent.click(within(screen.getByRole('columnheader', { name: /最后一次对话/ })).getByRole('button'));
    expect(names()).toEqual(['读书会', '旧草稿', '重构计划', '周报']);
    fireEvent.click(within(screen.getByRole('columnheader', { name: /名称/ })).getByRole('button'));
    fireEvent.click(within(screen.getByRole('columnheader', { name: /名称/ })).getByRole('button'));
    expect(names()).toEqual(['周报', '重构计划', '旧草稿', '读书会']);
  });

  it('日期组到了才出表格：带着时间筛选打开时，不先写「没有符合筛选的项」', async () => {
    app = await renderApp('/archive?time=today', {});
    const server = app.server;
    /** 回应第一条参数合 pick 的 sessions/list */
    const answer = async (pick: (params: Record<string, unknown>) => boolean, dates?: DateGroup[]) => {
      const frame = server.frames.find(f => f.method === 'sessions/list' && pick(f.params ?? {}));
      await act(async () =>
        server.push({
          jsonrpc: '2.0',
          id: frame?.id,
          result: { sessions: dates ? [] : ARCHIVED, groups: [], workspaces: WORKSPACES, ...(dates ? { dates } : {}) },
        }),
      );
    };
    await vi.waitFor(() => expect(listRequests().filter(p => p.archived)).toHaveLength(2));
    await answer(p => p.limit === 200);
    expect(screen.queryByRole('table')).toBeNull();
    await answer(p => p.limit === 1, DATES);
    expect(names()).toEqual(['周报']);
  });

  it('时间、种类与所在的筛选写进地址，从地址恢复；时间按日期组，所在列出现过的工作区与聊天窗口', async () => {
    app = await renderApp('/archive?kind=rooms', { 'sessions/list': serve() });
    await vi.waitFor(() => expect(names()).toEqual(['读书会']));
    choose(screen.getByRole('combobox', { name: '种类' }), '全部');
    expect(app.where()).toBe('/archive');
    expect(names()).toHaveLength(4);
    expect(optionsOf(screen.getByRole('combobox', { name: '种类' }))).toEqual(['全部', '我的', '房间']);
    expect(optionsOf(screen.getByRole('combobox', { name: '最后一次对话' }))).toEqual([
      '全部',
      '今天',
      '昨天',
      '近 7 天',
      '近 30 天',
      '8 月',
      '2025 年',
    ]);
    // 按页面语言排：中文页面里汉字按拼音、排在拉丁字母前
    expect(optionsOf(screen.getByRole('combobox', { name: '所在' }))).toEqual(['全部', '读书会', '默认工作区', 'proj']);

    choose(screen.getByRole('combobox', { name: '最后一次对话' }), '8 月');
    expect(app.where()).toBe('/archive?time=month-8');
    expect(names()).toEqual(['旧草稿']);
    choose(screen.getByRole('combobox', { name: '最后一次对话' }), '2025 年');
    expect(app.where()).toBe('/archive?time=2025');
    expect(names()).toEqual(['读书会']);
    choose(screen.getByRole('combobox', { name: '最后一次对话' }), '昨天');
    expect(names()).toEqual(['重构计划']);
    choose(screen.getByRole('combobox', { name: '最后一次对话' }), '今天');
    expect(names()).toEqual(['周报']);

    choose(screen.getByRole('combobox', { name: '最后一次对话' }), '全部');
    choose(screen.getByRole('combobox', { name: '所在' }), '默认工作区');
    expect(app.where()).toBe('/archive?place=workspace%3Adefault');
    expect(names()).toEqual(['周报', '旧草稿']);
    choose(screen.getByRole('combobox', { name: '所在' }), 'proj');
    expect(names()).toEqual(['重构计划']);
  });

  it('按标题搜：行数超过一页时出现搜索框，只看标题', async () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      summary(`m${i}`, { title: `会话${i}`, archived: true, createdAt: local(2026, 8, 20) - i }),
    );
    app = await renderApp('/archive', { 'sessions/list': serve([...ARCHIVED, ...many]) });
    const search = await screen.findByRole('searchbox', { name: '搜索全部归档' });
    fireEvent.change(search, { target: { value: '读书' } });
    expect(names()).toEqual(['读书会']);
    // 场所名与 id 不算
    fireEvent.change(search, { target: { value: 'proj' } });
    expect(screen.getByText('没有符合筛选的项')).toBeTruthy();
    fireEvent.change(search, { target: { value: 'a1' } });
    expect(screen.getByText('没有符合筛选的项')).toBeTruthy();
  });

  it('全选只作用于筛选结果；批量恢复，批量删除（先确认）', async () => {
    const restored: unknown[] = [];
    const batches: unknown[] = [];
    app = await renderApp('/archive?place=workspace%3Adefault', {
      'sessions/list': serve(),
      'session/unarchive': params => {
        restored.push(params);
        return {};
      },
      'session/batch': params => {
        batches.push(params);
        return { failed: [] };
      },
    });
    await vi.waitFor(() => expect(names()).toEqual(['周报', '旧草稿']));
    fireEvent.click(screen.getByRole('checkbox', { name: '全选筛选结果' }));
    expect(screen.getByText('已选 2 项')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    await vi.waitFor(() => expect(restored).toEqual([{ sessionId: 'a1' }, { sessionId: 'a4' }]));
    expect(screen.queryByText(/已选/)).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: '选择 周报' }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const dialog = screen.getByRole('dialog', { name: '删除会话「周报」？' });
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    await vi.waitFor(() => expect(batches).toEqual([{ op: 'delete', ids: ['a1'] }]));
    // 都成了的不提示
    expect(screen.queryByText(/没能/)).toBeNull();
  });

  it('批量恢复有没成的：写没成的条数与第一个原因，成的照样恢复', async () => {
    const reasons: Record<string, string> = { a2: '存储写入失败', a4: '会话不存在' };
    app = await renderApp('/archive', {
      'sessions/list': serve(),
      'session/unarchive': ({ sessionId }) => {
        const reason = reasons[sessionId as string];
        if (reason) throw new Error(reason);
        return {};
      },
    });
    await vi.waitFor(() => expect(names()).toHaveLength(4));
    fireEvent.click(screen.getByRole('checkbox', { name: '全选筛选结果' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    expect(await screen.findByText('有 2 个会话没能恢复：存储写入失败')).toBeTruthy();
    expect(requests('session/unarchive')).toHaveLength(4);
  });

  it('会话或日期组取不到时就地写明原因，可以重试', async () => {
    for (const failing of [200, 1]) {
      let fail = true;
      const ok = serve();
      app = await renderApp('/archive', {
        'sessions/list': params => {
          if (fail && params.archived && params.limit === failing) throw new Error('会话服务出错');
          return ok(params);
        },
      });
      const alert = await within(screen.getByRole('main')).findByRole('alert');
      expect(alert.textContent).toContain('会话服务出错');
      fail = false;
      fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
      await vi.waitFor(() => expect(names()).toHaveLength(4));
      app.close();
      app = undefined;
    }
  });
});

it('归档页跨过服务端午夜后回到前台，日期筛选应反映当天的分组', async () => {
  const midnight = Date.UTC(2026, 9, 4);
  vi.setSystemTime(midnight - 60000);
  const archived = summary('旧会话', { archived: true, createdAt: midnight - 3600000 });
  app = await renderApp(
    '/archive',
    {
      'sessions/list': p => ({
        sessions: p.archived ? [archived] : [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
        dates: [
          Date.now() < midnight
            ? { span: 'today', from: midnight - 86400000 }
            : { span: 'yesterday', from: midnight - 86400000, to: midnight },
        ],
      }),
    },
    { '/api/i18n/languages': { chain: ['zh-CN'], timeZone: 'UTC' } },
  );
  const choices = () => optionsOf(screen.getByRole('combobox', { name: '最后一次对话' }));
  expect(choices()).toContain('今天');
  const reads = () => listRequests().filter(params => params.archived && params.limit === 1).length;
  const count = reads();
  fireEvent(document, new Event('visibilitychange'));
  expect(reads()).toBe(count);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  await act(async () => vi.advanceTimersByTimeAsync(120000));
  fireEvent(document, new Event('visibilitychange'));
  expect(reads()).toBe(count);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  await act(async () => {
    fireEvent(document, new Event('visibilitychange'));
  });
  expect(choices()).toContain('昨天');
});

it('六千条会话共用一份工作区区分段，工作区列表变化后按新目录区分', () => {
  const projects = Array.from({ length: 120 }, (_, i) =>
    workspace(String(i), { name: '项目', root: `/group${i}/project` }),
  );
  const workspaces = [HOME_WORKSPACE, ...projects];
  const root = vi.fn(() => '/group0/project');
  Object.defineProperty(projects[0], 'root', { get: root });
  const place = placeIn(projects[0]);
  const labels = new Set(Array.from({ length: 6000 }, () => placeText(place, workspaces)));
  expect([...labels]).toEqual(['项目（group0）']);
  expect(root).toHaveBeenCalledTimes(1);
  expect(placeText(place, [HOME_WORKSPACE, projects[0]])).toBe('项目');
});

it('筛选到的工作区与日期没有剩余会话时仍列出所选名称', async () => {
  const dates = DATES.slice();
  app = await renderApp('/archive', { 'sessions/list': serve(ARCHIVED, dates) });
  choose(screen.getByRole('combobox', { name: '所在' }), 'proj');
  choose(screen.getByRole('combobox', { name: '最后一次对话' }), '昨天');
  const labels = () => ['所在', '最后一次对话'].map(name => screen.getByRole('combobox', { name }).textContent);
  const selected = labels();
  expect(selected[0]).toContain('proj');
  expect(selected[1]).toContain('昨天');
  dates.splice(1, 1);
  await act(async () =>
    server().notify('sessions/changed', { groups: [], workspaces: WORKSPACES, upserts: [], removes: ['a2'] }),
  );
  expect(labels()).toEqual(selected);
});
