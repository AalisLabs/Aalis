// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DateGroup, RPC_ERROR_CODES } from '../../packages/api-session-protocol/src/index.js';
import { SESSION_PROTOCOL } from '../../packages/plugin-webui-client/src/plugins/list.js';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  group,
  type Harness,
  HOME_WORKSPACE,
  INIT,
  language,
  listRequests,
  lists,
  main,
  placeIn,
  pluginRow,
  renderApp,
  requests,
  room,
  server,
  setupDialogs,
  summary,
  workspace,
} from './harness.js';
import { snapshot, turn, userMessage } from './items.js';

// ════════════════════════════════════════════════════════════
// 会话列表：「工作区」在上，一个工作区一组，组里是场所是它的会话；房间按适配器实例分组；状态与排序、行首标记，有未结审批的
// 不标、不靠前；房间组默认折叠，组内只露出出错、被打断、运行中、有后台工作与近 7 天她开过口的房间；归档区；只列根会话，
// 行上写「后台 N」与出错原因；行的「更多」，删除与取消登记的确认框列出会一起停掉的；推送即时更新；断线重连后重取；翻页取全；
// 新建工作区（逐层选本机文件夹）与取消登记，在工作区里新建会话
// ════════════════════════════════════════════════════════════

const DAY = 24 * 60 * 60_000;
const NOW = new Date(2026, 9, 3, 15, 0).getTime();

/** 服务进程时区里的时刻：年、月（1–12）、日、时 */
const local = (year: number, month: number, date = 1, hours = 0) => new Date(year, month - 1, date, hours).getTime();
const TODAY = local(2026, 10, 3);
/** 已归档的日期组：今天、昨天、近 7 天、近 30 天、今年的 8 月，与往年的 2025 年（12 月、3 月） */
const DATES: DateGroup[] = [
  { span: 'today', from: TODAY },
  { span: 'yesterday', from: local(2026, 10, 2), to: TODAY },
  { span: 'last7', from: local(2026, 9, 27), to: local(2026, 10, 2) },
  { span: 'last30', from: local(2026, 9, 4), to: local(2026, 9, 27) },
  { span: 'month', month: 8, from: local(2026, 8), to: local(2026, 9, 4) },
  {
    span: 'year',
    year: 2025,
    from: local(2025, 1),
    to: local(2026, 1),
    months: [
      { month: 12, from: local(2025, 12), to: local(2026, 1) },
      { month: 3, from: local(2025, 3), to: local(2025, 4) },
    ],
  },
];

/** 假的 sessions/list，已归档的列表另带日期组 */
const withDates =
  (pick: Parameters<typeof lists>[0], dates = DATES) =>
  (params: Parameters<ReturnType<typeof lists>>[0]) => ({
    ...lists(pick)(params),
    ...(params.archived ? { dates } : {}),
  });

let app: Harness | undefined;

setupDialogs();

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  FakeWebSocket.install();
  stubPlatform('MacIntel');
  stubViewport(1440);
});

