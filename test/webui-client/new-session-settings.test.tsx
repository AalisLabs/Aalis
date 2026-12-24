// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMethodParams, SettingRow } from '../../packages/api-session-protocol/src/index.js';
import { stubViewport } from '../helpers/browser.js';
import {
  type Harness,
  HOME_WORKSPACE,
  INIT,
  LAYER_ORDER,
  lists,
  main,
  placeIn,
  renderApp,
  requests,
  server,
  setupDesktop,
  setupDialogs,
  summary,
  workspace,
} from './harness.js';
import { row } from './items.js';

// ════════════════════════════════════════════════════════════
// 新会话页的设置：会话还没建，输入框旁的快捷切换与右栏唯一的「设置」标签取这条连接在要建的工作区里新建的会话的各行
// （session/config/layer/get 带 newSession）。改动只记在页面上、按工作区分开（换了工作区就清掉），不写设置；发第一条消息时
// 先建会话，把改过的几项写进新会话这一层，再发消息。写不进去时消息不发，原因写在输入框下面，改过的值留着；再发用同一个
// 会话，只补写与上次写进去的不同的（恢复了继承的写 null）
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

const MODELS = {
  providers: [
    { model: 'alpha', provider: '服务甲', contextId: '@aalis/llm-a', capabilities: ['chat'] },
    { model: 'beta', provider: '服务甲', contextId: '@aalis/llm-a', capabilities: ['chat'] },
  ],
};
const BETA = { provider: '@aalis/llm-a', model: 'beta' };
/** 模型列表比设置各行晚到（负载高时的先后）：面板每次挂载都重取，没到时下拉里只有当前值 */
const lateModels = () => new Promise(resolve => setTimeout(() => resolve(MODELS), 50));

/** 新建的会话会继承的各行：模型出自平台档，人设出自工作区场所，纯文字落在作者默认 */
const rowsIn = (persona: string): SettingRow[] => [
  row('llm', {
    field: { type: 'llm-ref', label: '模型' },
    prominence: 'composer',
    effective: { provider: '@aalis/llm-a', model: 'alpha' },
    source: 'platform',
  }),
  row('persona', { field: { type: 'string', label: '人设' }, effective: persona, source: 'place' }),
  row('note', { field: { type: 'string', label: '备注' }, prominence: 'composer' }),
  row('plain', {
    field: { type: 'boolean', label: '纯文字', default: false },
    prominence: 'advanced',
    effective: false,
    source: 'default',
  }),
];

const PROJECT = workspace('proj');
const at = (key: string) => `/?${new URLSearchParams({ workspace: key })}`;

function handlers(overrides: Record<string, (params: never) => unknown> = {}) {
  return {
    'sessions/list': lists(() => [], [], [HOME_WORKSPACE, PROJECT]),
    'session/config/layers': () => ({
      layers: [
        { layer: { scope: 'place' as const, key: HOME_WORKSPACE.key }, label: '默认工作区' },
        { layer: { scope: 'place' as const, key: PROJECT.key }, label: '工作区「proj」' },
      ],
      order: LAYER_ORDER,
    }),
    'session/config/layer/get': ({ layer }: SessionMethodParams<'session/config/layer/get'>) => ({
      items: rowsIn(layer.scope === 'place' && layer.key === PROJECT.key ? '<项目人设>' : '<工作区人设>'),
      platform: 'webui',
    }),
    'session/create': ({ workspace: key }: { workspace?: string }) => ({
      session: summary('fresh', { place: placeIn(key === PROJECT.key ? PROJECT : HOME_WORKSPACE) }),
    }),
    'session/config/update': () => ({ items: [] }),
    'turn/send': () => ({}),
    ...overrides,
  };
}

