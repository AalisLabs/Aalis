// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingRow } from '../../packages/api-session-protocol/src/index.js';
import { BUILTIN_THEMES, DEFAULT_THEMES } from '../../packages/api-webui/src/index.js';
import { SESSION_PROTOCOL } from '../../packages/plugin-webui-client/src/plugins/list.js';
import { stubViewport } from '../helpers/browser.js';
import { deferred } from '../helpers/deferred.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  applyClientStyles,
  choose,
  type FakeRequest,
  type FakeRest,
  type Harness,
  HOME_WORKSPACE,
  INIT,
  LAYER_ORDER,
  lists,
  main,
  optionsOf,
  panelClosers,
  placeIn,
  pluginRow,
  renderApp,
  requests,
  restCalls,
  server,
  setupDesktop,
  setupDialogs,
  summary,
  workspace,
} from './harness.js';
import { plan, push, row, snapshot, toolCall, turn, usage, userMessage } from './items.js';
import { hostTab, hostTabs, layoutStore } from './pages.js';

// ════════════════════════════════════════════════════════════
// 右侧面板与会话头：设置（只列服务端给的行，composer 与 common 在前，advanced 收进默认折叠的「高级」按插件实例分组，
// 每行写生效值与「来自：…」（场所、平台档与平台类型档写这个会话取的是哪一份），改时选写到哪一层（只这个会话、这个场所、
// 全局（插件配置），子会话只有本会话），就地修改即存，恢复继承，收到 session/config/changed 重取；功能位 settings 为假时没有），
// 会话头的副信息（场所与平台）、用量（头部百分比、压缩线与换色，
// 拆分表的行名与次序取条目，不显示为 0 的行，带注入者明细的一行按插件合并，上方堆叠的进度条与图例、剩余一行，
// 会话树累计的 token）、
// 计划（有条目才有，可以清空），功能位决定压缩入口，手机上用量从底部弹出，最少插件组合下这些入口都不出现；
// 面板标签里宿主的标签按数据出现、可以关闭与从「+」重新打开，别处指向标签的入口（用量百分比、输入框旁的设置项）
// 在标签关着时先打开它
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

const panel = () => within(screen.getByRole('complementary', { name: '会话面板' }));
/** 拆分表上方的进度条：只是表的图示，读屏不读它 */
const usageBar = () => screen.getByRole('complementary', { name: '会话面板' }).querySelector<HTMLElement>('.usage-bar');
async function usageLegend() {
  const table = within(await panel().findByRole('table', { name: '上下文用量' }));
  return (label: string) => table.getByRole('rowheader', { name: label }).querySelector<HTMLElement>('.usage-swatch');
}
/** 工具分组的可选项：「*」在可选项里有自己的标签 */
const TOOL_GROUPS = {
  details: [
    { value: '*', label: '全部分组' },
    { value: 'web', label: '联网' },
  ],
};
const settingRow = (label: string) => within(panel().getByRole('group', { name: label }));
/** 打开着的选择器弹层顶上的一句 */
const popupNote = () => document.querySelector('.select-popup .select-note')?.textContent;
/** 工具分组的可选项：「*」代表其余全部（all），另有三组 */
const ALL_GROUPS = {
  details: [
    { value: '*', label: '全部分组', description: '包括以后新装插件的分组', all: true },
    { value: 'file', label: '文件' },
    { value: 'web', label: '联网' },
    { value: 'office', label: '办公' },
  ],
};
/** 本会话层存着 value 的工具分组一行 */
const groupsRow = (value: string[]) =>
  row('groups', {
    field: { type: 'multiselect', label: '工具分组', dynamicOptions: 'toolGroups', allowCustom: true },
    value,
    effective: value,
    source: 'session',
  });
const groupBox = (name: string) => panel().getByRole('checkbox', { name }) as HTMLInputElement;
/** 编辑中的工具分组里勾着的各项，按可选项的先后 */
const checkedGroups = () => ['全部分组', '文件', '联网', '办公'].filter(name => groupBox(name).checked);

const PLUGINS: FakeRest = {
  '/api/plugins': {
    plugins: [
      { name: '@aalis/plugin-a', instanceId: '@aalis/plugin-a', displayName: '对话代理', state: 'active' },
      { name: '@aalis/plugin-b', instanceId: '@aalis/plugin-b', displayName: '绘图', state: 'active' },
      { name: '@aalis/plugin-c', instanceId: '@aalis/plugin-c', displayName: '跨会话历史', state: 'active' },
      { name: '@aalis/plugin-c', instanceId: '@aalis/plugin-c:two', displayName: '跨会话历史', state: 'active' },
    ],
  },
};

/** 各模型声明过的思考档位的名字：可选项接口另给，存着的档位不在这个模型的可选项里时按它写名字 */
const LEVEL_NAMES = { off: '关', high: '高', max: '最高', on: '开' };

const ROWS: SettingRow[] = [
  row('persona', {
    field: {
      type: 'select',
      label: '人设',
      options: [
        { label: '群聊人设', value: 'group' },
        { label: '私聊人设', value: 'private' },
      ],
    },
    plugin: '@aalis/plugin-a',
    effective: 'group',
    source: 'platform',
  }),
  row('zz-flag', {
    field: { type: 'boolean', label: '开关项' },
    plugin: '@aalis/plugin-a',
    value: true,
    effective: true,
    source: 'session',
  }),
  row('extra', {
    field: { type: 'string', label: '额外提示' },
    plugin: '@aalis/plugin-a',
  }),
  row('maxIterations', {
    field: { type: 'number', label: '最大工具迭代', integer: true, min: 1 },
    plugin: '@aalis/plugin-a',
    prominence: 'advanced',
    effective: 20,
    source: 'global',
  }),
  row('roomOnly', {
    field: { type: 'boolean', label: '开启绘图' },
    plugin: '@aalis/plugin-b',
    prominence: 'advanced',
  }),
];