afterEach(() => {
  app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const left = () => screen.getByRole('navigation', { name: '会话' });
const section = (name: string) => within(left()).getByRole('region', { name });
const titles = (list: HTMLElement) =>
  within(list)
    .queryAllByRole('link')
    .map(link => link.querySelector('.list-item-title')?.firstChild?.textContent);
/** 归档区里的日期组头（展开开关）上看得到的字，不含「已归档」本身 */
const headers = (area: HTMLElement) =>
  [...area.querySelectorAll('.disclosure')].slice(1).map(button => button.textContent);

describe('会话列表', () => {
  it('工作区的组里按出错、被打断、完成未读、运行中排前，其余按最后活动；行首标记与状态句', async () => {
    const mine = [
      summary('idle-old', { title: '旧会话', updatedAt: NOW - 3 * DAY }),
      summary('running', { title: '在跑', running: true, updatedAt: NOW - DAY }),
      summary('idle-new', { title: '新会话一', updatedAt: NOW - 60_000 }),
      summary('unread', { title: '有回复', unread: true, updatedAt: NOW - 2 * DAY }),
      summary('error', { title: '出了错', error: true, updatedAt: NOW - 5 * DAY }),
      summary('cut', { title: '断了', interrupted: true, updatedAt: NOW - 7 * DAY }),
    ];
    app = await renderApp('/s/idle-new', { 'sessions/list': lists(p => (p.section === 'owner' ? mine : [])) });
    const list = await within(section('工作区')).findByRole('list', { name: '默认工作区' });
    expect(titles(list)).toEqual(['出了错', '断了', '有回复', '在跑', '新会话一', '旧会话']);
    const row = (title: string) => within(list).getByRole('link', { name: new RegExp(title) });
    expect(row('出了错').textContent).toContain('出错');
    expect(row('断了').textContent).toContain('被打断');
    expect(row('有回复').textContent).toContain('未读');
    expect(row('在跑').textContent).toContain('运行中');
    expect(row('新会话一').getAttribute('aria-current')).toBe('page');
    expect(row('新会话一').textContent).toContain('14:59');
    expect(row('旧会话').textContent).toContain('9/30');
    expect(listRequests()[0]).toEqual({ section: 'owner', limit: 200 });
  });

  it('房间按适配器实例分组：组头写通用图标、组名与房间数；组默认折叠，点开才取组里的房间', async () => {
    const groups = [group('im-a', { label: 'QQ 主号', rooms: 3 }), group('im-b', { label: 'QQ 小号', rooms: 4 })];
    const rooms = [room('r1', 'im-a', { title: '示例群 A', lastReplyAt: NOW - DAY, updatedAt: NOW - DAY })];
    app = await renderApp('/', {
      'sessions/list': lists(p => (p.instance === 'im-a' ? rooms : []), groups),
    });
    const rooms_ = await within(left()).findByRole('region', { name: '房间' });
    const main = within(rooms_).getByRole('button', { name: /^QQ 主号/ });
    const alt = within(rooms_).getByRole('button', { name: /^QQ 小号/ });
    expect(main.getAttribute('aria-expanded')).toBe('false');
    expect(main.textContent).toContain('3 个房间');
    expect(alt.getAttribute('aria-expanded')).toBe('false');
    // 不按平台分图标：每组同一个，读屏不念
    const icons = [main, alt].map(button => button.querySelector('svg:not(:first-child)'));
    expect(icons.map(icon => icon?.getAttribute('class'))).toEqual([
      expect.stringContaining('lucide-messages-square'),
      expect.stringContaining('lucide-messages-square'),
    ]);
    expect(icons.every(icon => icon?.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(rooms_.querySelector('.badge')).toBeNull();
    expect(listRequests().filter(p => p.instance !== undefined)).toEqual([]);
    fireEvent.click(main);
    await within(rooms_).findByRole('link', { name: /示例群 A/ });
    expect(listRequests().filter(p => p.instance !== undefined)).toEqual([{ instance: 'im-a', limit: 200 }]);

    fireEvent.click(main);
    expect(within(rooms_).queryByRole('link', { name: /示例群 A/ })).toBeNull();
    fireEvent.click(alt);
    await vi.waitFor(() => expect(listRequests().some(p => p.instance === 'im-b')).toBe(true));
  });

  it('组内只露出出错、被打断、运行中与近 7 天她开过口的房间，其余收在「其余 N 个」里；多账号时标出账号', async () => {
    const groups = [group('im-a', { label: 'QQ 主号', rooms: 6, accounts: 2 })];
    const rooms = [
      room('r-recent', 'im-a', { title: '昨天说过话', lastReplyAt: NOW - DAY, updatedAt: NOW - 2000 }),
      room('r-error', 'im-a', { title: '出错的群', error: true, updatedAt: NOW - 3000 }),
      room('r-running', 'im-a', { title: '正在回复', running: true, updatedAt: NOW - 4000 }),
      room('r-cut', 'im-a', { title: '被打断的群', interrupted: true, updatedAt: NOW - 4500 }),
      room('r-stale', 'im-a', { title: '八天前', lastReplyAt: NOW - 8 * DAY, updatedAt: NOW - 5000, account: '10002' }),
      room('r-never', 'im-a', { title: '没开过口', updatedAt: NOW - 6000 }),
    ];
    app = await renderApp('/', { 'sessions/list': lists(p => (p.instance === 'im-a' ? rooms : []), groups) });
    fireEvent.click(await within(left()).findByRole('button', { name: /^QQ 主号/ }));
    const list = await within(left()).findByRole('list', { name: 'QQ 主号' });
    expect(titles(list)).toEqual(['昨天说过话', '出错的群', '正在回复', '被打断的群']);
    expect(within(list).getByRole('link', { name: /正在回复/ }).textContent).toContain('运行中');
    expect(within(list).getByRole('link', { name: /被打断的群/ }).textContent).toContain('被打断');
    expect(within(list).getByRole('link', { name: /昨天说过话/ }).textContent).toContain('10001');
    fireEvent.click(within(list).getByRole('button', { name: '其余 2 个' }));
    expect(titles(list)).toEqual(['昨天说过话', '出错的群', '正在回复', '被打断的群', '八天前', '没开过口']);
    expect(within(list).getByRole('link', { name: /八天前/ }).textContent).toContain('10002');
    fireEvent.click(within(list).getByRole('button', { name: '收起' }));
    expect(titles(list)).toHaveLength(4);
  });

  it('正在看的房间即使不在露出之列也在组里', async () => {
    const groups = [group('im-a', { label: 'QQ 主号', rooms: 1 })];
    const rooms = [room('r-quiet', 'im-a', { title: '安静的群' })];
    app = await renderApp('/s/r-quiet', { 'sessions/list': lists(p => (p.instance === 'im-a' ? rooms : []), groups) });
    fireEvent.click(await within(left()).findByRole('button', { name: /^QQ 主号/ }));
    const list = await within(left()).findByRole('list', { name: 'QQ 主号' });
    expect(titles(list)).toEqual(['安静的群']);
  });

  it('组头的「表格」打开这一组的房间表，房间表打开时它是当前项；还没记下实例的组按平台', async () => {
    const groups = [group('im-a', { label: 'QQ 主号', rooms: 2 }), group(undefined, { label: 'onebot', rooms: 1 })];
    app = await renderApp('/', { 'sessions/list': lists(() => [], groups) });
    fireEvent.click(await within(left()).findByRole('button', { name: '用表格查看「QQ 主号」的全部房间' }));
    expect(app.where()).toBe('/rooms?instance=im-a');
    expect(
      within(left()).getByRole('button', { name: '用表格查看「QQ 主号」的全部房间' }).getAttribute('aria-current'),
    ).toBe('page');
    fireEvent.click(within(left()).getByRole('button', { name: '用表格查看「onebot」的全部房间' }));
    expect(app.where()).toBe('/rooms?platform=onebot');
  });

  it('推送即时更新：新会话、排序变化、归档后移出、删除；分组跟着推送换', async () => {
    const mine = [
      summary('a', { title: '甲', updatedAt: NOW - 2000 }),
      summary('b', { title: '乙', updatedAt: NOW - 1000 }),
    ];
    app = await renderApp('/', { 'sessions/list': lists(p => (p.section === 'owner' ? mine : [])) });
    const list = await within(section('工作区')).findByRole('list', { name: '默认工作区' });
    expect(titles(list)).toEqual(['乙', '甲']);
    const server = FakeWebSocket.at('/session');
    act(() =>
      server.notify('sessions/changed', {
        upserts: [summary('c', { title: '丙', updatedAt: NOW }), summary('a', { title: '甲', updatedAt: NOW - 500 })],
        removes: [],
        groups: [group('im-a', { label: 'QQ 主号', rooms: 1 })],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(titles(list)).toEqual(['丙', '甲', '乙']);
    expect(within(left()).getByRole('button', { name: /^QQ 主号/ })).toBeTruthy();
    act(() =>
      server.notify('sessions/changed', {
        upserts: [summary('c', { title: '丙', archived: true }), room('r', 'im-a')],
        removes: ['b'],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(titles(list)).toEqual(['甲']);
    expect(within(left()).queryByRole('region', { name: '房间' })).toBeNull();
  });

  it('断线重连后重取', async () => {
    let mine = [summary('a', { title: '甲' })];
    app = await renderApp('/', { 'sessions/list': lists(p => (p.section === 'owner' ? mine : [])) });
    const list = await within(section('工作区')).findByRole('list', { name: '默认工作区' });
    act(() => FakeWebSocket.at('/session').drop());
    mine = [summary('a', { title: '甲' }), summary('b', { title: '乙', updatedAt: 1 })];
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await app.reconnect();
    await vi.waitFor(() => expect(titles(list)).toEqual(['乙', '甲']));
  });

  it('翻页取全；翻页途中来了推送就重取一遍', async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => summary(`s${i}`, { title: `会话${i}` }));
    let pushDuringFirstPage = true;
    app = await renderApp('/', {
      'sessions/list': p => {
        if (p.section !== 'owner') return { sessions: [], groups: [], workspaces: [HOME_WORKSPACE] };
        if (p.cursor === undefined) {
          if (pushDuringFirstPage) {
            pushDuringFirstPage = false;
            FakeWebSocket.at('/session').notify('sessions/changed', {
              upserts: [],
              removes: ['s0'],
              groups: [],
              workspaces: [HOME_WORKSPACE],
            });
          }
          return { sessions: page(200), nextCursor: '200', groups: [], workspaces: [HOME_WORKSPACE] };
        }
        return { sessions: [summary('last', { title: '最后一个' })], groups: [], workspaces: [HOME_WORKSPACE] };
      },
    });
    const list = await within(section('工作区')).findByRole('list', { name: '默认工作区' });
    await vi.waitFor(() => expect(titles(list)).toHaveLength(201));
    const owner = listRequests().filter(p => p.section === 'owner');
    expect(owner).toEqual([
      { section: 'owner', limit: 200 },
      { section: 'owner', limit: 200, cursor: '200' },
      { section: 'owner', limit: 200 },
      { section: 'owner', limit: 200, cursor: '200' },
    ]);
  });

  it('翻页途中一直有推送时最多取三遍，最后一遍途中收到的推送补上', async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => summary(`s${i}`, { title: `会话${i}` }));
    let round = 0;
    app = await renderApp('/', {
      'sessions/list': p => {
        if (p.section !== 'owner') return { sessions: [], groups: [], workspaces: [HOME_WORKSPACE] };
        if (p.cursor !== undefined)
          return { sessions: [summary('last', { title: '最后一个' })], groups: [], workspaces: [HOME_WORKSPACE] };
        round++;
        const pushed = summary(`pushed-${round}`, { title: `推送${round}`, updatedAt: NOW });
        FakeWebSocket.at('/session').notify('sessions/changed', {
          upserts: [pushed],
          removes: [],
          groups: [],
          workspaces: [HOME_WORKSPACE],
        });
        return { sessions: page(200), nextCursor: '200', groups: [], workspaces: [HOME_WORKSPACE] };
      },
    });
    const list = await within(section('工作区')).findByRole('list', { name: '默认工作区' });
    await vi.waitFor(() => expect(titles(list)).toHaveLength(202));
    expect(titles(list)[0]).toBe('推送3');
    expect(listRequests().filter(p => p.section === 'owner')).toHaveLength(6);
  });

  it('取不到时「查看日志」链到负责会话协议的实例的日志：此刻在提供它的，没人在提供时是包清单声明要提供它的；插件列表里都没有时不出现，不改链到别的实例', async () => {
    // 排在前面的停用插件也声明了会话协议：此刻在提供它的优先
    let plugins = [
      pluginRow('zz-ui', { self: true }),
      pluginRow('zz-old', { state: 'disabled', declaredProvides: [SESSION_PROTOCOL] }),
      pluginRow('zz-sessions', { declaredProvides: [SESSION_PROTOCOL], providing: { [SESSION_PROTOCOL]: 1 } }),
    ];
    app = await renderApp(
      '/',
      {
        'sessions/list': () => {
          throw new Error('存储读取失败');
        },
      },
      { '/api/plugins': () => ({ plugins }) },
    );
    const alert = await within(left()).findByRole('alert');
    expect(alert.textContent).toContain('会话列表没取到');
    await vi.waitFor(() =>
      expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
        '/health/logs?plugin=zz-sessions',
      ),
    );
    // 换成另一个会话服务插件，它失败了、没人在提供：按包清单认出它
    plugins = [
      pluginRow('zz-ui', { self: true }),
      pluginRow('zz-sessions-2', { state: 'error', error: '打不开存储', declaredProvides: [SESSION_PROTOCOL] }),
    ];
    act(() => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
    await vi.waitFor(() =>
      expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
        '/health/logs?plugin=zz-sessions-2',
      ),
    );
    plugins = [pluginRow('zz-ui', { self: true })];
    act(() => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(within(alert).queryByRole('link', { name: '查看日志' })).toBeNull());
  });

  it('取不到时就地写明原因，可以重试；之后来的推送不把错误冲掉', async () => {
    let fail = true;
    app = await renderApp('/', {
      'sessions/list': () => {
        if (fail) throw new Error('存储读取失败');
        return { sessions: [summary('a', { title: '甲' })], groups: [], workspaces: [HOME_WORKSPACE] };
      },
    });
    const alert = await within(left()).findByRole('alert');
    expect(alert.textContent).toContain('存储读取失败');
    act(() =>
      FakeWebSocket.at('/session').notify('sessions/changed', {
        upserts: [summary('b', { title: '乙' })],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(within(left()).getByRole('alert').textContent).toContain('存储读取失败');
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    const mine = await within(left()).findByRole('region', { name: '工作区' });
    expect(within(mine).getByRole('link', { name: /甲/ })).toBeTruthy();
  });

  it('还没有会话时只写一行', async () => {
    app = await renderApp('/', { 'sessions/list': lists(() => []) });
    expect(await within(section('工作区')).findByText('还没有会话')).toBeTruthy();
  });

  it('左栏只列根会话、行上没有子会话的展开；有后台工作的行写「后台 N」，出错的行写一句原因', async () => {
    const mine = [
      summary('p', { title: '父会话', childCount: 2, background: 2, updatedAt: NOW - 1000 }),
      summary('busy', { title: '在跑又有后台', running: true, background: 1, updatedAt: NOW - 2000 }),
      summary('broken', { title: '出了错', error: true, reason: '模型服务返回 500', updatedAt: NOW - 3000 }),
      summary('quiet', { title: '出错没原因', error: true, updatedAt: NOW - 4000 }),
      summary('cut', { title: '断了', interrupted: true, reason: '处理消息的插件停下了', updatedAt: NOW - 5000 }),
    ];
    app = await renderApp('/', { 'sessions/list': lists(p => (p.section === 'owner' ? mine : [])) });
    const list = await within(section('工作区')).findByRole('list', { name: '默认工作区' });
    const row = (title: string) => within(list).getByRole('link', { name: new RegExp(title) });
    expect(row('父会话').textContent).toContain('后台 2');
    expect(row('在跑又有后台').textContent).toContain('运行中');
    expect(row('在跑又有后台').textContent).not.toContain('后台 1');
    expect(row('出了错').textContent).toContain('模型服务返回 500');
    expect(row('出了错').querySelector('.status-text')?.getAttribute('data-state')).toBe('error');
    expect(row('出错没原因').textContent).toContain('出错');
    expect(row('断了').textContent).toContain('处理消息的插件停下了');
    expect(row('断了').querySelector('.status-text')?.getAttribute('data-state')).toBe('attention');
    expect(within(left()).queryAllByRole('button', { name: /子任务|子会话/ })).toEqual([]);
    expect(listRequests().filter(p => p.parentId !== undefined)).toEqual([]);
  });

  it('房间组里有后台工作的房间露出来，单行的右侧写「后台 N」', async () => {
    const groups = [group('im-a', { label: 'QQ 主号', rooms: 2 })];
    const rooms = [
      room('r-busy', 'im-a', { title: '后台在跑的群', background: 1, updatedAt: NOW - 1000 }),
      room('r-never', 'im-a', { title: '没开过口', updatedAt: NOW - 2000 }),
    ];
    app = await renderApp('/', { 'sessions/list': lists(p => (p.instance === 'im-a' ? rooms : []), groups) });
    fireEvent.click(await within(left()).findByRole('button', { name: /^QQ 主号/ }));
    const list = await within(left()).findByRole('list', { name: 'QQ 主号' });
    expect(titles(list)).toEqual(['后台在跑的群']);
    expect(within(list).getByRole('link', { name: /后台在跑的群/ }).textContent).toContain('后台 1');
  });
});

describe('英文界面', () => {
  it('分组的标题、房间组的房间数、归档的 Toast', async () => {
    const groups = [group('im-a', { label: 'QQ 主号', rooms: 3 })];
    const rooms = [room('r1', 'im-a', { title: '示例群 A', updatedAt: NOW - DAY })];
    app = await renderApp(
      '/',
      {
        'sessions/list': lists(
          p => (p.section === 'owner' ? [summary('a', { title: '整理周报' })] : p.instance === 'im-a' ? rooms : []),
          groups,
        ),
        'session/batch': () => ({ failed: [] }),
      },
      language(['en']),
    );
    const nav = within(screen.getByRole('navigation', { name: 'Sessions' }));
    const rooms_ = await nav.findByRole('region', { name: 'Rooms' });
    expect(within(rooms_).getByRole('button', { name: /^QQ 主号/ }).textContent).toContain('3 rooms');
    const row = await within(nav.getByRole('region', { name: 'Workspaces' })).findByRole('listitem');
    fireEvent.click(within(row).getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));
    expect(await screen.findByText('Archived “整理周报”')).toBeTruthy();
  });
});

describe('行的「更多」与归档区', () => {
  const mine = [summary('a', { title: '整理周报' })];

  async function menu(item: string) {
    const row = await within(screen.getByRole('region', { name: '工作区' })).findByRole('listitem');
    fireEvent.click(within(row).getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: item }));
  }

  it('改名：表单对话框，保存后发 session/rename；名字空着不能保存', async () => {
    const renamed: unknown[] = [];
    app = await renderApp('/', {
      'sessions/list': lists(p => (p.section === 'owner' ? mine : [])),
      'session/rename': params => {
        renamed.push(params);
        return {};
      },
    });
    await menu('改名');
    const dialog = screen.getByRole('dialog', { name: '改名' });
    const input = within(dialog).getByRole('textbox', { name: '会话名' });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '  ' } });
    expect(within(dialog).getByRole('button', { name: '保存' })).toHaveProperty('disabled', true);
    fireEvent.change(input, { target: { value: ' 周报模板 ' } });
    fireEvent.submit(input);
    await vi.waitFor(() => expect(renamed).toEqual([{ sessionId: 'a', title: '周报模板' }]));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('改名失败时对话框不关，写明原因', async () => {
    app = await renderApp('/', {
      'sessions/list': lists(p => (p.section === 'owner' ? mine : [])),
      'session/rename': () => {
        throw new Error('会话不存在：a');
      },
    });
    await menu('改名');
    const dialog = screen.getByRole('dialog', { name: '改名' });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('会话不存在：a');
  });

  it('归档直接做，Toast 带「撤销」，撤销即恢复', async () => {
    const calls: unknown[] = [];
    app = await renderApp('/', {
      'sessions/list': lists(p => (p.section === 'owner' ? mine : [])),
      'session/batch': params => {
        calls.push(['batch', params]);
        return { failed: [] };
      },
      'session/unarchive': params => {
        calls.push(['unarchive', params]);
        return {};
      },
    });
    await menu('归档');
    const toast = await screen.findByText('已归档「整理周报」');
    fireEvent.click(within(toast.closest('.toast') as HTMLElement).getByRole('button', { name: '撤销' }));
    await vi.waitFor(() =>
      expect(calls).toEqual([
        ['batch', { op: 'archive', ids: ['a'] }],
        ['unarchive', { sessionId: 'a' }],
      ]),
    );
  });

  it('删除先确认：点名对象、写明会清空长期记忆，焦点在「取消」上；确认后删除，失败的出错 Toast', async () => {
    const deleted: unknown[] = [];
    app = await renderApp('/', {
      'sessions/list': lists(p => (p.section === 'owner' ? mine : [])),
      'session/batch': params => {
        deleted.push(params);
        return { failed: [{ sessionId: 'a', message: '存储写入失败' }] };
      },
    });
    await menu('删除');
    const dialog = screen.getByRole('dialog', { name: '删除会话「整理周报」？' });
    expect(dialog.textContent).toContain('长期记忆');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    await vi.waitFor(() => expect(deleted).toEqual([{ op: 'delete', ids: ['a'] }]));
    expect((await screen.findByRole('alert')).textContent).toContain('存储写入失败');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('关闭删除确认框后重新打开，上次删除的回应不关闭新框', async () => {
    app = await renderApp('/', { 'sessions/list': lists(p => (p.section === 'owner' ? mine : [])) });
    await menu('删除');
    const dialog = () => within(screen.getByRole('dialog'));
    fireEvent.click(dialog().getByRole('button', { name: '删除' }));
    expect(requests('session/batch')).toHaveLength(1);
    fireEvent.click(dialog().getByRole('button', { name: '取消' }));
    await menu('删除');
    await act(async () => server().reply('session/batch', { failed: [] }));
    expect(dialog().getByRole('button', { name: '删除' })).toBeTruthy();
  });

  describe('删除确认框列出会一起停掉的', () => {
    /** 确认框正文的各段 */
    const paragraphs = (dialog: HTMLElement) =>
      [...dialog.querySelectorAll('.dialog-body > p')].map(p => p.textContent);
    const NOTE = '会话的消息记录与长期记忆都会清空，删除后不能恢复。';

    it('打开时按要删的会话请求一次，在说明之前加一行：子会话与各类各几个', async () => {
      app = await renderApp('/', {
        'sessions/list': lists(p => (p.section === 'owner' ? mine : [])),
        'sessions/holdings': () => ({
          children: 2,
          items: [
            { label: '在跑的回合', count: 1 },
            { label: '后台任务', count: 3 },
          ],
        }),
      });
      await menu('删除');
      const dialog = screen.getByRole('dialog', { name: '删除会话「整理周报」？' });
      await vi.waitFor(() =>
        expect(paragraphs(dialog)).toEqual(['会一起停掉并删除：子会话 2 个、在跑的回合 1 个、后台任务 3 个', NOTE]),
      );
      expect(requests('sessions/holdings')).toEqual([{ sessionIds: ['a'] }]);
    });

    it('没有会一起停掉的不加这一行；请求失败写明列不出与原因', async () => {
      app = await renderApp('/', {
        'sessions/list': lists(p => (p.section === 'owner' ? mine : [])),
        'sessions/holdings': () => ({ children: 0, items: [] }),
      });
      await menu('删除');
      const dialog = screen.getByRole('dialog', { name: '删除会话「整理周报」？' });
      await vi.waitFor(() => expect(requests('sessions/holdings')).toHaveLength(1));
      await act(async () => {});
      expect(paragraphs(dialog)).toEqual([NOTE]);
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));

      server().serve({
        'sessions/holdings': () => {
          throw new Error('<没有贡献点服务>');
        },
      });
      await menu('删除');
      const again = screen.getByRole('dialog', { name: '删除会话「整理周报」？' });
      await vi.waitFor(() => expect(paragraphs(again)).toEqual(['列不出会一起停掉的：<没有贡献点服务>', NOTE]));
    });

    it('关上之后才回来的不用：再打开时等这一次的回应', async () => {
      app = await renderApp('/', { 'sessions/list': lists(p => (p.section === 'owner' ? mine : [])) });
      await menu('删除');
      const first = screen.getByRole('dialog', { name: '删除会话「整理周报」？' });
      await vi.waitFor(() => expect(requests('sessions/holdings')).toHaveLength(1));
      fireEvent.click(within(first).getByRole('button', { name: '取消' }));
      await menu('删除');
      await vi.waitFor(() => expect(requests('sessions/holdings')).toHaveLength(2));
      const [late] = server().frames.filter(frame => frame.method === 'sessions/holdings');
      act(() =>
        server().push({
          jsonrpc: '2.0',
          id: late.id,
          result: { children: 0, items: [{ label: '<旧的>', count: 9 }] },
        }),
      );
      await act(async () => {});
      const dialog = screen.getByRole('dialog', { name: '删除会话「整理周报」？' });
      expect(paragraphs(dialog)).toEqual([NOTE]);
      act(() => server().reply('sessions/holdings', { children: 0, items: [{ label: '定时任务', count: 1 }] }));
      await vi.waitFor(() => expect(paragraphs(dialog)).toEqual(['会一起停掉并删除：定时任务 1 个', NOTE]));
    });

    it('开着时换了要删的会话：这一次的回应到之前不显示上一次的，换走之前发的晚到了也不用', async () => {
      const three = [
        summary('a', { title: '甲', updatedAt: NOW - 3000 }),
        summary('b', { title: '乙', updatedAt: NOW - 2000 }),
        summary('c', { title: '丙', updatedAt: NOW - 1000 }),
      ];
      app = await renderApp('/', { 'sessions/list': lists(p => (p.section === 'owner' ? three : [])) });
      const region = screen.getByRole('region', { name: '工作区' });
      await within(region).findByRole('link', { name: /甲/ });
      /** 在标题是 title 的那一行的「更多」里点「删除」：确认框开着时也点得到，换的是它要删的会话 */
      const remove = (title: string) => {
        const row = within(region)
          .getByRole('link', { name: new RegExp(title) })
          .closest('li') as HTMLElement;
        fireEvent.click(within(row).getByRole('button', { name: '更多' }));
        fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
      };
      /** 回应第 index 个 sessions/holdings 请求 */
      const answer = (index: number, label: string) => {
        const { id } = server().frames.filter(frame => frame.method === 'sessions/holdings')[index];
        act(() => server().push({ jsonrpc: '2.0', id, result: { children: 0, items: [{ label, count: 1 }] } }));
      };
      const dialog = () => screen.getByRole('dialog');

      remove('甲');
      await vi.waitFor(() => expect(requests('sessions/holdings')).toHaveLength(1));
      answer(0, '<甲的>');
      await vi.waitFor(() => expect(paragraphs(dialog())).toEqual(['会一起停掉并删除：<甲的> 1 个', NOTE]));

      remove('乙');
      await vi.waitFor(() =>
        expect(requests('sessions/holdings')).toEqual([{ sessionIds: ['a'] }, { sessionIds: ['b'] }]),
      );
      expect(screen.getByRole('dialog', { name: '删除会话「乙」？' })).toBe(dialog());
      expect(paragraphs(dialog()), '乙的回应还没到').toEqual([NOTE]);

      remove('丙');
      await vi.waitFor(() => expect(requests('sessions/holdings')).toHaveLength(3));
      answer(2, '<丙的>');
      await vi.waitFor(() => expect(paragraphs(dialog())).toEqual(['会一起停掉并删除：<丙的> 1 个', NOTE]));
      answer(1, '<乙的>');
      await act(async () => {});
      expect(paragraphs(dialog()), '换走之前发的晚到了').toEqual(['会一起停掉并删除：<丙的> 1 个', NOTE]);
    });
  });

  it('已归档区默认折叠；展开时只取日期组、只写组头（今天、昨天、近 7 天、近 30 天、今年的月、往年的年），组默认折叠，展开一组才按它的范围取；年展开出它的月，月的读屏名带年；行的「更多」能恢复', async () => {
    const talked = summary('t1', {
      title: '今天聊过',
      archived: true,
      lastTurn: { outcome: 'replied', endedAt: NOW - 2 * 60 * 60_000 },
      updatedAt: NOW,
    });
    const winter = summary('d1', { title: '去年腊月', archived: true, createdAt: local(2025, 12, 20) });
    const restored: unknown[] = [];
    app = await renderApp('/', {
      'sessions/list': withDates(p =>
        !p.archived
          ? p.section === 'owner'
            ? mine
            : []
          : p.from === TODAY
            ? [talked]
            : p.from === local(2025, 12)
              ? [winter]
              : [],
      ),
      'session/unarchive': params => {
        restored.push(params);
        return {};
      },
    });
    const toggle = await within(left()).findByRole('button', { name: '已归档' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(listRequests().some(p => p.archived)).toBe(false);
    fireEvent.click(toggle);
    const area = section('已归档');
    await within(area).findByRole('button', { name: '今天' });
    expect(headers(area)).toEqual(['今天', '昨天', '近 7 天', '近 30 天', '8 月', '2025 年']);
    expect(within(area).queryAllByRole('list')).toEqual([]);
    expect(listRequests().filter(p => p.archived)).toEqual([{ archived: true, limit: 1 }]);

    fireEvent.click(within(area).getByRole('button', { name: '今天' }));
    const today = await within(area).findByRole('list', { name: '今天' });
    expect(titles(today)).toEqual(['今天聊过']);
    expect(within(today).getByRole('link').querySelector('time')?.textContent, '写最后一次对话的时间').toBe('13:00');
    expect(
      listRequests()
        .filter(p => p.archived)
        .at(-1),
    ).toEqual({ archived: true, from: TODAY, limit: 200 });

    fireEvent.click(within(area).getByRole('button', { name: '2025 年' }));
    expect(headers(area)).toEqual(['今天', '昨天', '近 7 天', '近 30 天', '8 月', '2025 年', '12 月', '3 月']);
    expect(listRequests().filter(p => p.archived)).toHaveLength(2);
    fireEvent.click(within(area).getByRole('button', { name: '2025 年 12 月' }));
    const december = await within(area).findByRole('list', { name: '2025 年 12 月' });
    expect(titles(december)).toEqual(['去年腊月']);
    expect(
      listRequests()
        .filter(p => p.archived)
        .at(-1),
    ).toEqual({
      archived: true,
      from: local(2025, 12),
      to: local(2026, 1),
      limit: 200,
    });

    fireEvent.click(within(today).getByRole('button', { name: '更多' }));
    expect(screen.queryByRole('menuitem', { name: '改名' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '恢复' }));
    await vi.waitFor(() => expect(restored).toEqual([{ sessionId: 't1' }]));
  });

  it('一组里先显示 50 个，下面「再显示」接着显示 50 个，剩下不到 50 个时写剩下的数', async () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      summary(`s${i}`, { title: `会话${i}`, archived: true, createdAt: NOW - 1000 - i }),
    );
    app = await renderApp('/', { 'sessions/list': withDates(p => (p.archived ? many : [])) });
    fireEvent.click(await within(left()).findByRole('button', { name: '已归档' }));
    fireEvent.click(await within(section('已归档')).findByRole('button', { name: '今天' }));
    const list = await within(section('已归档')).findByRole('list', { name: '今天' });
    expect(titles(list)).toHaveLength(50);
    expect(titles(list)[0]).toBe('会话0');
    fireEvent.click(within(list).getByRole('button', { name: '再显示 50 个' }));
    expect(titles(list)).toHaveLength(100);
    fireEvent.click(within(list).getByRole('button', { name: '再显示 20 个' }));
    expect(titles(list)).toHaveLength(120);
    expect(within(list).queryByRole('button', { name: /再显示/ })).toBeNull();
  });

  it('推送即时更新：展开着的组按最后一次对话增删、重排，恢复了的移出；日期组随推送重取', async () => {
    let dates: DateGroup[] = [DATES[0]];
    const first = summary('t1', { title: '甲', archived: true, createdAt: NOW - 3000 });
    app = await renderApp('/', {
      'sessions/list': p => ({
        ...lists(q => (q.archived ? [first] : []))(p),
        ...(p.archived ? { dates } : {}),
      }),
    });
    fireEvent.click(await within(left()).findByRole('button', { name: '已归档' }));
    const area = section('已归档');
    fireEvent.click(await within(area).findByRole('button', { name: '今天' }));
    const list = await within(area).findByRole('list', { name: '今天' });
    expect(titles(list)).toEqual(['甲']);
    const server = FakeWebSocket.at('/session');
    dates = [DATES[0], DATES[1]];
    act(() =>
      server.notify('sessions/changed', {
        upserts: [
          summary('t2', {
            title: '乙',
            archived: true,
            createdAt: NOW - 5000,
            lastTurn: { outcome: 'silent', endedAt: NOW - 1000 },
          }),
          summary('t3', { title: '丙', archived: true, createdAt: local(2026, 10, 2, 9) }),
          summary('t4', { title: '丁', createdAt: NOW - 500 }),
        ],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(titles(list)).toEqual(['乙', '甲']);
    await within(area).findByRole('button', { name: '昨天' });
    act(() =>
      server.notify('sessions/changed', {
        upserts: [
          summary('t2', { title: '乙', archived: false, lastTurn: { outcome: 'silent', endedAt: NOW - 1000 } }),
        ],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(titles(list)).toEqual(['甲']);
  });

  it('没有归档的会话时写一行', async () => {
    app = await renderApp('/', {
      'sessions/list': p => ({ ...lists(() => [])(p), ...(p.archived ? { dates: [] } : {}) }),
    });
    fireEvent.click(await within(left()).findByRole('button', { name: '已归档' }));
    expect(await within(left()).findByText('没有归档的会话')).toBeTruthy();
  });

  it('「新会话」去新会话（桌面上就是首页），悬停提示写快捷键', async () => {
    app = await renderApp('/s/a', { 'sessions/list': lists(() => mine) });
    const button = within(left()).getByRole('button', { name: '新会话' });
    expect(button.getAttribute('title')).toBe('新会话（⇧⌘O）');
    fireEvent.click(button);
    expect(app.where()).toBe('/');
  });

  it('手机的第一层：顶栏左边是标题，右边是搜索与新会话两个图标按钮', async () => {
    stubViewport(390);
    app = await renderApp('/', { 'sessions/list': lists(() => mine) });
    const header = within(left().querySelector('.session-list-header') as HTMLElement);
    expect(header.getByRole('heading', { name: '会话' })).toBeTruthy();
    expect(
      header.getAllByRole('button').map(button => [button.getAttribute('aria-label'), button.textContent]),
    ).toEqual([
      ['搜索', ''],
      ['新会话', ''],
    ]);
    fireEvent.click(header.getByRole('button', { name: '新会话' }));
    expect(app.where()).toBe('/new');
  });
});

describe('工作区', () => {
  const proj = workspace('w1', { name: '项目甲', sessions: 5 });
  const empty = workspace('w2', { name: '空的' });
  const region = () => section('工作区');
  /** 组头的折叠开关：名字开头 */
  const toggle = (name: string) => within(region()).getByRole('button', { name: new RegExp(`^${name}`) });

  it('一组一个工作区：默认工作区在最上，其后按服务端给的先后，组头写名字与没归档的根会话数；组里列场所是它的会话，没有场所的在默认工作区；空组写「还没有会话」', async () => {
    const mine = [
      summary('a', { title: '默认里的', updatedAt: NOW - 1000 }),
      summary('b', { title: '项目里的', place: placeIn(proj) }),
      summary('u', { title: '空记录', place: undefined, updatedAt: NOW - 2000 }),
    ];
    app = await renderApp('/', {
      'sessions/list': lists(p => (p.section === 'owner' ? mine : []), [], [HOME_WORKSPACE, proj, empty]),
    });
    await within(region()).findByRole('list', { name: '默认工作区' });
    expect(
      within(region())
        .getAllByRole('button', { expanded: true })
        .map(button => button.textContent),
    ).toEqual(['默认工作区2 个会话', '项目甲1 个会话', '空的0 个会话']);
    expect(titles(within(region()).getByRole('list', { name: '默认工作区' }))).toEqual(['默认里的', '空记录']);
    expect(titles(within(region()).getByRole('list', { name: '项目甲' }))).toEqual(['项目里的']);
    expect(within(region()).queryByRole('list', { name: '空的' })).toBeNull();
    expect(within(region()).getAllByText('还没有会话')).toHaveLength(1);
    expect(within(left()).queryByRole('region', { name: '我的' })).toBeNull();
  });

  it('项目工作区的组头悬停写出登记的目录（同名的工作区分得出来），默认工作区的组头没有', async () => {
    app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]) });
    await within(region()).findByRole('button', { name: /^项目甲/ });
    expect(toggle('项目甲').getAttribute('title')).toBe(proj.root);
    expect(toggle('默认工作区').hasAttribute('title')).toBe(false);
  });

  it('同名的项目工作区：名字后面写出登记的目录里足以分开它们的那几段，组头、加号、「更多」、组里列表的读屏名与新会话页的标题都带上；不重名的不写', async () => {
    const groups = [
      workspace('a1', { name: 'app', root: '/zz/work/app' }),
      workspace('a2', { name: 'app', root: '/zz/personal/app' }),
      workspace('l1', { name: 'lib', root: '/zz/a/x/lib' }),
      workspace('l2', { name: 'lib', root: '/zz/b/x/lib' }),
    ];
    const mine = [summary('a', { title: '甲', place: placeIn(groups[0]) })];
    app = await renderApp('/', {
      'sessions/list': lists(p => (p.section === 'owner' ? mine : []), [], [HOME_WORKSPACE, proj, ...groups]),
    });
    await within(region()).findByRole('list', { name: 'app（work）' });
    expect(
      within(region())
        .getAllByRole('button', { expanded: true })
        .map(button => button.textContent),
    ).toEqual([
      '默认工作区0 个会话',
      '项目甲0 个会话',
      'appwork1 个会话',
      'apppersonal0 个会话',
      'liba/x0 个会话',
      'libb/x0 个会话',
    ]);
    fireEvent.click(within(region()).getByRole('button', { name: '「lib（b/x）」的更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '取消登记' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '取消登记工作区「lib（b/x）」？' })).getByRole('button', {
        name: '取消',
      }),
    );
    fireEvent.click(within(region()).getByRole('button', { name: '在「app（personal）」里新建会话' }));
    await screen.findByRole('heading', { name: '新会话：app（personal）' });
  });

  it('项目工作区与默认工作区同名：项目工作区带上区分段，默认工作区照旧', async () => {
    const same = workspace('d1', { name: HOME_WORKSPACE.name, root: '/zz/code/默认工作区' });
    app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, same]) });
    await within(region()).findByRole('button', { name: '在「默认工作区（code）」里新建会话' });
    expect(
      within(region())
        .getAllByRole('button', { expanded: true })
        .map(button => button.textContent),
    ).toEqual(['默认工作区0 个会话', '默认工作区code0 个会话']);
  });

  it('区分段照登记的目录自己的写法切段：斜杠开头的只按斜杠切（反斜杠是名字里的普通字符），盘符开头的两种分隔符都认', async () => {
    const groups = [
      workspace('b1', { name: 'web', root: '/zz/a\\b/web' }),
      workspace('b2', { name: 'web', root: '/zz/a/b/web' }),
      workspace('c1', { name: 'app', root: 'C:\\zz\\work\\app' }),
      workspace('c2', { name: 'app', root: 'C:\\zz\\personal\\app' }),
    ];
    app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, ...groups]) });
    await within(region()).findAllByRole('button', { name: /^web/ });
    expect(
      within(region())
        .getAllByRole('button', { name: /里新建会话$/ })
        .map(button => button.getAttribute('aria-label')),
    ).toEqual([
      '在「默认工作区」里新建会话',
      '在「web（a\\b）」里新建会话',
      '在「web（b）」里新建会话',
      '在「app（work）」里新建会话',
      '在「app（personal）」里新建会话',
    ]);
  });

  it('同名的两个里有一个登记在根目录下一层（上一级就是根）：它的区分段写「/」，不留空', async () => {
    const groups = [workspace('t1', { name: 'app', root: '/app' }), workspace('t2', { name: 'app', root: '/zz/app' })];
    app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, ...groups]) });
    await within(region()).findAllByRole('button', { name: /^app/ });
    expect(
      within(region())
        .getAllByRole('button', { name: /里新建会话$/ })
        .map(button => button.getAttribute('aria-label')),
    ).toEqual(['在「默认工作区」里新建会话', '在「app（/）」里新建会话', '在「app（zz）」里新建会话']);
  });

  it('只有默认工作区时照样是一组；组默认展开，折叠后不列、再点又列出', async () => {
    app = await renderApp('/', { 'sessions/list': lists(p => (p.section === 'owner' ? [summary('a')] : [])) });
    await within(region()).findByRole('list', { name: '默认工作区' });
    expect(within(region()).getAllByRole('button', { expanded: true })).toHaveLength(1);
    fireEvent.click(toggle('默认工作区'));
    expect(toggle('默认工作区').getAttribute('aria-expanded')).toBe('false');
    expect(within(region()).queryByRole('list', { name: '默认工作区' })).toBeNull();
    fireEvent.click(toggle('默认工作区'));
    expect(within(region()).getByRole('list', { name: '默认工作区' })).toBeTruthy();
  });

  it('推送来了新组就出现，组没了就消失，组里的会话随之', async () => {
    app = await renderApp('/', { 'sessions/list': lists(() => []) });
    await within(region()).findByText('还没有会话');
    act(() =>
      server().notify('sessions/changed', {
        upserts: [summary('b', { title: '项目里的', place: placeIn(proj) })],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE, proj],
      }),
    );
    expect(titles(within(region()).getByRole('list', { name: '项目甲' }))).toEqual(['项目里的']);
    act(() =>
      server().notify('sessions/changed', { upserts: [], removes: ['b'], groups: [], workspaces: [HOME_WORKSPACE] }),
    );
    expect(within(region()).queryByRole('button', { name: /^项目甲/ })).toBeNull();
    expect(within(region()).queryByRole('list', { name: '项目甲' })).toBeNull();
  });

  it('组头的加号带着键去新建页：标题写「新会话：工作区名」，发出时 session/create 带上它；左栏顶部的「新会话」照旧不带', async () => {
    app = await renderApp('/s/a', {
      'sessions/list': lists(p => (p.section === 'owner' ? [summary('a')] : []), [], [HOME_WORKSPACE, proj]),
      'session/create': () => ({ session: summary('fresh') }),
      'turn/send': () => ({}),
    });
    fireEvent.click(await within(region()).findByRole('button', { name: '在「项目甲」里新建会话' }));
    expect(app.where()).toBe(`/?${new URLSearchParams({ workspace: proj.key })}`);
    await screen.findByRole('heading', { name: '新会话：项目甲' });
    const input = screen.getByRole('textbox', { name: '消息' });
    fireEvent.change(input, { target: { value: '在项目里查一下' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh'));
    expect(requests('session/create')).toEqual([{ workspace: proj.key }]);

    fireEvent.click(within(left()).getByRole('button', { name: '新会话' }));
    expect(app.where()).toBe('/');
    expect(await screen.findByRole('heading', { name: '新会话' })).toBeTruthy();
  });

  it('新建页带的工作区已不在列表里（在别处取消登记了）：标题回到「新会话」，按默认工作区建', async () => {
    app = await renderApp(`/?${new URLSearchParams({ workspace: 'workspace:gone' })}`, {
      'sessions/list': lists(() => []),
      'session/create': () => ({ session: summary('fresh') }),
      'turn/send': () => ({}),
    });
    await within(region()).findByText('还没有会话');
    expect(screen.getByRole('heading', { name: '新会话' })).toBeTruthy();
    const input = screen.getByRole('textbox', { name: '消息' });
    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh'));
    expect(requests('session/create')).toEqual([{}]);
  });

  it('新建页带着工作区、列表还没取到时就发出：照地址里的工作区建（它在不在由服务端判），不当成已经不在', async () => {
    // 列表的请求留着不回
    app = await renderApp(`/?${new URLSearchParams({ workspace: proj.key })}`, {
      'session/create': () => ({ session: summary('fresh') }),
      'turn/send': () => ({}),
    });
    const input = screen.getByRole('textbox', { name: '消息' });
    fireEvent.change(input, { target: { value: '在项目里查一下' } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(requests('session/create')).toEqual([{ workspace: proj.key }]));
  });

  it('两个工作区的新建页之间来回（同一页、换查询串），两边都建好了、消息没发出去：回到先前那个再发，用的是那时在它里面建好的会话，不另建', async () => {
    const proj = workspace('w1', { name: '项目甲' });
    let accept = false;
    let created = 0;
    const at = (group: typeof proj) => `/?${new URLSearchParams({ workspace: group.key })}`;
    app = await renderApp([at(HOME_WORKSPACE), at(proj)], {
      'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]),
      'session/create': ({ workspace: key }: { workspace?: string }) => ({
        session: summary(`fresh-${++created}`, key === proj.key ? { place: placeIn(proj) } : {}),
      }),
      'turn/send': () => {
        if (!accept) throw new Error('<网关没收下>');
        return {};
      },
    });
    const input = () => screen.getByRole('textbox', { name: '消息' });
    // 在 B（项目甲）建好了、没发出去
    await screen.findByRole('heading', { name: '新会话：项目甲' });
    fireEvent.change(input(), { target: { value: '你好' } });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect((await main().findByRole('alert')).textContent).toContain('<网关没收下>');
    // 后退到 A（默认工作区），同样建好了、没发出去
    app.back();
    await screen.findByRole('heading', { name: '新会话：默认工作区' });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(requests('turn/send')).toHaveLength(2));
    await act(async () => {});
    // 前进回到 B，这次发得出去
    accept = true;
    app.forward();
    await screen.findByRole('heading', { name: '新会话：项目甲' });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toMatch(/^\/s\//));
    // 期望：发给先前在 B 里建好的 fresh-1，只建过两次
    expect(requests('session/create')).toEqual([{ workspace: proj.key }, { workspace: HOME_WORKSPACE.key }]);
    expect(app.where()).toBe('/s/fresh-1');
  });

  it('建好了、消息没发出去时后退到另一个工作区的新建页（同一页、换了查询串）再发：另建在那个工作区里，不用先前建的', async () => {
    let accept = false;
    let created = 0;
    const at = (group: typeof proj) => `/?${new URLSearchParams({ workspace: group.key })}`;
    app = await renderApp([at(HOME_WORKSPACE), at(proj)], {
      'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]),
      // 建在哪个工作区，回的摘要里场所就是哪个
      'session/create': ({ workspace }: { workspace?: string }) => ({
        session: summary(`fresh-${++created}`, workspace === proj.key ? { place: placeIn(proj) } : {}),
      }),
      'turn/send': () => {
        if (!accept) throw new Error('<网关没收下>');
        return {};
      },
    });
    const input = () => screen.getByRole('textbox', { name: '消息' });
    await screen.findByRole('heading', { name: '新会话：项目甲' });
    fireEvent.change(input(), { target: { value: '你好' } });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect((await main().findByRole('alert')).textContent).toContain('<网关没收下>');
    accept = true;
    app.back();
    await screen.findByRole('heading', { name: '新会话：默认工作区' });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh-2'));
    expect(requests('session/create')).toEqual([{ workspace: proj.key }, { workspace: HOME_WORKSPACE.key }]);
  });

  it('不带工作区的新建页（就是默认工作区）建好了、消息没发出去，后退到带着默认工作区的键的新建页再发：同一个工作区，用先前建的会话，不另建', async () => {
    let accept = false;
    let created = 0;
    app = await renderApp([`/?${new URLSearchParams({ workspace: HOME_WORKSPACE.key })}`, '/'], {
      'sessions/list': lists(() => [], [], [HOME_WORKSPACE]),
      'session/create': () => ({ session: summary(`fresh-${++created}`) }),
      'turn/send': () => {
        if (!accept) throw new Error('<网关没收下>');
        return {};
      },
    });
    await within(region()).findByRole('button', { name: '在「默认工作区」里新建会话' });
    const input = () => screen.getByRole('textbox', { name: '消息' });
    fireEvent.change(input(), { target: { value: '你好' } });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect((await main().findByRole('alert')).textContent).toContain('<网关没收下>');
    accept = true;
    app.back();
    await screen.findByRole('heading', { name: '新会话：默认工作区' });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh-1'));
    expect(requests('session/create')).toEqual([{}]);
  });

  it('不带工作区的新建页：列表还没取到时建好了会话、消息没发出去，列表到了以后再发，用先前建的会话，不另建', async () => {
    let accept = false;
    let created = 0;
    // 不给 sessions/list 的回应：列表还没取到
    app = await renderApp('/', {
      'session/create': () => ({ session: summary(`fresh-${++created}`) }),
      'turn/send': () => {
        if (!accept) throw new Error('<网关没收下>');
        return {};
      },
    });
    const input = () => screen.getByRole('textbox', { name: '消息' });
    fireEvent.change(input(), { target: { value: '你好' } });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect((await main().findByRole('alert')).textContent).toContain('<网关没收下>');
    for (const { id } of server().frames.filter(frame => frame.method === 'sessions/list')) {
      const result = { sessions: [], groups: [], workspaces: [HOME_WORKSPACE] };
      act(() => server().push({ jsonrpc: '2.0', id, result }));
    }
    await screen.findByRole('button', { name: '在「默认工作区」里新建会话' });
    accept = true;
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh-1'));
    expect(requests('session/create')).toEqual([{}]);
  });

  it('列表一直没取到：不带工作区的新建页建好了会话、消息没发出去，后退到带着默认工作区的键的新建页再发：会话就落在那个工作区，用先前建的，不另建', async () => {
    let accept = false;
    let created = 0;
    // 不给 sessions/list 的回应：认不出默认工作区的键，只能看建好的会话回来时落在哪
    app = await renderApp([`/?${new URLSearchParams({ workspace: HOME_WORKSPACE.key })}`, '/'], {
      'session/create': () => ({ session: summary(`fresh-${++created}`) }),
      'turn/send': () => {
        if (!accept) throw new Error('<网关没收下>');
        return {};
      },
    });
    const input = () => screen.getByRole('textbox', { name: '消息' });
    fireEvent.change(input(), { target: { value: '你好' } });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect((await main().findByRole('alert')).textContent).toContain('<网关没收下>');
    accept = true;
    app.back();
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh-1'));
    expect(requests('session/create')).toEqual([{}]);
  });

  it('列表一直没取到：不带工作区的新建页建好了会话、消息没发出去，在同一页再发，用先前建的会话，不另建', async () => {
    let accept = false;
    let created = 0;
    // 不给 sessions/list 的回应：认不出默认工作区的键，只有「这一次要的与建它时要的一样」认得出是同一处
    app = await renderApp('/', {
      'session/create': () => ({ session: summary(`fresh-${++created}`) }),
      'turn/send': () => {
        if (!accept) throw new Error('<网关没收下>');
        return {};
      },
    });
    const input = () => screen.getByRole('textbox', { name: '消息' });
    fireEvent.change(input(), { target: { value: '你好' } });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect((await main().findByRole('alert')).textContent).toContain('<网关没收下>');
    accept = true;
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh-1'));
    expect(requests('session/create')).toEqual([{}]);
  });

  it('列表取到之后：带着默认工作区的键的新建页建好了会话、消息没发出去，后退到不带工作区的新建页再发：同一个工作区，用先前建的会话，不另建', async () => {
    let accept = false;
    let created = 0;
    app = await renderApp(['/', `/?${new URLSearchParams({ workspace: HOME_WORKSPACE.key })}`], {
      'sessions/list': lists(() => [], [], [HOME_WORKSPACE]),
      'session/create': () => ({ session: summary(`fresh-${++created}`) }),
      'turn/send': () => {
        if (!accept) throw new Error('<网关没收下>');
        return {};
      },
    });
    await within(region()).findByRole('button', { name: '在「默认工作区」里新建会话' });
    const input = () => screen.getByRole('textbox', { name: '消息' });
    fireEvent.change(input(), { target: { value: '你好' } });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect((await main().findByRole('alert')).textContent).toContain('<网关没收下>');
    accept = true;
    app.back();
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh-1'));
    expect(requests('session/create')).toEqual([{ workspace: HOME_WORKSPACE.key }]);
  });

  describe('新建工作区', () => {
    const HOME = { path: '/zz/home', parent: '/zz', dirs: ['code', 'notes'] };
    const CODE = { path: '/zz/home/code', parent: '/zz/home', dirs: ['proj'] };
    const listing: Record<string, typeof HOME> = { [HOME.path]: HOME, [CODE.path]: CODE };
    const serveDirs = ({ path }: { path?: string }) => {
      const at = listing[path ?? HOME.path];
      if (!at) throw new Error(`<读不了这个文件夹：${path}>`);
      return at;
    };
    const dialog = () => screen.getByRole('dialog', { name: '新建工作区' });
    const pathBox = () => within(dialog()).getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    const folders = () =>
      within(within(dialog()).getByRole('list', { name: '文件夹' }))
        .queryAllByRole('button')
        .map(button => button.textContent);
    /** 回第 index 个 dirs/list 请求：answer 回结果，refuse 回出错 */
    const reply = (index: number, body: object) => {
      const { id } = server().frames.filter(frame => frame.method === 'dirs/list')[index];
      act(() => server().push({ jsonrpc: '2.0', id, ...body }));
    };
    const answer = (index: number, result: unknown) => reply(index, { result });
    const refuse = (index: number) => reply(index, { error: { code: -32602, message: '<读不了>' } });

    it('标题行的「新建工作区」打开对话框：从用户主目录列起，点一个进去、回上一级，路径框跟着变成当前位置', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      expect(requests('dirs/list')).toEqual([{}]);
      expect(dialog().textContent).toContain(HOME.path);
      expect(pathBox().value, '打开时路径框空着').toBe('');
      fireEvent.click(within(dialog()).getByRole('button', { name: 'code' }));
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'proj']));
      expect(requests('dirs/list').at(-1)).toEqual({ path: CODE.path });
      expect(pathBox().value).toBe(CODE.path);
      fireEvent.click(within(dialog()).getByRole('button', { name: '上一级' }));
      await vi.waitFor(() => expect(pathBox().value).toBe(HOME.path));
      expect(requests('dirs/list').at(-1)).toEqual({ path: HOME.path });
    });

    it('在根目录里点一个文件夹：要列的是「/名字」，中间不多一个分隔符', async () => {
      const dirs = ({ path }: { path?: string }) =>
        path === undefined ? { path: '/', dirs: ['Users'] } : { path: '/Users', parent: '/', dirs: [] };
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': dirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'Users' }));
      await vi.waitFor(() => expect(requests('dirs/list').at(-1)).toEqual({ path: '/Users' }));
    });

    it('路径框空着或只有空白时「添加」不可用', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const add = within(dialog()).getByRole<HTMLButtonElement>('button', { name: '添加' });
      expect(add.disabled).toBe(true);
      fireEvent.change(pathBox(), { target: { value: '   ' } });
      expect(add.disabled).toBe(true);
      fireEvent.change(pathBox(), { target: { value: '/zz/a' } });
      expect(add.disabled).toBe(false);
    });

    it('路径框关着自动大写、自动更正与拼写检查：手机键盘不改写手打的路径', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const set = (name: string) => pathBox().getAttribute(name);
      expect([set('autocapitalize'), set('autocorrect'), set('spellcheck')]).toEqual(['off', 'off', 'false']);
    });

    it('点进名字以空格结尾的文件夹后直接「添加」：交出去的是那个文件夹的路径，末尾的空格不截掉；加成关上之后再打开，手写出同一个写法按手写的交，去掉首尾空白', async () => {
      const SPACED = { path: '/zz/home/proj ', parent: '/zz/home', dirs: [] };
      const added: unknown[] = [];
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': ({ path }: { path?: string }) => (path === SPACED.path ? SPACED : { ...HOME, dirs: ['proj '] }),
        'workspace/add': params => {
          added.push(params);
          return { workspace: proj };
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'proj' }));
      await vi.waitFor(() => expect(pathBox().value).toBe(SPACED.path));
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(added).toEqual([{ path: SPACED.path }]));
      await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: '新建工作区' })).toBeNull());
      fireEvent.click(within(region()).getByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: SPACED.path } });
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(added).toEqual([{ path: SPACED.path }, { path: '/zz/home/proj' }]));
    });

    it('名字以反斜杠结尾的文件夹（在这里是普通字符）：进它下面的子文件夹时，路径在中间接上分隔符', async () => {
      const ODD = { path: '/zz/home/a\\', parent: '/zz/home', dirs: ['b'] };
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': ({ path }: { path?: string }) => (path === ODD.path ? ODD : { ...HOME, dirs: ['a\\'] }),
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'a\\' }));
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'b' }));
      await vi.waitFor(() => expect(requests('dirs/list').at(-1)).toEqual({ path: '/zz/home/a\\/b' }));
    });

    it('提交还没回就关掉、再打开填别的：重开的框能提交，先前那次的回应到了不把它关上', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: '/zz/slow' } });
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(requests('workspace/add')).toHaveLength(1));
      expect(pathBox().matches(':disabled')).toBe(true);
      fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }));
      expect(screen.queryByRole('dialog')).toBeNull();

      fireEvent.click(within(region()).getByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: '/zz/other' } });
      const add = within(dialog()).getByRole('button', { name: '添加' }) as HTMLButtonElement;
      expect(add.disabled, '不带着上一次的忙碌状态').toBe(false);
      const { id } = server().frames.filter(frame => frame.method === 'workspace/add')[0];
      act(() => server().push({ jsonrpc: '2.0', id, result: { workspace: proj } }));
      await act(async () => {});
      expect(pathBox().value).toBe('/zz/other');
    });

    it('提交还没回就关掉、再打开：先前那次回了原因，不写进重开的框；重开的框自己在提交时，先前那次的回应不清掉它的忙碌状态', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: '/zz/slow' } });
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(requests('workspace/add')).toHaveLength(1));
      fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }));

      fireEvent.click(within(region()).getByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: '/zz/other' } });
      const add = within(dialog()).getByRole('button', { name: '添加' }) as HTMLButtonElement;
      fireEvent.click(add);
      await vi.waitFor(() => expect(requests('workspace/add')).toHaveLength(2));
      const { id } = server().frames.filter(frame => frame.method === 'workspace/add')[0];
      const error = { code: RPC_ERROR_CODES.invalidParams, message: '<先前那个不能当工作区>' };
      act(() => server().push({ jsonrpc: '2.0', id, error }));
      await act(async () => {});
      expect(dialog().textContent).not.toContain('<先前那个不能当工作区>');
      expect(add.disabled, '自己那次还没回').toBe(true);
    });

    it('提交还没回就关掉，之后回了原因：框关着写不进去，页面上弹提示条', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: '/zz/slow' } });
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(requests('workspace/add')).toHaveLength(1));
      fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }));
      const { id } = server().request('workspace/add');
      const error = { code: RPC_ERROR_CODES.invalidParams, message: '<这个不能当工作区>' };
      act(() => server().push({ jsonrpc: '2.0', id, error }));
      expect((await screen.findByRole('alert')).textContent).toContain(
        '新建工作区「/zz/slow」失败：<这个不能当工作区>',
      );
    });

    it('用键盘进一个文件夹：列表换了、原来有焦点的那一项不在了，焦点落到新列表的第一项上；当前位置会播报；路径框里的焦点不被抢走', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const code = await within(dialog()).findByRole('button', { name: 'code' });
      expect(document.activeElement, '第一次列出不动路径框里的焦点').toBe(pathBox());
      code.focus();
      fireEvent.click(code);
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'proj']));
      expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: '上一级' }));
      expect(within(dialog()).getByText(CODE.path).getAttribute('aria-live')).toBe('polite');
    });

    it('进的文件夹下面有同名的子文件夹：原来有焦点的那一项同样不在了，焦点落到新列表的第一项上', async () => {
      const SAME = { path: '/zz/home/code', parent: '/zz/home', dirs: ['alpha', 'code'] };
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': ({ path }: { path?: string }) => (path === SAME.path ? SAME : HOME),
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const code = await within(dialog()).findByRole('button', { name: 'code' });
      code.focus();
      fireEvent.click(code);
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'alpha', 'code']));
      expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: '上一级' }));
    });

    it('双击一个文件夹只进一层：列表换了以后，连点的第二下落在顶上来的那一项上，不算', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'code' }), { detail: 1 });
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'proj']));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'proj' }), { detail: 2 });
      fireEvent.click(within(dialog()).getByRole('button', { name: '上一级' }), { detail: 2 });
      expect(requests('dirs/list')).toEqual([{}, { path: CODE.path }]);
      // 另起的一下照常
      fireEvent.click(within(dialog()).getByRole('button', { name: '上一级' }), { detail: 1 });
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
    });

    it('按住回车不放：自动重复的按键不再点接到焦点的那一项（另按的一下照常）', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const code = await within(dialog()).findByRole('button', { name: 'code' });
      // 按键的默认动作就是点这个按钮：取消了默认动作的那一下不点
      expect(fireEvent.keyDown(code, { key: 'Enter', repeat: true }), '自动重复的取消默认动作').toBe(false);
      expect(fireEvent.keyDown(code, { key: 'Enter' }), '另按的一下不取消').toBe(true);
      const up = within(dialog()).getByRole('button', { name: '上一级' });
      expect(fireEvent.keyDown(up, { key: 'Enter', repeat: true })).toBe(false);
      // 别的键照常重复：按住 Tab 走焦点、按住方向键与翻页键滚列表
      for (const key of ['Tab', 'ArrowDown', 'PageDown', ' ']) {
        expect(fireEvent.keyDown(code, { key, repeat: true }), key).toBe(true);
      }
    });

    it('「添加」提交路径框里的写法；服务端回原因时原样显示、不关；成功后关掉，不在本地先插一组', async () => {
      let refusal: string | undefined = '<这个目录不能当工作区：~>';
      const added: unknown[] = [];
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': serveDirs,
        'workspace/add': params => {
          added.push(params);
          if (refusal) throw Object.assign(new Error(refusal), { rpc: RPC_ERROR_CODES.invalidParams });
          return { workspace: proj };
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: '~' } });
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      expect(pathBox().value, '列出来以后不盖掉已经写的').toBe('~');
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      expect((await within(dialog()).findByRole('alert')).textContent).toBe(refusal);
      // 原因说的是交出去的那个写法：路径框还是它时标成不合，人改了之后不标（原因那一行还在）
      expect(pathBox().getAttribute('aria-invalid')).toBe('true');
      fireEvent.change(pathBox(), { target: { value: '~/别处' } });
      expect(pathBox().hasAttribute('aria-invalid')).toBe(false);
      expect(within(dialog()).getByRole('alert').textContent).toBe(refusal);
      fireEvent.change(pathBox(), { target: { value: ' ~ ' } });
      expect(pathBox().getAttribute('aria-invalid'), '只差首尾空白的还是同一个写法').toBe('true');
      refusal = undefined;
      fireEvent.change(pathBox(), { target: { value: ' ~/code/proj ' } });
      fireEvent.submit(pathBox());
      await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(added).toEqual([{ path: '~' }, { path: '~/code/proj' }]);
      expect(within(region()).queryByRole('button', { name: /^项目甲/ })).toBeNull();
    });

    it('点了文件夹、它的列出还没回就按「添加」：交的是框里此刻的写法，晚到的列出照样换列表，不再改路径框（框里显示的与在途的提交是同一个）', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []) });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(1));
      answer(0, HOME);
      fireEvent.change(pathBox(), { target: { value: HOME.path } });
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'code' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(2));
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(requests('workspace/add')).toEqual([{ path: HOME.path }]));
      answer(1, CODE);
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'proj']));
      expect(pathBox().value).toBe(HOME.path);
    });

    it.each([
      ['列出来了', (id: unknown) => ({ id, result: CODE }), () => folders().includes('proj')],
      [
        '没列出来',
        (id: unknown) => ({ id, error: { code: RPC_ERROR_CODES.invalidParams, message: '<读不了>' } }),
        () => within(dialog()).queryByRole('button', { name: '重试' }) !== null,
      ],
    ])('按下的「添加」随即不可用、焦点落到页面上，先前点的文件夹这时才有回应（%s）：焦点不是从文件夹列表里掉出去的，不被拿到列表或「重试」上', async (_name, reply, arrived) => {
      app = await renderApp('/', { 'sessions/list': lists(() => []) });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(1));
      answer(0, HOME);
      const code = await within(dialog()).findByRole('button', { name: 'code' });
      code.focus();
      fireEvent.click(code);
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(2));
      pathBox().focus();
      fireEvent.change(pathBox(), { target: { value: '/zz/typed' } });
      const add = within(dialog()).getByRole('button', { name: '添加' });
      add.focus();
      fireEvent.click(add);
      await vi.waitFor(() => expect(requests('workspace/add')).toHaveLength(1));
      // 浏览器里有焦点的按钮变成不可用，焦点落到页面上；jsdom 不做这一步，借取消按钮落一下
      const cancel = within(dialog()).getByRole('button', { name: '取消' });
      cancel.focus();
      cancel.blur();
      const { id } = server().frames.filter(frame => frame.method === 'dirs/list')[1];
      act(() => server().push({ jsonrpc: '2.0', ...reply(id) }));
      await vi.waitFor(() => expect(arrived()).toBe(true));
      expect(document.activeElement).toBe(document.body);
    });

    it('用键盘点了文件夹、列出还没回，再用鼠标按「添加」（有的浏览器点按钮不给它焦点，只把原来的焦点放掉，没有 focusin）：点在哪也算，晚到的列出不把焦点拿进文件夹列表', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []) });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(1));
      answer(0, HOME);
      const code = await within(dialog()).findByRole('button', { name: 'code' });
      code.focus();
      fireEvent.click(code);
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(2));
      fireEvent.change(pathBox(), { target: { value: '/zz/typed' } });
      const add = within(dialog()).getByRole('button', { name: '添加' });
      fireEvent.pointerDown(add);
      code.blur();
      fireEvent.click(add);
      await vi.waitFor(() => expect(requests('workspace/add')).toHaveLength(1));
      answer(1, CODE);
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'proj']));
      expect(document.activeElement).toBe(document.body);
    });

    it.each([
      ['按在一个文件夹上开始滑动', (list: HTMLElement) => within(list).getByRole('button', { name: 'proj' })],
      ['按在列表上拖滚动条', (list: HTMLElement) => list],
    ])('焦点因为「添加」不可用落到页面上之后，在文件夹列表上只按下、没有点（%s）：不算点了这里，晚到的列出不把焦点拿进文件夹列表', async (_name, pressed) => {
      app = await renderApp('/', { 'sessions/list': lists(() => []) });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(1));
      answer(0, HOME);
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'code' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(2));
      answer(1, CODE);
      const proj = await within(dialog()).findByRole('button', { name: 'proj' });
      proj.focus();
      fireEvent.click(proj);
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(3));
      const add = within(dialog()).getByRole('button', { name: '添加' });
      fireEvent.pointerDown(add);
      proj.blur();
      fireEvent.click(add);
      await vi.waitFor(() => expect(requests('workspace/add')).toHaveLength(1));
      const target = pressed(within(dialog()).getByRole('list', { name: '文件夹' }));
      fireEvent.pointerDown(target);
      fireEvent.pointerCancel(target);
      answer(2, { path: '/zz/home/code/proj', parent: '/zz/home/code', dirs: ['sub'] });
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'sub']));
      expect(document.activeElement).toBe(document.body);
    });

    it('焦点在路径框里（人正在写）时用鼠标按了一个文件夹，这个浏览器既不给按钮焦点、也没把路径框的焦点放掉：列出回来不抢路径框的焦点', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const code = await within(dialog()).findByRole('button', { name: 'code' });
      pathBox().focus();
      fireEvent.pointerDown(code);
      fireEvent.click(code);
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'proj']));
      expect(document.activeElement).toBe(pathBox());
    });

    it('用键盘在一个列不了的文件夹上按下：列表没换、焦点还在那一项上，不被挪到「重试」上', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const notes = await within(dialog()).findByRole('button', { name: 'notes' });
      notes.focus();
      fireEvent.click(notes);
      await within(dialog()).findByRole('button', { name: '重试' });
      expect(document.activeElement).toBe(notes);
    });

    it('点选出来的写法在列表换了之后仍是点选出来的：名字以空格结尾的文件夹被拒之后，晚到的列出不改路径框，路径框照样标着不合，再交还是原样的写法', async () => {
      const home = { path: '/zz/home', parent: '/zz', dirs: ['proj '] };
      const spaced = { path: '/zz/home/proj ', parent: '/zz/home', dirs: ['sub'] };
      const sub = { path: '/zz/home/proj /sub', parent: '/zz/home/proj ', dirs: [] };
      const added: unknown[] = [];
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'workspace/add': params => {
          added.push(params);
          throw Object.assign(new Error('<不能当工作区>'), { rpc: RPC_ERROR_CODES.invalidParams });
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(1));
      answer(0, home);
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'proj' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(2));
      answer(1, spaced);
      await vi.waitFor(() => expect(pathBox().value).toBe(spaced.path));
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'sub' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(3));
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await within(dialog()).findByRole('alert');
      expect(added).toEqual([{ path: spaced.path }]);
      answer(2, sub);
      await vi.waitFor(() => expect(within(dialog()).getByText(sub.path)).toBeTruthy());
      expect(pathBox().value).toBe(spaced.path);
      expect(pathBox().getAttribute('aria-invalid')).toBe('true');
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(added).toEqual([{ path: spaced.path }, { path: spaced.path }]));
    });

    it('进了一个文件夹（点按没把焦点带走）：列表换了，滚动位置回到顶上', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const code = await within(dialog()).findByRole('button', { name: 'code' });
      const list = within(dialog()).getByRole('list', { name: '文件夹' });
      list.scrollTop = 900;
      fireEvent.click(code);
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'proj']));
      expect(document.activeElement, '焦点还在路径框').toBe(pathBox());
      expect(list.scrollTop).toBe(0);
    });

    it('会话在跑时按住 Esc 关掉对话框：框关上之后自动重复的那几下落在页面上，不去停这一轮；另按的一下才停', async () => {
      app = await renderApp('/s/s1', {
        'sessions/list': lists(() => []),
        'session/subscribe': () => snapshot([userMessage('u1', '在吗'), turn('t1')], { session: { running: true } }),
        'session/config/get': () => ({ items: [] }),
        'dirs/list': serveDirs,
        'turn/abort': () => ({}),
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      // 第一下归对话框（浏览器随后给它 cancel、关上；jsdom 不做这一步，这里发一个）
      fireEvent.keyDown(pathBox(), { key: 'Escape' });
      act(() => void dialog().dispatchEvent(new Event('cancel', { cancelable: true })));
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.keyDown(document.body, { key: 'Escape', repeat: true });
      await act(async () => {});
      expect(requests('turn/abort')).toEqual([]);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      await vi.waitFor(() => expect(requests('turn/abort')).toEqual([{ sessionId: 's1', turnId: 't1' }]));
    });

    it.each([
      ['触及服务不在', '<没有触及服务>', { code: 'unsupported' }],
      ['内部错误', '<内部出错>', { rpc: RPC_ERROR_CODES.internalError }],
    ] as const)('提交回的错说的不是写法（%s）：原因照样写在框里，路径框不标成不合', async (_kind, reason, error) => {
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': serveDirs,
        'workspace/add': () => {
          throw Object.assign(new Error(reason), error);
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: '/zz/home/code' } });
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      expect((await within(dialog()).findByRole('alert')).textContent).toBe(reason);
      expect(pathBox().hasAttribute('aria-invalid')).toBe(false);
    });

    it('提交之后连接断了：原因照样写在框里，路径框不标成不合', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      fireEvent.change(pathBox(), { target: { value: '/zz/home/code' } });
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(requests('workspace/add')).toHaveLength(1));
      act(() => server().drop());
      expect((await within(dialog()).findByRole('alert')).textContent).not.toBe('');
      expect(pathBox().hasAttribute('aria-invalid')).toBe(false);
    });

    it('会话在跑、对话框开着、焦点落在页面上时按 Esc（按下「添加」后按钮不可用，焦点掉到页面上）：这一下归对话框，不去停正在看的会话那一轮', async () => {
      app = await renderApp('/s/s1', {
        'sessions/list': lists(() => []),
        'session/subscribe': () => snapshot([userMessage('u1', '在吗'), turn('t1')], { session: { running: true } }),
        'session/config/get': () => ({ items: [] }),
        'dirs/list': serveDirs,
        'turn/abort': () => ({}),
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      expect(dialog()).toBeTruthy();
      expect(fireEvent.keyDown(document.body, { key: 'Escape' }), '按键不被取消，浏览器照常交给对话框').toBe(true);
      await act(async () => {});
      expect(requests('turn/abort')).toEqual([]);
    });

    it('文件夹没取到的那一行带「查看日志」，去看提供会话协议的实例（与别处经会话协议取的一块没取到时同一种写法）', async () => {
      app = await renderApp(
        '/',
        {
          'sessions/list': lists(() => []),
          'dirs/list': () => {
            throw new Error('<主目录读不了>');
          },
        },
        {
          '/api/plugins': () => ({
            plugins: [
              pluginRow('zz-ui', { self: true }),
              pluginRow('zz-sessions', { declaredProvides: [SESSION_PROTOCOL], providing: { [SESSION_PROTOCOL]: 1 } }),
            ],
          }),
        },
      );
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const alert = await within(dialog()).findByRole('alert');
      const link = await within(alert).findByRole('link', { name: '查看日志' });
      expect(link.getAttribute('href')).toContain(encodeURIComponent('zz-sessions'));
    });

    it('打开时主目录列不出来：写原因与「重试」，重试再从主目录列一次，列出来之后原因那一行没了', async () => {
      let readable = false;
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': (params: { path?: string }) => {
          if (!readable) throw new Error('<主目录读不了>');
          return serveDirs(params);
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      expect((await within(dialog()).findByRole('alert')).textContent).toContain('文件夹没取到：<主目录读不了>');
      expect(within(dialog()).queryByRole('list', { name: '文件夹' }), '没列出来时没有空的列表').toBeNull();
      readable = true;
      fireEvent.click(within(dialog()).getByRole('button', { name: '重试' }));
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      expect(requests('dirs/list')).toEqual([{}, {}]);
      expect(within(dialog()).queryByRole('alert')).toBeNull();
      expect(pathBox().value).toBe('');
    });

    it('列不了的文件夹：在列表的位置写原因与「重试」（对读屏有播报），重试再列这个文件夹；路径框照样能提交', async () => {
      const added: unknown[] = [];
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': serveDirs,
        'workspace/add': params => {
          added.push(params);
          return { workspace: proj };
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'code' }));
      await vi.waitFor(() => expect(pathBox().value).toBe(CODE.path));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'proj' }));
      expect((await within(dialog()).findByRole('alert')).textContent).toContain(
        '文件夹没取到：<读不了这个文件夹：/zz/home/code/proj>',
      );
      expect(pathBox().value).toBe(CODE.path);
      fireEvent.click(within(dialog()).getByRole('button', { name: '重试' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(4));
      expect(requests('dirs/list').at(-1)).toEqual({ path: '/zz/home/code/proj' });
      await within(dialog()).findByRole('alert');
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(added).toEqual([{ path: CODE.path }]));
    });

    it('文件夹按界面语言的排法排，不分大小写地挨着：服务端给的先后（大写开头的全在前）不照搬', async () => {
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': () => ({ path: '/zz/home', parent: '/zz', dirs: ['Apps', 'Zoo', 'code', 'notes'] }),
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'Apps', 'code', 'notes', 'Zoo']));
    });

    it('文件夹很多时在路径框里打字：列表只随列出的结果变，不跟着每个字重排、重画', async () => {
      const many = Array.from({ length: 300 }, (_each, index) => `dir-${index}`);
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': () => ({ path: '/zz/home', parent: '/zz', dirs: many }),
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const first = await within(dialog()).findByRole('button', { name: 'dir-0' });
      // 重排是对全部文件夹的 sort，重画是对全部文件夹的 map：打字时两样都不该再做
      const { sort, map } = Array.prototype;
      let sorted = 0;
      let walked = 0;
      Array.prototype.sort = function (this: unknown[], ...args: Parameters<typeof sort>) {
        if (this.length === many.length) sorted++;
        return sort.apply(this, args);
      };
      Array.prototype.map = function (this: unknown[], ...args: Parameters<typeof map>) {
        if (this.length === many.length) walked++;
        return map.apply(this, args);
      } as typeof map;
      try {
        for (const value of ['/', '/z', '/zz']) fireEvent.change(pathBox(), { target: { value } });
      } finally {
        Object.assign(Array.prototype, { sort, map });
      }
      expect(sorted).toBe(0);
      expect(walked).toBe(0);
      expect(within(dialog()).getByRole('button', { name: 'dir-0' })).toBe(first);
    });

    it('在「重试」上按下、又没列出来：焦点落到重新出现的「重试」上，不掉出对话框', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []), 'dirs/list': serveDirs });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'code' }));
      await vi.waitFor(() => expect(pathBox().value).toBe(CODE.path));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'proj' }));
      const retry = await within(dialog()).findByRole('button', { name: '重试' });
      retry.focus();
      fireEvent.click(retry);
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(4));
      await vi.waitFor(() =>
        expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: '重试' })),
      );
      expect(retry.isConnected, '原来的那一行已经卸下，是重新出现的一行').toBe(false);
    });

    function expectEmptyWorkspaceDialog() {
      const shown: unknown[] = [];
      const show = HTMLDialogElement.prototype.showModal;
      vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
        shown.push([
          this.querySelector('input')?.value,
          this.querySelectorAll('[role="alert"]').length,
          this.querySelectorAll('.folder-list button').length,
        ]);
        show.call(this);
      });
      fireEvent.click(within(region()).getByRole('button', { name: '新建工作区' }));
      expect(shown).toEqual([['', 0, 0]]);
    }

    it('关掉再打开：显示出来的那一刻框里已经是空的，不带着上一次的路径、原因与文件夹', async () => {
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': serveDirs,
        'workspace/add': () => {
          throw new Error('<这个目录不能登记>');
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      // 两句原因都在：notes 列不了，手写的目录登记不了
      fireEvent.click(within(dialog()).getByRole('button', { name: 'notes' }));
      fireEvent.change(pathBox(), { target: { value: '/zz/typed' } });
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(within(dialog()).getAllByRole('alert')).toHaveLength(2));
      fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }));
      expectEmptyWorkspaceDialog();
    });

    it.each([
      ['列出来了', () => answer(1, CODE)],
      ['没列出来', () => refuse(1)],
    ])('点了文件夹、列出还没回就关上，在框关着时才回来（%s）：作废了，再打开显示出来的那一刻框里是空的，不带着那个文件夹或它的原因', async (_name, late) => {
      app = await renderApp('/', { 'sessions/list': lists(() => []) });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(1));
      answer(0, HOME);
      fireEvent.click(await within(dialog()).findByRole('button', { name: 'code' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(2));
      fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }));
      late();
      await act(async () => {});
      expectEmptyWorkspaceDialog();
    });

    it('同一句原因再出现：同一个进不去的文件夹再点一次、同一个写法再交一次被拒，原因那一行都是重新出现的（读屏才会再播报），不是原样留着', async () => {
      app = await renderApp('/', {
        'sessions/list': lists(() => []),
        'dirs/list': serveDirs,
        'workspace/add': () => {
          throw new Error('<这个目录不能登记>');
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      const alert = () => within(dialog()).getByRole('alert');

      fireEvent.click(within(dialog()).getByRole('button', { name: 'notes' }));
      const unlisted = await within(dialog()).findByRole('alert');
      fireEvent.click(within(dialog()).getByRole('button', { name: 'notes' }));
      await vi.waitFor(() => expect(alert()).not.toBe(unlisted));
      expect(alert().textContent).toContain('<读不了这个文件夹：/zz/home/notes>');

      fireEvent.click(within(dialog()).getByRole('button', { name: 'code' }));
      await vi.waitFor(() => expect(within(dialog()).queryByRole('alert')).toBeNull());
      fireEvent.change(pathBox(), { target: { value: '~' } });
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      const refused = await within(dialog()).findByRole('alert');
      fireEvent.click(within(dialog()).getByRole('button', { name: '添加' }));
      await vi.waitFor(() => expect(alert()).not.toBe(refused));
      expect(alert().textContent).toBe('<这个目录不能登记>');
      expect(requests('workspace/add')).toHaveLength(2);
    });

    it('功能位 workspaces 为假时没有「新建工作区」', async () => {
      app = await renderApp('/', {
        initialize: () => ({ ...INIT, features: { ...INIT.features, workspaces: false } }),
        'sessions/list': lists(() => []),
      });
      await within(region()).findByText('还没有会话');
      expect(within(region()).queryByRole('button', { name: '新建工作区' })).toBeNull();
    });

    it.each([
      ['列出来了', () => answer(1, CODE)],
      ['没列出来', () => refuse(1)],
    ])('先发后到的列出（%s）不盖掉后发的：连点两个文件夹，后点的回应先到，停在后点的那个，不写先点的那个的原因', async (_name, late) => {
      app = await renderApp('/', { 'sessions/list': lists(() => []) });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(1));
      answer(0, HOME);
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'code' }));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'notes' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(3));
      const NOTES = { path: '/zz/home/notes', parent: HOME.path, dirs: [] };
      answer(2, NOTES);
      await vi.waitFor(() => expect(pathBox().value).toBe(NOTES.path));
      late();
      await act(async () => {});
      expect(pathBox().value).toBe(NOTES.path);
      expect(folders()).toEqual(['上一级']);
      expect(within(dialog()).queryByRole('alert')).toBeNull();
    });

    it('点了一个文件夹、回应还没到时改了路径框：晚到的回应不再改路径框', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => []) });
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(1));
      answer(0, HOME);
      await vi.waitFor(() => expect(folders()).toEqual(['上一级', 'code', 'notes']));
      fireEvent.click(within(dialog()).getByRole('button', { name: 'code' }));
      await vi.waitFor(() => expect(requests('dirs/list')).toHaveLength(2));
      fireEvent.change(pathBox(), { target: { value: '/zz/other' } });
      answer(1, CODE);
      await act(async () => {});
      expect(pathBox().value).toBe('/zz/other');
    });
  });

  it('取消登记：只有项目工作区的「更多」里有；确认框写出名字、会删的会话数与目录，确认后调 workspace/remove', async () => {
    const removed: unknown[] = [];
    app = await renderApp('/', {
      'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]),
      'workspace/remove': params => {
        removed.push(params);
        return {};
      },
    });
    await within(region()).findByRole('button', { name: /^项目甲/ });
    expect(within(region()).queryByRole('button', { name: '「默认工作区」的更多操作' })).toBeNull();
    fireEvent.click(within(region()).getByRole('button', { name: '「项目甲」的更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '取消登记' }));
    const confirm = screen.getByRole('dialog', { name: '取消登记工作区「项目甲」？' });
    expect(confirm.textContent).toContain('5 个会话');
    expect(confirm.textContent).toContain('含已归档的与子会话');
    expect(confirm.textContent).toContain('含已归档的与子会话）。文件夹');
    expect(confirm.textContent).not.toContain('在跑的回合');
    expect(confirm.textContent).toContain(proj.root);
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: '取消' }));
    fireEvent.click(within(confirm).getByRole('button', { name: '取消登记' }));
    await vi.waitFor(() => expect(removed).toEqual([{ key: proj.key }]));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('取消登记的确认框按工作区请求会一起停掉的，在说明之前列出各类；子会话已数进会话数，不另列', async () => {
    app = await renderApp('/', {
      'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]),
      'sessions/holdings': () => ({ children: 4, items: [{ label: '定时任务', count: 2 }] }),
    });
    fireEvent.click(await within(region()).findByRole('button', { name: '「项目甲」的更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '取消登记' }));
    const confirm = screen.getByRole('dialog', { name: '取消登记工作区「项目甲」？' });
    await vi.waitFor(() =>
      expect([...confirm.querySelectorAll('.dialog-body > p')].map(p => p.textContent)).toEqual([
        '会一起停掉并删除：定时任务 2 个',
        expect.stringContaining('5 个会话'),
      ]),
    );
    expect(requests('sessions/holdings')).toEqual([{ workspace: proj.key }]);
  });

  describe('取消登记的确认框', () => {
    /** 打开项目甲的取消登记确认框 */
    async function openConfirm() {
      fireEvent.click(await within(region()).findByRole('button', { name: '「项目甲」的更多操作' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '取消登记' }));
      return screen.getByRole('dialog', { name: '取消登记工作区「项目甲」？' });
    }
    const pushWorkspaces = (workspaces: (typeof proj)[]) =>
      act(() => server().notify('sessions/changed', { upserts: [], removes: [], groups: [], workspaces }));

    it('这一个还在删时关掉它的框、打开另一个工作区的框：另一个的确认按钮能按，这一个删完不把另一个的框关上', async () => {
      const other = workspace('w3', { name: '项目乙' });
      app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj, other]) });
      const first = await openConfirm();
      fireEvent.click(within(first).getByRole('button', { name: '取消登记' }));
      await vi.waitFor(() => expect(requests('workspace/remove')).toHaveLength(1));
      fireEvent.click(within(first).getByRole('button', { name: '取消' }));
      expect(screen.queryByRole('dialog')).toBeNull();

      fireEvent.click(within(region()).getByRole('button', { name: '「项目乙」的更多操作' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '取消登记' }));
      const second = () => screen.queryByRole('dialog', { name: '取消登记工作区「项目乙」？' });
      const confirm = within(second() as HTMLElement).getByRole('button', { name: '取消登记' }) as HTMLButtonElement;
      expect(confirm.disabled, '不带着上一个的忙碌状态').toBe(false);

      pushWorkspaces([HOME_WORKSPACE, other]);
      const { id } = server().frames.filter(frame => frame.method === 'workspace/remove')[0];
      act(() => server().push({ jsonrpc: '2.0', id, result: {} }));
      await act(async () => {});
      expect(second()).not.toBeNull();
    });

    it('这一个还在删时关掉它的框、再打开它自己的框：确认按钮是忙碌的；先前那次没做成，重开的框不被关上，按钮又能按', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]) });
      const first = await openConfirm();
      fireEvent.click(within(first).getByRole('button', { name: '取消登记' }));
      await vi.waitFor(() => expect(requests('workspace/remove')).toHaveLength(1));
      fireEvent.click(within(first).getByRole('button', { name: '取消' }));
      expect(screen.queryByRole('dialog')).toBeNull();

      const confirm = () => within(screen.getByRole('dialog')).getByRole('button', { name: '取消登记' });
      await openConfirm();
      expect((confirm() as HTMLButtonElement).disabled, '这个工作区还在删').toBe(true);
      const { id } = server().request('workspace/remove');
      const error = { code: RPC_ERROR_CODES.invalidParams, message: '<没做成>' };
      act(() => server().push({ jsonrpc: '2.0', id, error }));
      expect((await screen.findByRole('alert')).textContent).toContain('取消登记「项目甲」失败：<没做成>');
      expect(screen.queryByRole('dialog', { name: '取消登记工作区「项目甲」？' })).not.toBeNull();
      expect((confirm() as HTMLButtonElement).disabled).toBe(false);
    });

    it('开着时这一组的会话数随推送变了：确认框写的数跟着变', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]) });
      const confirm = await openConfirm();
      expect(confirm.textContent).toContain('5 个会话');
      pushWorkspaces([HOME_WORKSPACE, { ...proj, sessions: 7 }]);
      expect(confirm.textContent).toContain('7 个会话');
    });

    it('开着时这个工作区在别处取消登记了：确认框关上，不再发 workspace/remove', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]) });
      await openConfirm();
      pushWorkspaces([HOME_WORKSPACE]);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(requests('workspace/remove')).toEqual([]);
    });

    it('随工作区消失关上之后，同一个工作区又出现在各组里：没人再点「取消登记」，确认框不自己弹出来', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]) });
      await openConfirm();
      pushWorkspaces([HOME_WORKSPACE]);
      expect(screen.queryByRole('dialog')).toBeNull();
      pushWorkspaces([HOME_WORKSPACE, proj]);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('取消登记做成了、有会话没删干净（服务端回内部错误）：出错 Toast 写已取消登记与原因，确认框关上', async () => {
      app = await renderApp('/', { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]) });
      fireEvent.click(within(await openConfirm()).getByRole('button', { name: '取消登记' }));
      await vi.waitFor(() => expect(requests('workspace/remove')).toHaveLength(1));
      const { id } = server().request('workspace/remove');
      const error = { code: RPC_ERROR_CODES.internalError, message: '<清理失败>' };
      act(() => server().push({ jsonrpc: '2.0', id, error }));
      expect((await screen.findByRole('alert')).textContent).toContain(
        '「项目甲」已取消登记，有会话没删干净：<清理失败>',
      );
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('服务端回没有这个工作区（它已经不在了，或正在别处取消登记）：要的结果已经有了，不当成出错，确认框关上、不出 Toast', async () => {
      app = await renderApp('/', {
        'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]),
        'workspace/remove': () => {
          throw Object.assign(new Error('<工作区不存在>'), { code: 'not-found' });
        },
      });
      fireEvent.click(within(await openConfirm()).getByRole('button', { name: '取消登记' }));
      await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await act(async () => {});
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('没取消登记（别的原因）：出错 Toast 写取消登记失败与原因', async () => {
      app = await renderApp('/', {
        'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]),
        'workspace/remove': () => {
          throw new Error('<没做成>');
        },
      });
      fireEvent.click(within(await openConfirm()).getByRole('button', { name: '取消登记' }));
      expect((await screen.findByRole('alert')).textContent).toContain('取消登记「项目甲」失败：<没做成>');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it.each([
      ['没取消登记', RPC_ERROR_CODES.invalidParams, '取消登记「app（work）」失败：<删不了>'],
      ['做成了、有会话没删干净', RPC_ERROR_CODES.internalError, '「app（work）」已取消登记，有会话没删干净：<删不了>'],
    ])('同名的两个项目工作区，取消登记其中一个%s：提示条写带区分段的叫法，看得出是哪一个', async (_name, rpc, expected) => {
      const work = workspace('a1', { name: 'app', root: '/zz/work/app', sessions: 2 });
      const personal = workspace('a2', { name: 'app', root: '/zz/personal/app' });
      app = await renderApp('/', {
        'sessions/list': lists(() => [], [], [HOME_WORKSPACE, work, personal]),
        'workspace/remove': () => {
          throw Object.assign(new Error('<删不了>'), { rpc });
        },
      });
      fireEvent.click(await within(region()).findByRole('button', { name: '「app（work）」的更多操作' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '取消登记' }));
      const confirm = screen.getByRole('dialog', { name: '取消登记工作区「app（work）」？' });
      fireEvent.click(within(confirm).getByRole('button', { name: '取消登记' }));
      expect((await screen.findByRole('alert')).textContent).toContain(expected);
    });
  });

  describe('两个对话框不在左栏里：左栏收起、卸下都不带走它们', () => {
    const shell = () => document.querySelector('.shell') as HTMLElement;
    const openDrawer = () =>
      fireEvent.click(within(screen.getByRole('navigation', { name: '图标栏' })).getByRole('link', { name: '会话' }));
    const openConfirm = async () => {
      fireEvent.click(await within(region()).findByRole('button', { name: '「项目甲」的更多操作' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '取消登记' }));
      return screen.getByRole('dialog', { name: '取消登记工作区「项目甲」？' });
    };

    it('平板宽度下左栏是抽屉：在两个对话框里按 Esc，按键不被抽屉取消、抽屉不收起', async () => {
      stubViewport(900);
      app = await renderApp('/', {
        'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]),
        'dirs/list': () => ({ path: '/zz/home', parent: '/zz', dirs: [] }),
      });
      openDrawer();
      fireEvent.click(await within(region()).findByRole('button', { name: '新建工作区' }));
      const adding = screen.getByRole('dialog', { name: '新建工作区' });
      expect(left().contains(adding), '不是左栏的后代').toBe(false);
      const pathBox = within(adding).getByRole('textbox', { name: '文件夹路径' });
      expect(fireEvent.keyDown(pathBox, { key: 'Escape' }), '按键没被取消').toBe(true);
      expect(shell().dataset.drawer).toBe('left');
      fireEvent.click(within(adding).getByRole('button', { name: '取消' }));

      const confirm = await openConfirm();
      expect(left().contains(confirm), '不是左栏的后代').toBe(false);
      expect(fireEvent.keyDown(within(confirm).getByRole('button', { name: '取消' }), { key: 'Escape' })).toBe(true);
      expect(shell().dataset.drawer).toBe('left');
    });

    it('取消登记还在删时离开会话区（左栏卸下）再回来、重开它的确认框：按钮照旧是忙碌的', async () => {
      app = await renderApp(['/settings', '/'], { 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, proj]) });
      const first = await openConfirm();
      fireEvent.click(within(first).getByRole('button', { name: '取消登记' }));
      await vi.waitFor(() => expect(requests('workspace/remove')).toHaveLength(1));
      fireEvent.click(within(first).getByRole('button', { name: '取消' }));
      app.back();
      await vi.waitFor(() => expect(app?.where()).toMatch(/^\/settings/));
      expect(screen.queryByRole('navigation', { name: '会话' }), '左栏的会话列表已卸下').toBeNull();
      app.forward();
      await vi.waitFor(() => expect(app?.where()).toBe('/'));
      const again = await openConfirm();
      expect(within(again).getByRole<HTMLButtonElement>('button', { name: '取消登记' }).disabled).toBe(true);
    });
  });
});