const input = () => main().getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
const model = () => main().getByRole('combobox', { name: '模型' });
const panel = () => within(screen.getByRole('complementary', { name: '会话面板' }));
/** 选一个模型：点开后等那一项出现再点（面板每次挂载都重取模型列表，没到时只有当前值一项） */
async function chooseModel(label: string) {
  fireEvent.click(model());
  fireEvent.click(await screen.findByRole('option', { name: label }));
}
async function chooseBetaAndPlain() {
  await chooseModel('beta');
  fireEvent.click(panel().getByRole('button', { name: '高级' }));
  const group = panel().getByRole('group', { name: '纯文字' });
  fireEvent.click(within(group).getByRole('switch', { name: '纯文字' }));
  return group;
}
const sendText = (text: string) => {
  fireEvent.change(input(), { target: { value: text } });
  fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
};
/** 建会话、写设置与发消息的请求，按发出的先后 */
const writes = () =>
  server()
    .frames.filter(f => ['session/create', 'session/config/update', 'turn/send'].includes(f.method ?? ''))
    .map(f => [f.method, f.params]);

describe('新会话页的设置', () => {
  it('取在要建的工作区里新建的会话的各行：输入框旁是 composer 档的快捷切换，右栏只有「设置」一个标签，列全部项并写来源', async () => {
    app = await renderApp('/', handlers(), { '/api/models/llm': MODELS });
    await vi.waitFor(() => expect(model().textContent).toBe('alpha'));
    expect(requests('session/config/layer/get')).toEqual([
      { layer: { scope: 'place', key: HOME_WORKSPACE.key }, newSession: true },
    ]);
    expect(
      panel()
        .getAllByRole('tab')
        .map(tab => tab.textContent),
    ).toEqual(['设置']);
    expect(panel().getByText('改动先记在这一页，发第一条消息时写进新会话')).toBeTruthy();
    expect(panel().queryByText(/改到/)).toBeNull();
    const persona = within(await panel().findByRole('group', { name: '人设' }));
    expect(persona.getByText('<工作区人设>')).toBeTruthy();
    expect(persona.getByText('来自：默认工作区（场所）')).toBeTruthy();
    expect(within(panel().getByRole('group', { name: '模型' })).getByText('来自：平台档「webui」')).toBeTruthy();
    fireEvent.click(panel().getByRole('button', { name: '高级' }));
    expect(panel().getByRole('group', { name: '纯文字' })).toBeTruthy();

    // 头部的「会话面板」收起右栏；快捷切换里不能就地选的项点了把它展开
    const shell = document.querySelector('.shell') as HTMLElement;
    fireEvent.click(main().getByRole('button', { name: '会话面板' }));
    expect(shell.dataset.right).toBe('collapsed');
    fireEvent.click(main().getByRole('button', { name: '备注' }));
    expect(shell.dataset.right).toBeUndefined();
  });

  it('模型字段写明要哪种能力：生效的模型没登记的，行上写去哪加，不用点开；登记了的不写', async () => {
    const eyes = (key: string, label: string, model: string) =>
      row(key, {
        field: { type: 'llm-ref', label, ...{ modelCapability: 'vision' } },
        effective: { provider: '@aalis/llm-a', model },
        source: 'platform',
      });
    const items = [eyes('blind', '识图模型', 'alpha'), eyes('seeing', '后台识图模型', 'gamma')];
    const seeing = { model: 'gamma', provider: '服务甲', contextId: '@aalis/llm-a', capabilities: ['chat', 'vision'] };
    app = await renderApp('/', handlers({ 'session/config/layer/get': () => ({ items, platform: 'webui' }) }), {
      '/api/models/llm': { providers: [...MODELS.providers, seeing] },
    });
    const blind = within(await panel().findByRole('group', { name: '识图模型' }));
    expect(await blind.findByText(/^alpha 没登记看图能力，这一项用不上它/)).toBeTruthy();
    expect(blind.getByText('来自：平台档「webui」')).toBeTruthy();
    expect(panel().getByRole('group', { name: '后台识图模型' }).textContent).not.toContain('没登记');
  });

  it('改动只记在页面上，不写设置，按改过的显示、可以恢复继承；发第一条消息时先建会话，把改过的几项写进新会话这一层，再发消息', async () => {
    app = await renderApp('/', handlers(), { '/api/models/llm': MODELS });
    await vi.waitFor(() => expect(model().textContent).toBe('alpha'));
    const group = await chooseBetaAndPlain();
    const plain = within(group);
    fireEvent.click(await plain.findByRole('button', { name: '恢复继承' }));
    await vi.waitFor(() => expect(group.getAttribute('aria-busy')).toBeNull());
    expect(plain.queryByRole('button', { name: '恢复继承' })).toBeNull();
    fireEvent.click(plain.getByRole('switch', { name: '纯文字' }));
    await plain.findByRole('button', { name: '恢复继承' });
    expect(model().textContent).toBe('beta');
    expect(requests('session/config/update')).toEqual([]);
    expect(requests('session/config/layer/update')).toEqual([]);

    sendText('开始吧');
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh'));
    expect(writes()).toEqual([
      ['session/create', {}],
      ['session/config/update', { sessionId: 'fresh', plugin: '@aalis/demo', key: 'llm', value: BETA }],
      ['session/config/update', { sessionId: 'fresh', plugin: '@aalis/demo', key: 'plain', value: true }],
      ['turn/send', { sessionId: 'fresh', content: '开始吧', attachments: [] }],
    ]);
  });

  it('改过的按工作区分开：同一页里换了要建的工作区（换查询串）就清掉，换回来也不在', async () => {
    app = await renderApp([at(HOME_WORKSPACE.key), at(PROJECT.key)], handlers(), { '/api/models/llm': lateModels });
    await panel().findByText('<项目人设>');
    await vi.waitFor(() => expect(model().textContent).toBe('alpha'));
    await chooseModel('beta');
    app.back();
    await panel().findByText('<工作区人设>');
    expect(model().textContent).toBe('alpha');
    await chooseModel('beta');
    app.forward();
    await panel().findByText('<项目人设>');
    expect(model().textContent).toBe('alpha');
    sendText('开始吧');
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh'));
    expect(requests('session/config/update')).toEqual([]);
  });

  it('写不进新会话：消息不发，输入框下写明哪一项没写进与原因，改过的值与打的字都留着', async () => {
    app = await renderApp(
      '/',
      handlers({
        'session/config/update': () => {
          throw new Error('不认识的模型');
        },
      }),
      { '/api/models/llm': MODELS },
    );
    await vi.waitFor(() => expect(model().textContent).toBe('alpha'));
    await chooseModel('beta');
    sendText('开始吧');
    const alert = await main().findByRole('alert');
    expect(alert.textContent).toBe('模型没写进新会话，消息没发出：不认识的模型');
    expect(requests('turn/send')).toEqual([]);
    expect(app.where()).toBe('/');
    expect(model().textContent).toBe('beta');
    expect(input().value).toBe('开始吧');
  });

  it('消息没发出去时再发：用同一个会话，只补写与上次写进去的不同的，恢复了继承的写 null，写过的不再写', async () => {
    let refusals = 2;
    app = await renderApp(
      '/',
      handlers({
        'turn/send': () => {
          if (refusals-- > 0) throw new Error('网关没收下');
          return {};
        },
      }),
      { '/api/models/llm': MODELS },
    );
    await vi.waitFor(() => expect(model().textContent).toBe('alpha'));
    const plain = within(await chooseBetaAndPlain());
    sendText('开始吧');
    await main().findByRole('alert');
    fireEvent.click(await plain.findByRole('button', { name: '恢复继承' }));
    await vi.waitFor(() => expect(plain.queryByRole('button', { name: '恢复继承' })).toBeNull());
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(requests('turn/send')).toHaveLength(2));
    const button = main().getByRole('button', { name: '发送' });
    await vi.waitFor(() => expect(button.getAttribute('aria-busy')).toBeNull());
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh'));
    const send = ['turn/send', { sessionId: 'fresh', content: '开始吧', attachments: [] }];
    expect(writes()).toEqual([
      ['session/create', {}],
      ['session/config/update', { sessionId: 'fresh', plugin: '@aalis/demo', key: 'llm', value: BETA }],
      ['session/config/update', { sessionId: 'fresh', plugin: '@aalis/demo', key: 'plain', value: true }],
      send,
      ['session/config/update', { sessionId: 'fresh', plugin: '@aalis/demo', key: 'plain', value: null }],
      send,
      send,
    ]);
  });

  it('手机上头部的「设置」打开对话框，里面是同一份行，改的同样只记在页面上；快捷切换照样在', async () => {
    stubViewport(390);
    app = await renderApp('/new', handlers(), { '/api/models/llm': MODELS });
    await vi.waitFor(() => expect(model().textContent).toBe('alpha'));
    expect(screen.queryByRole('complementary', { name: '会话面板' })).toBeNull();
    fireEvent.click(main().getByRole('button', { name: '设置' }));
    const dialog = within(screen.getByRole('dialog', { name: '设置' }));
    expect(await dialog.findByText('<工作区人设>')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '高级' }));
    fireEvent.click(dialog.getByRole('switch', { name: '纯文字' }));
    await dialog.findByRole('button', { name: '恢复继承' });
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    // 快捷切换里不能就地选的项点了同样打开它
    fireEvent.click(main().getByRole('button', { name: '备注' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: '设置' })).getByRole('button', { name: '关闭' }));
    sendText('开始吧');
    await vi.waitFor(() => expect(requests('turn/send')).toHaveLength(1));
    expect(requests('session/config/update')).toEqual([
      { sessionId: 'fresh', plugin: '@aalis/demo', key: 'plain', value: true },
    ]);
  });

  it('会话设置服务不在（功能位 settings 为假）：不取行，没有右栏、快捷切换与「设置」', async () => {
    app = await renderApp('/', {
      ...handlers(),
      initialize: () => ({ ...INIT, features: { ...INIT.features, settings: false } }),
    });
    await main().findByRole('textbox', { name: '消息' });
    expect(requests('session/config/layer/get')).toEqual([]);
    expect(screen.queryByRole('complementary', { name: '会话面板' })).toBeNull();
    expect(main().queryByRole('combobox', { name: '模型' })).toBeNull();
    expect(main().queryByRole('button', { name: /会话面板|设置/ })).toBeNull();
  });
});