describe('右侧面板与会话头', () => {
  const subscribe = (items = [userMessage('u1', '在吗')]) => ({ 'session/subscribe': () => snapshot(items) });

  /** 有序的「语言」一行，取值在 value 里；只回 session/config/get，存由用例回 */
  async function orderedLanguages(value: { current: string[] }, ordered = true) {
    const rows = () => [
      row('language', {
        field: {
          type: 'multiselect',
          label: '语言',
          ordered,
          options: [
            { label: 'English', value: 'en' },
            { label: '日本語', value: 'ja' },
            { label: '中文', value: 'zh-CN' },
          ],
        },
        value: value.current,
        effective: value.current,
        source: 'session',
      }),
    ];
    app = await renderApp('/s/s1/settings', { ...subscribe(), 'session/config/get': () => ({ items: rows() }) });
    await panel().findByRole('group', { name: '语言' });
    fireEvent.click(settingRow('语言').getByRole('button', { name: /语言/ }));
    return rows;
  }
  const button = (name: string) => panel().getByRole('button', { name }) as HTMLButtonElement;

  it('设置：只列服务端给的行；常用的在前，「高级」默认折叠、按插件实例分组（后缀实例写「显示名（实例名）」）；每行写生效值与来源，顶部写生效时机', async () => {
    const rows = [
      ...ROWS,
      row('scope', {
        field: { type: 'string', label: '历史范围' },
        plugin: '@aalis/plugin-c',
        prominence: 'advanced',
        effective: '<主实例>',
        source: 'global',
      }),
      row('scope', {
        field: { type: 'string', label: '历史范围' },
        plugin: '@aalis/plugin-c:two',
        prominence: 'advanced',
        effective: '<第二个实例>',
        source: 'global',
      }),
    ];
    app = await renderApp('/s/s1/settings', { ...subscribe(), 'session/config/get': () => ({ items: rows }) }, PLUGINS);
    await panel().findByRole('group', { name: '人设' });
    expect(requests('session/config/get')).toEqual([{ sessionId: 's1' }]);
    expect(panel().getByText('改了的项从下一次用到它时生效')).toBeTruthy();
    expect(settingRow('人设').getByText('群聊人设')).toBeTruthy();
    expect(settingRow('人设').getByText('来自：平台档')).toBeTruthy();
    expect(settingRow('开关项').getByRole('switch', { name: '开关项' }).getAttribute('aria-checked')).toBe('true');
    expect(settingRow('开关项').queryByText(/^来自：/), '本会话这一层设的不写来源').toBeNull();
    expect(panel().queryByRole('group', { name: '最大工具迭代' })).toBeNull();

    const advanced = panel().getByRole('button', { name: '高级' });
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(advanced);
    const agent = within(panel().getByRole('region', { name: '对话代理' }));
    expect(within(agent.getByRole('group', { name: '最大工具迭代' })).getByText('20')).toBeTruthy();
    expect(within(agent.getByRole('group', { name: '最大工具迭代' })).getByText('来自：全局（插件配置）')).toBeTruthy();
    expect(within(panel().getByRole('region', { name: '绘图' })).getByRole('group', { name: '开启绘图' })).toBeTruthy();
    expect(within(panel().getByRole('region', { name: '跨会话历史' })).getByText('<主实例>')).toBeTruthy();
    expect(within(panel().getByRole('region', { name: '跨会话历史（two）' })).getByText('<第二个实例>')).toBeTruthy();
  });

  it('高级设置取不到插件显示名时写明原因，分组仍用实例名', async () => {
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: ROWS }) },
      { '/api/plugins': () => Response.json({ error: '列表不可用' }, { status: 500 }) },
    );
    fireEvent.click(await panel().findByRole('button', { name: '高级' }));
    expect(await panel().findByText(/插件的显示名没取到.*列表不可用/)).toBeTruthy();
    expect(panel().getByRole('region', { name: '@aalis/plugin-a' })).toBeTruthy();
  });

  it('设置：常用的几行里名字相同的，名字旁写声明它的插件实例；名字不撞的不写', async () => {
    const audience = (plugin: string, effective: string) =>
      row('audience', {
        field: {
          type: 'select',
          label: '生效范围',
          options: [
            { label: '多方房间', value: 'multiParty' },
            { label: '全部房间', value: 'all' },
          ],
        },
        plugin,
        prominence: 'common',
        effective,
        source: 'global',
      });
    const rows = [...ROWS, audience('@aalis/plugin-a', 'multiParty'), audience('@aalis/plugin-c:two', 'all')];
    app = await renderApp('/s/s1/settings', { ...subscribe(), 'session/config/get': () => ({ items: rows }) }, PLUGINS);
    await panel().findByRole('group', { name: '人设' });
    await vi.waitFor(() =>
      expect(
        panel()
          .getAllByRole('group', { name: '生效范围' })
          .map(group => group.querySelector('.setting-row-plugin')?.textContent),
      ).toEqual(['对话代理', '跨会话历史（two）']),
    );
    expect(settingRow('人设').queryByText('对话代理')).toBeNull();
  });

  it('设置没取到：写明原因，可以重试，「查看日志」链到提供会话协议的实例的日志', async () => {
    let fail = true;
    app = await renderApp(
      '/s/s1/settings',
      {
        ...subscribe(),
        'session/config/get': () => {
          if (fail) throw new Error('设置读不出');
          return { items: ROWS };
        },
      },
      { '/api/plugins': { plugins: [pluginRow('zz-sessions', { providing: { [SESSION_PROTOCOL]: 1 } })] } },
    );
    const alert = await panel().findByRole('alert');
    expect(alert.textContent).toContain('设置没取到：设置读不出');
    expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-sessions',
    );
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(await panel().findByRole('group', { name: '人设' })).toBeTruthy();
    expect(panel().queryByRole('alert')).toBeNull();
  });

  it('设置：点行就地修改、改完即存（一次写一项，带所属实例与键）；开关立即存；本会话设的行有「恢复继承」；写不进去、写法不对时原因写在行下', async () => {
    let rows = ROWS;
    const updates: unknown[] = [];
    app = await renderApp(
      '/s/s1/settings',
      {
        ...subscribe(),
        'session/config/get': () => ({ items: rows }),
        'session/config/update': params => {
          updates.push({ [`${params.plugin}/${params.key}`]: params.value });
          if (params.key === 'extra' && params.value === 'bad') {
            throw Object.assign(new Error('额外提示：写不进去'), { code: 'conflict' });
          }
          return { items: rows };
        },
      },
      PLUGINS,
    );
    await panel().findByRole('group', { name: '人设' });

    fireEvent.click(settingRow('额外提示').getByRole('button', { name: /额外提示/ }));
    const text = settingRow('额外提示').getByRole('textbox', { name: '额外提示' });
    expect(document.activeElement).toBe(text);
    fireEvent.change(text, { target: { value: '说话简短些' } });
    fireEvent.keyDown(text, { key: 'Enter' });
    await vi.waitFor(() => expect(updates).toEqual([{ '@aalis/plugin-a/extra': '说话简短些' }]));

    fireEvent.click(settingRow('人设').getByRole('button', { name: /人设/ }));
    // 选择器的弹层挂在 body 上：焦点进了弹层不算离开这一行，过一拍弹层还在
    fireEvent.click(settingRow('人设').getByRole('combobox', { name: '人设' }));
    await act(() => new Promise(resolve => setTimeout(resolve, 10)));
    fireEvent.click(screen.getByRole('option', { name: '私聊人设' }));
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    expect(updates[1]).toEqual({ '@aalis/plugin-a/persona': 'private' });

    fireEvent.click(settingRow('开关项').getByRole('switch', { name: '开关项' }));
    await vi.waitFor(() => expect(updates[2]).toEqual({ '@aalis/plugin-a/zz-flag': false }));
    expect(settingRow('人设').queryByRole('button', { name: '恢复继承' })).toBeNull();
    fireEvent.click(settingRow('开关项').getByRole('button', { name: '恢复继承' }));
    await vi.waitFor(() => expect(updates[3]).toEqual({ '@aalis/plugin-a/zz-flag': null }));

    fireEvent.click(settingRow('额外提示').getByRole('button', { name: /额外提示/ }));
    const again = settingRow('额外提示').getByRole('textbox', { name: '额外提示' });
    fireEvent.change(again, { target: { value: 'bad' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    expect((await settingRow('额外提示').findByRole('alert')).textContent).toContain('额外提示：写不进去');

    const cancelled = settingRow('额外提示').getByRole('textbox', { name: '额外提示' });
    fireEvent.change(cancelled, { target: { value: '不要了' } });
    fireEvent.keyDown(cancelled, { key: 'Escape' });
    fireEvent.blur(cancelled);
    expect(settingRow('额外提示').queryByRole('textbox')).toBeNull();

    fireEvent.click(panel().getByRole('button', { name: '高级' }));
    fireEvent.click(settingRow('最大工具迭代').getByRole('button', { name: /最大工具迭代/ }));
    const number = settingRow('最大工具迭代').getByRole('textbox', { name: '最大工具迭代' });
    fireEvent.change(number, { target: { value: '很多' } });
    fireEvent.keyDown(number, { key: 'Enter' });
    expect(settingRow('最大工具迭代').getByText('要填一个数')).toBeTruthy();
    fireEvent.change(number, { target: { value: '30' } });
    fireEvent.keyDown(number, { key: 'Enter' });
    await vi.waitFor(() => expect(updates.at(-1)).toEqual({ '@aalis/plugin-a/maxIterations': 30 }));
    expect(updates).toHaveLength(6);

    rows = ROWS.filter(r => r.plugin !== '@aalis/plugin-a');
    act(() => server().notify('session/config/changed', {}));
    await vi.waitFor(() => expect(panel().queryByRole('group', { name: '人设' })).toBeNull());
    rows = ROWS;
    act(() => server().notify('session/config/changed', {}));
    expect(await panel().findByRole('group', { name: '人设' })).toBeTruthy();
  });

  it('设置的来源写「来自：…」：场所写场所的称呼与层名，平台档写会话服务按哪个平台取的（WebUI 与终端的会话写入口平台），平台类型档写类型的显示名，落到作者默认写「默认」', async () => {
    const sources = ['place', 'platformType', 'platform', 'global', 'default'] as const;
    const rows = sources.map(source =>
      row(source, { field: { type: 'string', label: `<${source}>` }, effective: '<值>', source }),
    );
    const window = {
      platform: 'onebot',
      chat: { type: 'group', multiParty: true },
      place: { key: 'onebot:group:20001', kind: 'window', name: '读书会' },
    } as const;
    const layers = () => ({
      layers: [
        { layer: { scope: 'platformType', platform: 'onebot', type: 'group' } as const, label: '群' },
        { layer: { scope: 'place', key: 'workspace:p1' } as const, label: '工作区「论文」' },
        {
          layer: { scope: 'place', key: window.place.key } as const,
          label: '群「读书会」',
          platform: 'onebot',
          type: 'group',
        },
      ],
      order: LAYER_ORDER,
    });
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([], { session: window }),
      'session/config/get': () => ({ items: rows, platform: 'onebot' }),
      'session/config/layers': layers,
    });
    await panel().findByRole('group', { name: '<place>' });
    const origin = (source: string) => settingRow(`<${source}>`).getByText(/^来自：/).textContent;
    expect(sources.map(origin)).toEqual([
      '来自：群「读书会」（场所）',
      '来自：平台类型档「onebot（群）」',
      '来自：平台档「onebot」',
      '来自：全局（插件配置）',
      '来自：默认',
    ]);
    app.close();

    const project = { place: { key: 'workspace:p1', kind: 'workspace', name: '论文' } } as const;
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([], { session: project }),
      'session/config/get': () => ({ items: rows, platform: 'webui' }),
      'session/config/layers': layers,
    });
    await panel().findByRole('group', { name: '<place>' });
    expect(origin('place')).toBe('来自：工作区「论文」（场所）');
    expect(origin('platform'), '没有出生平台的会话写会话服务取平台档用的入口平台').toBe('来自：平台档「webui」');
  });

  it('同名的项目工作区里的会话：「来自」与「这里还被…覆盖」写的场所称呼带上与左栏同一个区分段', async () => {
    const work = workspace('a1', { name: 'app', root: '/zz/work/app' });
    const personal = workspace('a2', { name: 'app', root: '/zz/personal/app' });
    const rows = [
      row('extra', { field: { type: 'string', label: '额外提示' }, effective: '<场所的>', source: 'place' }),
    ];
    app = await renderApp('/s/s1/settings', {
      'sessions/list': lists(() => [], [], [HOME_WORKSPACE, work, personal]),
      'session/subscribe': () => snapshot([], { session: { place: placeIn(work) } }),
      'session/config/get': () => ({ items: rows, platform: 'webui' }),
      'session/config/layers': () => ({
        layers: [work, personal].map(({ key }) => ({
          layer: { scope: 'place', key } as const,
          label: '工作区「app」',
        })),
        order: LAYER_ORDER,
      }),
    });
    await panel().findByRole('group', { name: '额外提示' });
    await vi.waitFor(() =>
      expect(settingRow('额外提示').getByText(/^来自：/).textContent).toBe('来自：工作区「app（work）」（场所）'),
    );
    choose(panel().getByRole('combobox', { name: '改到' }), '全局（插件配置）');
    expect(settingRow('额外提示').getByText(/^这里还被/).textContent).toBe('这里还被工作区「app（work）」（场所）覆盖');
  });

  function layeredSettings() {
    const rows = [
      row('extra', { field: { type: 'string', label: '额外提示' }, effective: '<场所的>', source: 'place' }),
      row('persona', {
        field: { type: 'string', label: '人设' },
        value: '<自己的>',
        effective: '<自己的>',
        source: 'session',
      }),
      row('style', { field: { type: 'string', label: '风格' }, effective: '<全局的>', source: 'global' }),
    ];
    const place = { key: 'workspace:p1', kind: 'workspace', name: '论文' } as const;
    return { rows, place };
  }

  it('改时选写到哪一层：只这个会话、这个场所（工作区、群、私聊）、全局（插件配置），平台档与平台类型档不在选项里；选哪个写进哪一层，生效值出自那一层的行有「恢复继承」，全局层的叫「恢复默认」', async () => {
    const { rows, place } = layeredSettings();
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([], { session: { place } }),
      'session/config/get': () => ({ items: rows }),
      'session/config/update': () => ({ items: rows }),
      'session/config/layer/get': () => ({ items: rows }),
      'session/config/layer/update': () => ({ items: rows }),
    });
    const scope = await panel().findByRole('combobox', { name: '改到' });
    expect(optionsOf(scope)).toEqual(['只这个会话', '这个工作区', '全局（插件配置）']);
    expect(scope.textContent).toBe('只这个会话');
    expect(settingRow('额外提示').queryByRole('button', { name: '恢复继承' })).toBeNull();
    const edit = async (label: string, value: string) => {
      fireEvent.click(settingRow(label).getByRole('button', { name: new RegExp(label) }));
      const box = settingRow(label).getByRole('textbox', { name: label });
      fireEvent.change(box, { target: { value } });
      fireEvent.keyDown(box, { key: 'Enter' });
      await vi.waitFor(() => expect(settingRow(label).queryByRole('textbox')).toBeNull());
    };

    await edit('人设', '<改本会话>');
    expect(requests('session/config/update')).toEqual([
      { sessionId: 's1', plugin: '@aalis/demo', key: 'persona', value: '<改本会话>' },
    ]);

    choose(scope, '这个工作区');
    await act(async () => {});
    expect(settingRow('人设').queryByRole('button', { name: '恢复继承' })).toBeNull();
    await edit('人设', '<改工作区>');
    fireEvent.click(settingRow('额外提示').getByRole('button', { name: '恢复继承' }));
    const place1 = { scope: 'place', key: 'workspace:p1' };
    await vi.waitFor(() =>
      expect(requests('session/config/layer/update')).toEqual([
        { layer: place1, plugin: '@aalis/demo', key: 'persona', value: '<改工作区>' },
        { layer: place1, plugin: '@aalis/demo', key: 'extra', value: null },
      ]),
    );

    choose(scope, '全局（插件配置）');
    await act(async () => {});
    await edit('人设', '<改全部>');
    expect(requests('session/config/layer/update').at(-1)).toEqual({
      layer: { scope: 'global' },
      plugin: '@aalis/demo',
      key: 'persona',
      value: '<改全部>',
    });
    fireEvent.click(settingRow('风格').getByRole('button', { name: '恢复默认' }));
    await vi.waitFor(() =>
      expect(requests('session/config/layer/update').at(-1)).toMatchObject({ key: 'style', value: null }),
    );
    expect(requests('session/config/update')).toHaveLength(1);
    app.close();

    for (const [multiParty, label] of [
      [true, '这个群'],
      [false, '这个私聊'],
    ] as const) {
      const window = {
        platform: 'onebot',
        chat: { type: '<类型>', multiParty },
        place: { key: 'onebot:<类型>:1', kind: 'window', name: '<窗口>' },
      } as const;
      app = await renderApp('/s/s1/settings', {
        'session/subscribe': () => snapshot([], { session: window }),
        'session/config/get': () => ({ items: rows }),
      });
      expect(optionsOf(await panel().findByRole('combobox', { name: '改到' }))).toEqual([
        '只这个会话',
        label,
        '全局（插件配置）',
      ]);
      app.close();
    }
  });

  it('改到全局：生效值出自全局层、等于作者默认的行标「默认」、没有「恢复默认」（与「会话默认」的全局层同一规则），不等于默认的照常有', async () => {
    const rows = [
      row('style', {
        field: { type: 'string', label: '风格', default: '<默认>' },
        effective: '<默认>',
        source: 'global',
      }),
      row('length', {
        field: { type: 'number', label: '篇幅', default: 100 },
        effective: 100,
        source: 'default',
      }),
      row('tone', {
        field: { type: 'string', label: '语气', default: '<默认>' },
        effective: '<改过>',
        source: 'global',
      }),
    ];
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([]),
      'session/config/get': () => ({ items: rows }),
    });
    expect(settingRow('风格').queryByText('默认'), '改到只这个会话时不标').toBeNull();
    choose(await panel().findByRole('combobox', { name: '改到' }), '全局（插件配置）');
    expect(settingRow('风格').queryByRole('button', { name: '恢复默认' })).toBeNull();
    expect(settingRow('风格').getByText('默认'), '等于作者默认的标「默认」，与「会话默认」的全局层一致').toBeTruthy();
    expect(settingRow('篇幅').getByText('默认')).toBeTruthy();
    expect(settingRow('语气').getByRole('button', { name: '恢复默认' })).toBeTruthy();
    expect(settingRow('语气').queryByText('默认')).toBeNull();
  });

  it('没有场所层的根会话（摘要里没有场所，如按 id 兜底建出的空记录）：「改到」只有只这个会话与全局（插件配置）', async () => {
    const rows = [row('persona', { field: { type: 'string', label: '人设' }, effective: '<值>', source: 'global' })];
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([], { session: { place: undefined } }),
      'session/config/get': () => ({ items: rows }),
    });
    expect(optionsOf(await panel().findByRole('combobox', { name: '改到' }))).toEqual([
      '只这个会话',
      '全局（插件配置）',
    ]);
  });

  it('子会话：「改到」只有「只这个会话」；建立时写下的各项与本会话设的一样显示，行尾「恢复继承」', async () => {
    const rows = [
      row('persona', {
        field: { type: 'string', label: '人设' },
        value: '<写下的>',
        effective: '<写下的>',
        source: 'session',
      }),
    ];
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([], { session: { parentId: 's0', kind: 'task' } }),
      'session/config/get': () => ({ items: rows }),
    });
    await panel().findByRole('group', { name: '人设' });
    expect(panel().queryByRole('combobox', { name: '改到' })).toBeNull();
    expect(panel().getByText('改到：只这个会话')).toBeTruthy();
    expect(settingRow('人设').getByText('<写下的>')).toBeTruthy();
    expect(settingRow('人设').getByRole('button', { name: '恢复继承' })).toBeTruthy();
  });

  it('选的那一层被更窄的层盖住时，行下写「这里还被<层>覆盖」：本会话盖过场所与全局，场所盖过全局', async () => {
    const { rows, place } = layeredSettings();
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([], { session: { place } }),
      'session/config/get': () => ({ items: rows }),
      'session/config/layers': () => ({
        layers: [{ layer: { scope: 'place', key: place.key }, label: '工作区「论文」' }],
        order: LAYER_ORDER,
      }),
    });
    const scope = await panel().findByRole('combobox', { name: '改到' });
    const masked = () => ['额外提示', '人设', '风格'].filter(label => settingRow(label).queryByText(/^这里还被/));

    expect(masked()).toEqual([]);
    choose(scope, '这个工作区');
    expect(masked()).toEqual(['人设']);
    expect(settingRow('人设').getByText(/^这里还被/).textContent).toBe('这里还被本会话覆盖');
    choose(scope, '全局（插件配置）');
    expect(masked()).toEqual(['额外提示', '人设']);
    expect(settingRow('额外提示').getByText(/^这里还被/).textContent).toBe('这里还被工作区「论文」（场所）覆盖');
  });

  it('层表没取到：设置行照常列出，来源按层名写，另写一句层表没取到', async () => {
    const rows = [row('persona', { field: { type: 'string', label: '人设' }, effective: '<值>', source: 'global' })];
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([]),
      'session/config/get': () => ({ items: rows }),
      'session/config/layers': () => {
        throw new Error('<层表坏了>');
      },
    });
    await panel().findByRole('group', { name: '人设' });
    expect(settingRow('人设').getByText(/^来自：/).textContent).toBe('来自：global');
    expect(panel().getByText(/层表没取到/).textContent).toContain('<层表坏了>');
  });

  it('模型哪一层都没设时，设置写「跟随服务偏好（此刻：<此刻在用的模型>）」，输入框旁只写此刻的值、点开顶上写值从哪来；子代理模型没设时写它的「没设时」', async () => {
    const model = row('llm', {
      field: { type: 'llm-ref', label: '模型', session: { preference: 'llm', unset: '跟随服务偏好' } },
      prominence: 'composer',
      actual: { value: { provider: 'zz-llm', model: 'zz-chat' }, label: 'zz-chat' },
    });
    const subtask = row('model', {
      field: { type: 'llm-ref', label: '子代理模型', session: { unset: '不另指定（与本会话相同）' } },
      plugin: '@aalis/plugin-subagent',
    });
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([]),
      'session/config/get': () => ({ items: [model, subtask] }),
    });
    expect(await settingRow('模型').findByText('跟随服务偏好（此刻：zz-chat）')).toBeTruthy();
    const box = main().getByRole('combobox', { name: '模型' });
    expect(box.textContent).toBe('zz-chat');
    fireEvent.click(box);
    expect(popupNote()).toBe('此刻 zz-chat，没设，跟随服务偏好');
    expect(settingRow('子代理模型').getByText('不另指定（与本会话相同）')).toBeTruthy();
  });

  it('输入框旁设了的项点开顶上写来自哪一层；没设、只有可选项标的默认那一项时写那一项', async () => {
    const tier = row('tier', {
      field: {
        type: 'select',
        label: '档位',
        options: [
          { label: '隔离', value: 'isolated' },
          { label: '工作区', value: 'workspace' },
        ],
      },
      prominence: 'composer',
      effective: 'isolated',
      source: 'platform',
    });
    const think = row('think', {
      field: {
        type: 'select',
        label: '深度思考',
        dynamicOptions: 'llm-thinking',
        session: { unset: '按模型的默认档' },
      },
      prominence: 'composer',
    });
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () => snapshot([], { session: { platform: 'onebot' } }),
        'session/config/get': () => ({ items: [tier, think], platform: 'onebot' }),
      },
      {
        ...PLUGINS,
        '/api/models/llm-thinking': {
          details: [
            { value: 'off', label: '关' },
            { value: 'high', label: '高', default: true },
          ],
        },
      },
    );
    const box = await main().findByRole('combobox', { name: '档位' });
    fireEvent.click(box);
    await vi.waitFor(() => expect(popupNote()).toBe('来自：平台档「onebot」'));
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    const level = main().getByRole('combobox', { name: '深度思考' });
    await vi.waitFor(() => expect(level.textContent).toBe('高'));
    fireEvent.click(level);
    expect(popupNote()).toBe('此刻 高，没设，按模型的默认档');
  });

  it('声明了 popoverOf 的开关放进那一项点开的弹层：勾了即存，Tab 从列表走到开关，Esc 关上弹层', async () => {
    const tier = row('tier', {
      field: { type: 'select', label: '档位', options: [{ label: '工作区', value: 'workspace' }] },
      prominence: 'composer',
      effective: 'workspace',
      source: 'global',
    });
    const noConfirm = row('noConfirm', {
      field: { type: 'boolean', label: '免确认', default: false, session: { popoverOf: 'tier' } },
      effective: false,
      source: 'default',
    });
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([]),
      'session/config/get': () => ({ items: [tier, noConfirm] }),
    });
    const box = await main().findByRole('combobox', { name: '档位' });
    expect(main().queryByRole('checkbox', { name: '免确认' })).toBeNull();
    fireEvent.click(box);
    const toggle = screen.getByRole<HTMLInputElement>('checkbox', { name: '免确认' });
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await vi.waitFor(() =>
      expect(requests('session/config/update')).toEqual([
        { sessionId: 's1', plugin: '@aalis/demo', key: 'noConfirm', value: true },
      ]),
    );
    const list = screen.getByRole('listbox');
    list.focus();
    fireEvent.keyDown(list, { key: 'Tab' });
    expect(screen.queryByRole('listbox'), 'Tab 不关上带开关的弹层').toBeTruthy();
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it('功能位 settings 为假：没有「设置」标签与输入框旁的快捷切换，也不取设置', async () => {
    const rows = [row('extra', { field: { type: 'string', label: '额外提示' }, prominence: 'composer' })];
    app = await renderApp('/s/s1', {
      initialize: () => ({ ...INIT, features: { ...INIT.features, settings: false } }),
      'session/subscribe': () => snapshot([userMessage('u1', '在吗')]),
      'session/config/get': () => ({ items: rows }),
    });
    await main().findByRole('region', { name: '对话' });
    expect(
      panel()
        .queryAllByRole('tab')
        .map(tab => tab.textContent),
    ).not.toContain('设置');
    expect(main().queryByRole('link', { name: '额外提示' })).toBeNull();
    expect(requests('session/config/get')).toEqual([]);
  });

  it('功能位推送里 settings 没变（如对话服务重载时 send 先假后真）：正在改的那一行不收起、草稿还在，也不重取设置', async () => {
    const rows = [row('extra', { field: { type: 'string', label: '额外提示' } })];
    app = await renderApp('/s/s1/settings', {
      'session/subscribe': () => snapshot([]),
      'session/config/get': () => ({ items: rows }),
    });
    await panel().findByRole('group', { name: '额外提示' });
    fireEvent.click(settingRow('额外提示').getByRole('button', { name: /额外提示/ }));
    fireEvent.change(settingRow('额外提示').getByRole('textbox', { name: '额外提示' }), {
      target: { value: '<草稿>' },
    });
    act(() => server().notify('features/changed', { features: { ...INIT.features, send: false } }));
    act(() => server().notify('features/changed', { features: INIT.features }));
    expect(settingRow('额外提示').getByRole<HTMLInputElement>('textbox', { name: '额外提示' }).value).toBe('<草稿>');
    expect(requests('session/config/get')).toHaveLength(1);
  });

  it('会话头的副信息：场所是窗口的写「类型名（平台）」，不知道类型时只写平台，是工作区的写场所的显示名；子会话不写', async () => {
    const headOf = async (session: NonNullable<Parameters<typeof snapshot>[1]>['session']) => {
      app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([], { session }) });
      await vi.waitFor(() => expect(document.querySelector('.panel-title')?.textContent).toContain('整理周报'));
      const meta = document.querySelector('.panel-meta')?.textContent;
      app.close();
      return meta;
    };
    expect(
      await headOf({
        platform: 'onebot',
        chat: { type: 'group', multiParty: true },
        place: { key: 'onebot:group:1', kind: 'window', name: '读书会' },
      }),
    ).toBe('group（onebot）');
    expect(
      await headOf({ platform: 'onebot', place: { key: 'onebot:group:1', kind: 'window', name: '读书会' } }),
      '不知道窗口的类型时只写平台',
    ).toBe('onebot');
    expect(await headOf({ place: { key: 'workspace:p1', kind: 'workspace', name: '论文' } })).toBe('论文');
    expect(await headOf({ parentId: 'root', ancestors: [{ id: 'root', title: '根' }] })).toBeUndefined();
  });

  it('会话头的副信息：同名的项目工作区带上区分段，与左栏是同一个叫法', async () => {
    const work = workspace('a1', { name: 'app', root: '/zz/work/app' });
    const personal = workspace('a2', { name: 'app', root: '/zz/personal/app' });
    app = await renderApp('/s/s1', {
      'sessions/list': lists(() => [], [], [HOME_WORKSPACE, work, personal]),
      'session/subscribe': () => snapshot([], { session: { place: placeIn(work) } }),
    });
    await vi.waitFor(() => expect(document.querySelector('.panel-meta')?.textContent).toBe('app（work）'));
  });

  it('会话头的副信息：没有场所的根会话（空记录）写默认工作区，与左栏把它放在哪一组、搜索结果的出处一致', async () => {
    app = await renderApp('/s/s1', {
      'sessions/list': lists(() => []),
      'session/subscribe': () => snapshot([], { session: { place: undefined } }),
    });
    await vi.waitFor(() => expect(document.querySelector('.panel-meta')?.textContent).toBe('默认工作区'));
  });

  it('会话头的副信息：窗口的类型写适配器声明的显示名，与设置的层列表同一个来源', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([], {
          session: {
            platform: 'onebot',
            chat: { type: 'group', multiParty: true },
            place: { key: 'onebot:group:1', kind: 'window', name: '读书会' },
          },
        }),
      'session/config/layers': () => ({
        layers: [
          { layer: { scope: 'global' } },
          { layer: { scope: 'platformType', platform: 'onebot', type: 'group' }, label: '群' },
        ],
        order: LAYER_ORDER,
      }),
    });
    await vi.waitFor(() => expect(document.querySelector('.panel-meta')?.textContent).toBe('群（onebot）'));
  });

  it('用量：头部百分比在有用量时才出现，达到压缩线换警告色；拆分表的行名与次序取条目里的分项，不显示为 0 的行，带注入者明细的一行按插件合并，写明压缩线', async () => {
    const data = usage({
      contextWindow: 100_000,
      used: 72_000,
      usageRatio: 0.72,
      compressAt: 0.7,
      parts: [
        { label: '历史消息', tokens: 30_000 },
        { label: '工具定义', tokens: 0 },
        { label: '笔记', tokens: 2_000 },
        {
          label: '注入的提示',
          tokens: 12_000,
          injectors: {
            '@aalis/plugin-c/history': 5_000,
            '@aalis/plugin-c:two/history': 3_000,
            '@aalis/gone/recall': 1_000,
          },
        },
      ],
    });
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([userMessage('u1', '在吗'), data]) }, PLUGINS);
    const meter = await main().findByRole('button', { name: '上下文已用 72%' });
    expect(meter.dataset.tone).toBe('warning');
    expect(meter.title).toBe('上下文已用 72%，到 70% 自动压缩');
    fireEvent.click(meter);
    expect(app.where()).toBe('/s/s1/usage');
    const table = within(panel().getByRole('table', { name: '上下文用量' }));
    const labels = () => table.getAllByRole('rowheader').map(cell => cell.textContent);
    expect(labels()).toEqual(['上下文窗口', '已用', '历史消息', '笔记', '注入的提示', '为回复预留', '剩余']);
    expect(table.getByRole('rowheader', { name: '剩余' }).closest('tr')?.textContent).toContain('24k');
    fireEvent.click(table.getByRole('button', { name: '注入的提示' }));
    await vi.waitFor(() =>
      expect(labels()).toEqual([
        '上下文窗口',
        '已用',
        '历史消息',
        '笔记',
        '注入的提示',
        '跨会话历史',
        '其他',
        '为回复预留',
        '剩余',
      ]),
    );
    const plugin = table.getByRole('rowheader', { name: '跨会话历史' }).closest('tr') as HTMLElement;
    expect(plugin.textContent).toContain('8k');
    const others = table.getByRole('rowheader', { name: '其他' }).closest('tr') as HTMLElement;
    expect(others.textContent).toContain('4k');
    expect(panel().getByText('到 70% 自动压缩')).toBeTruthy();

    act(() =>
      server().notify('item/completed', {
        sessionId: 's1',
        epoch: 'epoch-1',
        seq: 50,
        item: { ...data, usageRatio: 0.3, used: 30_000, compressAt: undefined },
      }),
    );
    expect(main().getByRole('button', { name: '上下文已用 30%' }).dataset.tone).toBeUndefined();
    expect(panel().queryByText(/自动压缩/)).toBeNull();

    act(() =>
      server().notify('item/completed', {
        sessionId: 's1',
        epoch: 'epoch-1',
        seq: 51,
        item: { ...data, contextWindow: 0, usageRatio: 0, compressAt: undefined },
      }),
    );
    expect(table.queryByText(/%/)).toBeNull();
    expect(table.queryByRole('rowheader', { name: '剩余' }), '不知道窗口时没有剩余').toBeNull();
    expect(usageBar(), '不知道窗口时没有进度条').toBeNull();
  });

  it('用量：会话有累计的 token 时写一行累计的输入与输出，有子会话时写明含子会话；手机的底部弹层里一样', async () => {
    const data = usage({ parts: [{ label: '历史消息', tokens: 10 }] });
    const fields = { tokens: { input: 12_345, output: 678 } };
    app = await renderApp('/s/s1/usage', {
      'session/subscribe': () => snapshot([userMessage('u1', '在吗'), data], { session: fields }),
    });
    expect((await panel().findByText(/^累计/)).textContent).toBe('累计输入 12.3k，输出 678');
    act(() =>
      server().notify('sessions/changed', {
        upserts: [summary('s1', { title: '整理周报', childCount: 1, tokens: { input: 20_000, output: 1_000 } })],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(panel().getByText(/^累计/).textContent).toBe('累计输入 20k，输出 1k（含子会话）');
    act(() =>
      server().notify('sessions/changed', {
        upserts: [summary('s1', { title: '整理周报' })],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(panel().queryByText(/^累计/)).toBeNull();
    app.close();

    stubViewport(390);
    FakeWebSocket.install();
    app = await renderApp('/s/s1/usage', {
      'session/subscribe': () => snapshot([userMessage('u1', '在吗'), data], { session: fields }),
    });
    const sheet = within(await screen.findByRole('dialog', { name: '上下文用量' }));
    expect(sheet.getByText(/^累计/).textContent).toBe('累计输入 12.3k，输出 678');
  });

  it('用量的进度条：分项按占用从大到小堆叠着色，表里每行前一个同色的点作图例；为回复预留与剩余另有颜色，压缩线标在条上', async () => {
    const data = usage({
      contextWindow: 100_000,
      used: 72_000,
      usageRatio: 0.72,
      compressAt: 0.7,
      parts: [
        { label: '历史消息', tokens: 30_000 },
        { label: '工具结果', tokens: 20_000 },
        { label: '人设', tokens: 10_000 },
        { label: '其余系统提示', tokens: 12_000 },
      ],
    });
    app = await renderApp('/s/s1/usage', { 'session/subscribe': () => snapshot([userMessage('u1', '在吗'), data]) });
    const swatchOf = await usageLegend();
    expect(
      ['历史消息', '工具结果', '其余系统提示', '人设', '为回复预留', '剩余', '上下文窗口', '已用'].map(
        label => swatchOf(label)?.dataset.swatch,
      ),
    ).toEqual(['1', '2', '3', '4', 'reserved', 'free', undefined, undefined]);
    const bar = usageBar() as HTMLElement;
    const segments = [...bar.querySelectorAll<HTMLElement>('[data-swatch]')].map(segment => [
      segment.dataset.swatch,
      segment.style.getPropertyValue('--share'),
    ]);
    expect(segments).toEqual([
      ['1', '30%'],
      ['2', '20%'],
      ['3', '12%'],
      ['4', '10%'],
      ['reserved', '4%'],
    ]);
    expect(bar.querySelector<HTMLElement>('[data-mark]')?.style.getPropertyValue('--at')).toBe('70%');

    act(() =>
      server().notify('item/completed', {
        sessionId: 's1',
        epoch: 'epoch-1',
        seq: 60,
        item: { ...data, compressAt: undefined },
      }),
    );
    expect(usageBar()?.querySelector('[data-mark]'), '没有压缩线就不标').toBeNull();
  });

  it('设置的值按可选项的标签显示（动态可选项里的值也一样）；没有生效值的写声明给的「没设时」（开关写在开关下面），都没有的不写「未设置」', async () => {
    const rows = [
      row('groups', {
        field: { type: 'multiselect', label: '工具分组', dynamicOptions: 'toolGroups' },
        effective: ['*', 'web'],
        source: 'platform',
      }),
      row('mode', {
        field: {
          type: 'select',
          label: '模式',
          default: 'b',
          options: [
            { label: '甲', value: 'a' },
            { label: '乙', value: 'b' },
          ],
        },
        effective: 'b',
        source: 'default',
      }),
      row('extra', { field: { type: 'string', label: '额外提示' } }),
      row('limit', { field: { type: 'number', label: '上限', session: { unset: '<不另加限制>' } } }),
      row('json', { field: { type: 'boolean', label: '渲染 JSON', session: { unset: '<按角色卡>' } } }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: rows }) },
      { '/api/models/toolGroups': TOOL_GROUPS },
    );
    expect(await settingRow('工具分组').findByText('全部分组、联网')).toBeTruthy();
    expect(settingRow('模式').getByText('乙')).toBeTruthy();
    expect(settingRow('上限').getByRole('button', { name: /上限/ }).textContent).toBe('上限<不另加限制>');
    expect(settingRow('渲染 JSON').getByText('<按角色卡>')).toBeTruthy();
    const extra = settingRow('额外提示').getByRole('button', { name: /额外提示/ });
    expect(extra.textContent).toBe('额外提示');
  });

  it('设置：落到作者默认的项按生效值显示与编辑', async () => {
    const rows = [
      row('mode', {
        field: {
          type: 'select',
          label: '模式',
          default: 'b',
          options: [
            { label: '甲', value: 'a' },
            { label: '乙', value: 'b' },
          ],
        },
        effective: 'b',
        source: 'default',
      }),
      row('tags', {
        field: {
          type: 'multiselect',
          label: '标签',
          default: ['x'],
          options: [
            { label: '叉', value: 'x' },
            { label: '歪', value: 'y' },
          ],
        },
        effective: ['x'],
        source: 'default',
      }),
      row('note', {
        field: { type: 'string', label: '备注', default: '<默认备注>' },
        effective: '<默认备注>',
        source: 'default',
      }),
    ];
    app = await renderApp('/s/s1/settings', {
      ...subscribe(),
      'session/config/get': () => ({ items: rows }),
      'session/config/update': () => ({ items: rows }),
    });
    await panel().findByRole('group', { name: '模式' });
    fireEvent.click(settingRow('模式').getByRole('button', { name: /模式/ }));
    expect(settingRow('模式').getByRole('combobox', { name: '模式' }).textContent).toBe('乙');
    fireEvent.click(settingRow('标签').getByRole('button', { name: /标签/ }));
    expect((panel().getByRole('checkbox', { name: '叉' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(panel().getByRole('checkbox', { name: '歪' }));
    await vi.waitFor(() =>
      expect(requests('session/config/update')).toEqual([
        { sessionId: 's1', plugin: '@aalis/demo', key: 'tags', value: ['x', 'y'] },
      ]),
    );
    fireEvent.click(panel().getByRole('button', { name: '完成' }));
    fireEvent.click(settingRow('备注').getByRole('button', { name: /备注/ }));
    expect((settingRow('备注').getByRole('textbox', { name: '备注' }) as HTMLInputElement).value).toBe('<默认备注>');
  });

  it('多选的可选项带说明时，每一项下面写它（工具分组的概述）', async () => {
    const rows = [
      row('groups', {
        field: { type: 'multiselect', label: '工具分组', dynamicOptions: 'toolGroups' },
        value: ['web'],
        effective: ['web'],
        source: 'session',
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: rows }) },
      {
        '/api/models/toolGroups': {
          details: [
            { value: '*', label: '全部分组' },
            { value: 'web', label: '联网', description: '搜索与抓取网页' },
          ],
        },
      },
    );
    fireEvent.click(await settingRow('工具分组').findByRole('button', { name: /工具分组/ }));
    const web = panel().getByRole('checkbox', { name: '联网' });
    expect(document.getElementById(web.getAttribute('aria-describedby') ?? '')?.textContent).toBe('搜索与抓取网页');
  });

  it('多选里代表其余全部的一项（可选项标了 all）：勾它只存它、各项都显示勾上；勾着时取消某项存其余各项，取消它即全关；固定名单各项全勾也不勾回它', async () => {
    let rows = [groupsRow(['*'])];
    app = await renderApp(
      '/s/s1/settings',
      {
        ...subscribe(),
        'session/config/get': () => ({ items: rows }),
        'session/config/update': ({ value }) => {
          rows = [groupsRow(value as string[])];
          return { items: rows };
        },
      },
      { '/api/models/toolGroups': ALL_GROUPS },
    );
    fireEvent.click(await settingRow('工具分组').findByRole('button', { name: /工具分组/ }));
    await vi.waitFor(() => expect(checkedGroups()).toEqual(['全部分组', '文件', '联网', '办公']));
    const all = groupBox('全部分组');
    expect(document.getElementById(all.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      '包括以后新装插件的分组',
    );

    fireEvent.click(groupBox('联网'));
    await vi.waitFor(() => expect(checkedGroups()).toEqual(['文件', '办公']));
    fireEvent.click(groupBox('联网'));
    await vi.waitFor(() => expect(checkedGroups()).toEqual(['文件', '联网', '办公']));
    fireEvent.click(groupBox('全部分组'));
    await vi.waitFor(() => expect(checkedGroups()).toEqual(['全部分组', '文件', '联网', '办公']));
    fireEvent.click(groupBox('全部分组'));
    await vi.waitFor(() => expect(checkedGroups()).toEqual([]));
    expect(requests('session/config/update').map(params => (params as { value: unknown }).value)).toEqual([
      ['file', 'office'],
      ['file', 'office', 'web'],
      ['*'],
      [],
    ]);
  });

  it('存着代表其余全部的一项又列了别的名字（旧值）：行上只写那一项，编辑时各项显示勾上、不列那些名字也没有添加框，取消某项存的是其余各项', async () => {
    const rows = [groupsRow(['*', 'web', 'zz-gone'])];
    app = await renderApp(
      '/s/s1/settings',
      {
        ...subscribe(),
        'session/config/get': () => ({ items: rows }),
        'session/config/update': () => ({ items: rows }),
      },
      { '/api/models/toolGroups': ALL_GROUPS },
    );
    expect(await settingRow('工具分组').findByText('全部分组')).toBeTruthy();
    fireEvent.click(settingRow('工具分组').getByRole('button', { name: /工具分组/ }));
    await vi.waitFor(() => expect(checkedGroups()).toEqual(['全部分组', '文件', '联网', '办公']));
    expect(panel().queryByRole('checkbox', { name: 'zz-gone' })).toBeNull();
    expect(panel().queryByRole('textbox', { name: '添加工具分组' })).toBeNull();
    fireEvent.click(groupBox('文件'));
    await vi.waitFor(() =>
      expect(requests('session/config/update')).toEqual([
        { sessionId: 's1', plugin: '@aalis/demo', key: 'groups', value: ['web', 'office'] },
      ]),
    );
  });

  it('可选项带分组的多选：组名一格三态，点它把组里现有的各项全勾或全去掉（勾着全部时去掉存其余各项），组只是快捷、存的是各项；全去掉存空列表；行上写「组名（项名）」', async () => {
    const group = { id: 'onebot', label: 'OneBot' };
    const options = {
      details: [
        { value: '*', label: '全部', all: true },
        { value: 'onebot:group', label: '群', group },
        { value: 'onebot:private', label: '私聊', group },
        { value: 'onebot:channel', label: '频道', group },
        { value: 'webui:private', label: 'WebUI' },
      ],
    };
    const scopeRow = (value: string[]) =>
      row('readScope', {
        field: { type: 'multiselect', label: '能读到的会话', dynamicOptions: 'session-types' },
        value,
        effective: value,
        source: 'session',
      });
    let rows = [scopeRow(['onebot:group', 'webui:private'])];
    app = await renderApp(
      '/s/s1/settings',
      {
        ...subscribe(),
        'session/config/get': () => ({ items: rows }),
        'session/config/update': ({ value }) => {
          rows = [scopeRow(value as string[])];
          return { items: rows };
        },
      },
      { '/api/models/session-types': options },
    );
    expect(await settingRow('能读到的会话').findByText('OneBot（群）、WebUI')).toBeTruthy();
    fireEvent.click(settingRow('能读到的会话').getByRole('button', { name: /能读到的会话/ }));
    const box = (name: string) => panel().getByRole('checkbox', { name }) as HTMLInputElement;
    /** 各格的状态：半勾写 mixed */
    const states = () =>
      ['全部', 'OneBot', '群', '私聊', '频道', 'WebUI'].map(name =>
        box(name).indeterminate ? 'mixed' : box(name).checked,
      );
    await vi.waitFor(() => expect(states()).toEqual([false, 'mixed', true, false, false, true]));
    expect(
      within(panel().getByRole('group', { name: 'OneBot' }))
        .getAllByRole('checkbox')
        .map(checkbox => checkbox.closest('label')?.textContent),
      '组里的各项列在组名下',
    ).toEqual(['OneBot', '群', '私聊', '频道']);

    fireEvent.click(box('OneBot'));
    await vi.waitFor(() => expect(states()).toEqual([false, true, true, true, true, true]));
    fireEvent.click(box('OneBot'));
    await vi.waitFor(() => expect(states()).toEqual([false, false, false, false, false, true]));
    fireEvent.click(box('全部'));
    await vi.waitFor(() => expect(states()).toEqual([true, true, true, true, true, true]));
    fireEvent.click(box('OneBot'));
    await vi.waitFor(() => expect(states()).toEqual([false, false, false, false, false, true]));
    fireEvent.click(box('WebUI'));
    await vi.waitFor(() => expect(states()).toEqual([false, false, false, false, false, false]));
    expect(requests('session/config/update').map(params => (params as { value: unknown }).value)).toEqual([
      ['onebot:group', 'webui:private', 'onebot:private', 'onebot:channel'],
      ['webui:private'],
      ['*'],
      ['webui:private'],
      [],
    ]);
  });

  it('哪一层都没设时，勾选框从此刻实际在用的值开始；选择框（模型）仍停在「跟随默认」上', async () => {
    const rows = [
      row('groups', {
        field: {
          type: 'multiselect',
          label: '工具分组',
          dynamicOptions: 'toolGroups',
          session: { unset: '<本机建的全开>' },
        },
        actual: { value: ['*'], label: '全部分组' },
      }),
      row('llm', {
        field: { type: 'llm-ref', label: '模型', session: { unset: '跟随服务偏好' } },
        actual: { value: { provider: 'zz-llm', model: 'zz-chat' }, label: 'zz-chat' },
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      {
        ...subscribe(),
        'session/config/get': () => ({ items: rows }),
        'session/config/update': () => ({ items: rows }),
      },
      {
        '/api/models/toolGroups': ALL_GROUPS,
        '/api/models/llm': { providers: [{ contextId: 'zz-llm', model: 'zz-chat', provider: 'zz-llm' }] },
      },
    );
    expect(await settingRow('工具分组').findByText('<本机建的全开>（此刻：全部分组）')).toBeTruthy();
    fireEvent.click(settingRow('工具分组').getByRole('button', { name: /工具分组/ }));
    await vi.waitFor(() => expect(checkedGroups()).toEqual(['全部分组', '文件', '联网', '办公']));
    fireEvent.click(groupBox('办公'));
    await vi.waitFor(() =>
      expect(requests('session/config/update')).toEqual([
        { sessionId: 's1', plugin: '@aalis/demo', key: 'groups', value: ['file', 'web'] },
      ]),
    );
    fireEvent.click(panel().getByRole('button', { name: '完成' }));

    fireEvent.click(settingRow('模型').getByRole('button', { name: /模型/ }));
    expect(settingRow('模型').getByRole('combobox', { name: '模型' }).textContent).toBe('跟随服务偏好');
  });

  it('哪一层都没设、此刻实际在用的是不开时，勾选框一项不勾，勾一项存这一项', async () => {
    const rows = [
      row('groups', {
        field: {
          type: 'multiselect',
          label: '工具分组',
          dynamicOptions: 'toolGroups',
          session: { unset: '<别的会话不开>' },
        },
        actual: { value: [], label: '不开' },
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      {
        ...subscribe(),
        'session/config/get': () => ({ items: rows }),
        'session/config/update': () => ({ items: rows }),
      },
      { '/api/models/toolGroups': ALL_GROUPS },
    );
    expect(await settingRow('工具分组').findByText('<别的会话不开>（此刻：不开）')).toBeTruthy();
    fireEvent.click(settingRow('工具分组').getByRole('button', { name: /工具分组/ }));
    await panel().findByRole('checkbox', { name: '联网' });
    expect(checkedGroups()).toEqual([]);
    fireEvent.click(groupBox('联网'));
    await vi.waitFor(() =>
      expect(requests('session/config/update')).toEqual([
        { sessionId: 's1', plugin: '@aalis/demo', key: 'groups', value: ['web'] },
      ]),
    );
  });

  it('多选的可选项带成员时，下面有「包含 N 项」的展开（读屏名带这一项的名字），默认收起，点开列出成员、不改勾选', async () => {
    const rows = [
      row('groups', {
        field: { type: 'multiselect', label: '工具分组', dynamicOptions: 'toolGroups', allowCustom: true },
        value: ['*'],
        effective: ['*'],
        source: 'session',
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: rows }) },
      {
        '/api/models/toolGroups': {
          details: [
            { value: '*', label: '全部分组' },
            { value: 'web', label: '网页', members: ['web_fetch', 'web_search'] },
          ],
        },
      },
    );
    fireEvent.click(await settingRow('工具分组').findByRole('button', { name: /工具分组/ }));
    const members = panel().getByRole('button', { name: '网页：包含 2 项' });
    expect(members.textContent).toBe('包含 2 项');
    expect(members.getAttribute('aria-expanded')).toBe('false');
    expect(panel().queryByText('web_fetch')).toBeNull();
    fireEvent.click(members);
    expect(members.getAttribute('aria-expanded')).toBe('true');
    expect(panel().getByText('web_fetch')).toBeTruthy();
    expect(panel().getByText('web_search')).toBeTruthy();
    expect((panel().getByRole('checkbox', { name: '网页' }) as HTMLInputElement).checked, '点开成员不勾选').toBe(false);
    expect(requests('session/config/update')).toEqual([]);

    const all = panel().getByRole('checkbox', { name: '全部分组' }).closest('.field-option') as HTMLElement;
    expect(within(all).queryByRole('button'), '没有成员的一项没有展开').toBeNull();
  });

  it('可选项接口给的成员不合形状：不是字符串的不画、重名的只画一次，没有成员的没有展开', async () => {
    const rows = [
      row('first', {
        field: { type: 'multiselect', label: '甲组', dynamicOptions: 'zz-first' },
        value: [],
        effective: [],
        source: 'session',
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: rows }) },
      {
        '/api/models/zz-first': {
          details: [
            { value: 'a', label: '甲', members: [1, 'a1', 'a1'] },
            { value: 'b', label: '乙', members: [] },
          ],
        },
      },
    );
    fireEvent.click(await settingRow('甲组').findByRole('button', { name: /甲组/ }));
    const members = panel().getByRole('button', { name: '甲：包含 1 项' });
    fireEvent.click(members);
    expect(
      [...(members.nextElementSibling?.querySelectorAll('li') ?? [])].map(item => item.textContent),
      '只画字符串的成员，重名的一次',
    ).toEqual(['a1']);
    const empty = panel().getByRole('checkbox', { name: '乙' }).closest('.field-option') as HTMLElement;
    expect(within(empty).queryByRole('button'), '成员为空的没有展开').toBeNull();
  });

  it('有序的多选：成员的展开在上下移那一行的下面', async () => {
    const rows = [
      row('language', {
        field: { type: 'multiselect', label: '语言', ordered: true, dynamicOptions: 'zz-languages' },
        value: ['en'],
        effective: ['en'],
        source: 'session',
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: rows }) },
      {
        '/api/models/zz-languages': {
          details: [
            { value: 'en', label: 'English', members: ['en-GB', 'en-US'] },
            { value: 'ja', label: '日本語' },
          ],
        },
      },
    );
    fireEvent.click(await settingRow('语言').findByRole('button', { name: /语言/ }));
    const members = panel().getByRole('button', { name: 'English：包含 2 项' });
    const line = panel().getByRole('checkbox', { name: 'English' }).closest('.field-ordered') as HTMLElement;
    expect(within(line).getByRole('button', { name: '下移 English' })).toBeTruthy();
    expect(line.contains(members)).toBe(false);
    expect(line.parentElement?.contains(members)).toBe(true);
    expect(line.compareDocumentPosition(members) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it('有序的多选：选中的按取值的先后排在前面，各带上移、下移（读屏名是整句）；移动后写回新的顺序，焦点留在被移动的项上', async () => {
    let value = ['zh-CN', 'en'];
    const rows = () => [
      row('language', {
        field: {
          type: 'multiselect',
          label: '语言',
          ordered: true,
          options: [
            { label: 'English', value: 'en' },
            { label: '日本語', value: 'ja' },
            { label: '中文', value: 'zh-CN' },
          ],
        },
        value,
        effective: value,
        source: 'session',
      }),
    ];
    app = await renderApp('/s/s1/settings', {
      ...subscribe(),
      'session/config/get': () => ({ items: rows() }),
      'session/config/update': params => {
        value = params.value as string[];
        return { items: rows() };
      },
    });
    await panel().findByRole('group', { name: '语言' });
    fireEvent.click(settingRow('语言').getByRole('button', { name: /语言/ }));
    const listed = () =>
      panel()
        .getAllByRole('checkbox')
        .map(box => (box.closest('label') as HTMLElement).textContent);
    expect(listed()).toEqual(['中文', 'English', '日本語']);
    expect([button('上移 中文').disabled, button('下移 中文').disabled]).toEqual([true, false]);
    expect([button('上移 English').disabled, button('下移 English').disabled]).toEqual([false, true]);
    expect(panel().queryByRole('button', { name: '下移 日本語' })).toBeNull();

    button('下移 中文').focus();
    fireEvent.click(button('下移 中文'));
    await vi.waitFor(() =>
      expect(requests('session/config/update')).toEqual([
        { sessionId: 's1', plugin: '@aalis/demo', key: 'language', value: ['en', 'zh-CN'] },
      ]),
    );
    await vi.waitFor(() => expect(listed()).toEqual(['English', '中文', '日本語']));
    await vi.waitFor(() => expect(document.activeElement).toBe(button('上移 中文')));

    const japanese = panel().getByRole('checkbox', { name: '日本語' });
    japanese.focus();
    fireEvent.click(japanese);
    await vi.waitFor(() => expect(value).toEqual(['en', 'zh-CN', 'ja']));
    await vi.waitFor(() => expect(listed()).toEqual(['English', '中文', '日本語']));
    expect(button('下移 中文').disabled).toBe(false);
    await vi.waitFor(() => expect(document.activeElement, '勾选时复选框不重挂，焦点留在它上面').toBe(japanese));

    const chinese = panel().getByRole('checkbox', { name: '中文' });
    chinese.focus();
    fireEvent.click(chinese);
    await vi.waitFor(() => expect(listed()).toEqual(['English', '日本語', '中文']));
    await vi.waitFor(() => expect(document.activeElement, '取消后这一项挪到后面，焦点跟着它').toBe(chinese));
  });

  it('有序的多选：勾选或取消后存的时候焦点落到 body（浏览器里整组不可用时会这样），存完放回这一项的复选框', async () => {
    const value = { current: ['zh-CN', 'en'] };
    const rows = await orderedLanguages(value);
    const chinese = panel().getByRole('checkbox', { name: '中文' });
    chinese.focus();
    fireEvent.click(chinese);
    await vi.waitFor(() => expect(requests('session/config/update')).toHaveLength(1));
    // jsdom 不让不可用的控件失焦，借输入框转一下，焦点落到 body
    const composer = main().getByRole('textbox', { name: '消息' });
    composer.focus();
    composer.blur();
    value.current = ['en'];
    act(() => server().reply('session/config/update', { items: rows() }));
    await vi.waitFor(() => expect(chinese.matches(':disabled')).toBe(false));
    expect(document.activeElement).toBe(chinese);
  });

  it('无序的多选同样：勾选后存的时候焦点落到 body，存完放回这一项的复选框', async () => {
    const value = { current: ['en'] };
    const rows = await orderedLanguages(value, false);
    const japanese = panel().getByRole('checkbox', { name: '日本語' });
    japanese.focus();
    fireEvent.click(japanese);
    await vi.waitFor(() => expect(requests('session/config/update')).toHaveLength(1));
    const composer = main().getByRole('textbox', { name: '消息' });
    composer.focus();
    composer.blur();
    value.current = ['en', 'ja'];
    act(() => server().reply('session/config/update', { items: rows() }));
    await vi.waitFor(() => expect(japanese.matches(':disabled')).toBe(false));
    expect(document.activeElement).toBe(japanese);
  });

  it('有序的多选：存的时候焦点去了组外，存完不拉回来', async () => {
    const value = { current: ['zh-CN', 'en'] };
    const rows = await orderedLanguages(value);
    const composer = main().getByRole('textbox', { name: '消息' });
    button('下移 中文').focus();
    fireEvent.click(button('下移 中文'));
    await vi.waitFor(() => expect(requests('session/config/update')).toHaveLength(1));
    composer.focus();
    value.current = ['en', 'zh-CN'];
    act(() => server().reply('session/config/update', { items: rows() }));
    await vi.waitFor(() => expect(button('上移 中文').matches(':disabled')).toBe(false));
    expect(document.activeElement).toBe(composer);
  });

  it('有序的多选：移动后只剩这一项（按钮自己不可用）时不再等着放回焦点，之后别处改回两项也不抢焦点', async () => {
    const value = { current: ['zh-CN', 'en'] };
    const rows = await orderedLanguages(value);
    button('下移 中文').focus();
    fireEvent.click(button('下移 中文'));
    await vi.waitFor(() => expect(requests('session/config/update')).toHaveLength(1));
    value.current = ['zh-CN'];
    act(() => server().reply('session/config/update', { items: rows() }));
    const japanese = panel().getByRole('checkbox', { name: '日本語' });
    await vi.waitFor(() => expect(japanese.matches(':disabled')).toBe(false));
    expect(button('下移 中文').disabled).toBe(true);
    japanese.focus();
    value.current = ['zh-CN', 'en'];
    act(() => server().notify('session/config/changed', {}));
    await vi.waitFor(() => expect(button('下移 中文').disabled).toBe(false));
    expect(document.activeElement).toBe(japanese);
  });

  it('无序的多选：按可选项的先后排，勾选不挪位，没有上移、下移', async () => {
    let value = ['c'];
    const rows = () => [
      row('tags', {
        field: {
          type: 'multiselect',
          label: '标签',
          options: [
            { label: '甲', value: 'a' },
            { label: '乙', value: 'b' },
            { label: '丙', value: 'c' },
          ],
        },
        value,
        effective: value,
        source: 'session',
      }),
    ];
    app = await renderApp('/s/s1/settings', {
      ...subscribe(),
      'session/config/get': () => ({ items: rows() }),
      'session/config/update': params => {
        value = params.value as string[];
        return { items: rows() };
      },
    });
    await panel().findByRole('group', { name: '标签' });
    fireEvent.click(settingRow('标签').getByRole('button', { name: /标签/ }));
    const listed = () =>
      panel()
        .getAllByRole('checkbox')
        .map(box => (box.closest('label') as HTMLElement).textContent);
    expect(listed()).toEqual(['甲', '乙', '丙']);
    fireEvent.click(panel().getByRole('checkbox', { name: '甲' }));
    await vi.waitFor(() => expect(value).toEqual(['c', 'a']));
    expect(listed()).toEqual(['甲', '乙', '丙']);
    expect(panel().queryByRole('button', { name: /^(?:上移|下移) / })).toBeNull();
  });

  it('可选项依赖另一项（dependsOn）：带上那一项的生效值去取，它变了就重取；当前值不在可选项里写它的名字（取不到名字写原样）并写明按默认的哪一档，没有可选项写明不能调', async () => {
    const model = (name: string) => ({ provider: '@aalis/llm-a', model: name });
    const levels = (name: string) =>
      `/api/models/llm-thinking?dependency=${encodeURIComponent(`@aalis/llm-a/${name}`)}`;
    const rowsFor = (name: string) => [
      // 别的实例里同名的「模型」不算：依赖只在同一实例里找
      row('llm', {
        field: { type: 'llm-ref', label: '别的模型' },
        plugin: '@aalis/plugin-b',
        effective: model('other'),
        source: 'session',
      }),
      row('llm', {
        field: { type: 'llm-ref', label: '模型' },
        plugin: '@aalis/plugin-a',
        effective: model(name),
        source: 'session',
      }),
      row('think', {
        field: {
          type: 'select',
          label: '深度思考',
          dynamicOptions: 'llm-thinking',
          session: { dependsOn: 'llm', unset: '按模型的默认档' },
        },
        plugin: '@aalis/plugin-a',
        value: 'max',
        effective: 'max',
        source: 'session',
      }),
    ];
    let rows = rowsFor('deep');
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: rows }) },
      {
        ...PLUGINS,
        '/api/models/llm': { providers: [] },
        [levels('deep')]: {
          details: [
            { value: 'off', label: '关' },
            { value: 'high', label: '高', default: true },
            { value: 'max', label: '最高' },
          ],
          labels: LEVEL_NAMES,
        },
        [levels('switch')]: {
          details: [
            { value: 'off', label: '关' },
            { value: 'on', label: '开', default: true },
          ],
          labels: LEVEL_NAMES,
        },
        [levels('bare')]: { details: [{ value: 'on', label: '开', default: true }] },
        [levels('plain')]: { details: [] },
      },
    );
    expect(await settingRow('深度思考').findByText('最高')).toBeTruthy();
    expect(settingRow('深度思考').queryByText(/当前模型/)).toBeNull();

    rows = rowsFor('switch');
    act(() => server().notify('session/config/changed', {}));
    expect(await settingRow('深度思考').findByText('当前模型没有这一档，按默认（开）')).toBeTruthy();
    expect(settingRow('深度思考').getByText('最高')).toBeTruthy();
    fireEvent.click(settingRow('深度思考').getByRole('button', { name: /深度思考/ }));
    const select = settingRow('深度思考').getByRole('combobox', { name: '深度思考' });
    expect(select.textContent).toBe('最高');
    expect(optionsOf(select)).toEqual(['按模型的默认档', '最高', '关', '开（默认）']);
    expect(document.activeElement, '弹层里的 Esc 只关弹层，编辑还开着').toBe(select);
    fireEvent.keyDown(select, { key: 'Escape' });

    rows = rowsFor('bare');
    act(() => server().notify('session/config/changed', {}));
    expect(await settingRow('深度思考').findByText('当前模型没有这一档，按默认（开）')).toBeTruthy();
    expect(settingRow('深度思考').getByText('max')).toBeTruthy();

    rows = rowsFor('plain');
    act(() => server().notify('session/config/changed', {}));
    expect(await settingRow('深度思考').findByText('当前模型不能调')).toBeTruthy();
    expect(
      (settingRow('深度思考').getByRole('button', { name: /深度思考/ }) as HTMLButtonElement).disabled,
      '没有可选项时不能改，只能恢复继承',
    ).toBe(true);
    expect(settingRow('深度思考').getByRole('button', { name: '恢复继承' })).toBeTruthy();
    expect(restCalls().map(call => call.path)).not.toContain('/api/models/llm-thinking');
  });

  it('依赖型可选项没设时写生效的那一档：可选项接口标了默认的那一项；依赖的模型没设时带它此刻实际在用的模型', async () => {
    const levels = `/api/models/llm-thinking?dependency=${encodeURIComponent('@aalis/llm-a/deep')}`;
    const rows = [
      row('llm', {
        field: { type: 'llm-ref', label: '模型', session: { unset: '跟随服务偏好' } },
        actual: { value: { provider: '@aalis/llm-a', model: 'deep' } },
      }),
      row('think', {
        field: {
          type: 'select',
          label: '深度思考',
          dynamicOptions: 'llm-thinking',
          session: { dependsOn: 'llm', unset: '按模型的默认档' },
        },
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: rows }) },
      {
        ...PLUGINS,
        '/api/models/llm': { providers: [] },
        [levels]: {
          details: [
            { value: 'off', label: '关' },
            { value: 'high', label: '高', default: true },
          ],
        },
      },
    );
    expect(await settingRow('深度思考').findByText('高（默认）')).toBeTruthy();
  });

  it('数字清空写 null，与恢复继承一样回到下一层；文字清空写空值，在这一层覆盖成空', async () => {
    const rows = [
      row('extra', {
        field: { type: 'string', label: '额外提示' },
        value: '说话简短些',
        effective: '说话简短些',
        source: 'session',
      }),
      row('iterations', {
        field: { type: 'number', label: '最大工具迭代' },
        value: 30,
        effective: 30,
        source: 'session',
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      {
        ...subscribe(),
        'session/config/get': () => ({ items: rows }),
        'session/config/update': () => ({ items: rows }),
      },
      PLUGINS,
    );
    fireEvent.click(await settingRow('额外提示').findByRole('button', { name: /额外提示/ }));
    const text = settingRow('额外提示').getByRole('textbox', { name: '额外提示' });
    fireEvent.change(text, { target: { value: '' } });
    fireEvent.keyDown(text, { key: 'Enter' });
    await vi.waitFor(() => expect(requests('session/config/update')).toHaveLength(1));
    fireEvent.click(await settingRow('最大工具迭代').findByRole('button', { name: /最大工具迭代/ }));
    const number = settingRow('最大工具迭代').getByRole('textbox', { name: '最大工具迭代' });
    fireEvent.change(number, { target: { value: '' } });
    fireEvent.keyDown(number, { key: 'Enter' });
    await vi.waitFor(() =>
      expect(requests('session/config/update').map(params => (params as { value: unknown }).value)).toEqual(['', null]),
    );
  });

  it('保存在途时编辑控件不可用：多选勾了一项还没存完，另一项勾不了；存完恢复', async () => {
    const rows = [
      row('tags', {
        field: {
          type: 'multiselect',
          label: '标签',
          options: [
            { label: '甲', value: 'a' },
            { label: '乙', value: 'b' },
            { label: '丙', value: 'c' },
          ],
        },
        value: ['a'],
        effective: ['a'],
        source: 'session',
      }),
    ];
    app = await renderApp('/s/s1/settings', { ...subscribe(), 'session/config/get': () => ({ items: rows }) }, PLUGINS);
    fireEvent.click(await settingRow('标签').findByRole('button', { name: /标签/ }));
    fireEvent.click(panel().getByRole('checkbox', { name: '乙' }));
    await vi.waitFor(() => expect(requests('session/config/update')).toHaveLength(1));
    const third = panel().getByRole('checkbox', { name: '丙' });
    expect(third.matches(':disabled')).toBe(true);
    act(() => server().reply('session/config/update', { items: rows }));
    await vi.waitFor(() => expect(third.matches(':disabled')).toBe(false));
    expect(requests('session/config/update')).toEqual([
      { sessionId: 's1', plugin: '@aalis/demo', key: 'tags', value: ['a', 'b'] },
    ]);
  });

  it('模型行的可选项只取一次，编辑控件用这一份；旁边的刷新按下时不抢走焦点（有的浏览器点按钮不把焦点给它，先失焦会把编辑控件收起、点按落空），刷新后重取', async () => {
    const rows = [
      row('llm', {
        field: { type: 'llm-ref', label: '模型' },
        value: { provider: '@aalis/llm-a', model: 'alpha' },
        effective: { provider: '@aalis/llm-a', model: 'alpha' },
        source: 'session',
      }),
    ];
    app = await renderApp(
      '/s/s1/settings',
      { ...subscribe(), 'session/config/get': () => ({ items: rows }) },
      {
        ...PLUGINS,
        '/api/models/llm': { providers: [{ model: 'alpha', provider: '服务甲', contextId: '@aalis/llm-a' }] },
        '/api/llm-providers/%40aalis%2Fllm-a/refresh': { ok: true, added: [], removed: [], total: 1 },
      },
    );
    const optionCalls = () => restCalls().filter(call => call.path === '/api/models/llm');
    fireEvent.click(await settingRow('模型').findByRole('button', { name: /模型/ }));
    const refresh = settingRow('模型').getByRole('button', { name: '刷新模型列表' });
    expect(optionCalls()).toHaveLength(1);
    expect(fireEvent.mouseDown(refresh), '按下时不把焦点交给按钮').toBe(false);
    fireEvent.click(refresh);
    await vi.waitFor(() => expect(optionCalls()).toHaveLength(2));
  });

  it('多选的编辑：已选的值不在可选项里时也列出来，标签与显示的写法一样', async () => {
    const rows = [
      row('targets', {
        field: {
          type: 'multiselect',
          label: '目标',
          options: [{ label: '甲', value: 'a' }],
        },
        effective: ['a', { room: 7 }],
        source: 'session',
      }),
    ];
    app = await renderApp('/s/s1/settings', { ...subscribe(), 'session/config/get': () => ({ items: rows }) });
    fireEvent.click((await panel().findByRole('group', { name: '目标' })).querySelector('button') as HTMLElement);
    expect(panel().getByRole('checkbox', { name: '{"room":7}' })).toBeTruthy();
  });

  it('计划：有条目才有这个标签；可以清空', async () => {
    app = await renderApp('/s/s1/plan', {
      'session/subscribe': () =>
        snapshot([
          userMessage('u1', '在吗'),
          plan([
            { id: 1, title: '读三份草稿', status: 'completed' },
            { id: 2, title: '写模板', status: 'in-progress' },
          ]),
        ]),
      'plan/clear': () => ({}),
    });
    const list = within(await panel().findByRole('list', { name: '计划' }));
    expect(list.getAllByRole('listitem').map(item => item.textContent)).toEqual(['读三份草稿已完成', '写模板进行中']);
    fireEvent.click(panel().getByRole('button', { name: '清空' }));
    await vi.waitFor(() => expect(requests('plan/clear')).toEqual([{ sessionId: 's1' }]));
    act(() => server().notify('item/completed', { sessionId: 's1', epoch: 'epoch-1', seq: 60, item: plan([]) }));
    expect(
      panel()
        .getAllByRole('tab')
        .map(tab => tab.textContent),
    ).toEqual(['设置']);
  });

  it('功能位：压缩入口跟着压缩服务出现或消失，压缩发 session/compress', async () => {
    app = await renderApp('/s/s1', { ...subscribe(), 'session/compress': () => ({}) });
    await main().findByRole('region', { name: '对话' });
    fireEvent.click(main().getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '压缩对话' }));
    await vi.waitFor(() => expect(requests('session/compress')).toEqual([{ sessionId: 's1' }]));
    act(() => server().notify('features/changed', { features: { ...INIT.features, compress: false } }));
    fireEvent.click(main().getByRole('button', { name: '更多' }));
    expect(screen.queryByRole('menuitem', { name: '压缩对话' })).toBeNull();
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['改名', '归档', '删除']);
  });

  it('最少插件组合：没有计划、用量、回滚与压缩时，这些标签与入口都不出现', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([userMessage('u1', '在吗'), turn('t1', { outcome: 'replied' }), toolCall('c1', 'exec')]),
      initialize: () => ({
        ...INIT,
        features: { send: true, rewind: false, compress: false, settings: true, workspaces: false, changes: false },
      }),
      'session/config/get': () => ({ items: [] }),
    });
    await main().findByRole('region', { name: '对话' });
    expect(
      panel()
        .getAllByRole('tab')
        .map(tab => tab.textContent),
    ).toEqual(['设置']);
    expect(main().queryByRole('button', { name: /上下文已用/ })).toBeNull();
    expect(main().queryByRole('button', { name: '回到这一轮之前' })).toBeNull();
    fireEvent.click(main().getByRole('button', { name: '更多' }));
    expect(screen.queryByRole('menuitem', { name: '压缩对话' })).toBeNull();
    expect(await panel().findByText('这个会话没有可以设置的项')).toBeTruthy();
  });
});

describe('用量打开右侧面板', () => {
  const handlers = {
    'session/subscribe': () =>
      snapshot([userMessage('u1', '在吗'), usage({ parts: [{ label: '历史消息', tokens: 10 }] })]),
    'session/config/get': () => ({ items: [] }),
  };
  const shell = () => document.querySelector('[data-phone]') as HTMLElement;

  it('宽屏上右侧面板收起时，点用量会展开它', async () => {
    stubViewport(1440);
    localStorage.setItem('aalis.panels', JSON.stringify({ left: { open: true }, right: { open: false } }));
    app = await renderApp('/s/s1', handlers);
    expect(shell().dataset.right).toBe('collapsed');
    fireEvent.click(await main().findByRole('button', { name: '上下文已用 42%' }));
    expect(app.where()).toBe('/s/s1/usage');
    expect(shell().dataset.right).toBeUndefined();
  });

  it('右侧面板是抽屉的宽度上，点用量会打开抽屉', async () => {
    stubViewport(1100);
    app = await renderApp('/s/s1', handlers);
    fireEvent.click(await main().findByRole('button', { name: '上下文已用 42%' }));
    expect(shell().dataset.drawer).toBe('right');
  });
});

describe('面板标签', () => {
  const tabs = () =>
    panel()
      .queryAllByRole('tab')
      .map(tab => tab.textContent);
  const closeButtons = () => panelClosers().map(button => button.getAttribute('aria-label'));
  const layoutPosts = () =>
    restCalls()
      .filter(call => call.method === 'POST' && call.path === '/api/layout')
      .map(call => call.body);
  const PLAN = plan([{ id: 1, title: '读三份草稿', status: 'in-progress' }]);
  /** 布局记录与这个会话适用的插件页面（没有） */
  const rest = (layout: ReturnType<typeof layoutStore>): FakeRest => ({
    '/api/layout': layout.route,
    '/api/session-pages?sessionId=s1': { pages: [] },
  });
  const config = { 'session/config/get': () => ({ items: [] }) };

  it('新记录：计划、设置、用量三个宿主标签都开着，有数据才出现；关闭按钮只关当前标签', async () => {
    app = await renderApp('/s/s1/usage', {
      'session/subscribe': () =>
        snapshot([userMessage('u1', '在吗'), PLAN, usage({ parts: [{ label: '历史消息', tokens: 10 }] })]),
      ...config,
    });
    await panel().findByRole('table', { name: '上下文用量' });
    expect(tabs()).toEqual(['计划', '设置', '用量']);
    expect(closeButtons()).toEqual(['关闭「用量」']);
    fireEvent.click(panel().getByRole('tab', { name: '计划' }));
    expect(closeButtons()).toEqual(['关闭「计划」']);
  });

  it('按住删除键只关「计划」标签，焦点移到「设置」后自动重复不再关标签', async () => {
    app = await renderApp(
      '/s/s1/plan',
      { 'session/subscribe': () => snapshot([PLAN]), ...config },
      rest(layoutStore()),
    );
    const planTab = panel().getByRole('tab', { name: '计划' });
    planTab.focus();
    await act(async () => {
      fireEvent.keyDown(planTab, { key: 'Backspace' });
    });
    const settingsTab = panel().getByRole('tab', { name: '设置' });
    expect(document.activeElement).toBe(settingsTab);
    await act(async () => {
      fireEvent.keyDown(settingsTab, { key: 'Backspace', repeat: true });
    });
    expect(layoutPosts()).toEqual([{ op: 'close-tab', tab: { host: 'plan' } }]);
  });

  it('关掉计划后它进「+」，没有计划条目时「+」里也没有它；条目回来后从「+」打开，回到原位', async () => {
    const layout = layoutStore();
    app = await renderApp(
      '/s/s1/plan',
      { 'session/subscribe': () => snapshot([userMessage('u1', '在吗'), PLAN]), ...config },
      rest(layout),
    );
    await panel().findByRole('list', { name: '计划' });
    fireEvent.keyDown(panel().getByRole('tab', { name: '计划' }), { key: 'Delete' });
    await vi.waitFor(() => expect(tabs()).toEqual(['设置']));
    expect(layoutPosts()).toEqual([{ op: 'close-tab', tab: { host: 'plan' } }]);
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s1'));
    fireEvent.click(panel().getByRole('button', { name: '打开标签' }));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['计划']);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    act(() => push('completed', plan([])));
    expect(panel().queryByRole('button', { name: '打开标签' })).toBeNull();
    act(() => push('completed', PLAN));
    fireEvent.click(panel().getByRole('button', { name: '打开标签' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '计划' }));
    await vi.waitFor(() => expect(tabs()).toEqual(['计划', '设置']));
    expect(layoutPosts().at(-1)).toEqual({ op: 'open-tab', tab: { host: 'plan' } });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s1/plan'));
  });

  it('「用量」标签关着时点按头部的用量百分比：先打开标签再跳过去；开着时直接跳', async () => {
    const layout = layoutStore({ panelTabs: [hostTab('plan'), hostTab('settings'), hostTab('usage', false)] });
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([userMessage('u1', '在吗'), usage({ parts: [{ label: '历史消息', tokens: 10 }] })]),
        ...config,
      },
      rest(layout),
    );
    const meter = await main().findByRole('button', { name: '上下文已用 42%' });
    await vi.waitFor(() => expect(tabs()).toEqual(['设置']));
    fireEvent.click(meter);
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s1/usage'));
    expect(layoutPosts()).toEqual([{ op: 'open-tab', tab: { host: 'usage' } }]);
    expect(tabs()).toEqual(['设置', '用量']);
    expect(panel().getByRole('tab', { name: '用量' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(panel().getByRole('tab', { name: '设置' }));
    fireEvent.click(meter);
    expect(app.where()).toBe('/s/s1/usage');
    expect(layoutPosts()).toHaveLength(1);
  });

  it('输入框旁不能就地选的设置项：「设置」标签关着时先打开再跳过去', async () => {
    const layout = layoutStore({ panelTabs: [hostTab('plan'), hostTab('settings', false), hostTab('usage')] });
    const rows = [row('extra', { field: { type: 'string', label: '额外提示' }, prominence: 'composer' })];
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () => snapshot([userMessage('u1', '在吗')]),
        'session/config/get': () => ({ items: rows }),
      },
      rest(layout),
    );
    await vi.waitFor(() => expect(tabs()).toEqual([]));
    fireEvent.click(await main().findByRole('link', { name: '额外提示' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s1/settings'));
    expect(layoutPosts()).toEqual([{ op: 'open-tab', tab: { host: 'settings' } }]);
    expect(tabs()).toEqual(['设置']);
    expect(await panel().findByRole('group', { name: '额外提示' })).toBeTruthy();
  });

  it('输入框旁的设置项在右侧面板是抽屉的宽度上打开抽屉；不是左键、按着修饰键的点按交给浏览器（新标签页打开），这里不跳', async () => {
    stubViewport(1100);
    const rows = [row('extra', { field: { type: 'string', label: '额外提示' }, prominence: 'composer' })];
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () => snapshot([userMessage('u1', '在吗')]),
        'session/config/get': () => ({ items: rows }),
      },
      rest(layoutStore()),
    );
    const link = await main().findByRole('link', { name: '额外提示' });
    const shell = document.querySelector('[data-phone]') as HTMLElement;
    // 冒泡到 window 时页面有没有拦下点按；之后拦下，jsdom 不做真的跳转
    const leftToBrowser: boolean[] = [];
    const record = (event: MouseEvent) => {
      leftToBrowser.push(!event.defaultPrevented);
      event.preventDefault();
    };
    window.addEventListener('click', record);
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      fireEvent.click(link, init);
    }
    window.removeEventListener('click', record);
    expect(leftToBrowser).toEqual([true, true, true, true, true]);
    expect(app.where()).toBe('/s/s1');
    expect(shell.dataset.drawer).toBeUndefined();
    fireEvent.click(link);
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s1/settings'));
    expect(shell.dataset.drawer).toBe('right');
  });

  it('布局记录里有前端不认识的宿主标签（服务端比前端新）：按不可用跳过，面板照常', async () => {
    const layout = layoutStore({
      panelTabs: [
        hostTab('plan'),
        { tab: { host: 'later' } as never, open: true },
        hostTab('settings', false),
        { tab: { host: 'later-closed' } as never, open: false },
        hostTab('usage'),
      ],
    });
    app = await renderApp(
      '/s/s1',
      { 'session/subscribe': () => snapshot([userMessage('u1', '在吗'), PLAN]), ...config },
      rest(layout),
    );
    await vi.waitFor(() => expect(tabs()).toEqual(['计划']));
    fireEvent.click(panel().getByRole('button', { name: '打开标签' }));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['设置']);
  });
});