const pagingRows = () =>
  Array.from({ length: 204 }, (_, i) => summary(`s${i}`, { title: `会话${i}`, updatedAt: 300 - i }));

it.each(['删除', '归档', '后移'])('三轮翻页都%s第一页的一项时，也列出始终在列表中的会话', async change => {
  const rows = pagingRows();
  let changes = 0;
  app = await renderApp('/', {
    'sessions/list': p => {
      const meta = { groups: [], workspaces: [HOME_WORKSPACE] };
      if (p.section !== 'owner') return { ...meta, sessions: [] };
      if (!p.cursor) return { ...meta, sessions: rows.slice(0, 200), nextCursor: '200' };
      if (changes < 3) {
        changes++;
        const removed = rows.shift()!;
        const moved = { ...removed, updatedAt: 3 - changes };
        if (change === '后移') rows.push(moved);
        server().notify('sessions/changed', {
          ...meta,
          removes: change === '删除' ? [removed.id] : [],
          upserts: change === '归档' ? [{ ...removed, archived: true }] : change === '后移' ? [moved] : [],
        });
      }
      return { ...meta, sessions: rows.slice(Number(p.cursor)) };
    },
  });
  await screen.findByText('会话203');
  expect(screen.getByText('会话202')).toBeTruthy();
  expect(Boolean(screen.queryByText('会话2'))).toBe(change === '后移');
  expect(changes).toBe(3);
});