it('新会话编辑了人设后直接点发送，第一轮发出前写入本次编辑', async () => {
  app = await renderApp('/', {
    'sessions/list': lists(() => []),
    'session/config/layer/get': () => ({
      items: [row('人设', { effective: '原来', source: 'place' })],
      platform: 'webui',
    }),
    'session/create': () => ({ session: summary('fresh') }),
    'session/config/update': () => ({ items: [] }),
  });
  fireEvent.change(input(), { target: { value: '开场' } });
  fireEvent.click(await screen.findByText('原来'));
  fireEvent.change(screen.getByDisplayValue('原来'), { target: { value: '新设定' } });
  const send = main().getByRole('button', { name: '发送' });
  fireEvent.mouseDown(send);
  act(() => send.focus());
  fireEvent.mouseUp(send);
  fireEvent.click(send);
  await act(async () => {});
  expect(requests('session/config/update')).toMatchObject([{ sessionId: 'fresh', value: '新设定' }]);
  const order = writes()
    .filter(([method]) => method !== 'session/create')
    .map(([method]) => method);
  expect(order).toEqual(['session/config/update', 'turn/send']);
});

const plainRow = () =>
  row('plain', {
    field: { type: 'boolean', label: '纯文字', default: false },
    effective: false,
    source: 'default',
  });