describe('手机', () => {
  it('会话头左边是返回，右侧只有用量与「更多」，全部展开与会话面板收进「更多」，标题不被挤掉', async () => {
    stubViewport(390);
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([userMessage('u1', '在吗'), usage({ parts: [{ label: '历史消息', tokens: 10 }] })]),
      'session/config/get': () => ({ items: [] }),
    });
    await main().findByRole('button', { name: '上下文已用 42%' });
    const header = within(document.querySelector('main .panel-header') as HTMLElement);
    expect(header.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual([
      '返回',
      '上下文已用 42%',
      '更多',
    ]);
    fireEvent.click(header.getByRole('button', { name: '更多' }));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      '全部展开',
      '会话面板',
      '改名',
      '归档',
      '压缩对话',
      '删除',
    ]);
    fireEvent.click(screen.getByRole('menuitem', { name: '全部展开' }));
    fireEvent.click(header.getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '全部折叠' })).toBeTruthy();
  });

  it('用量从底部弹出（/s/:id/usage），关上退回会话、不多留一条历史；会话面板是第三层，「返回」退回会话', async () => {
    stubViewport(390);
    app = await renderApp('/', {
      'sessions/list': lists(params => (params.section === 'owner' ? [summary('s1', { title: '整理周报' })] : [])),
      'session/subscribe': () =>
        snapshot([userMessage('u1', '在吗'), usage({ parts: [{ label: '历史消息', tokens: 10 }] })]),
      'session/config/get': () => ({ items: [] }),
    });
    fireEvent.click(await screen.findByRole('link', { name: /整理周报/ }));
    fireEvent.click(await main().findByRole('button', { name: '上下文已用 42%' }));
    expect(app.where()).toBe('/s/s1/usage');
    expect((document.querySelector('[data-phone]') as HTMLElement).dataset.phone).toBe('main');
    const sheet = within(screen.getByRole('dialog', { name: '上下文用量' }));
    expect(sheet.getByRole('table', { name: '上下文用量' })).toBeTruthy();
    fireEvent.click(sheet.getByRole('button', { name: '关闭' }));
    expect(app.where()).toBe('/s/s1');
    app.back();
    expect(app.where()).toBe('/');
    fireEvent.click(await screen.findByRole('link', { name: /整理周报/ }));

    fireEvent.click(await main().findByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '会话面板' }));
    expect(app.where()).toBe('/s/s1/settings');
    expect((document.querySelector('[data-phone]') as HTMLElement).dataset.phone).toBe('right');
    expect(panel().queryByRole('tab', { name: '用量' })).toBeNull();
    fireEvent.click(panel().getByRole('button', { name: '返回' }));
    expect(app.where()).toBe('/s/s1');
    app.back();
    expect(app.where()).toBe('/');
  });

  it('从「更多 → 会话面板」进的第三层关掉标签：退回会话，系统返回不停在原地', async () => {
    stubViewport(390);
    const layout = layoutStore();
    app = await renderApp(
      '/',
      {
        'sessions/list': lists(params => (params.section === 'owner' ? [summary('s1', { title: '整理周报' })] : [])),
        'session/subscribe': () => snapshot([userMessage('u1', '在吗')]),
        'session/config/get': () => ({ items: [] }),
      },
      { '/api/layout': layout.route, '/api/session-pages?sessionId=s1': { pages: [] } },
    );
    fireEvent.click(await screen.findByRole('link', { name: /整理周报/ }));
    fireEvent.click(await main().findByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '会话面板' }));
    expect(app.where()).toBe('/s/s1/settings');
    fireEvent.click(panel().getByRole('button', { name: '关闭「设置」' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s1'));
    app.back();
    expect(app.where()).toBe('/');
  });

  it('手机上没有用量标签，用量关着也不进「+」；标签都关了时「会话面板」仍进第三层，从「+」打开', async () => {
    stubViewport(390);
    const layout = layoutStore({ panelTabs: [hostTab('plan'), hostTab('settings', false), hostTab('usage', false)] });
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([userMessage('u1', '在吗'), usage({ parts: [{ label: '历史消息', tokens: 10 }] })]),
        'session/config/get': () => ({ items: [] }),
      },
      { '/api/layout': layout.route, '/api/session-pages?sessionId=s1': { pages: [] } },
    );
    fireEvent.click(await main().findByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '会话面板' }));
    expect((document.querySelector('[data-phone]') as HTMLElement).dataset.phone).toBe('right');
    await vi.waitFor(() => expect(panel().queryAllByRole('tab')).toEqual([]));
    fireEvent.click(await panel().findByRole('button', { name: '打开标签' }));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['设置']);
    fireEvent.click(screen.getByRole('menuitem', { name: '设置' }));
    await vi.waitFor(() =>
      expect(
        panel()
          .getAllByRole('tab')
          .map(tab => tab.textContent),
      ).toEqual(['设置']),
    );
    expect(panel().queryByRole('button', { name: '打开标签' })).toBeNull();
  });
});