it.each([
  '补读前插入',
  '补读后删除',
  '补读前插入再删除',
])('连续三轮翻页时删行，%s，始终在列的会话仍应显示', async change => {
  const rows = pagingRows();
  let changes = 0;
  app = await renderApp('/', {
    'sessions/list': p => {
      const meta = { groups: [], workspaces: [HOME_WORKSPACE] };
      if (p.section !== 'owner') return { ...meta, sessions: [] };
      if (p.cursor && (changes < 3 || (changes === 4 && change !== '补读前插入'))) {
        changes++;
        const removed = rows.shift();
        server().notify('sessions/changed', { ...meta, removes: [removed?.id], upserts: [] });
      } else if (!p.cursor && changes === 3) {
        changes++;
        if (change !== '补读后删除') {
          const added = summary('new', { title: '刚加入', updatedAt: 400 });
          rows.unshift(added);
          server().notify('sessions/changed', { ...meta, removes: [], upserts: [added] });
        } else {
          server().notify('sessions/changed', { ...meta, removes: ['other'], upserts: [] });
        }
      }
      const offset = Number(p.cursor ?? 0);
      const end = offset + 200;
      return { ...meta, sessions: rows.slice(offset, end), nextCursor: end < rows.length ? String(end) : undefined };
    },
  });
  await screen.findByText('会话203');
  // 三轮翻页后还要补读一次第二页。
  expect(listRequests().filter(p => p.section === 'owner' && p.cursor === '200')).toHaveLength(4);
  if (change === '补读前插入') expect(screen.getByText('刚加入')).toBeTruthy();
  else {
    expect(changes).toBe(5);
    expect(screen.queryByText(change === '补读后删除' ? '会话3' : '刚加入')).toBeNull();
  }
  expect(screen.queryByText('会话202')?.textContent).toBe('会话202');
});