async function sendWithOverride() {
  let created = 0;
  const field = plainRow();
  app = await renderApp('/', {
    'sessions/list': lists(() => []),
    'session/config/layer/get': () => ({ items: [field] }),
    'session/create': () => ({ session: summary(`fresh${++created}`) }),
  });
  fireEvent.click(screen.getByRole('switch', { name: '纯文字' }));
  await act(async () => {});
  sendText('开场');
  await act(async () => {});
  expect(requests('session/config/update')).toMatchObject([{ sessionId: 'fresh1', key: 'plain', value: true }]);
  return app;
}

it('新会话设置已写入但回执丢失，恢复继承重发时要去掉服务端的覆盖', async () => {
  const current = await sendWithOverride();
  // 服务端已经写入，断线丢掉了回执。
  act(() => current.session.reconnect());
  await current.reconnect();
  fireEvent.click(screen.getByRole('button', { name: '恢复继承' }));
  await act(async () => {});
  sendText('开场');
  await act(async () => {});
  expect(requests('session/config/update')).toMatchObject([{ sessionId: 'fresh1', key: 'plain', value: null }]);
  await act(async () => server().reply('session/config/update', { items: [] }));
  expect(requests('turn/send')).toMatchObject([{ sessionId: 'fresh1' }]);
  await act(async () => server().reply('turn/send', {}));
});