it('看着会话时已读请求断线丢失，重连快照仍未读就重新标记', async () => {
  app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([], { session: { unread: true } }) });
  expect(requests('session/markSeen')).toHaveLength(1);
  act(() => app?.session.reconnect());
  await app.reconnect();
  expect(requests('session/subscribe')).toHaveLength(1);
  expect(screen.queryByText(/标为已读失败/)).toBeNull();
  expect(requests('session/markSeen')).toEqual([{ sessionId: 's1' }]);
});

it('手机没有任何适用标签时不提供无法打开的会话面板操作', async () => {
  stubViewport(390, { coarse: true });
  app = await renderApp(
    '/s/s1',
    {
      'session/subscribe': () => snapshot([]),
      initialize: () => ({ ...INIT, features: { ...INIT.features, settings: false, changes: false } }),
      'background/list': () => ({ tasks: [] }),
    },
    { '/api/session-pages?sessionId=s1': { pages: [] } },
  );
  fireEvent.click(main().getByRole('button', { name: '更多' }));
  expect(screen.queryByRole('menuitem', { name: '会话面板' })).toBeNull();
});

it.each(['成功', '失败'])('上次改名%s时不关闭后来重新打开的对话框，也不把错误写进去', async outcome => {
  app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
  const rename = () => {
    fireEvent.click(main().getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '改名' }));
    return screen.getByRole('textbox', { name: '会话名' });
  };
  fireEvent.change(rename(), { target: { value: '第一版' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.change(rename(), { target: { value: '第二版' } });
  await act(async () => {
    if (outcome === '失败') server().fail('session/rename', '第一次保存失败');
    else server().reply('session/rename', {});
  });
  expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull();
  const toast = screen.getByRole('region', { name: '通知' });
  if (outcome === '失败') expect(toast.textContent).toMatch(/改名.*整理周报.*第一次保存失败/);
  else expect(toast.textContent).toBe('');
  expect((screen.queryByRole('textbox', { name: '会话名' }) as HTMLInputElement | null)?.value).toBe('第二版');
});

it('关掉「计划」后立即切换到用量，关闭回执不重置当前标签', async () => {
  const post = deferred<unknown>();
  const before = { pinned: [], panelTabs: hostTabs() };
  app = await renderApp(
    '/s/s1/plan',
    {
      'session/subscribe': () => snapshot([plan([{ id: 1, title: '任务', status: 'in-progress' }]), usage()]),
    },
    {
      '/api/layout': (req: FakeRequest) => (req.method === 'GET' ? before : post.promise),
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: '关闭「计划」' }));
  expect(restCalls().some(c => c.path === '/api/layout' && c.method === 'POST')).toBe(true);
  fireEvent.click(screen.getByRole('tab', { name: '用量' }));
  await vi.waitFor(() => expect(app?.where()).toBe('/s/s1/usage'));
  await act(async () =>
    post.resolve({ pinned: [], panelTabs: [hostTab('plan', false), hostTab('settings'), hostTab('usage')] }),
  );
  expect(app.where()).toBe('/s/s1/usage');
});

