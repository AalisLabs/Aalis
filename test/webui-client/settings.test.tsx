// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { SessionMethodResult, SettingLayer, SettingRow } from '../../packages/api-session-protocol/src/index.js';
import { SESSION_LAYERS } from '../../packages/api-session-settings/src/index.js';
import {
  BUILTIN_THEMES,
  type DeclarativePageView,
  type PluginTheme,
  parseTheme,
  THEME_FILE_FORMAT,
  THEME_FILE_VERSION,
  type ThemeFile,
  type ThemeKind,
  type ThemeToken,
  themeContrastIssues,
} from '../../packages/api-webui/src/index.js';
import { SESSION_PROTOCOL } from '../../packages/plugin-webui-client/src/plugins/list.js';
import { sideVeil, WALLPAPER_VEILS, type WallpaperLevel } from '../../packages/plugin-webui-client/src/wallpaper.js';
import { resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { deferred } from '../helpers/deferred.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  choose,
  type FakeRequest,
  type FakeRest,
  type Harness,
  HOME_WORKSPACE,
  INIT,
  LAYER_ORDER,
  language,
  lists,
  optionsOf,
  pluginRow as plugin,
  reconnectAdmin,
  renderApp,
  requests,
  restCalls,
  server,
  setupDialogs,
  stubObjectURLs,
  workspace,
} from './harness.js';
import { row } from './items.js';
import { dataPath, hostTab, hostTabs, layoutStore, NOTES, pageTab, refOf, SETTINGS_PAGE } from './pages.js';

// ════════════════════════════════════════════════════════════
// 设置：宿主分区（会话默认、外观、系统）与插件分区（位置为设置的页面）同一个目录、同一套路由。
// - 会话默认先选层（全局、平台档、平台类型档与场所四组，可搜索，所选的层记进地址；宽屏左右并排、手机两屏），
//   再改这一层的项；层的称呼与继承先后取自会话服务给的层表，行与会话设置同一套组件；全局层写作者默认、按钮叫「恢复默认」；
//   会话服务不在、功能位 settings 为假时整个分区不出现；
// - 插件分区从目录与地址都能进入，手动刷新让页面重取；
// - 外观：主题选择（跟随系统时深浅各选一个）、导入与导出、插件经贡献点提供的主题，壁纸，快捷栏与会话面板标签的排序与开关；
// - 系统：宿主配置（来源与生效时机，要重启的键保存后出「重启以生效」）、服务偏好（全局偏好，模型服务照常一行）与数据目录。
// ════════════════════════════════════════════════════════════

let app: Harness | undefined;
let viewport: ReturnType<typeof stubViewport>;

setupDialogs();
beforeAll(() => {
  // jsdom 的 Blob 没有 text() 与 arrayBuffer()：按浏览器的行为用 FileReader 补上
  Blob.prototype.text ??= function (this: Blob) {
    return new Promise<string>(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(this);
    });
  };
  Blob.prototype.arrayBuffer ??= function (this: Blob) {
    return new Promise<ArrayBuffer>(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.readAsArrayBuffer(this);
    });
  };
});

beforeEach(() => {
  FakeWebSocket.install();
  stubPlatform('MacIntel');
  viewport = stubViewport(1440);
});

afterEach(() => {
  app?.close();
  app = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  const root = document.documentElement;
  delete root.dataset.theme;
  delete root.dataset.size;
  root.removeAttribute('style');
});

/** 插件列表的一项 */
const SESSIONS = plugin('zz-sessions', {
  displayName: '会话服务',
  declaredProvides: [SESSION_PROTOCOL],
  providing: { [SESSION_PROTOCOL]: 1 },
});
const AUTH = plugin('zz-auth', { displayName: '权限插件' });
const THEMES = plugin('zz-themes', { displayName: '主题包' });

/** 第二个设置页：排在权限之后 */
const SKILLS: DeclarativePageView = {
  instance: 'zz-skills',
  key: 'skills',
  title: '技能',
  placement: 'settings',
  content: [{ type: 'markdown', id: 'about' }],
};

function settingsRest(extra: FakeRest = {}, rows = [SESSIONS, AUTH, THEMES]): FakeRest {
  return {
    '/api/plugins': () => ({ plugins: rows, secretRefCounts: {} }),
    '/api/pages': { pages: [SETTINGS_PAGE, SKILLS] },
    '/api/themes': { themes: [] },
    [dataPath(SETTINGS_PAGE, 'about')]: { data: '权限说明' },
    [dataPath(SKILLS, 'about')]: { data: '技能说明' },
    ...extra,
  };
}

const directory = () => within(screen.getByRole('navigation', { name: '设置' }));
const section = () => within(screen.getByRole('main'));
const sectionNames = () =>
  directory()
    .getAllByRole('link')
    .map(link => link.textContent);
const admin = () => FakeWebSocket.at('/admin');
const calls = (path: string, method = 'GET') =>
  restCalls().filter(call => call.path === path && call.method === method);