it('首发写设置时会话已删除，再发会新建会话并重新写入改动', async () => {
  await sendWithOverride();
  await act(async () => server().fail('session/config/update', '会话已删除', 'not-found'));
  expect(requests('turn/send')).toEqual([]);
  sendText('开场');
  await act(async () => {});
  expect(requests('session/config/update').at(-1)).toMatchObject({ sessionId: 'fresh2', value: true });
  await act(async () => server().reply('session/config/update', { items: [] }));
  expect(requests('turn/send')).toMatchObject([{ sessionId: 'fresh2' }]);
  await act(async () => server().reply('turn/send', {}));
});

it('首发失败后已写入的设置被撤下，再发直接发送，不再补写或恢复这一项', async () => {
  await sendWithOverride();
  await act(async () => server().reply('session/config/update', { items: [] }));
  await act(async () => server().fail('turn/send', '未发出'));
  server().serve({ 'session/config/layer/get': () => ({ items: [] }) });
  await act(async () => server().notify('session/config/changed', {}));
  expect(screen.queryByRole('switch', { name: '纯文字' })).toBeNull();
  sendText('开场');
  await act(async () => {});
  expect(requests('session/config/update')).toHaveLength(1);
  expect(requests('turn/send')).toHaveLength(2);
});

it('创建会话期间选择的模型在首条消息前写入，切换工作区不影响这次发送', async () => {
  const { 'session/create': create, ...other } = handlers();
  app = await renderApp([at(PROJECT.key), '/'], other, { '/api/models/llm': MODELS });
  sendText('开始吧');
  expect(requests('session/create')).toHaveLength(1);
  await chooseModel('beta');
  expect(model().textContent).toBe('beta');
  app.back();
  await act(async () => server().reply('session/create', create({})));
  expect(writes().slice(1)).toEqual([
    ['session/config/update', { sessionId: 'fresh', plugin: '@aalis/demo', key: 'llm', value: BETA }],
    ['turn/send', { sessionId: 'fresh', content: '开始吧', attachments: [] }],
  ]);
});

it('撤下的快捷设置不参与首发，其余设置照常写入', async () => {
  let items = rowsIn('默认');
  app = await renderApp('/', handlers({ 'session/config/layer/get': () => ({ items }) }), {
    '/api/models/llm': MODELS,
  });
  await chooseBetaAndPlain();
  items = items.filter(each => each.key !== 'llm');
  await act(async () => server().notify('session/config/changed', {}));
  expect(main().queryByRole('combobox', { name: '模型' })).toBeNull();
  sendText('开场');
  await act(async () => {});
  expect(requests('session/config/update')).toMatchObject([{ key: 'plain', value: true }]);
  expect(requests('turn/send')).toMatchObject([{ sessionId: 'fresh', content: '开场' }]);
});