const selectLayer = (name: string) => choose(screen.getByRole('combobox', { name: '改到' }), name);
const tagA = { value: 'x', label: '甲' };
async function selectGlobalRow(item: SettingRow) {
  app = await renderApp('/s/s1/settings', { 'session/subscribe': () => snapshot([]) });
  await act(async () => server().reply('session/config/get', { items: [item] }));
  selectLayer('全局（插件配置）');
}

async function startGlobalTags(options: (typeof tagA)[]) {
  const field = row('tags', {
    field: { type: 'multiselect', label: '标签', options },
    effective: [],
    source: 'global',
  });
  await selectGlobalRow(field);
  await act(async () => server().reply('session/config/layer/get', { items: [field] }));
  fireEvent.click(screen.getByText('标签'));
  fireEvent.click(screen.getByRole('checkbox', { name: '甲' }));
  expect(requests('session/config/layer/update')).toMatchObject([{ value: ['x'] }]);
  return field;
}

it('多选写到全局，前一次写入成功、会话行还在刷新时，继续勾选不能丢掉第一项', async () => {
  const field = await startGlobalTags([tagA, { value: 'y', label: '乙' }]);
  act(() => server().notify('session/config/changed', {}));
  await act(async () =>
    server().reply('session/config/layer/update', { items: [{ ...field, effective: ['x'], value: ['x'] }] }),
  );
  const next = screen.getByRole('checkbox', { name: '乙' });
  expect(next.matches(':disabled')).toBe(false);
  fireEvent.click(next);
  expect(requests('session/config/layer/update').at(-1)).toMatchObject({ value: ['x', 'y'] });
});