describe('目录与路由', () => {
  it('宿主分区与插件分区在同一个目录：会话默认、插件分区（按页面先后）、外观、系统；桌面上 /settings 跳到第一节，当前节是当前项', async () => {
    app = await renderApp('/settings', {}, settingsRest());
    await vi.waitFor(() => expect(app?.where()).toBe('/settings/session-defaults'));
    expect(sectionNames()).toEqual(['会话默认', '权限', '技能', '外观', '系统']);
    expect(directory().getByRole('link', { name: '会话默认' }).getAttribute('aria-current')).toBe('page');

    fireEvent.click(directory().getByRole('link', { name: '外观' }));
    expect(app.where()).toBe('/settings/appearance');
    expect(directory().getByRole('link', { name: '外观' }).getAttribute('aria-current')).toBe('page');
    expect(section().getByRole('heading', { level: 2, name: '外观' })).toBeTruthy();

    fireEvent.click(directory().getByRole('link', { name: '权限' }));
    expect(app.where()).toBe(`/settings/p/${SETTINGS_PAGE.instance}/${SETTINGS_PAGE.key}`);
    expect(directory().getByRole('link', { name: '权限' }).getAttribute('aria-current')).toBe('page');
    expect(await section().findByText('权限说明')).toBeTruthy();
  });

  it('会话服务没启用时目录里没有「会话默认」，/settings 跳到第一个插件分区；直接打开它的地址写明没有会话服务，链到提供者', async () => {
    const stopped = { ...SESSIONS, state: 'disabled', providing: {} };
    app = await renderApp('/settings', {}, settingsRest({}, [stopped, AUTH]));
    await vi.waitFor(() => expect(app?.where()).toBe(`/settings/p/${SETTINGS_PAGE.instance}/${SETTINGS_PAGE.key}`));
    expect(sectionNames()).toEqual(['权限', '技能', '外观', '系统']);
    app.close();

    app = await renderApp('/settings/session-defaults', {}, settingsRest({}, [stopped, AUTH]));
    expect(await section().findByText('没有会话服务')).toBeTruthy();
    expect(section().getByRole('link', { name: '去处理' }).getAttribute('href')).toBe('/plugins/zz-sessions');
  });

  it('会话服务在不在看此刻有没有插件在提供会话协议：声明了它的插件在运行却没在提供，同样没有「会话默认」', async () => {
    const withdrawn = { ...SESSIONS, providing: {} };
    app = await renderApp('/settings', {}, settingsRest({}, [withdrawn, AUTH]));
    await vi.waitFor(() => expect(app?.where()).toBe(`/settings/p/${SETTINGS_PAGE.instance}/${SETTINGS_PAGE.key}`));
    expect(sectionNames()).toEqual(['权限', '技能', '外观', '系统']);
  });

  it('插件列表没取到：目录与会话默认写明原因、可以重试，不当成会话服务没启用', async () => {
    let fail = true;
    const rest = settingsRest({
      '/api/plugins': () =>
        fail
          ? Response.json({ error: '没有插件管理服务' }, { status: 500 })
          : { plugins: [SESSIONS, AUTH], secretRefCounts: {} },
    });
    app = await renderApp('/settings/session-defaults', {}, rest);
    expect((await directory().findByRole('alert')).textContent).toContain('插件列表没取到：没有插件管理服务');
    expect(await section().findByText('插件列表没取到')).toBeTruthy();
    expect(section().queryByText('没有会话服务')).toBeNull();
    expect(screen.queryByRole('link', { name: '查看日志' }), '插件列表没取到就指不出来源').toBeNull();
    fail = false;
    fireEvent.click(section().getByRole('button', { name: '重试' }));
    await vi.waitFor(() => expect(sectionNames()).toEqual(['会话默认', '权限', '技能', '外观', '系统']));
    expect(directory().queryByRole('alert')).toBeNull();
    expect(section().queryByText('插件列表没取到')).toBeNull();
  });

  it('插件分区直接打开地址也能进入；手动刷新让页面重取；所属插件停用时显示占位，链到插件详情，重新登记后回来', async () => {
    let pages: DeclarativePageView[] = [SETTINGS_PAGE, SKILLS];
    app = await renderApp(
      `/settings/p/${SKILLS.instance}/${SKILLS.key}`,
      {},
      settingsRest({ '/api/pages': () => ({ pages }) }),
    );
    expect(await section().findByText('技能说明')).toBeTruthy();
    expect(section().getByRole('heading', { level: 2, name: '技能' })).toBeTruthy();
    expect(calls(dataPath(SKILLS, 'about'))).toHaveLength(1);
    fireEvent.click(section().getByRole('button', { name: '刷新' }));
    await vi.waitFor(() => expect(calls(dataPath(SKILLS, 'about'))).toHaveLength(2));

    pages = [SETTINGS_PAGE];
    act(() => admin().push({ type: 'plugins.changed' }));
    expect(await section().findByText('这个页面所属的插件已停用')).toBeTruthy();
    expect(section().getByRole('link', { name: '去插件详情' }).getAttribute('href')).toBe('/plugins/zz-skills');
    expect(sectionNames()).toEqual(['会话默认', '权限', '外观', '系统']);

    pages = [SETTINGS_PAGE, SKILLS];
    act(() => admin().push({ type: 'plugins.changed' }));
    expect(await section().findByText('技能说明')).toBeTruthy();
  });

  it('认不出的分节回到设置的第一节', async () => {
    app = await renderApp('/settings/nowhere', {}, settingsRest());
    await vi.waitFor(() => expect(app?.where()).toBe('/settings/session-defaults'));
  });

  it('手机上 /settings 是目录这一层，点一节进下一层，返回回到目录', async () => {
    stubViewport(390);
    app = await renderApp('/settings', {}, settingsRest());
    await directory().findByRole('link', { name: '外观' });
    expect(document.querySelector('.shell')?.getAttribute('data-phone')).toBe('left');
    expect(app.where()).toBe('/settings');
    fireEvent.click(directory().getByRole('link', { name: '外观' }));
    expect(app.where()).toBe('/settings/appearance');
    expect(document.querySelector('.shell')?.getAttribute('data-phone')).toBe('main');
    fireEvent.click(section().getByRole('button', { name: '返回' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/settings'));
  });
});

describe('会话默认', () => {
  const GLOBAL: SettingLayer = { scope: 'global' };
  const ONEBOT_GROUP: SettingLayer = { scope: 'platformType', platform: 'onebot', type: 'group' };
  const WINDOW: SettingLayer = { scope: 'place', key: 'onebot:group:20001' };
  const LAYERS: SessionMethodResult<'session/config/layers'>['layers'] = [
    { layer: GLOBAL },
    { layer: { scope: 'platform', platform: 'cli' } },
    { layer: { scope: 'platform', platform: 'onebot' } },
    { layer: { scope: 'platform', platform: 'webui' } },
    { layer: { scope: 'platformType', platform: 'onebot', type: 'channel' } },
    { layer: ONEBOT_GROUP, label: '群' },
    { layer: { scope: 'platformType', platform: 'onebot', type: 'private' }, label: '私聊' },
    { layer: { scope: 'place', key: 'workspace:default' }, label: '默认工作区' },
    { layer: { scope: 'place', key: 'workspace:w1' }, label: '工作区「论文」' },
    { layer: WINDOW, label: '群「读书会」', platform: 'onebot', type: 'group' },
    {
      layer: { scope: 'place', key: 'onebot:channel:30001:40001' },
      label: '频道「公告」',
      platform: 'onebot',
      type: 'channel',
    },
  ];
  const MODEL = { type: 'llm-ref', label: '模型', session: { preference: 'llm', unset: '跟随服务偏好' } } as const;
  const chat = (model: string) => ({ provider: 'zz-llm', model });
  const ITERATIONS = { type: 'number', label: '最大工具迭代', default: 30 } as const;
  const ROWS: Record<string, SettingRow[]> = {
    global: [
      row('llm', {
        field: MODEL,
        plugin: 'zz-agent',
        prominence: 'composer',
        actual: { value: chat('zz-chat'), label: 'zz-chat' },
      }),
      row('persona', {
        field: { type: 'string', label: '人设', default: '<默认人设>' },
        value: '<默认人设>',
        effective: '<默认人设>',
        source: 'global',
      }),
      row('iterations', { field: ITERATIONS, plugin: 'zz-agent', value: 50, effective: 50, source: 'global' }),
      row('groups', {
        field: { type: 'multiselect', label: '工具分组', default: [], options: [{ label: '网页', value: 'web' }] },
        value: [],
        effective: [],
        source: 'global',
      }),
      row('extra', {
        field: { type: 'textarea', label: '额外提示', default: '' },
        value: 1,
        effective: '',
        source: 'default',
      }),
    ],
    group: [
      row('persona', {
        field: { type: 'string', label: '人设', default: '<默认人设>' },
        value: '<群人设>',
        effective: '<群人设>',
        source: 'platformType',
      }),
      row('iterations', { field: ITERATIONS, plugin: 'zz-agent', effective: 50, source: 'global' }),
    ],
    /** 窗口场所：这一层没写，都是继承来的 */
    place: [
      row('persona', {
        field: { type: 'string', label: '人设', default: '<默认人设>' },
        effective: '<群人设>',
        source: 'platformType',
      }),
      row('iterations', { field: ITERATIONS, plugin: 'zz-agent', effective: 50, source: 'global' }),
    ],
  };
  const rowsOf = (layer: SettingLayer) =>
    ROWS[layer.scope === 'global' || layer.scope === 'place' ? layer.scope : 'group'];

  function handlers(layers = LAYERS, order = LAYER_ORDER) {
    return {
      'session/config/layers': () => ({ layers, order }),
      'session/config/layer/get': ({ layer }: { layer: SettingLayer }) => ({ items: rowsOf(layer) }),
      'session/config/layer/update': ({ layer }: { layer: SettingLayer }) => ({ items: rowsOf(layer) }),
    };
  }
  const layerList = () => within(section().getByRole('navigation', { name: '会话设置的层' }));
  /** 各组的层：组名（全局没有组名）与组里各层的名字 */
  const groups = () =>
    layerList()
      .getAllByRole('list')
      .map(list => [
        list.getAttribute('aria-label'),
        within(list)
          .getAllByRole('link')
          .map(link => link.textContent),
      ]);
  const settingRow = (label: string) => within(section().getByRole('group', { name: label }));

  it('同名的项目工作区：层列表、选中那一层的标题与搜索写与左栏同一个叫法（名字后面带区分段）；不重名的照层的列表给的', async () => {
    const same = [
      workspace('w1', { name: 'app', root: '/zz/work/app' }),
      workspace('w2', { name: 'app', root: '/zz/Personal/app' }),
      workspace('w3', { name: '论文', root: '/zz/论文' }),
    ];
    const layers: SessionMethodResult<'session/config/layers'>['layers'] = [
      { layer: GLOBAL },
      { layer: { scope: 'place', key: 'workspace:default' }, label: '默认工作区' },
      ...same.map(({ key, name }) => ({ layer: { scope: 'place', key } as const, label: `工作区「${name}」` })),
    ];
    app = await renderApp(
      '/settings/session-defaults',
      { ...handlers(layers), 'sessions/list': lists(() => [], [], [HOME_WORKSPACE, ...same]) },
      settingsRest(),
    );
    await layerList().findByRole('link', { name: '工作区「app（work）」' });
    expect(groups().at(-1)).toEqual([
      '场所',
      ['默认工作区', '工作区「app（work）」', '工作区「app（Personal）」', '工作区「论文」'],
    ]);
    fireEvent.click(layerList().getByRole('link', { name: '工作区「app（Personal）」' }));
    expect(section().getByRole('heading', { name: '工作区「app（Personal）」（场所）' })).toBeTruthy();
    fireEvent.change(section().getByRole('searchbox', { name: '搜索层' }), { target: { value: 'personal' } });
    expect(groups()).toEqual([['场所', ['工作区「app（Personal）」']]]);
  });

  it('同名的项目工作区：会话列表比层的列表晚到时先照层的列表给的写，列表到了换上带区分段的叫法', async () => {
    const same = [
      workspace('w1', { name: 'app', root: '/zz/work/app' }),
      workspace('w2', { name: 'app', root: '/zz/personal/app' }),
    ];
    const layers: SessionMethodResult<'session/config/layers'>['layers'] = same.map(({ key }) => ({
      layer: { scope: 'place', key } as const,
      label: '工作区「app」',
    }));
    // 不给 sessions/list 的回应：会话列表的请求留着，由用例自己回
    app = await renderApp('/settings/session-defaults', handlers(layers), settingsRest());
    expect(await layerList().findAllByRole('link', { name: '工作区「app」' })).toHaveLength(2);
    act(() => server().reply('sessions/list', { sessions: [], groups: [], workspaces: [HOME_WORKSPACE, ...same] }));
    expect(await layerList().findByRole('link', { name: '工作区「app（work）」' })).toBeTruthy();
    expect(layerList().getByRole('link', { name: '工作区「app（personal）」' })).toBeTruthy();
  });

  it('第一步选层：全局、平台档、平台类型档、场所四组，组名取自层表，平台类型写声明的显示名（没有时写类型名），窗口场所在第二行写平台与目标（场所键第二个冒号之后的全部，目标里可以有冒号）；第二步改这一层的项，所选的层记进地址；宽屏左右并排', async () => {
    app = await renderApp('/settings/session-defaults', handlers(), settingsRest());
    await layerList().findByRole('link', { name: '全局（插件配置）' });
    expect(groups()).toEqual([
      ['全局（插件配置）', ['全局（插件配置）']],
      ['平台档', ['cli', 'onebot', 'webui']],
      ['平台类型档', ['onebot（channel）', 'onebot（群）', 'onebot（私聊）']],
      ['场所', ['默认工作区', '工作区「论文」', '群「读书会」onebot（20001）', '频道「公告」onebot（30001:40001）']],
    ]);
    const window = layerList().getByRole('link', { name: /读书会/ });
    expect(window.querySelector('.list-item-title')?.textContent).toBe('群「读书会」');
    expect(window.querySelector('.list-item-detail')?.textContent).toBe('onebot（20001）');
    expect(section().getByText('先在左边选一层')).toBeTruthy();
    expect(requests('session/config/layer/get')).toEqual([]);

    fireEvent.click(layerList().getByRole('link', { name: 'onebot（群）' }));
    expect(app.where()).toBe('/settings/session-defaults?layer=platformType%3Aonebot%3Agroup');
    await vi.waitFor(() => expect(requests('session/config/layer/get')).toEqual([{ layer: ONEBOT_GROUP }]));
    expect(section().getByRole('heading', { name: '平台类型档「onebot（群）」' })).toBeTruthy();
    expect(layerList().getByRole('link', { name: 'onebot（群）' }).getAttribute('aria-current')).toBe('page');
    await section().findByRole('group', { name: '人设' });
    expect(settingRow('人设').getByText('<群人设>')).toBeTruthy();
    expect(settingRow('人设').queryByText(/^来自：/), '这一层自己设的不写来源').toBeNull();
    expect(settingRow('人设').getByRole('button', { name: '恢复继承' })).toBeTruthy();
    expect(settingRow('最大工具迭代').getByText('来自：全局（插件配置）')).toBeTruthy();
    expect(
      section().getByText(
        '会话设置按本会话、场所、平台类型档、平台档、全局（插件配置）的先后，取第一个设了值的一层；哪一层都没设时按各项自己的默认。改了的项从下一次用到它时生效。',
      ),
    ).toBeTruthy();
    expect(section().queryByText(/类型档互不包含/)).toBeNull();

    fireEvent.click(settingRow('人设').getByRole('button', { name: '恢复继承' }));
    await vi.waitFor(() =>
      expect(requests('session/config/layer/update')).toEqual([
        { layer: ONEBOT_GROUP, plugin: '@aalis/demo', key: 'persona', value: null },
      ]),
    );
  });

  it('地址带着层打开就是那一层；场所的标题写场所的称呼与层名、不带平台；地址里的层不在了时回到选层', async () => {
    app = await renderApp('/settings/session-defaults?layer=platformType%3Aonebot%3Agroup', handlers(), settingsRest());
    expect(await section().findByRole('heading', { name: '平台类型档「onebot（群）」' })).toBeTruthy();
    await vi.waitFor(() => expect(requests('session/config/layer/get')).toEqual([{ layer: ONEBOT_GROUP }]));
    app.close();

    app = await renderApp(
      `/settings/session-defaults?layer=${encodeURIComponent('place:onebot:group:20001')}`,
      handlers(),
      settingsRest(),
    );
    expect(await section().findByRole('heading', { name: '群「读书会」（场所）' })).toBeTruthy();
    await vi.waitFor(() => expect(requests('session/config/layer/get')).toEqual([{ layer: WINDOW }]));
    app.close();

    app = await renderApp('/settings/session-defaults?layer=platform%3Agone', handlers(), settingsRest());
    expect(await section().findByText('先在左边选一层')).toBeTruthy();
  });

  it('别的层存着不合法的值（生效值落到下一层）：写明这一层的值不合法、按哪层生效，行尾「恢复继承」清掉它', async () => {
    const invalid = [
      row('iterations', { field: ITERATIONS, plugin: 'zz-agent', value: -5, effective: 50, source: 'global' }),
    ];
    app = await renderApp(
      '/settings/session-defaults?layer=platformType%3Aonebot%3Agroup',
      {
        ...handlers(),
        'session/config/layer/get': () => ({ items: invalid }),
        'session/config/layer/update': () => ({ items: invalid }),
      },
      settingsRest(),
    );
    expect(
      await settingRow('最大工具迭代').findByText('这一层存的值不合法，生效的是全局（插件配置）的值'),
    ).toBeTruthy();
    expect(settingRow('最大工具迭代').queryByText(/^来自：/)).toBeNull();
    expect(settingRow('最大工具迭代').queryByText('默认：30')).toBeNull();
    fireEvent.click(settingRow('最大工具迭代').getByRole('button', { name: '恢复继承' }));
    await vi.waitFor(() =>
      expect(requests('session/config/layer/update')).toEqual([
        { layer: ONEBOT_GROUP, plugin: 'zz-agent', key: 'iterations', value: null },
      ]),
    );
  });

  it.each([
    ['中文', [], '这一层存的值不合法，生效的是默认值'],
    ['英文', ['en'], 'The value stored on this layer is invalid; the default value is in effect'],
  ])('别的层存着不合法的值、生效的是作者默认：%s另用一句，不拿「默认」当层名去套', async (_case, chain, text) => {
    const invalid = [
      row('iterations', { field: ITERATIONS, plugin: 'zz-agent', value: -5, effective: 30, source: 'default' }),
    ];
    app = await renderApp(
      '/settings/session-defaults?layer=platformType%3Aonebot%3Agroup',
      { ...handlers(), 'session/config/layer/get': () => ({ items: invalid }) },
      settingsRest(chain.length > 0 ? language(chain) : {}),
    );
    expect(await settingRow('最大工具迭代').findByText(text)).toBeTruthy();
  });

  it('严格字段存着认不出的值：值按原样写、写明不合法与按最严的算，来源照写；这一层自己存的能恢复继承；合法的与开关照常显示', async () => {
    const tier = {
      type: 'select' as const,
      label: '档位',
      options: [{ label: '全机', value: 'full' }],
      onInvalid: 'error' as const,
    };
    const groups = {
      type: 'multiselect' as const,
      label: '分组',
      allowCustom: true,
      onInvalid: 'error' as const,
    };
    const bad = [
      row('tier', { field: tier, value: 'isolate', effective: 'isolate', source: 'platformType' }),
      row('wide', { field: { ...tier, label: '好的档位' }, value: 'full', effective: 'full', source: 'platformType' }),
      row('groups', { field: groups, effective: 'zz-media', source: 'platform' }),
      row('listed', { field: { ...groups, label: '好的分组' }, effective: ['zz-media'], source: 'platform' }),
      row('noConfirm', {
        field: { type: 'boolean', label: '免确认', onInvalid: 'error' },
        value: 'yes',
        effective: 'yes',
        source: 'platformType',
      }),
    ];
    app = await renderApp(
      '/settings/session-defaults?layer=platformType%3Aonebot%3Agroup',
      { ...handlers(), 'session/config/layer/get': () => ({ items: bad }) },
      settingsRest(),
    );
    expect(await settingRow('档位').findByText('"isolate"（不合法，按最严的算）')).toBeTruthy();
    expect(settingRow('档位').getByRole('button', { name: '恢复继承' })).toBeTruthy();
    expect(settingRow('好的档位').getByText('全机')).toBeTruthy();
    expect(settingRow('分组').getByText('"zz-media"（不合法，按最严的算）')).toBeTruthy();
    expect(settingRow('分组').getByText('来自：平台档「onebot」')).toBeTruthy();
    expect(settingRow('免确认').getByRole('switch').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(settingRow('好的分组').getByText('zz-media'));
    expect(section().getByRole('checkbox', { name: 'zz-media' })).toBeTruthy();
  });

  it('窗口场所这一层：从平台档、平台类型档继承来的项写明取的是哪一份', async () => {
    app = await renderApp(
      `/settings/session-defaults?${new URLSearchParams({ layer: 'place:onebot:group:20001' })}`,
      handlers(),
      settingsRest(),
    );
    expect(await settingRow('人设').findByText('来自：平台类型档「onebot（群）」')).toBeTruthy();
  });

  it('搜索：按层的称呼、平台名、类型名与类型的显示名、场所名、窗口场所第二行的平台与目标与场所键过滤', async () => {
    app = await renderApp('/settings/session-defaults', handlers(), settingsRest());
    const search = await section().findByRole('searchbox', { name: '搜索层' });
    fireEvent.change(search, { target: { value: 'onebot' } });
    expect(groups()).toEqual([
      ['平台档', ['onebot']],
      ['平台类型档', ['onebot（channel）', 'onebot（群）', 'onebot（私聊）']],
      ['场所', ['群「读书会」onebot（20001）', '频道「公告」onebot（30001:40001）']],
    ]);
    fireEvent.change(search, { target: { value: 'private' } });
    expect(groups()).toEqual([['平台类型档', ['onebot（私聊）']]]);
    fireEvent.change(search, { target: { value: '私聊' } });
    expect(groups()).toEqual([['平台类型档', ['onebot（私聊）']]]);
    fireEvent.change(search, { target: { value: 'group:20001' } });
    expect(groups()).toEqual([['场所', ['群「读书会」onebot（20001）']]]);
    fireEvent.change(search, { target: { value: 'onebot（20001）' } });
    expect(groups()).toEqual([['场所', ['群「读书会」onebot（20001）']]]);
  });

  it('全局层的必填项没有作者默认时不提供恢复默认', async () => {
    const item = row('name', {
      field: { type: 'string', label: '名称', required: true },
      value: '名称甲',
      effective: '名称甲',
      source: 'global',
    });
    app = await renderApp(
      '/settings/session-defaults?layer=global',
      { ...handlers(), 'session/config/layer/get': () => ({ items: [item] }) },
      settingsRest(),
    );
    expect(await settingRow('名称').findByText('名称甲')).toBeTruthy();
    expect(settingRow('名称').queryByRole('button', { name: '恢复默认' })).toBeNull();
  });

  it('全局层：按原样值判断作者默认，等于默认标「默认」，不等写「默认：<值>」（空列表、空文字写「无」），行尾「恢复默认」写 null；模型没设时写「跟随全局偏好（此刻：<模型名>）」', async () => {
    app = await renderApp('/settings/session-defaults?layer=global', handlers(), settingsRest());
    expect(await section().findByRole('heading', { name: '全局（插件配置）' })).toBeTruthy();
    expect(await settingRow('模型').findByText('跟随全局偏好（此刻：zz-chat）')).toBeTruthy();
    expect(settingRow('人设').getByText('默认')).toBeTruthy();
    expect(settingRow('人设').queryByRole('button', { name: '恢复默认' })).toBeNull();
    expect(settingRow('最大工具迭代').getByText('默认：30')).toBeTruthy();
    expect(settingRow('工具分组').getByText('无')).toBeTruthy();
    expect(settingRow('额外提示').getByText('默认：无')).toBeTruthy();
    expect(settingRow('最大工具迭代').queryByText(/^来自：/)).toBeNull();
    fireEvent.click(settingRow('最大工具迭代').getByRole('button', { name: '恢复默认' }));
    await vi.waitFor(() =>
      expect(requests('session/config/layer/update')).toEqual([
        { layer: GLOBAL, plugin: 'zz-agent', key: 'iterations', value: null },
      ]),
    );
  });

  it('常用区每一行在名字旁写所属插件的显示名（后缀实例写「显示名（实例名）」，插件列表里没有的写实例 id）；「高级」里的行归在插件的组下，不另写', async () => {
    const rows = [
      row('llm', { field: MODEL, plugin: 'zz-agent', prominence: 'composer' }),
      row('persona', { field: { type: 'string', label: '人设' }, plugin: 'zz-persona:alt' }),
      row('extra', { field: { type: 'string', label: '额外提示' }, plugin: 'zz-gone' }),
      row('iterations', { field: ITERATIONS, plugin: 'zz-agent', prominence: 'advanced' }),
    ];
    app = await renderApp(
      '/settings/session-defaults?layer=global',
      { ...handlers(), 'session/config/layer/get': () => ({ items: rows }) },
      settingsRest({}, [
        SESSIONS,
        plugin('zz-agent', { displayName: '对话代理' }),
        plugin('zz-persona:alt', { displayName: '人设插件' }),
      ]),
    );
    expect(await settingRow('模型').findByText('对话代理')).toBeTruthy();
    expect(settingRow('人设').getByText('人设插件（alt）')).toBeTruthy();
    expect(settingRow('额外提示').getByText('zz-gone')).toBeTruthy();
    fireEvent.click(section().getByRole('button', { name: '高级' }));
    const advanced = within(section().getByRole('region', { name: '对话代理' }));
    expect(advanced.getByRole('group', { name: '最大工具迭代' }).textContent).not.toContain('对话代理');
  });

  it('全局层：可选项是动态的字段，「默认：<值>」与值按同一份可选项写称呼', async () => {
    const languages = row('language', {
      field: {
        type: 'multiselect',
        label: '语言',
        ordered: true,
        dynamicOptions: 'zz-languages',
        default: ['en'],
      },
      value: ['zh-CN', 'en'],
      effective: ['zh-CN', 'en'],
      source: 'global',
    });
    app = await renderApp(
      '/settings/session-defaults?layer=global',
      { ...handlers(), 'session/config/layer/get': () => ({ items: [languages] }) },
      settingsRest({
        '/api/models/zz-languages': {
          details: [
            { value: 'zh-CN', label: '中文（中国）' },
            { value: 'en', label: 'English' },
          ],
        },
      }),
    );
    expect(await settingRow('语言').findByText('中文（中国）、English')).toBeTruthy();
    expect(settingRow('语言').getByText('默认：English')).toBeTruthy();
  });

  it('写进配置文件失败：这一行下面写回包里 unsaved 的那一句', async () => {
    app = await renderApp(
      '/settings/session-defaults?layer=global',
      {
        ...handlers(),
        'session/config/layer/update': () => ({
          items: ROWS.global,
          unsaved: '已在运行态生效，但未写入配置文件（<原因>）',
        }),
      },
      settingsRest(),
    );
    fireEvent.click(await settingRow('最大工具迭代').findByRole('button', { name: '恢复默认' }));
    expect(await settingRow('最大工具迭代').findByText('已在运行态生效，但未写入配置文件（<原因>）')).toBeTruthy();
  });

  it('手机上两屏：先选层，选了进这一层的项，「换一层」回到选层', async () => {
    stubViewport(390);
    app = await renderApp('/settings/session-defaults', handlers(), settingsRest());
    fireEvent.click(await layerList().findByRole('link', { name: 'onebot（群）' }));
    expect(await section().findByRole('heading', { name: '平台类型档「onebot（群）」' })).toBeTruthy();
    expect(section().queryByRole('navigation', { name: '会话设置的层' })).toBeNull();
    fireEvent.click(section().getByRole('link', { name: '换一层' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/settings/session-defaults'));
    expect(await layerList().findByRole('link', { name: 'onebot（群）' })).toBeTruthy();
    expect(section().queryByRole('heading', { name: '平台类型档「onebot（群）」' })).toBeNull();
  });

  it('英文界面：层的称呼与先后说明按英文', async () => {
    const order = SESSION_LAYERS.map(({ name, label }) => ({ name, label: resolveText(label, ['en']) }));
    app = await renderApp(
      '/settings/session-defaults?layer=global',
      handlers(LAYERS, order),
      settingsRest(language(['en'])),
    );
    expect(await section().findByRole('heading', { name: 'Global (plugin config)' })).toBeTruthy();
    expect(
      section().getByText(
        'Session settings take the first layer that has a value, in the order This session, Place, Platform-type profile, Platform profile, Global (plugin config); when no layer sets an item, its own default applies. Changes take effect the next time the setting is used.',
      ),
    ).toBeTruthy();
  });

  it('没取到时写明原因，可以重试，「查看日志」链到提供会话协议的实例的日志', async () => {
    let fail = true;
    app = await renderApp(
      '/settings/session-defaults?layer=global',
      {
        ...handlers(),
        'session/config/layer/get': () => {
          if (fail) throw new Error('设置读不出');
          return { items: ROWS.global };
        },
      },
      settingsRest(),
    );
    const alert = await section().findByRole('alert');
    expect(alert.textContent).toContain('会话默认没取到：设置读不出');
    expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-sessions',
    );
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(await section().findByRole('group', { name: '人设' })).toBeTruthy();
    expect(section().queryByRole('alert')).toBeNull();
  });

  it('配置变动时重取层表与行，单独收到插件变动时只刷新层表', async () => {
    app = await renderApp('/settings/session-defaults?layer=platformType%3Aonebot%3Agroup', handlers(), settingsRest());
    await vi.waitFor(() => expect(requests('session/config/layer/get')).toHaveLength(1));
    act(() => server().notify('session/config/changed', {}));
    await vi.waitFor(() => expect(requests('session/config/layers')).toHaveLength(2));
    await vi.waitFor(() => expect(requests('session/config/layer/get')).toHaveLength(2));
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(requests('session/config/layers')).toHaveLength(3));
    expect(requests('session/config/layer/get')).toHaveLength(2);
  });

  it('可选项依赖另一项的行按这一层的生效值取，依赖的模型没设时按它此刻实际在用的模型', async () => {
    const levels = `/api/models/llm-thinking?dependency=${encodeURIComponent('zz-llm/zz-chat')}`;
    const think = row('think', {
      field: {
        type: 'select',
        label: '深度思考',
        dynamicOptions: 'llm-thinking',
        session: { dependsOn: 'llm', unset: '按模型的默认档' },
      },
      plugin: 'zz-agent',
    });
    app = await renderApp(
      '/settings/session-defaults?layer=global',
      { ...handlers(), 'session/config/layer/get': () => ({ items: [ROWS.global[0], think] }) },
      settingsRest({
        '/api/models/llm': { providers: [] },
        [levels]: { details: [{ value: 'high', label: '高', default: true }] },
      }),
    );
    expect(await settingRow('深度思考').findByText('高（默认）')).toBeTruthy();
    expect(calls(levels)).toHaveLength(1);
  });

  it('功能位 settings 为假：目录里没有「会话默认」', async () => {
    app = await renderApp(
      '/settings',
      { initialize: () => ({ ...INIT, features: { ...INIT.features, settings: false } }) },
      settingsRest(),
    );
    await vi.waitFor(() => expect(sectionNames()).toEqual(['权限', '技能', '外观', '系统']));
  });
});

describe('外观', () => {
  const theme = (name: string, kind: 'dark' | 'light', colors: ThemeFile['colors'] = {}): ThemeFile => ({
    format: THEME_FILE_FORMAT,
    version: THEME_FILE_VERSION,
    name,
    kind,
    colors,
  });
  const fileOf = (content: unknown, name = 'theme.json') =>
    new File([typeof content === 'string' ? content : JSON.stringify(content)], name, { type: 'application/json' });
  const picker = (label: string) => section().getByRole('combobox', { name: label });
  const optionNames = (label: string) => optionsOf(picker(label));
  const applied = () => document.documentElement.dataset.theme;
  const inline = (token: string) => document.documentElement.style.getPropertyValue(token);
  const stored = (key: string) => JSON.parse(localStorage.getItem(`aalis.${key}`) ?? 'null');
  const themeFiles = () => within(section().getByRole('list', { name: '主题文件' }));
  /** 主题文件里的一行：名字开头，写着出处 */
  const fileRow = (name: string, origin = '') =>
    within(
      themeFiles()
        .getAllByRole('listitem')
        .find(item => item.textContent?.startsWith(name) && item.textContent.includes(origin)) as HTMLElement,
    );
  async function importFile(file: File) {
    await act(async () => {
      fireEvent.change(section().getByLabelText('导入主题文件'), { target: { files: [file] } });
    });
  }

  /** 导出：截下交给下载链接的文件 */
  function captureDownloads() {
    const blobs: Array<{ blob: Blob; name: string }> = [];
    const made = stubObjectURLs();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      const blob = made.get(this.getAttribute('href') ?? '');
      if (blob) blobs.push({ blob, name: this.download });
    });
    return blobs;
  }

  it('默认跟随系统：深色用偏中性深色、浅色用偏中性浅色；系统切换时跟着换；选的存在本浏览器', async () => {
    app = await renderApp('/settings/appearance', {}, settingsRest());
    const follow = await section().findByRole('switch', { name: '跟随系统' });
    expect(follow.getAttribute('aria-checked')).toBe('true');
    expect(picker('深色用').textContent).toBe('偏中性深色');
    expect(picker('浅色用').textContent).toBe('偏中性浅色');
    expect(optionNames('深色用')).toEqual(['偏中性深色', '品牌柔和深色', '文档站原色深色', '安静中性深色']);
    await vi.waitFor(() => expect(applied()).toBe('calm-dark'));

    choose(picker('深色用'), '品牌柔和深色');
    expect(applied()).toBe('aalis-dark');
    act(() => viewport.scheme(false));
    expect(applied()).toBe('calm-light');
    choose(picker('浅色用'), '文档站原色浅色');
    expect(applied()).toBe('brand-light');
    expect(stored('appearance')).toMatchObject({ follow: true, dark: 'aalis-dark', light: 'brand-light' });

    fireEvent.click(follow);
    expect(picker('主题').textContent).toBe('文档站原色浅色');
    expect(optionNames('主题')).toHaveLength(8);
    choose(picker('主题'), '安静中性深色');
    act(() => viewport.scheme(true));
    act(() => viewport.scheme(false));
    expect(applied()).toBe('neutral-dark');
    expect(stored('appearance')).toMatchObject({ follow: false, theme: 'neutral-dark' });
  });

  it('界面大小：标准、大、特大三档，默认标准；选了写上 <html data-size>、存进本浏览器，与主题的选择存在同一处、互不冲掉，再打开时照存着的；存着认不出的按标准', async () => {
    const size = () => section().getByRole('combobox', { name: '界面大小' });
    app = await renderApp('/settings/appearance', {}, settingsRest());
    expect((await section().findByRole('combobox', { name: '界面大小' })).textContent).toBe('标准');
    expect(optionsOf(size())).toEqual(['标准', '大', '特大']);
    expect(document.documentElement.dataset.size).toBe('standard');
    choose(size(), '特大');
    expect(document.documentElement.dataset.size).toBe('x-large');
    expect(stored('appearance')).toMatchObject({ follow: true, size: 'x-large' });
    choose(picker('深色用'), '品牌柔和深色');
    expect(stored('appearance')).toMatchObject({ follow: true, dark: 'aalis-dark', size: 'x-large' });
    app.close();

    delete document.documentElement.dataset.size;
    app = await renderApp('/settings/appearance', {}, settingsRest());
    expect((await section().findByRole('combobox', { name: '界面大小' })).textContent).toBe('特大');
    expect(document.documentElement.dataset.size).toBe('x-large');
    app.close();

    localStorage.setItem('aalis.appearance', JSON.stringify({ follow: true, size: 'huge' }));
    app = await renderApp('/settings/appearance', {}, settingsRest());
    expect((await section().findByRole('combobox', { name: '界面大小' })).textContent).toBe('标准');
    expect(document.documentElement.dataset.size).toBe('standard');
  });

  describe('壁纸', () => {
    /** 外壳上写着的图与盖的底色；没设壁纸时是空的 */
    const wallpaper = () => {
      const { style } = document.querySelector('.shell') as HTMLElement;
      const image = style.getPropertyValue('--wallpaper');
      return image ? [image, ...['', 'side-'].map(at => style.getPropertyValue(`--wallpaper-${at}veil`))] : [];
    };
    const UNSAVED = '没有存下：浏览器的存储不可用或满了。这一页先照着用，重新打开或换了界面语言之后变回原来的样子';
    const UNREADABLE = '没有换：浏览器认不出这个文件里的图片';
    const alerts = () =>
      section()
        .queryAllByRole('alert')
        .map(alert => alert.textContent);
    /** 主区盖的与两侧盖的 */
    const veil = (percent: number, side: number) => [`${percent}%`, `${side}%`];
    let decoded = 0;
    /** jsdom 不解码图片：按文件内容定认不认得出 */
    function stubDecode() {
      const made = stubObjectURLs();
      decoded = 0;
      HTMLImageElement.prototype.decode = async function (this: HTMLImageElement) {
        const text = await made.get(this.getAttribute('src') ?? '')?.text();
        decoded++;
        if (!text?.startsWith('图')) throw new DOMException('The source image cannot be decoded.', 'EncodingError');
      };
      onTestFinished(() => {
        Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
      });
      return made;
    }
    /** 选一个文件，等它解码完 */
    async function pick(content: string, start?: Promise<void>) {
      const file = new File([content], 'a.png');
      const bytes = await file.arrayBuffer();
      file.arrayBuffer = () => (start ?? Promise.resolve()).then(() => bytes);
      const input = section().getByLabelText('选择图片');
      if (start) return void fireEvent.change(input, { target: { files: [file] } });
      const before = decoded;
      await act(async () => {
        fireEvent.change(input, { target: { files: [file] } });
        await vi.waitFor(() => expect(decoded).toBe(before + 1));
      });
    }
    const sample = () => section().queryByText('对话里的字这样显示');

    it('选了图片就出样图与显露程度；换主题时图不变；移除后撤掉，不留下图片地址', async () => {
      const made = stubDecode();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('button', { name: '选择图片' });
      expect(wallpaper()).toEqual([]);
      expect(sample()).toBeNull();
      expect(section().queryByRole('combobox', { name: '显露程度' })).toBeNull();

      await pick('图一');
      const [first] = [...made.keys()];
      expect(wallpaper()).toEqual([`url("${first}")`, ...veil(85, 92.5)]);
      expect(sample()?.className).toBe('settings-wallpaper');
      expect(picker('显露程度').textContent).toBe('适中');
      expect(optionsOf(picker('显露程度'))).toEqual(['淡', '适中', '明显']);

      choose(picker('显露程度'), '明显');
      expect(wallpaper()).toEqual([`url("${first}")`, ...veil(75, 87.5)]);
      choose(picker('显露程度'), '淡');
      expect(wallpaper()).toEqual([`url("${first}")`, ...veil(92, 96)]);
      choose(picker('深色用'), '品牌柔和深色');
      expect(wallpaper()).toEqual([`url("${first}")`, ...veil(92, 96)]);
      // 图表与插件页面看根元素的样式认主题：壁纸不写在那里，免得它们当成换了主题
      expect(document.documentElement.getAttribute('style') ?? '').not.toContain('wallpaper');

      await pick('图二');
      const [second, ...rest] = [...made.keys()];
      expect(rest).toEqual([]);
      expect(await made.get(second)?.text()).toBe('图二');
      expect(wallpaper()).toEqual([`url("${second}")`, ...veil(92, 96)]);

      fireEvent.click(section().getByRole('button', { name: '移除壁纸' }));
      expect(wallpaper()).toEqual([]);
      expect([...made.keys()]).toEqual([]);
      expect(sample()).toBeNull();
      expect(document.activeElement).toBe(section().getByRole('button', { name: '选择图片' }));
    });

    it('浏览器认不出的文件不换：写明原因，正在用的留着；再选认得出的或移除，原因收起', async () => {
      const made = stubDecode();
      await stubDatabase(new Map())();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('button', { name: '选择图片' });
      await pick('图一');
      const before = wallpaper();
      await pick('不认识');
      expect(section().getByRole('alert').textContent).toBe('没有换：浏览器认不出这个文件里的图片');
      expect(wallpaper()).toEqual(before);
      expect(made.size).toBe(1);
      await pick('图二');
      expect(section().queryByRole('alert')).toBeNull();
      expect(await made.get(wallpaper()[0]?.slice(5, -2))?.text()).toBe('图二');
      await pick('不认识');
      fireEvent.click(section().getByRole('button', { name: '移除壁纸' }));
      await vi.waitFor(() => expect(section().queryByRole('alert')).toBeNull());
    });

    it('没存下时照常生效、写明没存下，下次打开是原来存着的；存储不可用时同样写明', async () => {
      const made = stubDecode();
      const quota = { full: false };
      const records = new Map<string, unknown>();
      await stubDatabase(records, quota)();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('button', { name: '选择图片' });
      const laid = () => made.get(wallpaper()[0]?.slice(5, -2))?.text();
      await pick('图一');
      expect(section().queryByRole('alert')).toBeNull();
      quota.full = true;
      await pick('图二');
      expect((await section().findByRole('alert')).textContent).toBe(UNSAVED);
      expect(await laid()).toBe('图二');
      app.close();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await vi.waitFor(() => expect(wallpaper()).not.toEqual([]));
      expect(await laid()).toBe('图一');
      fireEvent.click(section().getByRole('button', { name: '移除壁纸' }));
      expect((await section().findByRole('alert')).textContent).toBe(UNSAVED);
      expect(wallpaper()).toEqual([]);

      vi.stubGlobal('indexedDB', undefined);
      await pick('图三');
      await vi.waitFor(() => expect(section().getByRole('alert').textContent).toBe(UNSAVED));
      expect(await laid()).toBe('图三');
    });

    it('没存下写的是铺着的这一张：离开设置页再回来、再选一个认不出的文件都还写着，换上存得下的一张就收起', async () => {
      stubDecode();
      const state = { full: true };
      await stubDatabase(new Map(), state)();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('button', { name: '选择图片' });
      await pick('图一');
      await vi.waitFor(() => expect(alerts()).toEqual([UNSAVED]));
      fireEvent.click(directory().getByRole('link', { name: '系统' }));
      fireEvent.click(directory().getByRole('link', { name: '外观' }));
      expect(alerts()).toEqual([UNSAVED]);
      await pick('不认识');
      expect(alerts()).toEqual([UNREADABLE, UNSAVED]);
      state.full = false;
      await pick('图二');
      expect(alerts()).toEqual([]);
    });

    it('还在存的时候：提示先收起，离开设置页再回来照样写得出没存下；期间选了认不出的文件，原因不被上一张存成的结果盖掉', async () => {
      stubDecode();
      const gate = deferred();
      const state = { full: true, gate: gate.promise };
      await stubDatabase(new Map(), state)();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('button', { name: '选择图片' });
      await pick('不认识');
      expect(alerts()).toEqual([UNREADABLE]);
      await pick('图一');
      expect(alerts()).toEqual([]);
      fireEvent.click(directory().getByRole('link', { name: '系统' }));
      await act(async () => gate.resolve());
      fireEvent.click(directory().getByRole('link', { name: '外观' }));
      await vi.waitFor(() => expect(alerts()).toEqual([UNSAVED]));

      const slow = deferred();
      Object.assign(state, { full: false, gate: slow.promise });
      await pick('图二');
      await pick('不认识');
      expect(alerts()).toEqual([UNREADABLE]);
      await act(async () => slow.resolve());
      await act(async () => {});
      expect(alerts()).toEqual([UNREADABLE]);
    });

    it('先换的一张后存完、没存下，不写到后换的一张上', async () => {
      stubDecode();
      const first = deferred();
      const state = { full: true, gate: first.promise as Promise<void> | undefined };
      await stubDatabase(new Map(), state)();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('button', { name: '选择图片' });
      await pick('图一');
      await act(async () => {});
      state.gate = undefined;
      fireEvent.click(section().getByRole('button', { name: '移除壁纸' }));
      state.full = false;
      await act(async () => {});
      await pick('图二');
      state.full = true;
      await act(async () => first.resolve());
      await act(async () => {});
      expect(alerts()).toEqual([]);
    });

    it('存着的图取回之前选了一个认不出的文件：取回之后照样铺上存着的', async () => {
      const made = stubDecode();
      const release = stubDatabase(new Map([['wallpaper', new Blob(['图一'])]]));
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('button', { name: '选择图片' });
      await pick('不认识');
      await release();
      expect(await made.get(wallpaper()[0]?.slice(5, -2))?.text()).toBe('图一');
      expect(alerts()).toEqual([UNREADABLE]);
    });

    it('取图、读图还没完界面就关了：迟到的不建图片地址，也不存', async () => {
      const made = stubDecode();
      const records = new Map<string, unknown>([['wallpaper', new Blob(['图一'])]]);
      const stored = [...records.values()];
      const release = stubDatabase(records);
      app = await renderApp('/settings/appearance', {}, settingsRest());
      const slow = deferred();
      await section().findByRole('button', { name: '选择图片' });
      await pick('图二', slow.promise);
      app.close();
      await release();
      slow.resolve();
      await vi.waitFor(() => expect(decoded).toBe(1));
      await act(async () => {});
      expect([...made.keys()]).toEqual([]);
      expect([...records.values()]).toEqual(stored);
    });

    it('改显露程度不动存着的图：别的标签页刚换上的不写回旧的，移除了的不存回来', async () => {
      stubDecode();
      const records = new Map<string, unknown>([['wallpaper', new Blob(['图一'])]]);
      await stubDatabase(records)();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('combobox', { name: '显露程度' });
      const other = new Blob(['图二']);
      records.set('wallpaper', other);
      choose(picker('显露程度'), '淡');
      await act(async () => {});
      expect(records.get('wallpaper')).toBe(other);
      records.clear();
      choose(picker('显露程度'), '明显');
      await act(async () => {});
      expect(records.size).toBe(0);
    });

    it('读图期间两个按钮不可用、显露程度照样能改；这时离开设置页，读完照样换上', async () => {
      const made = stubDecode();
      app = await renderApp('/settings/appearance', {}, settingsRest());
      await section().findByRole('button', { name: '选择图片' });
      await pick('图一');
      const slow = deferred();
      await pick('图二', slow.promise);
      const buttons = () =>
        ['选择图片', '移除壁纸'].map(name => section().getByRole<HTMLButtonElement>('button', { name }).disabled);
      expect(buttons()).toEqual([true, true]);
      choose(picker('显露程度'), '明显');
      fireEvent.click(directory().getByRole('link', { name: '系统' }));
      expect(section().queryByRole('button', { name: '选择图片' })).toBeNull();
      await act(async () => {
        slow.resolve();
        await vi.waitFor(() => expect(decoded).toBe(2));
      });
      fireEvent.click(directory().getByRole('link', { name: '外观' }));
      expect(await made.get(wallpaper()[0]?.slice(5, -2))?.text()).toBe('图二');
      expect(wallpaper().slice(1)).toEqual(veil(75, 87.5));
      expect(buttons()).toEqual([false, false]);
    });

    /** 浏览器的图片存储，存着 records；release 之后才打得开。full 时改动照配额不足那样整个撤回，gate 放行之后改动才落定 */
    function stubDatabase(
      records: Map<string, unknown>,
      state: { full: boolean; gate?: Promise<void> } = { full: false },
    ) {
      const opened = deferred();
      const transaction = () => {
        const writes: Array<() => void> = [];
        const current: Record<string, unknown> = {
          error: null,
          objectStore: () => ({
            get: (key: string) => ({ result: records.get(key) }),
            put: (value: unknown, key: string) => ({ result: key, _: writes.push(() => records.set(key, value)) }),
            delete: (key: string) => ({ result: undefined, _: writes.push(() => records.delete(key)) }),
          }),
        };
        void opened.promise.then(async () => {
          if (writes.length > 0 && state.gate) await state.gate;
          const full = state.full && writes.length > 0;
          if (full) current.error = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
          else for (const write of writes) write();
          (current[full ? 'onabort' : 'oncomplete'] as () => void)();
        });
        return current;
      };
      vi.stubGlobal('indexedDB', {
        open() {
          const opening = { result: { transaction, close() {} }, onsuccess: () => {} };
          void opened.promise.then(() => opening.onsuccess());
          return opening;
        },
      });
      return async () => {
        await act(async () => opened.resolve());
        // 开库与取记录各落定一次
        await act(async () => {});
      };
    }

    it('选的图与显露程度存下来：重开页面照旧铺着，移除后重开就没有了；会话区的主区铺，设置的主区不铺', async () => {
      const made = stubDecode();
      const records = new Map<string, unknown>();
      await stubDatabase(records)();
      const reopen = async (path: string) => {
        app?.close();
        app = await renderApp(path, {}, settingsRest());
        await act(async () => {});
        await act(async () => {});
      };
      await reopen('/settings/appearance');
      await pick('图一');
      choose(picker('显露程度'), '明显');
      expect(screen.getByRole('main').hasAttribute('data-wallpaper')).toBe(false);

      await reopen('/');
      expect(screen.getByRole('main').hasAttribute('data-wallpaper')).toBe(true);
      expect(await made.get(wallpaper()[0]?.slice(5, -2))?.text()).toBe('图一');
      expect(wallpaper().slice(1)).toEqual(veil(75, 87.5));

      await reopen('/settings/appearance');
      fireEvent.click(section().getByRole('button', { name: '移除壁纸' }));
      await act(async () => {});
      await reopen('/');
      expect(wallpaper()).toEqual([]);
      expect(records.size).toBe(0);
    });

    it('存着的图打开页面后铺上，显露程度照存着的，认不出的按适中；存着的不是图片时不铺', async () => {
      const made = stubDecode();
      for (const [record, level, expected] of [
        [new Blob(['图']), 'faint', veil(92, 96)],
        [new Blob(['图']), 'toString', veil(85, 92.5)],
        [new Blob(['图']), undefined, veil(85, 92.5)],
        ['图', 'faint', undefined],
        [undefined, 'faint', undefined],
      ] as const) {
        localStorage.setItem('aalis.wallpaperLevel', JSON.stringify(level) ?? '');
        const release = stubDatabase(new Map([['wallpaper', record]]));
        app = await renderApp('/settings/appearance', {}, settingsRest());
        await section().findByRole('button', { name: '选择图片' });
        expect(wallpaper()).toEqual([]);
        await release();
        expect(wallpaper()).toEqual(expected ? [`url("${[...made.keys()][0]}")`, ...expected] : []);
        app.close();
      }
    });

    it('存着的图取回之前已经换过、移除过：以后来的为准', async () => {
      const made = stubDecode();
      for (const remove of [false, true]) {
        const release = stubDatabase(new Map([['wallpaper', new Blob(['旧图'])]]));
        app = await renderApp('/settings/appearance', {}, settingsRest());
        await section().findByRole('button', { name: '选择图片' });
        await pick('图一');
        if (remove) fireEvent.click(section().getByRole('button', { name: '移除壁纸' }));
        await release();
        const [image, ...veils] = wallpaper();
        expect([await made.get(image?.slice(5, -2))?.text(), ...veils]).toEqual(
          remove ? [undefined] : ['图一', ...veil(85, 92.5)],
        );
        app.close();
      }
    });

    it('对比度按最不利的图算（纯黑、纯白）：主区与两侧的正文每一档都够，适中另保住次要字，淡另保住弱化字，主区的链接与状态字', () => {
      const kept: Record<WallpaperLevel, string[]> = {
        strong: ['正文 / 主区', '正文 / 侧栏里的选中行'],
        medium: ['次要字 / 主区', '次要字 / 侧栏', '次要字 / 图标栏'],
        faint: ['弱化字 / 主区', '弱化字 / 侧栏', '链接 / 主区', '危险字 / 主区', '警告字 / 主区', '成功字 / 主区'],
      };
      kept.medium.push(...kept.strong);
      kept.faint.push(...kept.medium);
      const failing = Object.entries(BUILTIN_THEMES).flatMap(([name, { kind, colors }]) =>
        (Object.keys(WALLPAPER_VEILS) as WallpaperLevel[]).flatMap(level =>
          [0, 255].flatMap(pixel => {
            const under = (token: ThemeToken, percent: number) => {
              const channels = [1, 3, 5].map(at => Number.parseInt(colors[token].slice(at, at + 2), 16));
              return `rgb(${channels.map(channel => (channel * percent + pixel * (100 - percent)) / 100).join(' ')})`;
            };
            const issues = themeContrastIssues({
              name,
              kind: kind as ThemeKind,
              colors: {
                ...colors,
                '--color-bg': under('--color-bg', WALLPAPER_VEILS[level]),
                '--color-bg-side': under('--color-bg-side', sideVeil(level)),
                '--color-bg-rail': under('--color-bg-rail', sideVeil(level)),
              },
            }).map(issue => toSource(issue.pair));
            return kept[level].filter(pair => issues.includes(pair)).map(pair => `${name} ${level} ${pixel} ${pair}`);
          }),
        ),
      );
      expect(failing).toEqual([]);
    });
  });

  it('对话：「默认展开原始 JSON」默认关，开关都存进本浏览器，再打开时照存着的', async () => {
    app = await renderApp('/settings/appearance', {}, settingsRest());
    const toggle = () => section().getByRole('switch', { name: '默认展开原始 JSON' });
    await section().findByRole('switch', { name: '默认展开原始 JSON' });
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(stored('rawJson')).toBe(true);
    app.close();
    app = await renderApp('/settings/appearance', {}, settingsRest());
    expect((await section().findByRole('switch', { name: '默认展开原始 JSON' })).getAttribute('aria-checked')).toBe(
      'true',
    );
    fireEvent.click(toggle());
    expect(stored('rawJson')).toBe(false);
    app.close();
    app = await renderApp('/settings/appearance', {}, settingsRest());
    expect((await section().findByRole('switch', { name: '默认展开原始 JSON' })).getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  it('两个同名同类主题后选的先读完，保留后选的颜色', async () => {
    app = await renderApp('/settings/appearance', {});
    const first = deferred<string>();
    const last = deferred<string>();
    for (const data of [first, last]) await importFile(Object.assign(fileOf(''), { text: () => data.promise }));
    const content = (bg: string) => JSON.stringify(theme('同名', 'dark', { '--color-bg': bg }));
    await act(async () => last.resolve(content('#202020')));
    expect(stored('themes')[0].colors['--color-bg']).toBe('#202020');
    await act(async () => first.resolve(content('#101010')));
    expect(stored('themes')[0].colors['--color-bg']).toBe('#202020');
  });

  it('两份主题文件先后导入，后选的先读完，最终两份都应保留', async () => {
    app = await renderApp('/settings/appearance', {}, settingsRest());
    await section().findByLabelText('导入主题文件');
    const first = deferred<string>();
    const second = deferred<string>();
    for (const content of [first, second]) {
      await importFile(Object.assign(fileOf(''), { text: () => content.promise }));
    }
    await act(async () => second.resolve(JSON.stringify(theme('乙', 'dark'))));
    await act(async () => first.resolve(JSON.stringify(theme('甲', 'dark'))));
    expect(section().getByRole('status').textContent).toContain('已导入「乙」');
    expect(
      stored('themes')
        .map((entry: ThemeFile) => entry.name)
        .sort(),
    ).toEqual(['乙', '甲'].sort());
  });

  it('导入：只写了几个令牌的主题按同种类的偏中性补齐，出现在主题文件与选择里，选中后逐个写进令牌；对比度不达标的列出来，仍可使用', async () => {
    app = await renderApp('/settings/appearance', {}, settingsRest());
    await section().findByRole('switch', { name: '跟随系统' });
    await importFile(fileOf(theme('夜读', 'dark', { '--color-bg': '#101012', '--color-text-3': '#333333' })));
    const status = await vi.waitFor(() => section().getByRole('status'));
    expect(status.textContent).toContain('已导入「夜读」');
    expect(status.textContent).toMatch(/弱化字 \/ 主区 [\d.]+（要 4\.5）/);
    expect(fileRow('夜读').getByText('深色，导入')).toBeTruthy();
    expect(optionNames('深色用')).toContain('夜读（导入）');

    choose(picker('深色用'), '夜读（导入）');
    expect(applied()).toBe('imported:dark:夜读');
    expect(inline('--color-bg')).toBe('#101012');
    expect(inline('--color-accent')).toBe(BUILTIN_THEMES['calm-dark'].colors['--color-accent']);
    expect(document.documentElement.style.getPropertyValue('color-scheme')).toBe('dark');
    // 首帧脚本读的：选中的不是内置主题时连同令牌一起存着
    expect(stored('appearance').palettes['imported:dark:夜读'].colors['--color-bg']).toBe('#101012');
    expect(stored('themes')).toHaveLength(1);

    // 换回内置主题：写进去的令牌撤掉
    choose(picker('深色用'), '偏中性深色');
    expect(inline('--color-bg')).toBe('');
    expect(stored('appearance').palettes).toEqual({});
  });

  it('导入被拒：不在令牌表里的名字、不是颜色的值（含 url()）、超出大小上限、不是 JSON，逐条写明原因，什么都不加', async () => {
    app = await renderApp('/settings/appearance', {}, settingsRest());
    await section().findByRole('switch', { name: '跟随系统' });
    const before = themeFiles().getAllByRole('listitem').length;
    const refused = async (file: File, reason: RegExp) => {
      await importFile(file);
      await vi.waitFor(() => expect(section().getByRole('alert').textContent).toMatch(reason));
    };
    await refused(fileOf(theme('坏的', 'dark', { '--color-bogus': '#000000' } as never)), /--color-bogus 不在令牌表里/);
    await refused(
      fileOf(theme('外链', 'dark', { '--color-bg': 'url(https://evil.invalid/x.png)' })),
      /--color-bg 的值不是颜色/,
    );
    await refused(fileOf(`{"name":"${'很'.repeat(20_000)}"}`), /超过 16 KB/);
    await refused(fileOf('{不是 JSON'), /不是 JSON/);
    expect(themeFiles().getAllByRole('listitem')).toHaveLength(before);
    expect(localStorage.getItem('aalis.themes')).toBeNull();
  });

  it('英文界面导入被拒：主题文件的校验原因与界面自己的原因都按英文', async () => {
    app = await renderApp('/settings/appearance', {}, settingsRest(language(['en'])));
    await section().findByRole('switch', { name: 'Follow system' });
    const refused = async (file: File, reasons: string[]) => {
      await act(async () => {
        fireEvent.change(section().getByLabelText('Import a theme file'), { target: { files: [file] } });
      });
      const listed = () => [...section().getByRole('alert').querySelectorAll('li')].map(item => item.textContent);
      await vi.waitFor(() => expect(listed()).toEqual(reasons));
    };
    await refused(fileOf(theme('坏的', 'dark', { '--color-bogus': '#000000', '--color-bg': 'red' } as never)), [
      '--color-bogus isn’t in the token table',
      'The value of --color-bg isn’t a color: red',
    ]);
    await refused(fileOf('{不是 JSON'), ['Not a JSON file']);
  });

  it('内置主题导出再导入后与原主题逐令牌相同；导入的主题可以移除，正在用的回到同深浅的偏中性', async () => {
    const downloads = captureDownloads();
    app = await renderApp('/settings/appearance', {}, settingsRest());
    await section().findByRole('switch', { name: '跟随系统' });
    fireEvent.click(fileRow('品牌柔和浅色').getByRole('button', { name: '导出' }));
    expect(downloads.map(download => download.name)).toEqual(['品牌柔和浅色.json']);
    const exported = JSON.parse(await downloads[0].blob.text()) as ThemeFile;
    expect(exported).toEqual({ ...BUILTIN_THEMES['aalis-light'], name: '品牌柔和浅色' });

    await importFile(fileOf(exported));
    await vi.waitFor(() => expect(section().getByRole('status').textContent).toContain('已导入「品牌柔和浅色」'));
    const entry = stored('themes')[0];
    const parsed = parseTheme(entry);
    expect(parsed.ok && parsed.theme.colors).toEqual(BUILTIN_THEMES['aalis-light'].colors);

    act(() => viewport.scheme(false));
    choose(picker('浅色用'), '品牌柔和浅色（导入）');
    expect(applied()).toBe('imported:light:品牌柔和浅色');
    fireEvent.click(fileRow('品牌柔和浅色', '导入').getByRole('button', { name: '移除' }), { detail: 2 });
    await act(async () => {});
    fireEvent.click(fileRow('品牌柔和浅色', '导入').getByRole('button', { name: '移除' }));
    expect(applied()).toBe('calm-light');
    expect(stored('themes')).toEqual([]);
  });

  it('导出的下载地址过一分钟才撤销：立即撤销时有的浏览器来不及开始下载', async () => {
    const downloads = captureDownloads();
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    app = await renderApp('/settings/appearance', {}, settingsRest());
    await section().findByRole('switch', { name: '跟随系统' });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    fireEvent.click(fileRow('品牌柔和浅色').getByRole('button', { name: '导出' }));
    expect(downloads).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('插件经贡献点提供的主题列在选择里、写明出处；插件停用后它消失，正在用的回到同深浅的偏中性', async () => {
    const dusk: PluginTheme = {
      id: 'zz-themes/dusk',
      instance: 'zz-themes',
      theme: { name: '黄昏', kind: 'dark', colors: { ...BUILTIN_THEMES['calm-dark'].colors, '--color-bg': '#201a18' } },
    };
    let themes = [dusk];
    app = await renderApp('/settings/appearance', {}, settingsRest({ '/api/themes': () => ({ themes }) }));
    await vi.waitFor(() => expect(optionNames('深色用')).toContain('黄昏（主题包）'));
    expect(fileRow('黄昏').getByText('深色，主题包')).toBeTruthy();
    choose(picker('深色用'), '黄昏（主题包）');
    expect(inline('--color-bg')).toBe('#201a18');

    themes = [];
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(applied()).toBe('calm-dark'));
    expect(inline('--color-bg')).toBe('');
    expect(optionNames('深色用')).not.toContain('黄昏（主题包）');
    expect(stored('appearance').palettes).toEqual({});

    themes = [dusk];
    act(() => admin().push({ type: 'plugins.changed' }));
    await vi.waitFor(() => expect(applied()).toBe('plugin:zz-themes/dusk'));
  });

  it('上次选的插件主题：插件主题取回之前先用存着的令牌，页面不先闪成偏中性；取回后插件已不提供它时回到同深浅的偏中性', async () => {
    const dusk = {
      name: '黄昏',
      kind: 'dark',
      colors: { ...BUILTIN_THEMES['calm-dark'].colors, '--color-bg': '#201a18' },
    };
    localStorage.setItem(
      'aalis.appearance',
      JSON.stringify({
        follow: true,
        dark: 'plugin:zz-themes/dusk',
        light: 'calm-light',
        palettes: { 'plugin:zz-themes/dusk': dusk },
      }),
    );
    let release: (body: unknown) => void = () => {};
    const pending = new Promise(resolve => {
      release = resolve;
    });
    app = await renderApp('/settings/appearance', {}, settingsRest({ '/api/themes': () => pending }));
    expect(applied()).toBe('plugin:zz-themes/dusk');
    expect(inline('--color-bg')).toBe('#201a18');

    await act(async () => release({ themes: [] }));
    await vi.waitFor(() => expect(applied()).toBe('calm-dark'));
    expect(inline('--color-bg')).toBe('');
    expect(stored('appearance')).toMatchObject({ dark: 'plugin:zz-themes/dusk', palettes: {} });
  });

  it('插件的设置页、主题与布局记录没取到：各写一行原因，可以重试，「查看日志」链到提供界面的实例的日志', async () => {
    let fail = true;
    const failing = (ok: unknown) => () => (fail ? Response.json({ error: '存储服务不在' }, { status: 500 }) : ok);
    app = await renderApp(
      '/settings/appearance',
      {},
      settingsRest(
        {
          '/api/pages': failing({ pages: [SETTINGS_PAGE] }),
          '/api/themes': failing({ themes: [] }),
          '/api/layout': failing({ pinned: [], panelTabs: hostTabs() }),
        },
        [SESSIONS, THEMES, plugin('zz-ui', { self: true })],
      ),
    );
    const titles = () =>
      section()
        .queryAllByRole('alert')
        .map(alert => alert.textContent?.split('：')[0]);
    await vi.waitFor(() => expect(titles()).toEqual(['插件提供的主题没取到', '布局记录没取到', '布局记录没取到']));
    const pagesError = await directory().findByRole('alert');
    expect(pagesError.textContent).toContain('插件的设置页没取到：存储服务不在');
    const alerts = section().getAllByRole('alert');
    for (const alert of [pagesError, ...alerts]) {
      expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
        '/health/logs?plugin=zz-ui',
      );
    }
    fail = false;
    fireEvent.click(within(alerts[0]).getByRole('button', { name: '重试' }));
    fireEvent.click(within(alerts[1]).getByRole('button', { name: '重试' }));
    await vi.waitFor(() => expect(titles()).toEqual([]));
    expect(await directory().findByRole('link', { name: '权限' })).toBeTruthy();
    expect(directory().queryByRole('alert')).toBeNull();
    expect(section().getByRole('list', { name: '会话面板标签' })).toBeTruthy();
  });

  it('快捷栏：已固定的页面按顺序列出，可以上移、下移、取消固定；所属插件没启用的标「未启用」', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    const BOARD_PAGE: DeclarativePageView = { ...NOTES, key: 'board', title: '看板', placement: 'plugin' };
    const layout = layoutStore({
      pinned: [refOf(BOARD_PAGE), { instance: 'zz-gone', pageKey: 'stats' }],
    });
    app = await renderApp(
      '/settings/appearance',
      {},
      settingsRest({
        '/api/pages': { pages: [BOARD_PAGE] },
        '/api/layout': (request: FakeRequest) => layout.route(request),
      }),
    );
    const list = within(await section().findByRole('list', { name: '快捷栏' }));
    expect(scroll.mock.contexts).not.toContain(section().getByRole('region', { name: '快捷栏' }));
    const items = () => list.getAllByRole('listitem').map(item => item.firstElementChild?.textContent);
    expect(items()).toEqual(['看板', 'zz-gone（stats）未启用']);
    const first = within(list.getAllByRole('listitem')[0]);
    expect((first.getByRole('button', { name: '上移' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(first.getByRole('button', { name: '下移' }));
    await vi.waitFor(() => expect(items()[0]).toMatch(/^zz-gone/));
    fireEvent.click(within(list.getAllByRole('listitem')[1]).getByRole('button', { name: '取消固定' }), { detail: 2 });
    await act(async () => {});
    fireEvent.click(within(list.getAllByRole('listitem')[1]).getByRole('button', { name: '取消固定' }));
    await vi.waitFor(() => expect(items()).toHaveLength(1));
    const ops = restCalls()
      .filter(call => call.path === '/api/layout' && call.method === 'POST')
      .map(call => call.body);
    expect(ops).toEqual([
      { op: 'move-down', page: refOf(BOARD_PAGE) },
      { op: 'unpin', page: refOf(BOARD_PAGE) },
    ]);
  });

  it('会话面板标签：宿主标签与插件标签按记录的顺序，可以上移、下移、显示、隐藏；插件标签另可移出，没启用的标「未启用」、不能再显示', async () => {
    const GONE = { instance: 'zz-gone', pageKey: 'files' };
    const layout = layoutStore({
      panelTabs: [
        hostTab('plan'),
        hostTab('settings', false),
        hostTab('usage'),
        pageTab(NOTES),
        { tab: GONE, open: false },
      ],
    });
    app = await renderApp(
      '/settings/appearance',
      {},
      settingsRest({
        '/api/pages': { pages: [NOTES] },
        '/api/layout': (request: FakeRequest) => layout.route(request),
      }),
    );
    const list = within(await section().findByRole('list', { name: '会话面板标签' }));
    const rowOf = (name: string) =>
      within(list.getAllByRole('listitem').find(item => item.textContent?.startsWith(name)) as HTMLElement);
    expect(list.getAllByRole('listitem').map(item => item.firstElementChild?.textContent)).toEqual([
      '计划',
      '设置',
      '用量',
      '笔记',
      'zz-gone（files）未启用',
    ]);
    expect(rowOf('计划').queryByRole('button', { name: '移出' })).toBeNull();
    expect(rowOf('设置').getByRole('switch', { name: '显示设置' }).getAttribute('aria-checked')).toBe('false');
    expect((rowOf('zz-gone').getByRole('switch', { name: '显示zz-gone（files）' }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.click(rowOf('设置').getByRole('switch', { name: '显示设置' }));
    await vi.waitFor(() =>
      expect(rowOf('设置').getByRole('switch', { name: '显示设置' }).getAttribute('aria-checked')).toBe('true'),
    );
    fireEvent.click(rowOf('笔记').getByRole('button', { name: '上移' }));
    fireEvent.click(rowOf('计划').getByRole('button', { name: '下移' }));
    fireEvent.click(rowOf('笔记').getByRole('switch', { name: '显示笔记' }));
    fireEvent.click(rowOf('zz-gone').getByRole('button', { name: '移出' }), { detail: 2 });
    await act(async () => {});
    fireEvent.click(rowOf('zz-gone').getByRole('button', { name: '移出' }));
    await vi.waitFor(() => expect(list.getAllByRole('listitem')).toHaveLength(4));
    const ops = restCalls()
      .filter(call => call.path === '/api/layout' && call.method === 'POST')
      .map(call => call.body);
    expect(ops).toEqual([
      { op: 'open-tab', tab: { host: 'settings' } },
      { op: 'tab-up', tab: refOf(NOTES) },
      { op: 'tab-down', tab: { host: 'plan' } },
      { op: 'close-tab', tab: refOf(NOTES) },
      { op: 'remove-tab', tab: GONE },
    ]);
  });
});

describe('系统', () => {
  const SCHEMA = {
    'zz-text': { type: 'string', label: '示例文本', default: 'Aalis' },
    logLevel: {
      type: 'select',
      label: '日志等级',
      default: 'info',
      options: [
        { label: 'info', value: 'info' },
        { label: 'debug', value: 'debug' },
      ],
    },
  };
  const SERVICES = {
    services: {
      llm: {
        providers: [
          { contextId: 'zz-llm-b', displayName: '备用模型', priority: 0, exclusive: false },
          { contextId: 'zz-llm-a', displayName: '主模型', priority: 0, exclusive: false },
        ],
        preferred: 'zz-llm-b',
      },
      memory: { providers: [{ contextId: 'zz-memory', priority: 0, exclusive: false }], preferred: null },
    },
  };
  const settingRow = (label: string) => within(section().getByRole('group', { name: label }));

  function systemRest(extra: FakeRest = {}) {
    let config: Record<string, unknown> = { 'zz-text': 'Bot' };
    return settingsRest({
      '/api/config': (request: FakeRequest) => {
        if (request.method === 'PUT') {
          const body = request.body as Record<string, unknown>;
          for (const [key, value] of Object.entries(body)) {
            if (value === null) delete config[key];
            else config[key] = value;
          }
          config = { ...config };
          const restartNeeded = 'logLevel' in body;
          return { ok: true, message: '已保存', restartNeeded };
        }
        return { config, schema: SCHEMA, restartKeys: ['logLevel'], dataDir: '/srv/zz-bot/data' };
      },
      '/api/services': SERVICES,
      '/api/services/llm/prefer': { ok: true },
      '/api/restart': { ok: true, message: '正在重启应用' },
      ...extra,
    });
  }

  it('宿主配置每行写生效值、来源（配置文件、默认）与要重启的键；数据目录写出来', async () => {
    app = await renderApp('/settings/system', {}, systemRest());
    await section().findByRole('group', { name: '示例文本' });
    expect(settingRow('示例文本').getByText('Bot')).toBeTruthy();
    expect(settingRow('示例文本').getByText('配置文件')).toBeTruthy();
    expect(settingRow('示例文本').queryByText('重启后生效')).toBeNull();
    expect(settingRow('日志等级').getByText('info')).toBeTruthy();
    expect(settingRow('日志等级').getByText('默认')).toBeTruthy();
    expect(settingRow('日志等级').getByText('重启后生效')).toBeTruthy();
    expect(section().getByText('/srv/zz-bot/data')).toBeTruthy();
  });

  it('英文界面：目录、宿主配置的来源与生效时机、数据目录按英文', async () => {
    app = await renderApp('/settings/system', {}, systemRest(language(['en'])));
    await section().findByRole('group', { name: '示例文本' });
    expect(
      within(screen.getByRole('navigation', { name: 'Settings' }))
        .getAllByRole('link')
        .map(link => link.textContent),
    ).toEqual(['Session defaults', '权限', '技能', 'Appearance', 'System']);
    expect(settingRow('示例文本').getByText('Config file')).toBeTruthy();
    expect(settingRow('日志等级').getByText('Default')).toBeTruthy();
    expect(settingRow('日志等级').getByText('Applies after restart')).toBeTruthy();
    expect(section().getByRole('region', { name: 'Data directory' })).toBeTruthy();
  });

  it('改要重启的键：只送这一个键，保存后出「重启以生效」与重启按钮；改别的键不出；恢复默认与选空的一项送 null', async () => {
    app = await renderApp('/settings/system', {}, systemRest());
    await section().findByRole('group', { name: '示例文本' });
    fireEvent.click(settingRow('示例文本').getByRole('button', { name: /示例文本/ }));
    const box = settingRow('示例文本').getByRole('textbox', { name: '示例文本' });
    fireEvent.change(box, { target: { value: 'Aalis Two' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await vi.waitFor(() =>
      expect(calls('/api/config', 'PUT').map(call => call.body)).toEqual([{ 'zz-text': 'Aalis Two' }]),
    );
    expect(section().queryByRole('button', { name: '重启' })).toBeNull();

    fireEvent.click(settingRow('日志等级').getByRole('button', { name: /日志等级/ }));
    choose(settingRow('日志等级').getByRole('combobox', { name: '日志等级' }), 'debug');
    await vi.waitFor(() => expect(calls('/api/config', 'PUT').at(-1)?.body).toEqual({ logLevel: 'debug' }));
    expect((await section().findByRole('status')).textContent).toContain('重启以生效');
    fireEvent.click(section().getByRole('button', { name: '重启' }));
    await vi.waitFor(() => expect(calls('/api/restart', 'POST')).toHaveLength(1));

    fireEvent.click(settingRow('示例文本').getByRole('button', { name: '恢复默认' }));
    await vi.waitFor(() => expect(calls('/api/config', 'PUT').at(-1)?.body).toEqual({ 'zz-text': null }));

    // 选空的一项与「恢复默认」一样写 null
    await vi.waitFor(() => expect(settingRow('日志等级').getByText('debug')).toBeTruthy());
    fireEvent.click(settingRow('日志等级').getByRole('button', { name: /日志等级/ }));
    choose(settingRow('日志等级').getByRole('combobox', { name: '日志等级' }), '不选');
    await vi.waitFor(() => expect(calls('/api/config', 'PUT').at(-1)?.body).toEqual({ logLevel: null }));
  });

  it('服务偏好：有几个提供者的服务列出来，写当前用的与来源；改选送偏好，恢复默认清除偏好；只有一个提供者的不列', async () => {
    app = await renderApp('/settings/system', {}, systemRest({ '/api/services/llm/prefer': { ok: true } }));
    const llm = within(await section().findByRole('group', { name: 'llm' }));
    expect(llm.getByText('备用模型')).toBeTruthy();
    expect(llm.getByText('服务偏好')).toBeTruthy();
    expect(section().queryByRole('group', { name: 'memory' })).toBeNull();

    fireEvent.click(llm.getByRole('button', { name: /llm/ }));
    choose(llm.getByRole('combobox', { name: 'llm' }), '主模型');
    await vi.waitFor(() =>
      expect(calls('/api/services/llm/prefer', 'POST').map(call => call.body)).toEqual([{ contextId: 'zz-llm-a' }]),
    );
    const reset = llm.getByRole('button', { name: '恢复默认' }) as HTMLButtonElement;
    await vi.waitFor(() => expect(reset.disabled).toBe(false));
    fireEvent.click(reset);
    await vi.waitFor(() => expect(calls('/api/services/llm/prefer', 'DELETE')).toHaveLength(1));
  });

  it('模型服务的偏好（全局偏好）照常列成一行：标题生成、摘要等没设本插件偏好的插件用它', async () => {
    app = await renderApp('/settings/system', {}, systemRest());
    const llm = within(await section().findByRole('group', { name: 'llm' }));
    expect(llm.getByText('备用模型')).toBeTruthy();
    expect(section().queryByText(/会话默认/)).toBeNull();
    expect(requests('session/config/layer/get')).toEqual([]);
  });

  it('宿主配置没取到：写明原因、可以重试，「查看日志」链到提供界面的实例的日志', async () => {
    let fail = true;
    const rest = systemRest();
    const config = rest['/api/config'];
    app = await renderApp(
      '/settings/system',
      {},
      {
        ...rest,
        '/api/plugins': { plugins: [SESSIONS, plugin('zz-ui', { self: true })], secretRefCounts: {} },
        '/api/config': (request: FakeRequest) =>
          fail
            ? Response.json({ error: '配置文件读不出' }, { status: 500 })
            : (config as (request: FakeRequest) => unknown)(request),
      },
    );
    const alert = await section().findByRole('alert');
    expect(alert.textContent).toContain('宿主配置没取到');
    expect(alert.textContent).toContain('配置文件读不出');
    expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-ui',
    );
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(await section().findByRole('group', { name: '示例文本' })).toBeTruthy();
  });
  it('服务列表没取到：写明原因，可以重试，「查看日志」链到提供界面的实例的日志', async () => {
    let fail = true;
    app = await renderApp(
      '/settings/system',
      {},
      systemRest({
        '/api/plugins': { plugins: [SESSIONS, plugin('zz-ui', { self: true })], secretRefCounts: {} },
        '/api/services': () => (fail ? Response.json({ error: '服务表读不出' }, { status: 500 }) : SERVICES),
      }),
    );
    const alert = await section().findByRole('alert');
    expect(alert.textContent).toContain('服务列表没取到：服务表读不出');
    expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-ui',
    );
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(await section().findByRole('group', { name: 'llm' })).toBeTruthy();
  });

  describe('登录口令', () => {
    /** 带加号：登录链接里要转义 */
    const TOKEN = 'zz-token-old+placeholder';
    const NEXT = 'zz-token-new-placeholder';
    const FIXED = 'zz-fixed-token-placeholder-0000000000';
    const block = async () => within(await section().findByRole('region', { name: '登录口令' }));

    /**
     * 口令的几条路由：换新与改成固定之后 GET 交回新的。fixed.error 在时改成固定回这个错误；hold 给出时换新与改成固定都等它
     * 交回的落定才回
     */
    function tokenRest(mode = 'persist', fixed: { error?: string } = {}, hold?: () => Promise<void>) {
      let current = { token: TOKEN, mode };
      return systemRest({
        '/api/auth/token': () => current,
        '/api/auth/token/regenerate': async () => {
          await hold?.();
          current = { token: NEXT, mode };
          return current;
        },
        '/api/auth/token/fixed': async (request: FakeRequest) => {
          await hold?.();
          if (fixed.error) return Response.json({ error: fixed.error }, { status: 400 });
          current = { token: (request.body as { token: string }).token.trim(), mode: 'fixed' };
          return current;
        },
      });
    }

    it('口令默认遮着，点「显示口令」才显示；写明口令模式与它的意思；二维码是带口令的登录链接', async () => {
      app = await renderApp('/settings/system', {}, tokenRest());
      const token = await block();
      expect(token.getByText('随机生成，存起来，重启沿用')).toBeTruthy();
      expect(token.queryByText(TOKEN)).toBeNull();
      fireEvent.click(token.getByRole('button', { name: '显示口令' }));
      expect(token.getByText(TOKEN)).toBeTruthy();
      fireEvent.click(token.getByRole('button', { name: '隐藏口令' }));
      expect(token.queryByText(TOKEN)).toBeNull();

      expect(token.queryByRole('img', { name: '登录二维码' })).toBeNull();
      fireEvent.click(token.getByRole('button', { name: '登录二维码' }));
      const qr = token.getByRole('img', { name: '登录二维码' });
      expect(qr.querySelector('path')?.getAttribute('d')).toMatch(/^M/);
      expect(token.getByText(`${location.origin}/?token=zz-token-old%2Bplaceholder`)).toBeTruthy();
      // 深的模块落在浅的底上：深色主题里两种颜色对调
      const figure = () => qr.closest('figure') as HTMLElement;
      expect(figure().hasAttribute('data-swap')).toBe(true);
      act(() => viewport.scheme(false));
      expect(figure().hasAttribute('data-swap')).toBe(false);
    });

    it('回应不是预期的形状：写明原因', async () => {
      app = await renderApp('/settings/system', {}, systemRest({ '/api/auth/token': { token: TOKEN, mode: 'zz' } }));
      expect((await (await block()).findByRole('alert')).textContent).toContain('登录口令的回应不是预期的形状');
    });

    it('换新：确认之后换，回执已带上新口令的登录 cookie、不再另外登录，显示的是新口令', async () => {
      app = await renderApp('/settings/system', {}, tokenRest());
      const token = await block();
      fireEvent.click(token.getByRole('button', { name: '换新' }));
      const dialog = screen.getByRole('dialog', { name: '换新登录口令？' });
      expect(dialog.textContent).toContain('旧口令立即失效');
      fireEvent.click(within(dialog).getByRole('button', { name: '换新' }));
      fireEvent.click(token.getByRole('button', { name: '显示口令' }));
      await vi.waitFor(() => expect(token.getByText(NEXT)).toBeTruthy());
      expect(calls('/api/auth/token/regenerate', 'POST')).toHaveLength(1);
      expect(calls('/api/auth/login', 'POST')).toEqual([]);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('改成固定：送去掉两头空白的口令，回执已带上它的登录 cookie、不再另外登录；固定口令下没有「换新」，写明要换就再改一个固定口令', async () => {
      app = await renderApp('/settings/system', {}, tokenRest());
      const token = await block();
      const submit = token.getByRole('button', { name: '改成固定口令' }) as HTMLButtonElement;
      expect(submit.disabled, '没写时不能改').toBe(true);
      fireEvent.change(token.getByLabelText('固定口令'), { target: { value: ` ${FIXED} ` } });
      fireEvent.click(submit);
      await vi.waitFor(() => expect(token.getByText('配置里写定的固定口令')).toBeTruthy());
      expect(calls('/api/auth/token/fixed', 'POST').map(call => call.body)).toEqual([{ token: FIXED }]);
      expect(calls('/api/auth/login', 'POST')).toEqual([]);
      expect((token.getByLabelText('固定口令') as HTMLInputElement).value).toBe('');
      expect(token.queryByRole('button', { name: '换新' })).toBeNull();
      expect(token.getByText(/要换就再改一个固定口令/)).toBeTruthy();
    });

    it('换着的时候两个按钮都按不了', async () => {
      let release = () => {};
      const hold = () =>
        new Promise<void>(resolve => {
          release = resolve;
        });
      app = await renderApp('/settings/system', {}, tokenRest('persist', {}, hold));
      const token = await block();
      const button = (name: string) => token.getByRole('button', { name }) as HTMLButtonElement;
      fireEvent.change(token.getByLabelText('固定口令'), { target: { value: FIXED } });
      fireEvent.click(button('换新'));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '换新' }));
      await vi.waitFor(() => expect(calls('/api/auth/token/regenerate', 'POST')).toHaveLength(1));
      expect([button('换新').disabled, button('改成固定口令').disabled]).toEqual([true, true]);
      release();
      await vi.waitFor(() => expect(button('换新').disabled).toBe(false));

      fireEvent.change(token.getByLabelText('固定口令'), { target: { value: FIXED } });
      fireEvent.click(button('改成固定口令'));
      await vi.waitFor(() => expect(calls('/api/auth/token/fixed', 'POST')).toHaveLength(1));
      expect([button('换新').disabled, button('改成固定口令').disabled]).toEqual([true, true]);
      release();
    });

    it('改不成：写明原因，口令与输入都留着；再改成了原因就去掉', async () => {
      const fixed = { error: 'fixedToken 至少要 32 个字符（现在 5 个）' as string | undefined };
      app = await renderApp('/settings/system', {}, tokenRest('persist', fixed));
      const token = await block();
      fireEvent.change(token.getByLabelText('固定口令'), { target: { value: 'short' } });
      fireEvent.click(token.getByRole('button', { name: '改成固定口令' }));
      expect((await token.findByRole('alert')).textContent).toContain('至少要 32 个字符');
      expect((token.getByLabelText('固定口令') as HTMLInputElement).value).toBe('short');
      fixed.error = undefined;
      fireEvent.change(token.getByLabelText('固定口令'), { target: { value: FIXED } });
      fireEvent.click(token.getByRole('button', { name: '改成固定口令' }));
      await vi.waitFor(() => expect(token.getByText('配置里写定的固定口令')).toBeTruthy());
      expect(token.queryByRole('alert')).toBeNull();
    });
  });

  it('保存之后重取宿主配置失败：写「宿主配置没刷新成功」与原因，可以重试，重试成功后显示新值', async () => {
    let failGet = false;
    const rest = systemRest();
    const config = rest['/api/config'] as (request: FakeRequest) => unknown;
    app = await renderApp(
      '/settings/system',
      {},
      {
        ...rest,
        '/api/plugins': { plugins: [SESSIONS, plugin('zz-ui', { self: true })], secretRefCounts: {} },
        '/api/config': (request: FakeRequest) => {
          if (request.method === 'GET' && failGet) return Response.json({ error: '配置文件读不出' }, { status: 500 });
          if (request.method === 'PUT') failGet = true;
          return config(request);
        },
      },
    );
    await section().findByRole('group', { name: '示例文本' });
    fireEvent.click(settingRow('示例文本').getByRole('button', { name: /示例文本/ }));
    const box = settingRow('示例文本').getByRole('textbox', { name: '示例文本' });
    fireEvent.change(box, { target: { value: 'Aalis Two' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const alert = await section().findByRole('alert');
    expect(alert.textContent).toContain('宿主配置没刷新成功：配置文件读不出');
    expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-ui',
    );
    failGet = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    await vi.waitFor(() => expect(settingRow('示例文本').getByText('Aalis Two')).toBeTruthy());
    expect(section().queryByRole('alert')).toBeNull();
  });
});

it('已切到平台档时，全局层的迟到保存回执不改变平台档', async () => {
  const items = (value: string) => [
    row('人设', {
      value,
      effective: value,
      source: 'global',
      field: { type: 'string', label: '人设', default: '初始' },
    }),
  ];
  app = await renderApp(
    '/settings/session-defaults?layer=global',
    {
      'session/config/layers': () => ({
        order: LAYER_ORDER,
        layers: [{ layer: { scope: 'global' } }, { layer: { scope: 'platform', platform: 'webui' } }],
      }),
      'session/config/layer/get': ({ layer }) =>
        layer.scope === 'global'
          ? { items: items('全局自定') }
          : { items: [row('人设', { value: '平台自定', effective: '平台自定', source: 'platform' })] },
    },
    settingsRest(),
  );
  fireEvent.click(await section().findByRole('button', { name: '恢复默认' }));
  expect(requests('session/config/layer/update')).toHaveLength(1);
  fireEvent.click(section().getByRole('link', { name: 'webui' }));
  await section().findByText('平台自定');
  await act(async () => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/layer/update', { items: items('初始') }));
  expect(app.where()).toContain('platform');
  expect(section().getByRole('group', { name: '人设' }).textContent).toContain('平台自定');
});

it.each(['点击恢复默认', '离开整行'])('编辑后焦点移到恢复按钮，%s 时只写一次对应的值', async action => {
  const item = row('人设', {
    value: '原来',
    effective: '原来',
    source: 'global',
    field: { type: 'string', label: '人设', default: '初始' },
  });
  app = await renderApp(
    '/settings/session-defaults?layer=global',
    {
      'session/config/layer/get': () => ({ items: [item] }),
    },
    settingsRest(),
  );
  fireEvent.click(await section().findByText('原来'));
  const field = section().getByDisplayValue('原来');
  fireEvent.change(field, { target: { value: '不要写入' } });
  fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
  expect(section().getByDisplayValue('不要写入')).toBe(field);
  const reset = section().getByRole('button', { name: '恢复默认' });
  if (action === '点击恢复默认') {
    expect(fireEvent.mouseDown(reset)).toBe(false);
    act(() => reset.focus());
    fireEvent.mouseUp(reset);
    fireEvent.click(reset);
  } else {
    act(() => reset.focus());
    expect(requests('session/config/layer/update')).toHaveLength(0);
    act(() => reset.blur());
  }
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 0)));
  expect(requests('session/config/layer/update')).toMatchObject([
    { value: action === '点击恢复默认' ? null : '不要写入' },
  ]);
});

it('选择框的列表开着时点别处：列表关掉，这一行也收起', async () => {
  const item = row('模式', {
    value: 'a',
    effective: 'a',
    source: 'global',
    field: {
      type: 'select',
      label: '模式',
      options: [
        { value: 'a', label: '甲' },
        { value: 'b', label: '乙' },
      ],
    },
  });
  app = await renderApp(
    '/settings/session-defaults?layer=global',
    { 'session/config/layer/get': () => ({ items: [item] }) },
    settingsRest(),
  );
  fireEvent.click(await section().findByText('甲'));
  fireEvent.click(section().getByRole('combobox', { name: '模式' }));
  expect(document.activeElement).toBe(screen.getByRole('listbox'));
  // 按下时浏览器先发 pointerdown，再让有焦点的元素失焦（jsdom 不做后一步，这里补上）
  fireEvent.pointerDown(document.body);
  act(() => (document.activeElement as HTMLElement).blur());
  fireEvent.pointerUp(document.body);
  fireEvent.click(document.body);
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 5)));
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(section().queryByRole('combobox', { name: '模式' })).toBeNull();
  expect(section().getByText('甲')).toBeTruthy();
});

describe('正在改一行时点它下面的开关：点击发完之前下面的东西不挪走', () => {
  const items = [
    row('模式', {
      value: 'a',
      effective: 'a',
      source: 'global',
      field: { type: 'select', label: '模式', options: [{ value: 'a', label: '甲' }] },
    }),
    row('人设', { value: '原来', effective: '原来', source: 'global', field: { type: 'string', label: '人设' } }),
    row('开关', { value: true, effective: true, source: 'global', field: { type: 'boolean', label: '开关' } }),
  ];
  const group = (label: string) => within(section().getByRole('group', { name: label }));
  const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 5)));
  const blur = () => act(() => (document.activeElement as HTMLElement).blur());
  const toggle = () => section().getByRole('switch', { name: '开关' });

  const open = async (update: () => SessionMethodResult<'session/config/layer/update'>) => {
    app = await renderApp(
      '/settings/session-defaults?layer=global',
      { 'session/config/layer/get': () => ({ items }), 'session/config/layer/update': update },
      settingsRest(),
    );
    await section().findByText('原来');
  };
  /** 点下去：jsdom 不随按下换焦点，这里补上。鼠标是按下就换；触屏抬手之后补发 mousedown 时才换 */
  const press = async (pointerType: string) => {
    fireEvent.pointerDown(toggle(), { pointerType });
    if (pointerType === 'mouse') blur();
    await settle();
    if (pointerType === 'mouse') return;
    fireEvent.pointerUp(toggle(), { pointerType });
    fireEvent.mouseDown(toggle());
    blur();
    await settle();
  };
  const finish = async (pointerType: string) => {
    if (pointerType === 'mouse') fireEvent.pointerUp(toggle(), { pointerType });
    fireEvent.mouseUp(toggle());
    fireEvent.click(toggle());
    await settle();
  };

  it.each([
    ['mouse', '选择'],
    ['mouse', '没改过的文字'],
    ['mouse', '改过的文字'],
    ['touch', '选择'],
    ['touch', '没改过的文字'],
    ['touch', '改过的文字'],
  ])('%s 点下去，开着的是%s：点完才收起', async (pointerType, kind) => {
    await open(() => ({ items }));
    const label = kind === '选择' ? '模式' : '人设';
    fireEvent.click(section().getByText(kind === '选择' ? '甲' : '原来'));
    const control = () => group(label).queryByRole(kind === '选择' ? 'combobox' : 'textbox');
    if (kind === '改过的文字') fireEvent.change(control() as HTMLElement, { target: { value: '新的' } });

    await press(pointerType);
    expect(requests('session/config/layer/update'), '改的当场就存').toHaveLength(kind === '改过的文字' ? 1 : 0);
    expect(control(), '点击之前').toBeTruthy();
    await finish(pointerType);
    expect(control(), '点击之后').toBeNull();
  });

  it('写进去了、只是没落盘：那一句等点完才写出来', async () => {
    await open(() => ({ items, unsaved: '没写进配置文件' }));
    fireEvent.click(section().getByText('原来'));
    fireEvent.change(group('人设').getByRole('textbox'), { target: { value: '新的' } });
    await press('mouse');
    expect(section().queryByText('没写进配置文件'), '点击之前').toBeNull();
    fireEvent.pointerUp(document.body);
    fireEvent.click(document.body);
    await settle();
    expect(section().getByText('没写进配置文件'), '点击之后').toBeTruthy();
  });

  it('写不进去的原因等点完才写出来，下一次再存时也等点完才撤走', async () => {
    let fail = true;
    await open(() => {
      if (fail) throw new Error('不许写');
      return { items };
    });
    fireEvent.click(section().getByText('原来'));
    const box = () => group('人设').getByRole('textbox');
    const reasons = () => group('人设').queryAllByRole('alert').length;
    fireEvent.change(box(), { target: { value: '新的' } });
    await press('mouse');
    expect(reasons(), '点击之前').toBe(0);
    await finish('mouse');
    expect(reasons(), '点击之后').toBe(1);

    fail = false;
    act(() => box().focus());
    fireEvent.change(box(), { target: { value: '更新的' } });
    await press('mouse');
    expect(reasons(), '点击之前').toBe(1);
    await finish('mouse');
    expect(reasons(), '点击之后').toBe(0);
  });

  it('在输入框里按出右键菜单粘贴（收不到松开），回车存下照样收起', async () => {
    await open(() => ({ items }));
    fireEvent.click(section().getByText('原来'));
    const box = group('人设').getByRole('textbox');
    fireEvent.pointerDown(box);
    fireEvent.contextMenu(box);
    fireEvent.change(box, { target: { value: '粘贴进来的' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await settle();
    expect(requests('session/config/layer/update')).toHaveLength(1);
    expect(group('人设').queryByRole('textbox')).toBeNull();
  });
});

it('保存固定口令时锁定输入，成功后清空已提交的内容', async () => {
  const saved = deferred<void>();
  let current = { token: 'zz-before-placeholder', mode: 'persist' };
  app = await renderApp(
    '/settings/system',
    {},
    {
      '/api/config': { config: {}, schema: {}, restartKeys: [] },
      '/api/auth/token': () => current,
      '/api/auth/token/fixed': async () => {
        await saved.promise;
        current = { token: 'zz-first-placeholder'.repeat(2), mode: 'fixed' };
        return current;
      },
    },
  );
  const field = await screen.findByLabelText<HTMLInputElement>('固定口令');
  fireEvent.change(field, { target: { value: 'zz-first-placeholder'.repeat(2) } });
  fireEvent.click(screen.getByRole('button', { name: '改成固定口令' }));
  expect(restCalls().some(call => call.path === '/api/auth/token/fixed')).toBe(true);
  expect(field.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '换新' }).disabled).toBe(true);
  await act(async () => saved.resolve());
  await screen.findByText('配置里写定的固定口令');
  expect(field.value).toBe('');
});

it('一次挂载从一份外观记录恢复固定主题和字号', async () => {
  const key = 'aalis.appearance';
  localStorage.setItem(key, JSON.stringify({ follow: false, theme: 'brand-light', kind: 'light', size: 'large' }));
  const read = vi.spyOn(Storage.prototype, 'getItem');
  app = await renderApp('/settings/appearance', {});
  expect(document.documentElement.dataset.theme).toBe('brand-light');
  expect(document.documentElement.dataset.size).toBe('large');
  expect(read.mock.calls.filter(([name]) => name === key)).toHaveLength(1);
});

it('同插件的两个实例应在服务偏好中可以分辨', async () => {
  const providers = ['demo:a', 'demo:b'].map(contextId => ({
    contextId,
    displayName: '示例提供者',
    label: contextId,
    priority: 0,
    exclusive: false,
  }));
  app = await renderApp(
    '/settings/system',
    {},
    {
      '/api/config': { config: {}, schema: {}, restartKeys: [], dataDir: '/example' },
      '/api/services': { services: { llm: { providers, preferred: null } } },
    },
  );
  fireEvent.click(await screen.findByRole('button', { name: /llm/ }));
  expect(optionsOf(screen.getByRole('combobox', { name: 'llm' }))).toEqual([
    '不选',
    '示例提供者（demo:a）',
    '示例提供者（demo:b）',
  ]);
});

it('管理连接重建后，系统配置应与当前服务端一致', async () => {
  let name = '名称甲';
  app = await renderApp(
    '/settings/system',
    {},
    {
      '/api/config': () => ({
        config: { name },
        schema: { name: { label: '名称', type: 'string' } },
        restartKeys: [],
      }),
    },
  );
  await section().findByText('名称甲');
  act(() => admin().drop());
  name = '名称乙';
  await reconnectAdmin();
  expect(section().getByText('名称乙')).toBeTruthy();
  expect(calls('/api/config')).toHaveLength(2);
});

it('导入的主题文件还在读时移除了同名主题，读完不再加回来', async () => {
  const theme = { format: THEME_FILE_FORMAT, version: THEME_FILE_VERSION, kind: 'dark', name: '夜读', colors: {} };
  localStorage.setItem('aalis.themes', JSON.stringify([theme]));
  app = await renderApp('/settings/appearance', {});
  const pending = deferred<string>();
  const file = Object.assign(new File(['{}'], 'theme.json'), { text: () => pending.promise });
  fireEvent.change(await screen.findByLabelText('导入主题文件'), { target: { files: [file] } });
  fireEvent.click(screen.getByRole('button', { name: '移除' }));
  await act(async () => pending.resolve(JSON.stringify({ ...theme, colors: { '--color-bg': '#101012' } })));
  expect(JSON.parse(localStorage.getItem('aalis.themes')!)).toEqual([]);
});

it('改了要重启才生效的一项就离开，回来后仍有「重启」', async () => {
  let logLevel = 'info';
  app = await renderApp(
    ['/pages', '/settings/system'],
    {},
    {
      '/api/config': (request: FakeRequest) => {
        if (request.method === 'PUT') {
          logLevel = 'debug';
          return { ok: true, message: '已保存', restartNeeded: true };
        }
        const options = ['info', 'debug'].map(value => ({ value, label: value }));
        return {
          config: { logLevel },
          schema: { logLevel: { type: 'select', label: '日志等级', default: 'info', options } },
          restartKeys: ['logLevel'],
        };
      },
    },
  );
  const field = () => within(section().getByRole('group', { name: '日志等级' }));
  fireEvent.click(field().getByRole('button', { name: /日志等级/ }));
  choose(field().getByRole('combobox', { name: '日志等级' }), 'debug');
  app.back();
  expect(app.where()).toBe('/pages');
  await act(async () => {});
  app.forward();
  await act(async () => {});
  expect(field().getByText('debug')).toBeTruthy();
  expect(section().getByRole('button', { name: '重启' })).toBeTruthy();
});