it('首发正写第一项时撤下第二项，跳过第二项并发送', async () => {
  const { 'session/config/update': update, ...other } = handlers();
  app = await renderApp('/', other, { '/api/models/llm': MODELS });
  await chooseBetaAndPlain();
  sendText('开场');
  await act(async () => {});
  expect(requests('session/config/update')).toMatchObject([{ key: 'llm' }]);
  server().serve({
    'session/config/layer/get': () => ({ items: rowsIn('默认').filter(each => each.key !== 'plain') }),
  });
  await act(async () => server().notify('session/config/changed', {}));
  expect(panel().queryByRole('switch', { name: '纯文字' })).toBeNull();
  await act(async () => server().reply('session/config/update', update()));
  expect(requests('session/config/update')).toHaveLength(1);
  expect(requests('turn/send')).toMatchObject([{ sessionId: 'fresh', content: '开场' }]);
});

const booleanItems = () =>
  ['甲', '乙'].map(key =>
    row(key, { field: { type: 'boolean', label: key, default: false }, effective: false, source: 'default' }),
  );

it.each(['恢复继承', '新增覆盖'])('首发逐项写入期间第二项%s，写入前按当前草稿决定', async change => {
  const items = booleanItems();
  app = await renderApp('/', {
    'sessions/list': lists(() => []),
    'session/config/layer/get': () => ({ items }),
    'session/create': () => ({ session: summary('fresh') }),
    'turn/send': () => ({}),
  });
  const reset = change === '恢复继承';
  for (const name of reset ? ['甲', '乙'] : ['甲']) {
    fireEvent.click(screen.getByRole('switch', { name }));
    await act(async () => {});
  }
  sendText('开场');
  await act(async () => {});
  expect(requests('session/config/update')).toMatchObject([{ key: '甲' }]);
  fireEvent.click(
    reset ? screen.getAllByRole('button', { name: '恢复继承' })[1] : screen.getByRole('switch', { name: '乙' }),
  );
  await act(async () => {});
  expect(screen.getByRole('switch', { name: '乙' }).getAttribute('aria-checked')).toBe(String(!reset));
  server().serve({ 'session/config/update': () => ({ items }) });
  await act(async () => server().reply('session/config/update', { items }));
  expect(requests('turn/send')).toHaveLength(1);
  expect(requests('session/config/update')).toMatchObject([
    { key: '甲', value: true },
    ...(reset ? [] : [{ key: '乙', value: true }]),
  ]);
});

it('手机新会话缺少默认工作区时设置对话框显示列表读取失败原因', async () => {
  stubViewport(390);
  app = await renderApp('/new', {});
  await act(async () => server().fail('sessions/list', '会话列表暂时不可用'));
  fireEvent.click(main().getByRole('button', { name: '设置' }));
  const dialog = within(screen.getByRole('dialog', { name: '设置' }));
  expect(dialog.getByRole('alert').textContent).toContain('会话列表暂时不可用');
  server().serve({
    'sessions/list': lists(() => []),
    'session/config/layer/get': () => ({ items: rowsIn('新工作区人设') }),
  });
  fireEvent.click(dialog.getByRole('button', { name: '重试' }));
  expect(await dialog.findByText('新工作区人设')).toBeTruthy();
});