it('重连重取失败，在途删除仍生效，之后的增量保留重试入口', async () => {
  const meta = { groups: [], workspaces: [HOME_WORKSPACE] };
  app = await renderApp('/', {});
  expect(server().request('sessions/list').params.section).toBe('owner');
  await act(async () => server().reply('sessions/list', { ...meta, sessions: [summary('deleted'), summary('kept')] }));
  await screen.findByText('deleted');
  act(() => app?.session.reconnect());
  await app.reconnect();
  expect(server().request('sessions/list').params.section).toBe('owner');
  act(() => server().notify('sessions/changed', { ...meta, removes: ['deleted'], upserts: [] }));
  expect(screen.queryByText('deleted')).toBeNull();
  expect(screen.getByText('kept')).toBeTruthy();
  await act(async () => server().fail('sessions/list', '列表重取失败'));
  expect(document.body.textContent).toContain('列表重取失败');
  act(() =>
    server().notify('sessions/changed', { ...meta, removes: [], upserts: [summary('kept', { title: '已改名' })] }),
  );
  expect(screen.queryByText('deleted')).toBeNull();
  expect(document.body.textContent).toContain('列表重取失败');
});

it('保存中的会话名不能接受会被成功回执丢弃的新编辑', async () => {
  app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
  fireEvent.click(main().getByRole('button', { name: '更多' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '改名' }));
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: '会话名' });
  fireEvent.change(field, { target: { value: '第一版' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(requests('session/rename')).toEqual([{ sessionId: 's1', title: '第一版' }]);
  expect(field.disabled).toBe(true);
  await act(async () => server().reply('session/rename', {}));
  expect(field.isConnected).toBe(false);
});

it('翻页期间同一行持续更新标题，排序没变时不反复补读页界', async () => {
  const rows = pagingRows();
  let reads = 0;
  app = await renderApp('/', {
    'sessions/list': p => {
      const meta = { groups: [], workspaces: [HOME_WORKSPACE] };
      if (p.section !== 'owner') return { ...meta, sessions: [] };
      reads++;
      if (reads > 8) throw new Error('重复读取未变化的页界');
      server().notify('sessions/changed', { ...meta, removes: [], upserts: [{ ...rows[0], title: '最新进度' }] });
      return p.cursor
        ? { ...meta, sessions: rows.slice(200) }
        : { ...meta, sessions: rows.slice(0, 200), nextCursor: '200' };
    },
  });
  expect(screen.getByText('最新进度')).toBeTruthy();
  expect(screen.getByText('会话203')).toBeTruthy();
});