/** 点开「标签」这一行，回勾着的几项 */
const reopenTags = () => {
  fireEvent.click(screen.getByText('标签'));
  return screen.queryAllByRole('checkbox', { checked: true }).map(box => box.parentElement?.textContent);
};

it('多选写进去了、这一行的新值还在路上时收起再点开：仍从刚保存的值接着勾', async () => {
  const field = await startGlobalTags([tagA, { value: 'y', label: '乙' }]);
  act(() => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/layer/update', { items: [{ ...field, effective: ['x'] }] }));
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(reopenTags()).toEqual(['甲']);
  fireEvent.click(screen.getByRole('checkbox', { name: '乙' }));
  expect(requests('session/config/layer/update').at(-1)).toMatchObject({ value: ['x', 'y'] });
});

it('多选勾过一项之后恢复默认，这一行的新值还在路上时再点开：不再是恢复之前勾的', async () => {
  const field = await startGlobalTags([tagA]);
  act(() => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/layer/update', { items: [{ ...field, effective: ['x'] }] }));
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  expect(requests('session/config/layer/update').at(-1)).toMatchObject({ value: null });
  act(() => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/layer/update', { items: [{ ...field, effective: [] }] }));
  expect(reopenTags()).toEqual([]);
});

type FieldOfRow = NonNullable<NonNullable<Parameters<typeof row>[1]>['field']>;
/** 改到全局的一行，全局层存着 stored；回这一行取 value 时的样子 */
async function storedGlobalRow(field: FieldOfRow, stored: unknown) {
  const at = (value: unknown) => row('tags', { field, effective: value, value, source: 'global' });
  await selectGlobalRow(at(stored));
  await act(async () => server().reply('session/config/layer/get', { items: [at(stored)] }));
  return at;
}
/** 会话服务先推设置变了、再回这次写：行跟着重取，重取还没回来 */
const written = async (item: SettingRow) => {
  act(() => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/layer/update', { items: [item] }));
};
const tagsField: FieldOfRow = { type: 'multiselect', label: '标签', options: [tagA, { value: 'y', label: '乙' }] };

it('存着的多选恢复默认写成之后、重取还没回来就再点开：是恢复之后的，接着勾不把恢复之前的写回去；重取回来按重取的', async () => {
  const at = await storedGlobalRow(tagsField, ['x']);
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  await written(at([]));
  expect(reopenTags()).toEqual([]);
  fireEvent.click(screen.getByRole('checkbox', { name: '乙' }));
  expect(requests('session/config/layer/update').at(-1)).toMatchObject({ value: ['y'] });
  await written(at(['y']));
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(1);
  await act(async () => server().reply('session/config/layer/get', { items: [at(['x', 'y'])] }));
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(2);
});

it('重取先回来、恢复默认的回包后到：再点开同样是恢复之后的', async () => {
  const at = await storedGlobalRow(tagsField, ['x']);
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  act(() => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/layer/get', { items: [at([])] }));
  await act(async () => server().reply('session/config/layer/update', { items: [at([])] }));
  expect(reopenTags()).toEqual([]);
});

it('另一项先写成、它引起的重取先回来之后恢复默认才写成：再点开同样是恢复之后的', async () => {
  const at = await storedGlobalRow(tagsField, ['x']);
  const other = (value: string) =>
    row('note', { field: { type: 'string', label: '备注' }, effective: value, value, source: 'global' });
  const notify = () => act(() => server().notify('session/config/changed', {}));
  const reply = (method: string, items: SettingRow[]) =>
    act(async () => server().reply(`session/config/${method}`, { items }));
  notify();
  await reply('get', [at(['x']), other('旧')]);
  await reply('layer/get', [at(['x']), other('旧')]);
  fireEvent.click(settingRow('备注').getByRole('button', { name: '恢复默认' }));
  fireEvent.click(settingRow('标签').getByRole('button', { name: '恢复默认' }));
  notify();
  await reply('layer/get', [at(['x']), other('')]);
  notify();
  await reply('layer/update', [at([]), other('')]);
  expect(reopenTags()).toEqual([]);
});

it('恢复默认没写成：再点开仍是存着的，接着勾加在它上面', async () => {
  await storedGlobalRow(tagsField, ['x']);
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  await act(async () => server().fail('session/config/layer/update', '写不进去'));
  expect(reopenTags()).toEqual(['甲']);
  fireEvent.click(screen.getByRole('checkbox', { name: '乙' }));
  expect(requests('session/config/layer/update').at(-1)).toMatchObject({ value: ['x', 'y'] });
});

it('文字项存完或恢复默认之后、重取还没回来就再点开：从写进去的那一份接着改', async () => {
  const at = await storedGlobalRow({ type: 'string', label: '标签' }, '旧');
  const box = () => screen.getByRole<HTMLInputElement>('textbox', { name: '标签' });
  fireEvent.click(screen.getByText('标签'));
  fireEvent.change(box(), { target: { value: '新' } });
  fireEvent.keyDown(box(), { key: 'Enter' });
  await written(at('新'));
  fireEvent.click(screen.getByText('标签'));
  expect(box().value).toBe('新');
  fireEvent.keyDown(box(), { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  await written(at(''));
  fireEvent.click(screen.getByText('标签'));
  expect(box().value).toBe('');
});

it('恢复默认的回包到之前换了要改的那一层：回包不写进换过去的那一层', async () => {
  const at = await storedGlobalRow(tagsField, ['x']);
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  selectLayer('只这个会话');
  selectLayer('全局（插件配置）');
  await act(async () => server().reply('session/config/layer/update', { items: [at([])] }));
  expect(settingRow('标签').getByRole<HTMLButtonElement>('button', { name: /标签/ }).disabled).toBe(true);
  await act(async () => server().reply('session/config/layer/get', { items: [at(['y'])] }));
  expect(reopenTags()).toEqual(['乙']);
});

it('先后请求打开两个标签，前一个先回来，最终应停在后点的标签', async () => {
  const first = deferred<unknown>();
  const last = deferred<unknown>();
  let sent = 0;
  const layout = (p: boolean, u: boolean) => ({
    pinned: [],
    panelTabs: [hostTab('plan', p), hostTab('settings'), hostTab('usage', u)],
  });
  app = await renderApp(
    '/s/s1/settings',
    {
      'session/subscribe': () => snapshot([plan([{ id: 1, title: '任务', status: 'in-progress' }]), usage()]),
      'session/config/get': () => ({ items: [] }),
    },
    {
      '/api/session-pages?sessionId=s1': { pages: [] },
      '/api/layout': ({ method }: FakeRequest) =>
        method === 'POST' ? (++sent === 1 ? first : last).promise : layout(false, false),
    },
  );
  for (const name of ['计划', '用量']) {
    fireEvent.click(screen.getByRole('button', { name: '打开标签' }));
    fireEvent.click(screen.getByRole('menuitem', { name }));
  }
  expect(sent).toBe(2);
  await act(async () => first.resolve(layout(true, false)));
  await act(async () => last.resolve(layout(true, true)));
  expect(app.where()).toBe('/s/s1/usage');
});

it('全局配置生效但没能落盘，切层后切回来仍应得知原因', async () => {
  const field = await startGlobalTags([tagA]);
  selectLayer('只这个会话');
  await act(async () =>
    server().reply('session/config/layer/update', {
      items: [{ ...field, effective: ['x'], value: ['x'] }],
      unsaved: '磁盘写入失败',
    }),
  );
  expect(screen.getByText(/全局（插件配置）.*标签.*未写入配置文件.*磁盘写入失败/)).toBeTruthy();
  expect(settingRow('标签').queryByText(/磁盘写入失败/)).toBeNull();
  selectLayer('全局（插件配置）');
  expect(screen.getByText(/全局（插件配置）.*未写入配置文件.*磁盘写入失败/)).toBeTruthy();
});

it.each(['未编辑', '已编辑到相同值'])('打开文字字段后%s，外部更新后移开焦点不写入', async how => {
  let value = '原有内容';
  app = await renderApp('/s/s1/settings', {
    'session/subscribe': () => snapshot([]),
    'session/config/get': () => ({ items: [row('备注', { value, effective: value, source: 'session' })] }),
  });
  fireEvent.click(panel().getByText(value));
  const editor = panel().getByRole('textbox');
  value = '另一窗口保存的新内容';
  if (how === '已编辑到相同值') fireEvent.change(editor, { target: { value } });
  await act(async () => server().notify('session/config/changed', {}));
  expect(requests('session/config/get')).toHaveLength(2);
  fireEvent.blur(editor);
  expect(panel().getByText(value)).toBeTruthy();
  expect(requests('session/config/update')).toEqual([]);
});

it('重连后只收到未读摘要，订阅失败时保留未读', async () => {
  app = await renderApp('/s/s1', {});
  await act(async () => server().reply('session/subscribe', snapshot([])));
  act(() => app?.session.reconnect());
  await app.reconnect();
  await act(async () =>
    server().notify('sessions/changed', {
      upserts: [summary('s1', { unread: true, lastReplyAt: 100 })],
      removes: [],
      groups: [],
      workspaces: [HOME_WORKSPACE],
    }),
  );
  expect(requests('session/markSeen')).toEqual([]);
  await act(async () => server().fail('session/subscribe', '历史读取失败'));
  expect(main().getByText(/历史读取失败/)).toBeTruthy();
  expect(requests('session/markSeen')).toEqual([]);
});

it.each(['服务上线', '手动刷新'])('%s后设置面板和快捷选择器同步显示新模型', async cause => {
  const providers = [{ contextId: 'zz-a', provider: '甲', model: 'alpha', capabilities: ['chat'] }];
  const model = row('llm', {
    field: { type: 'llm-ref', label: '模型' },
    prominence: 'composer',
    effective: { provider: 'zz-a', model: 'alpha' },
    source: 'session',
  });
  app = await renderApp(
    '/s/s1/settings',
    { 'session/subscribe': () => snapshot([]), 'session/config/get': () => ({ items: [model] }) },
    { '/api/models/llm': () => ({ providers }), '/api/llm-providers/zz-a/refresh': { added: ['beta'] } },
  );
  fireEvent.click(await panel().findByText('alpha'));
  const selector = () => panel().getByRole('combobox', { name: '模型' });
  await act(async () => {});
  expect(optionsOf(selector())).toContain('alpha');
  providers.push({ contextId: 'zz-b', provider: '乙', model: 'beta', capabilities: ['chat'] });
  await act(async () => {
    if (cause === '手动刷新') fireEvent.click(panel().getByRole('button', { name: '刷新模型列表' }));
    else {
      FakeWebSocket.at('/admin').push({ type: 'plugins.changed' });
      server().notify('session/config/changed', {});
    }
  });
  expect(optionsOf(main().getByRole('combobox', { name: '模型' }))).toContain('beta');
  expect(optionsOf(selector())).toContain('beta');
});

it.each([
  { value: {}, note: '此刻 zz-chat，没设，跟随服务偏好' },
  { value: { effective: { provider: 'zz-llm', model: 'zz-chat' }, source: 'default' as const }, note: '来自：默认' },
  {
    value: { effective: { provider: 'zz-llm', model: 'zz-chat' }, source: 'global' as const },
    note: '来自：全局（插件配置）',
  },
])('模型快捷选择只为配置层来源读取层表，显示「$note」', async ({ value, note }) => {
  const model = row('llm', {
    field: { type: 'llm-ref', label: '模型', session: { preference: 'llm', unset: '跟随服务偏好' } },
    prominence: 'composer',
    actual: { value: { provider: 'zz-llm', model: 'zz-chat' }, label: 'zz-chat' },
    ...value,
  });
  app = await renderApp('/s/s1', {
    'session/subscribe': () => snapshot([]),
    'session/config/get': () => ({ items: [model] }),
    'session/config/layers': () => ({ layers: [], order: LAYER_ORDER }),
  });
  const box = await main().findByRole('combobox', { name: '模型' });
  const before = requests('session/config/layers').length;
  await act(async () => fireEvent.click(box));
  expect(popupNote()).toBe(note);
  expect(requests('session/config/layers')).toHaveLength(before + (model.source === 'global' ? 1 : 0));
});

it('后台页面回到前台后才写已读记录，写入失败时提示原因', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  app = await renderApp('/s/s1', {
    'session/subscribe': () => snapshot([], { session: { unread: true, lastReplyAt: 100 } }),
  });
  expect(requests('session/markSeen')).toHaveLength(0);
  visibility.mockReturnValue('visible');
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(requests('session/markSeen')).toHaveLength(1);
  await act(async () => server().fail('session/markSeen', '已读记录写入失败'));
  expect(screen.getByRole('alert').textContent).toContain('已读记录写入失败');
});

it.each(['已有', '刚勾选'])('会话覆盖为空时改到全局，勾选乙保留全局%s的甲', async how => {
  const item = row('tags', {
    field: {
      type: 'multiselect',
      label: '标签',
      options: [tagA, { value: 'y', label: '乙' }],
    },
    effective: [],
    value: [],
    source: 'session',
  });
  await selectGlobalRow(item);
  expect(settingRow('标签').getByRole<HTMLButtonElement>('button', { name: /标签/ }).disabled).toBe(true);
  const global = (value: string[]) => ({ items: [{ ...item, source: 'global', effective: value, value }] });
  const exists = how === '已有';
  await act(async () => server().reply('session/config/layer/get', global(exists ? ['x'] : [])));
  fireEvent.click(screen.getByText('标签'));
  const first = screen.getByRole<HTMLInputElement>('checkbox', { name: '甲' });
  expect(first.checked).toBe(exists);
  if (!exists) {
    fireEvent.click(first);
    expect(requests('session/config/layer/update')).toMatchObject([{ value: ['x'] }]);
    act(() => server().notify('session/config/changed', {}));
    await act(async () => server().reply('session/config/layer/update', global(['x'])));
    await act(async () => server().reply('session/config/get', { items: [item] }));
  }
  fireEvent.click(screen.getByRole('checkbox', { name: '乙' }));
  expect(requests('session/config/layer/update').at(-1)).toMatchObject({
    layer: { scope: 'global' },
    value: ['x', 'y'],
  });
});

it('目标层读取失败时可重试，多选从实际值开始，目标行撤下后不能再勾选', async () => {
  const item = row('tags', {
    field: { type: 'multiselect', label: '标签', options: [tagA] },
    effective: [],
    source: 'session',
  });
  await selectGlobalRow(item);
  await act(async () => server().fail('session/config/layer/get', '取不到全局项'));
  expect(screen.getByRole('alert').textContent).toContain('取不到全局项');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await act(async () =>
    server().reply('session/config/layer/get', {
      items: [{ ...item, effective: undefined, actual: { value: ['x'] } }],
    }),
  );
  fireEvent.click(screen.getByText('标签'));
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '甲' }).checked).toBe(true);
  act(() => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/layer/get', { items: [] }));
  expect(screen.queryByRole('checkbox', { name: '甲' })).toBeNull();
  expect(settingRow('标签').getByRole<HTMLButtonElement>('button', { name: /标签/ }).disabled).toBe(true);
});

it('默认深色主题下，七个等量分项的用量图例颜色各不相同', async () => {
  applyClientStyles('workbench/Usage.css');
  const parts = Array.from({ length: 7 }, (_, i) => ({ label: `分项${i}`, tokens: 10 }));
  app = await renderApp('/s/s1/usage', {
    'session/subscribe': () => snapshot([usage({ parts, used: 70, contextWindow: 100 })]),
  });
  const swatchOf = await usageLegend();
  const palette = new Map<string, string>(
    Object.entries(BUILTIN_THEMES[DEFAULT_THEMES.dark].colors).map(([name, color]) => [`var(${name})`, color]),
  );
  const colors = parts.map(({ label }) => palette.get(getComputedStyle(swatchOf(label)!).getPropertyValue('--swatch')));
  expect(colors).not.toContain(undefined);
  expect(new Set(colors).size).toBe(parts.length);
});

it('改到全局时，等到目标行才可重置，档位按全局模型取选项', async () => {
  const model = row('model', { field: { type: 'string', label: '模型名' }, effective: 'session', source: 'session' });
  const level = row('level', {
    field: { type: 'select', label: '档位', dynamicOptions: 'depth', session: { dependsOn: 'model' } },
    effective: 'b',
    source: 'global',
  });
  app = await renderApp(
    '/s/s1/settings',
    { 'session/subscribe': () => snapshot([]), 'session/config/get': () => ({ items: [model, level] }) },
    {
      '/api/models/depth?dependency=session': { details: [{ value: 'b', label: '会话档' }] },
      '/api/models/depth?dependency=global': { details: [{ value: 'b', label: '全局档' }] },
    },
  );
  expect(await settingRow('档位').findByText('会话档')).toBeTruthy();
  selectLayer('全局（插件配置）');
  const reset = () => settingRow('档位').getByRole<HTMLButtonElement>('button', { name: '恢复默认' });
  expect(reset().disabled).toBe(true);
  await act(async () =>
    server().reply('session/config/layer/get', { items: [{ ...model, effective: 'global' }, level] }),
  );
  expect(await settingRow('档位').findByText('全局档')).toBeTruthy();
  expect(reset().disabled).toBe(false);
});

it('改到工作区时，文字框等到目标行才可编辑，并从工作区实际值开始', async () => {
  const item = row('persona', { field: { type: 'string', label: '人设' }, effective: '本会话的值', source: 'session' });
  const place = { key: 'workspace:p1', kind: 'workspace', name: '论文' } as const;
  app = await renderApp('/s/s1/settings', {
    'session/subscribe': () => snapshot([], { session: { place } }),
    'session/config/get': () => ({ items: [item] }),
  });
  selectLayer('这个工作区');
  const edit = () => settingRow('人设').getByRole<HTMLButtonElement>('button', { name: /人设/ });
  expect(edit().disabled).toBe(true);
  await act(async () =>
    server().reply('session/config/layer/get', {
      items: [{ ...item, effective: undefined, actual: { value: '工作区的值' } }],
    }),
  );
  fireEvent.click(edit());
  expect(settingRow('人设').getByRole<HTMLInputElement>('textbox').value).toBe('工作区的值');
});

it('会话覆盖为开、全局为关时，改到全局应能把全局开关打开', async () => {
  const item = row('show', {
    field: { type: 'boolean', label: '显示详情' },
    effective: true,
    value: true,
    source: 'session',
  });
  await selectGlobalRow(item);
  const toggle = () => screen.getByRole<HTMLButtonElement>('switch', { name: '显示详情' });
  expect(toggle().disabled).toBe(true);
  await act(async () =>
    server().reply('session/config/layer/get', {
      items: [{ ...item, effective: false, value: false, source: 'global' }],
    }),
  );
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText('这里还被本会话覆盖')).toBeTruthy();
  fireEvent.click(toggle());
  expect(requests('session/config/layer/update')).toMatchObject([{ layer: { scope: 'global' }, value: true }]);
});

it('正在编辑一项时焦点移到「恢复继承」上按 Esc：放弃修改、不停掉这一轮，之后失焦也不存', async () => {
  app = await renderApp('/s/s1/settings', {
    'session/subscribe': () => snapshot([turn('t1')], { session: { running: true } }),
    'session/config/get': () => ({ items: [row('风格', { value: '简洁', effective: '简洁', source: 'session' })] }),
    'turn/abort': () => ({}),
  });
  fireEvent.click(await screen.findByText('简洁'));
  fireEvent.change(screen.getByRole('textbox', { name: '风格' }), { target: { value: '详细' } });
  const reset = screen.getByRole('button', { name: '恢复继承' });
  act(() => reset.focus());
  fireEvent.keyDown(reset, { key: 'Escape' });
  act(() => reset.blur());
  await act(async () => {});
  expect(screen.queryByRole('textbox', { name: '风格' })).toBeNull();
  expect(screen.getByText('简洁')).toBeTruthy();
  expect(requests('session/config/update')).toEqual([]);
  expect(requests('turn/abort')).toEqual([]);
  reset.focus();
  fireEvent.keyDown(reset, { key: 'Escape' });
  expect(requests('turn/abort'), '没在编辑时 Esc 照常停下这一轮').toHaveLength(1);
});

it('多选里已选的一项不再列为可选项时，编辑时照样写来源给的名字', async () => {
  const item = row('level', {
    field: { type: 'multiselect', label: '档位', dynamicOptions: 'levels' },
    value: ['old'],
    effective: ['old'],
    source: 'session',
  });
  app = await renderApp(
    '/s/s1/settings',
    { 'session/subscribe': () => snapshot([]), 'session/config/get': () => ({ items: [item] }) },
    {
      '/api/models/levels': { models: ['new'], details: [{ value: 'new', label: '高' }], labels: { old: '中' } },
    },
  );
  const field = within(await screen.findByRole('group', { name: '档位' }));
  fireEvent.click(await field.findByText('中'));
  expect(field.getByRole('checkbox', { checked: true }).parentElement?.textContent).toBe('中');
});