it('首发失败后重发，上一项写入期间撤下已覆盖的下一项，不再为它写入恢复继承', async () => {
  let items = booleanItems();
  app = await renderApp('/', {
    'sessions/list': lists(() => []),
    'session/config/layer/get': () => ({ items }),
    'session/create': () => ({ session: summary('fresh') }),
  });
  fireEvent.click(screen.getByRole('switch', { name: '乙' }));
  sendText('开场');
  await act(async () => {});
  await act(async () => server().reply('session/config/update', { items }));
  await act(async () => server().fail('turn/send', '暂时不能发送'));
  fireEvent.click(screen.getByRole('switch', { name: '甲' }));
  fireEvent.keyDown(input(), { key: 'Enter' });
  await act(async () => {});
  expect(requests('session/config/update')).toMatchObject([{ key: '乙' }, { key: '甲' }]);
  items = items.slice(0, 1);
  await act(async () => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/update', { items }));
  expect(requests('session/config/update')).toHaveLength(2);
  expect(requests('turn/send')).toHaveLength(2);
});

it.each(['恢复继承', '关闭开关'])('首发时正在写的设置又被改动，先落实%s再发消息', async action => {
  await sendWithOverride();
  const reset = action === '恢复继承';
  fireEvent.click(
    reset ? screen.getByRole('button', { name: '恢复继承' }) : screen.getByRole('switch', { name: '纯文字' }),
  );
  await act(async () => {});
  expect(screen.getByRole('switch', { name: '纯文字' }).getAttribute('aria-checked')).toBe('false');
  act(() => server().notify('session/config/changed', {}));
  await act(async () => server().reply('session/config/update', { items: [] }));
  expect(requests('turn/send')).toEqual([]);
  expect(requests('session/config/update').at(-1)).toMatchObject({ key: 'plain', value: reset ? null : false });
  await act(async () => server().reply('session/config/update', { items: [] }));
  expect(requests('turn/send')).toMatchObject([{ content: '开场' }]);
});

it.each([
  '成功',
  '失败',
  '切换工作区',
  '断线',
  '已失败',
  '服务退出',
])('首发失败后换工作区再回来，重发等待设置时遇到%s', async result => {
  const item = plainRow();
  app = await renderApp([at(PROJECT.key), '/'], {
    'sessions/list': lists(() => [], [], [HOME_WORKSPACE, PROJECT]),
    'session/create': () => ({ session: summary('fresh', { place: placeIn(HOME_WORKSPACE) }) }),
    'session/config/update': () => ({ items: [{ ...item, value: true, effective: true, source: 'session' }] }),
  });
  const load = () => act(async () => server().reply('session/config/layer/get', { items: [item] }));
  await load();
  fireEvent.click(screen.getByRole('switch', { name: '纯文字' }));
  await act(async () => {});
  sendText('开场');
  await act(async () => {});
  expect(requests('session/config/update')).toMatchObject([{ key: 'plain', value: true }]);
  await act(async () => server().fail('turn/send', '没收下', 'unsupported'));
  app.back();
  await load();
  app.forward();
  expect(requests('session/config/layer/get')).toHaveLength(3);
  expect(screen.queryByRole('switch', { name: '纯文字' })).toBeNull();
  if (result === '已失败') await act(async () => server().fail('session/config/layer/get', '读取失败'));
  if (result === '服务退出')
    act(() => server().notify('features/changed', { features: { ...INIT.features, settings: false } }));
  sendText('再发');
  await act(async () => {});
  expect(requests('turn/send')).toHaveLength(1);
  expect(requests('session/create')).toHaveLength(1);
  if (result === '已失败' || result === '服务退出') {
    expect(main().getByRole('alert').textContent).toContain(result === '已失败' ? '读取失败' : '设置没取到');
  } else if (result === '断线') {
    await act(async () => server().drop());
    expect(main().getByRole('alert').textContent).toContain('连接断开');
  } else if (result === '切换工作区') {
    app.back();
    await act(async () => {});
    expect(requests('turn/send')).toHaveLength(1);
    expect(main().getByRole('alert').textContent).toContain('设置没取到');
  } else if (result === '失败') {
    await act(async () => server().fail('session/config/layer/get', '工作区设置不可用'));
    expect(requests('turn/send')).toHaveLength(1);
    expect(main().getByRole('alert').textContent).toContain('工作区设置不可用');
    expect(input().value).toBe('再发');
  } else {
    await load();
    expect(writes().slice(-2)).toMatchObject([
      ['session/config/update', { key: 'plain', value: null }],
      ['turn/send', { content: '再发' }],
    ]);
    await act(async () => server().reply('turn/send', {}));
  }
});

const groups = row('groups', {
  field: {
    type: 'multiselect',
    label: '分组',
    options: [
      { label: '甲', value: 'a' },
      { label: '乙', value: 'b' },
      { label: '丙', value: 'c' },
    ],
  },
  effective: ['c'],
  source: 'place',
});
const box = (name: string) => panel().getByRole<HTMLInputElement>('checkbox', { name });
const checkedGroups = () => ['甲', '乙', '丙'].filter(name => box(name).checked);
/** 勾上或去掉一项，等写完、控件又能点 */
async function toggleGroup(name: string) {
  const was = box(name).checked;
  fireEvent.click(box(name));
  await vi.waitFor(() => expect([box(name).checked, box(name).matches(':disabled')]).toEqual([!was, false]));
}
/** 开新会话页，点开继承「丙」的多选，改成只勾「甲」 */
async function chooseOnlyFirst(at: string | string[]) {
  app = await renderApp(at, handlers({ 'session/config/layer/get': () => ({ items: [groups], platform: 'webui' }) }));
  fireEvent.click(await panel().findByText('丙'));
  await toggleGroup('丙');
  await toggleGroup('甲');
}

it('多选恢复继承之后再点开：从继承来的值开始，接着勾的一项加在它上面写进新会话', async () => {
  await chooseOnlyFirst('/');
  fireEvent.click(panel().getByRole('button', { name: '恢复继承' }));
  await vi.waitFor(() => expect(panel().queryByRole('checkbox')).toBeNull());
  fireEvent.click(panel().getByText('丙'));
  expect(checkedGroups()).toEqual(['丙']);
  await toggleGroup('乙');
  sendText('开场');
  await vi.waitFor(() => expect(requests('turn/send')).toHaveLength(1));
  expect(requests('session/config/update')).toMatchObject([{ key: 'groups', value: ['c', 'b'] }]);
});

it.each([
  ['点「完成」', () => fireEvent.click(panel().getByRole('button', { name: '完成' }))],
  ['按 Esc ', () => fireEvent.keyDown(box('甲'), { key: 'Escape' })],
])('多选%s收起，改过的随换了要建的工作区清掉之后再点开：从继承来的值开始', async (_how, close) => {
  // 不带工作区与带着默认工作区的键取同一份行，改动各记各的
  await chooseOnlyFirst(['/', at(HOME_WORKSPACE.key)]);
  close();
  expect(panel().queryByRole('checkbox')).toBeNull();
  app?.back();
  fireEvent.click(await panel().findByText('丙'));
  expect(checkedGroups()).toEqual(['丙']);
});

it('默认工作区列表晚到时，创建期间选中的设置在首发前写入', async () => {
  app = await renderApp('/', {
    'session/config/layer/get': () => ({ items: [plainRow()] }),
    'session/config/update': () => ({ items: [] }),
  });
  sendText('第一封信');
  await act(async () => server().reply('sessions/list', { sessions: [], workspaces: [HOME_WORKSPACE], groups: [] }));
  fireEvent.click(screen.getByRole('switch', { name: '纯文字' }));
  await act(async () => server().reply('session/create', { session: summary('fresh') }));
  expect(writes().slice(1)).toMatchObject([
    ['session/config/update', { sessionId: 'fresh', key: 'plain', value: true }],
    ['turn/send', { content: '第一封信' }],
  ]);
});

it('重发已写过设置的会话时，工作区重取失败即保留原文，重取成功才可发送', async () => {
  await sendWithOverride();
  await act(async () => server().reply('session/config/update', { items: [] }));
  await act(async () => server().fail('turn/send', '没发出'));
  server().serve({ 'session/config/layer/get': undefined });
  const reload = () => act(async () => server().notify('session/config/changed', {}));
  await reload();
  await act(async () => server().fail('session/config/layer/get', '工作区查询失败'));
  const retry = () =>
    act(async () => {
      fireEvent.keyDown(input(), { key: 'Enter' });
    });
  await retry();
  expect(requests('turn/send')).toHaveLength(1);
  expect(input().value).toBe('开场');
  expect(main().getByRole('alert').textContent).toContain('工作区查询失败');
  await reload();
  await act(async () => server().reply('session/config/layer/get', { items: [plainRow()] }));
  await retry();
  expect(requests('turn/send')).toHaveLength(2);
});
