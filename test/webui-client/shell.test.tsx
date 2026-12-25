// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  group,
  type Harness,
  HOME_WORKSPACE,
  INIT,
  listRequests,
  lists,
  main,
  placeIn,
  pluginRow as plugin,
  renderApp,
  requests,
  room,
  server,
  setupDialogs,
  summary,
  workspace,
} from './harness.js';
import { plan, push, snapshot, turn, usage } from './items.js';
import { JOBS, NOTES, SETTINGS_PAGE } from './pages.js';

// ════════════════════════════════════════════════════════════
// 外壳：图标栏、左栏、主区、右侧面板。地址决定手机上的层级；常驻宽度下收起状态与栏宽存本浏览器，覆盖式宽度下是抽屉；
// 两侧的分隔条可以拖动、按方向键调宽，双击恢复默认，拖到下限以下松手即收起；快捷键按平台取键；
// 连接断开、重连中、刚恢复时顶部有横条；Cmd/Ctrl+K 搜索会话、页面与插件
// ════════════════════════════════════════════════════════════

let app: Harness | undefined;

setupDialogs();

beforeEach(() => {
  FakeWebSocket.install();
  stubPlatform('MacIntel');
});

afterEach(() => {
  app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const mine = [summary('a', { title: '整理周报' }), summary('b', { title: '读书笔记' })];
const handlers = {
  'sessions/list': lists(params =>
    !params.archived && (params.section === 'owner' || params.query !== undefined) ? mine : [],
  ),
};

const shell = () => document.querySelector('[data-phone]') as HTMLElement;
/** 存在本浏览器的两侧状态 */
const stored = () => JSON.parse(localStorage.getItem('aalis.panels') ?? 'null');
/** 一侧此刻的栏宽变量：拖动中写在那一栏上，平时写在外壳上（jsdom 不排版，栏宽只看它） */
const width = (side: 'left' | 'right') =>
  document.querySelector<HTMLElement>(`.shell-${side}`)?.style.getPropertyValue(`--${side}-w`) ||
  shell().style.getPropertyValue(`--${side}-w`);
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    document.body.dispatchEvent(event);
  });
  return event;
};

describe('布局与层级', () => {
  it.each([
    ['/', 'left'],
    ['/new', 'main'],
    ['/s/a', 'main'],
    ['/rooms?instance=im-a', 'main'],
    ['/s/a/settings', 'right'],
    ['/s/a/usage', 'main'],
    ['/p/zz-jobs/jobs', 'main'],
    ['/s/a/p/zz-notes/notes', 'right'],
    ['/plugins', 'left'],
    ['/settings/', 'left'],
    ['/market', 'main'],
    ['/plugins/zz-jobs', 'main'],
    ['/health', 'main'],
    ['/health/logs?level=error', 'main'],
  ])('手机上 %s 占满一屏的是 %s 那一栏', async (url, column) => {
    stubViewport(390);
    app = await renderApp(url, handlers);
    expect(shell().dataset.phone).toBe(column);
    expect(app.where()).toBe(url);
  });

  it('按住回车不放：自动重复的那几下在按钮与单行输入上取消默认动作（不再点一次、不再交一次表单）；多行输入里照常换行，别的键照常重复，另按的一下照常', async () => {
    stubViewport(1440);
    app = await renderApp('/', handlers);
    const button = await screen.findByRole('button', { name: '新会话' });
    const held = (target: Element, key = 'Enter') => fireEvent.keyDown(target, { key, repeat: true });
    expect(held(button), '按钮').toBe(false);
    expect(fireEvent.keyDown(button, { key: 'Enter' }), '另按的一下').toBe(true);
    expect(held(button), '在同一个按钮上接着按住').toBe(false);
    expect(held(button, 'Tab'), '别的键').toBe(true);
    expect(held(button, 'ArrowDown')).toBe(true);
    const line = document.createElement('input');
    const lines = document.createElement('textarea');
    document.body.append(line, lines);
    onTestFinished(() => {
      line.remove();
      lines.remove();
    });
    // 这个多行输入自己收到的按键（是不是自动重复的）
    const reached: boolean[] = [];
    lines.addEventListener('keydown', event => void reached.push(event.repeat));
    for (const key of ['Backspace', ' ', 'Escape', 'PageDown']) {
      expect(held(line, key), `单行输入里按住 ${key}`).toBe(true);
      expect(held(lines, key), `多行输入里按住 ${key}`).toBe(true);
    }
    expect(held(line), '单行输入').toBe(false);
    fireEvent.keyDown(line, { key: 'Enter' });
    expect(held(line), '在同一个单行输入里接着按住').toBe(false);
    // 多行输入里回车是换行：在它里面按住的照常重复；按住是从别处开始、焦点被挪进它的不算
    expect(held(lines), '从别处（单行输入）开始的那一次按住').toBe(false);
    fireEvent.keyDown(lines, { key: 'Enter' });
    expect(reached.at(-1)).toBe(false);
    expect(held(lines), '在多行输入里按住').toBe(true);
    expect(reached.at(-1), '放行的是整个按键：这个多行输入自己的处理也收到自动重复的那一下').toBe(true);
    // 输入法上屏的那一下 key 不是 Enter（有的浏览器给 Process，按下的键在 code 里）：照样算这一次按住的第一下，
    // 接着按住的照常换行
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.keyDown(lines, { key: 'Process', code: 'Enter', keyCode: 229, isComposing: true });
    expect(held(lines), '上屏之后接着按住').toBe(true);
    // 用小键盘的回车上屏同样算（按下的键是 NumpadEnter）
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.keyDown(lines, { key: 'Process', code: 'NumpadEnter', keyCode: 229, isComposing: true });
    expect(held(lines), '小键盘回车上屏之后接着按住').toBe(true);
    // 按住的途中另按一个修饰键不算重新开始：从按钮上开始按住、焦点被挪进多行输入之后再按 Shift，后面的几下照拦
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.keyDown(lines, { key: 'Shift', shiftKey: true });
    expect(fireEvent.keyDown(lines, { key: 'Enter', repeat: true, shiftKey: true })).toBe(false);
    // 途中另按的键经过输入法（key 同样被盖成 Process）也不算：只有回车这个键的那一下才是第一下
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.keyDown(lines, { key: 'Process', code: 'ShiftLeft', keyCode: 229 });
    expect(held(lines), '途中经过输入法的别的键').toBe(false);
    // 反过来也一样：在多行输入里开始按住，途中另按一个键（经过输入法的同样），后面的几下照常换行
    fireEvent.keyDown(lines, { key: 'Enter' });
    fireEvent.keyDown(lines, { key: 'Shift', shiftKey: true });
    expect(fireEvent.keyDown(lines, { key: 'Enter', repeat: true, shiftKey: true }), '途中按 Shift').toBe(true);
    fireEvent.keyDown(lines, { key: 'Process', code: 'ShiftLeft', keyCode: 229 });
    expect(held(lines), '在多行输入里按住、途中经过输入法的别的键').toBe(true);
    fireEvent.keyDown(lines, { key: 'Enter' });
    // 放行的只是换行：带 Ctrl、Cmd 的回车是组件自己的快捷键（设置行里是「存」），自动重复照拦
    expect(fireEvent.keyDown(lines, { key: 'Enter', repeat: true, ctrlKey: true })).toBe(false);
    expect(fireEvent.keyDown(lines, { key: 'Enter', repeat: true, metaKey: true })).toBe(false);
    expect(fireEvent.keyDown(lines, { key: 'Enter', repeat: true, shiftKey: true })).toBe(true);
    // 回车松开，这一次按住就结束了：下一次按住的第一下页面没收到时，
    // 落到上一次按过回车的这个多行输入上的自动重复不算在它里面按住的。途中松开别的键不算结束
    fireEvent.keyUp(lines, { key: 'Shift' });
    expect(held(lines), '途中松开修饰键').toBe(true);
    fireEvent.keyUp(lines, { key: 'Enter' });
    expect(held(lines), '松开之后、第一下没看到的另一次按住').toBe(false);
    // 上屏的那一下松开时 key 同样可能不是 Enter：按 code 认
    fireEvent.keyDown(lines, { key: 'Process', code: 'Enter', keyCode: 229, isComposing: true });
    fireEvent.keyUp(lines, { key: 'Process', code: 'Enter', keyCode: 229 });
    expect(held(lines), '上屏的回车松开之后').toBe(false);
    // 主键盘与小键盘各有一个回车：两个交替按住时，松开先按的那个不算结束，后按的那个还按着，照常换行
    fireEvent.keyDown(lines, { key: 'Enter', code: 'Enter' });
    fireEvent.keyDown(lines, { key: 'Enter', code: 'NumpadEnter' });
    fireEvent.keyUp(lines, { key: 'Enter', code: 'Enter' });
    expect(fireEvent.keyDown(lines, { key: 'Enter', code: 'NumpadEnter', repeat: true }), '松开先按的另一个回车').toBe(
      true,
    );
    fireEvent.keyUp(lines, { key: 'Enter', code: 'NumpadEnter' });
    expect(held(lines), '后按的那个也松开之后').toBe(false);
    // 回车的松开页面可能收不到：窗口失去焦点时这一次按住同样结束
    fireEvent.keyDown(lines, { key: 'Enter' });
    fireEvent.blur(window);
    expect(held(lines), '窗口失去焦点之后').toBe(false);
    // 第一下带 Ctrl、Cmd 的是组件自己的快捷键，不是在这个多行输入里换行的开头：不记落点，松开修饰键接着按住的照拦
    fireEvent.keyDown(lines, { key: 'Enter', metaKey: true });
    expect(held(lines), '第一下带 Cmd').toBe(false);
    fireEvent.keyDown(lines, { key: 'Enter', ctrlKey: true });
    expect(held(lines), '第一下带 Ctrl').toBe(false);
    // 落点还记着这个多行输入时（上一次回车的松开页面没收到）同样：带 Cmd 的第一下把它清掉
    fireEvent.keyDown(lines, { key: 'Enter' });
    fireEvent.keyDown(lines, { key: 'Meta', metaKey: true });
    fireEvent.keyDown(lines, { key: 'Enter', metaKey: true });
    fireEvent.keyUp(lines, { key: 'Meta' });
    expect(held(lines), '落点还在时第一下带 Cmd').toBe(false);
    // 装在文档的捕获阶段、不往下传：元素上各处自己的回车处理收不到自动重复的那一下
    const seen = vi.fn();
    button.addEventListener('keydown', seen);
    held(button);
    expect(seen).not.toHaveBeenCalled();
    fireEvent.keyDown(button, { key: 'Enter' });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('渲染时抛的错没有别处接：写「这一页出错了」、原因与刷新，不留一张空白页', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    app = await renderApp('/health', handlers, { '/api/platforms': { platforms: [{}] } });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/^这一页出错了.+刷新$/);
    expect(within(alert).getByRole('button', { name: '刷新' })).toBeTruthy();
  });

  it('桌面上 /new 重定向到首页；认不出的地址回首页', async () => {
    stubViewport(1440);
    app = await renderApp('/new', handlers);
    expect(app.where()).toBe('/');
    app.close();
    app = await renderApp('/no/such/page', handlers);
    expect(app.where()).toBe('/');
  });

  it('图标栏上方是「会话」、底部是「页面」「运行状况」「插件」「设置」；所在的一区是当前项，从别处点回来回到这一区刚才的地址', async () => {
    stubViewport(1440);
    app = await renderApp('/s/a', handlers);
    const rail = within(screen.getByRole('navigation', { name: '图标栏' }));
    expect(rail.getAllByRole('link').map(link => link.getAttribute('aria-label'))).toEqual([
      '会话',
      '页面',
      '运行状况',
      '插件',
      '设置',
    ]);
    const current = () => rail.getAllByRole('link').filter(link => link.getAttribute('aria-current') === 'page');
    expect(current().map(link => link.getAttribute('aria-label'))).toEqual(['会话']);

    fireEvent.click(rail.getByRole('link', { name: '插件' }));
    expect(app.where()).toBe('/plugins');
    expect(current().map(link => link.getAttribute('aria-label'))).toEqual(['插件']);
    fireEvent.click(rail.getByRole('link', { name: '会话' }));
    expect(app.where()).toBe('/s/a');
    expect(rail.getByRole('link', { name: '设置' }).getAttribute('href')).toBe('/settings');
  });

  it('整页重载（换前端、刷新页面）之后从别处点回来，仍回到这一区刚才的地址：各区最近的地址存在本标签页；存坏了的按没存过', async () => {
    stubViewport(1440);
    const rail = () => within(screen.getByRole('navigation', { name: '图标栏' }));
    app = await renderApp('/s/a', handlers);
    fireEvent.click(rail().getByRole('link', { name: '插件' }));
    expect(app.where()).toBe('/plugins');

    // 整页重载：界面卸下重来，本标签页的存储留着
    const kept = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i) ?? '').map(
      key => [key, sessionStorage.getItem(key) ?? ''] as const,
    );
    app.close();
    for (const [key, value] of kept) sessionStorage.setItem(key, value);
    app = await renderApp('/plugins', handlers);
    fireEvent.click(rail().getByRole('link', { name: '会话' }));
    expect(app.where()).toBe('/s/a');
    app.close();

    sessionStorage.setItem('aalis.lastAddress', JSON.stringify({ sessions: 3, settings: '/settings/appearance' }));
    app = await renderApp('/plugins', handlers);
    expect(rail().getByRole('link', { name: '会话' }).getAttribute('href')).toBe('/');
    expect(rail().getByRole('link', { name: '设置' }).getAttribute('href')).toBe('/settings/appearance');
  });

  it('已在会话区时点「会话」收起或展开左栏，收起状态存本浏览器；插件区里点「插件」同样', async () => {
    stubViewport(1440);
    app = await renderApp('/', handlers);
    const rail = screen.getByRole('navigation', { name: '图标栏' });
    const sessions = within(rail).getByRole('link', { name: '会话' });
    expect(sessions.getAttribute('aria-current')).toBe('page');
    fireEvent.click(sessions);
    expect(shell().dataset.left).toBe('collapsed');
    expect(app.where()).toBe('/');
    expect(stored()).toEqual({ left: { open: false }, right: { open: true } });
    app.close();

    app = await renderApp('/', handlers);
    expect(shell().dataset.left).toBe('collapsed');
    fireEvent.click(within(screen.getByRole('navigation', { name: '图标栏' })).getByRole('link', { name: '会话' }));
    expect(shell().dataset.left).toBeUndefined();
    app.close();

    app = await renderApp('/plugins', handlers);
    fireEvent.click(within(screen.getByRole('navigation', { name: '图标栏' })).getByRole('link', { name: '插件' }));
    expect(shell().dataset.left).toBe('collapsed');
    expect(app.where()).toBe('/plugins');
  });

  it('手机第一层在会话列表上面列出「页面」「运行状况」「插件」「设置」四个入口，点「插件」进插件树', async () => {
    stubViewport(390);
    app = await renderApp('/', handlers);
    const entries = within(await screen.findByRole('list', { name: '入口' }));
    expect(entries.getAllByRole('link').map(link => link.textContent)).toEqual(['页面', '运行状况', '插件', '设置']);
    fireEvent.click(entries.getByRole('link', { name: '插件' }));
    expect(app.where()).toBe('/plugins');
    expect(shell().dataset.phone).toBe('left');
    expect(screen.getByRole('navigation', { name: '插件' })).toBeTruthy();
  });

  it('存坏了的记录按默认：两侧都展开、默认宽度；超出上下限的宽度按上下限', async () => {
    stubViewport(1440);
    localStorage.setItem('aalis.panels', JSON.stringify({ left: 'no' }));
    app = await renderApp('/', handlers);
    expect(shell().dataset.left).toBeUndefined();
    expect(shell().dataset.right).toBeUndefined();
    expect(width('left')).toBe('16.5rem');
    expect(width('right')).toBe('22.5rem');
    app.close();

    localStorage.setItem(
      'aalis.panels',
      JSON.stringify({ left: { open: false, width: 99 }, right: { open: 'no', width: 'wide' } }),
    );
    app = await renderApp('/', handlers);
    expect(shell().dataset.left).toBe('collapsed');
    expect(width('left')).toBe('25rem');
    expect(shell().dataset.right).toBeUndefined();
    expect(width('right')).toBe('22.5rem');
    app.close();

    localStorage.setItem('aalis.panels', JSON.stringify({ left: { open: true, width: 1 }, right: { width: null } }));
    app = await renderApp('/', handlers);
    expect(width('left')).toBe('13.75rem');
    expect(width('right')).toBe('22.5rem');
  });

  it('平板宽度下左栏是覆盖式抽屉：打开时焦点进抽屉；Esc、点遮罩、点了里面的链接都会关上，收起状态不变', async () => {
    stubViewport(900);
    app = await renderApp('/', handlers);
    const toggle = () =>
      fireEvent.click(within(screen.getByRole('navigation', { name: '图标栏' })).getByRole('link', { name: '会话' }));
    const left = screen.getByRole('navigation', { name: '会话' });

    toggle();
    expect(shell().dataset.drawer).toBe('left');
    expect(document.activeElement).toBe(left);
    left.addEventListener('keydown', event => event.preventDefault(), { once: true });
    fireEvent.keyDown(left, { key: 'Escape' });
    expect(shell().dataset.drawer).toBe('left');
    fireEvent.keyDown(left, { key: 'Escape', isComposing: true });
    expect(shell().dataset.drawer).toBe('left');
    fireEvent.keyDown(left, { key: 'Escape' });
    expect(shell().dataset.drawer).toBeUndefined();

    toggle();
    fireEvent.click(document.querySelector('.shell-scrim') as Element);
    expect(shell().dataset.drawer).toBeUndefined();

    toggle();
    fireEvent.click(await within(left).findByRole('link', { name: /读书笔记/ }));
    expect(app.where()).toBe('/s/b');
    expect(shell().dataset.drawer).toBeUndefined();
    expect(shell().dataset.left).toBeUndefined();
    expect(localStorage.getItem('aalis.panels')).toBeNull();
  });

  it('⌘B 收起左栏、⌥⌘B 在 64em 到 80em 之间开关右侧面板的抽屉；Windows 上是 Ctrl', async () => {
    stubViewport(1100);
    app = await renderApp('/s/a', handlers);
    expect(press({ key: 'b', code: 'KeyB', metaKey: true }).defaultPrevented).toBe(true);
    expect(shell().dataset.left).toBe('collapsed');
    press({ key: '∫', code: 'KeyB', metaKey: true, altKey: true });
    expect(shell().dataset.drawer).toBe('right');
    press({ key: '∫', code: 'KeyB', metaKey: true, altKey: true });
    expect(shell().dataset.drawer).toBeUndefined();

    stubPlatform('Win32');
    expect(press({ key: 'b', code: 'KeyB', metaKey: true }).defaultPrevented).toBe(false);
    press({ key: 'b', code: 'KeyB', ctrlKey: true });
    expect(shell().dataset.left).toBeUndefined();
  });

  it('手机上界面里的「返回」回上一层：上一条历史就是上一层时退回去（与系统返回一样，之后能再前进），不多留历史', async () => {
    stubViewport(390);
    app = await renderApp('/', handlers);
    fireEvent.click(await screen.findByRole('link', { name: /整理周报/ }));
    expect(app.where()).toBe('/s/a');
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '返回' }));
    expect(app.where()).toBe('/');
    app.forward();
    expect(app.where()).toBe('/s/a');
    app.back();
    expect(app.where()).toBe('/');

    // 系统返回之后另进一个会话：上一层仍认得
    fireEvent.click(screen.getByRole('link', { name: /读书笔记/ }));
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '返回' }));
    expect(app.where()).toBe('/');
    app.forward();
    expect(app.where()).toBe('/s/b');
  });

  it('手机上退到打开页面之前的历史：分不清前后，「返回」换掉这一条去上一层，不会退出页面', async () => {
    stubViewport(390);
    app = await renderApp(['/s/a', '/'], handlers);
    app.back();
    expect(app.where()).toBe('/s/a');
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '返回' }));
    expect(app.where()).toBe('/');
  });

  it('手机上直接打开的第二层：「返回」换掉这一条去上一层，系统返回不会再回来', async () => {
    stubViewport(390);
    app = await renderApp('/s/a', handlers);
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '返回' }));
    expect(app.where()).toBe('/');
    app.back();
    expect(app.where()).toBe('/');
  });

  it('宽屏上 ⌥⌘B 收起右侧面板并记住', async () => {
    stubViewport(1440);
    app = await renderApp('/s/a', handlers);
    press({ key: '∫', code: 'KeyB', metaKey: true, altKey: true });
    expect(shell().dataset.right).toBe('collapsed');
    expect(stored()).toEqual({ left: { open: true }, right: { open: false } });
  });

  it('⇧⌘O 去新会话；浏览器保留的键不拦', async () => {
    stubViewport(390);
    app = await renderApp('/s/a', handlers);
    press({ key: 'O', code: 'KeyO', metaKey: true, shiftKey: true });
    expect(app.where()).toBe('/new');
    for (const letter of ['n', 't', 'w']) {
      expect(press({ key: letter, code: `Key${letter.toUpperCase()}`, metaKey: true }).defaultPrevented).toBe(false);
    }
  });
});

describe('两侧栏宽', () => {
  // 根字号 16px；jsdom 没有 PointerEvent，指针事件用 MouseEvent 发
  const LEFT = '调整左栏宽度';
  const RIGHT = '调整右侧面板宽度';
  const sessionHandlers = {
    ...handlers,
    'session/subscribe': () => snapshot([]),
    'session/config/get': () => ({ items: [] }),
  };
  const separator = (name: string) => screen.getByRole('separator', { name });
  const values = (target: HTMLElement) =>
    ['aria-valuenow', 'aria-valuemin', 'aria-valuemax'].map(name => Number(target.getAttribute(name)));
  const pointer = (target: Element, type: string, clientX: number) =>
    fireEvent(target, new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX }));
  /** 在 from 处按住分隔条，依次移到 moves 的各处，在最后一处松手 */
  const drag = (target: Element, from: number, ...moves: number[]) => {
    pointer(target, 'pointerdown', from);
    for (const x of moves) pointer(target, 'pointermove', x);
    pointer(target, 'pointerup', moves.at(-1) ?? from);
  };

  beforeEach(() => {
    stubViewport(1440);
    document.documentElement.style.fontSize = '16px';
    Element.prototype.setPointerCapture = () => {};
  });

  afterEach(() => {
    document.documentElement.style.fontSize = '';
    delete (Element.prototype as Partial<Element>).setPointerCapture;
  });

  it('方向键按步长调宽、到上下限为止，Home、End 到上下限；调过的宽度与收起状态存在同一条记录里', async () => {
    app = await renderApp('/', handlers);
    const left = separator(LEFT);
    expect(left.getAttribute('aria-orientation')).toBe('vertical');
    expect(left.tabIndex).toBe(0);
    expect(values(left)).toEqual([16.5, 13.75, 25]);
    expect(width('left')).toBe('16.5rem');

    fireEvent.keyDown(left, { key: 'ArrowRight' });
    expect(values(left)[0]).toBe(17.5);
    expect(width('left')).toBe('17.5rem');
    expect(stored()).toEqual({ left: { open: true, width: 17.5 }, right: { open: true } });

    fireEvent.keyDown(left, { key: 'ArrowLeft' });
    fireEvent.keyDown(left, { key: 'ArrowLeft' });
    expect(width('left')).toBe('15.5rem');
    fireEvent.keyDown(left, { key: 'ArrowLeft' });
    fireEvent.keyDown(left, { key: 'ArrowLeft' });
    expect(width('left')).toBe('13.75rem');
    expect(shell().dataset.left).toBeUndefined();
    fireEvent.keyDown(left, { key: 'End' });
    expect(width('left')).toBe('25rem');
    fireEvent.keyDown(left, { key: 'ArrowRight' });
    expect(width('left')).toBe('25rem');
    fireEvent.keyDown(left, { key: 'Home' });
    expect(values(left)[0]).toBe(13.75);
    expect(stored()).toEqual({ left: { open: true, width: 13.75 }, right: { open: true } });
  });

  it('右侧面板的分隔条往左是加宽：方向键与拖动都一样', async () => {
    app = await renderApp('/s/s1', sessionHandlers);
    const right = separator(RIGHT);
    expect(values(right)).toEqual([22.5, 18.75, 37.5]);
    fireEvent.keyDown(right, { key: 'ArrowLeft' });
    expect(width('right')).toBe('23.5rem');
    drag(right, 1000, 960, 920);
    expect(width('right')).toBe('28.5rem');
    expect(stored()).toEqual({ left: { open: true }, right: { open: true, width: 28.5 } });
  });

  it('双击分隔条恢复默认宽度，记录里不再带宽度', async () => {
    localStorage.setItem('aalis.panels', JSON.stringify({ left: { open: true, width: 20 }, right: { open: true } }));
    app = await renderApp('/', handlers);
    expect(width('left')).toBe('20rem');
    fireEvent.doubleClick(separator(LEFT));
    expect(width('left')).toBe('16.5rem');
    expect(values(separator(LEFT))[0]).toBe(16.5);
    expect(stored()).toEqual({ left: { open: true }, right: { open: true } });
  });

  it('拖动：栏宽跟着指针变、到上限为止，松手才记下；没有移动的点按与被打断的拖动都不改', async () => {
    app = await renderApp('/', handlers);
    const left = separator(LEFT);
    pointer(left, 'pointerdown', 300);
    pointer(left, 'pointermove', 340);
    expect(width('left')).toBe('19rem');
    expect(stored()).toBeNull();
    pointer(left, 'pointerup', 340);
    expect(values(left)[0]).toBe(19);
    expect(stored()).toEqual({ left: { open: true, width: 19 }, right: { open: true } });

    drag(left, 300, 900);
    expect(width('left')).toBe('25rem');
    expect(stored().left).toEqual({ open: true, width: 25 });

    fireEvent.doubleClick(left);
    drag(left, 300);
    expect(stored().left).toEqual({ open: true });

    pointer(left, 'pointerdown', 300);
    pointer(left, 'pointermove', 360);
    expect(width('left')).toBe('20.25rem');
    pointer(left, 'pointercancel', 360);
    expect(width('left')).toBe('16.5rem');
    pointer(left, 'pointermove', 400);
    expect(width('left')).toBe('16.5rem');
    expect(stored().left).toEqual({ open: true });
  });

  it('拖到下限以下松手即收起，与快捷键收起是同一个状态；再展开回到拖动前的宽度；恰好拖到下限不收起', async () => {
    localStorage.setItem('aalis.panels', JSON.stringify({ left: { open: true, width: 20 }, right: { open: true } }));
    app = await renderApp('/s/s1', sessionHandlers);
    const left = separator(LEFT);
    pointer(left, 'pointerdown', 300);
    pointer(left, 'pointermove', 100);
    expect(width('left')).toBe('13.75rem');
    expect(shell().dataset.left).toBeUndefined();
    pointer(left, 'pointerup', 100);
    expect(shell().dataset.left).toBe('collapsed');
    expect(stored()).toEqual({ left: { open: false, width: 20 }, right: { open: true } });

    press({ key: 'b', code: 'KeyB', metaKey: true });
    expect(shell().dataset.left).toBeUndefined();
    expect(width('left')).toBe('20rem');

    drag(left, 300, 200);
    expect(shell().dataset.left).toBeUndefined();
    expect(width('left')).toBe('13.75rem');

    drag(separator(RIGHT), 1000, 1400);
    expect(shell().dataset.right).toBe('collapsed');
    expect(stored().right).toEqual({ open: false });
  });
});

describe('搜索', () => {
  const REST = {
    '/api/plugins': {
      plugins: [
        plugin('zz-jobs:night', { displayName: '定时计划' }),
        plugin('zz-auth', { displayName: '权限' }),
        plugin('zz-notes', { displayName: '笔记本', state: 'error', error: '坏了' }),
      ],
    },
    '/api/pages': { pages: [JOBS, SETTINGS_PAGE, NOTES] },
  };
  const found = {
    'sessions/list': lists(params =>
      params.archived ? [] : mine.filter(session => !params.query || session.title.includes(params.query)),
    ),
  };
  const dialog = () => screen.getByRole('dialog', { name: '搜索' });
  const input = () => within(dialog()).getByRole('combobox', { name: '搜索会话、页面与插件' });
  /** 结果按组：组名与各项的名字（不含后面那句出处） */
  const groups = () =>
    within(dialog())
      .queryAllByRole('group')
      .map(group => [
        group.getAttribute('aria-label'),
        within(group)
          .getAllByRole('option')
          .map(option => option.firstElementChild?.textContent),
      ]);
  const type = (value: string) => fireEvent.change(input(), { target: { value } });

  it('重连后快速搜索按当前词重查会话和归档，不再列出断线期间删除的会话', async () => {
    stubViewport(1440);
    let id = 's1';
    app = await renderApp('/', {
      'sessions/list': lists(p => (p.query === '周报' && !p.archived ? [summary(id)] : [])),
    });
    press({ key: 'k', metaKey: true });
    type('周报');
    await within(dialog()).findByRole('option', { name: /s1/ });
    act(() => app?.session.reconnect());
    expect(within(dialog()).queryByRole('option')).toBeNull();
    id = 's2';
    await app.reconnect();
    expect(groups()).toEqual([['会话', ['s2']]]);
    expect(
      listRequests()
        .filter(p => p.query === '周报')
        .map(p => p.archived),
    ).toEqual([undefined, true]);
  });

  it('⌘K 打开；按输入搜索，方向键选、回车打开，输入法组字的回车不算', async () => {
    stubViewport(1440);
    app = await renderApp('/', handlers);
    press({ key: 'k', code: 'KeyK', metaKey: true });
    const input = within(dialog()).getByRole('combobox');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '周报' } });
    await vi.waitFor(() => expect(within(dialog()).getAllByRole('option')).toHaveLength(2));
    const server = FakeWebSocket.at('/session');
    expect(server.request('sessions/list').params).toMatchObject({ query: '周报' });
    const options = within(dialog()).getAllByRole('option');
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    const scroll = vi.spyOn(options[1], 'scrollIntoView');
    expect(fireEvent.keyDown(input, { key: 'ArrowDown' })).toBe(false);
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
    await act(async () =>
      server.notify('sessions/changed', {
        upserts: [summary('c')],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(app.where()).toBe('/');
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    expect(app.where()).toBe('/s/b');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('会话、页面与插件分组列出：页面按名字找、插件按显示名与 id 找，不分大小写，会话面板的页面不列；方向键跨组选，回车打开', async () => {
    stubViewport(1440);
    app = await renderApp('/', found, REST);
    press({ key: 'k', code: 'KeyK', metaKey: true });
    type('笔记');
    await vi.waitFor(() =>
      expect(groups()).toEqual([
        ['会话', ['读书笔记']],
        ['插件', ['笔记本']],
      ]),
    );
    expect(within(dialog()).getByRole('option', { name: /笔记本/ }).textContent).toBe('笔记本失败');
    type('ZZ-AUTH');
    await vi.waitFor(() => expect(groups()).toEqual([['插件', ['权限']]]));
    type('计划');
    await vi.waitFor(() =>
      expect(groups()).toEqual([
        ['页面', ['计划（night）']],
        ['插件', ['定时计划（night）']],
      ]),
    );
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    const active = within(dialog()).getByRole('option', { selected: true });
    expect(active.textContent).toContain('定时计划');
    expect(input().getAttribute('aria-activedescendant')).toBe(active.id);
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect(app.where()).toBe('/plugins/zz-jobs%3Anight');
    expect(screen.queryByRole('dialog')).toBeNull();

    press({ key: 'k', code: 'KeyK', metaKey: true });
    type('权限');
    await vi.waitFor(() =>
      expect(groups()).toEqual([
        ['页面', ['权限']],
        ['插件', ['权限']],
      ]),
    );
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect(app.where()).toBe('/settings/p/zz-auth/auth');
  });

  it('空的输入只列会话；会话服务不在时照样找页面与插件，什么都没找到时写明', async () => {
    stubViewport(1440);
    app = await renderApp('/', found, REST);
    press({ key: 'k', code: 'KeyK', metaKey: true });
    await vi.waitFor(() => expect(groups()).toEqual([['会话', ['整理周报', '读书笔记']]]));
    act(() => {
      dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    press({ key: 'k', code: 'KeyK', metaKey: true });
    type('计划');
    expect(groups()).toEqual([
      ['页面', ['计划（night）']],
      ['插件', ['定时计划（night）']],
    ]);
    type('没有这个');
    expect(within(dialog()).getByText('没有找到')).toBeTruthy();
  });

  it('owner 的会话的出处写它所在工作区的名字，没有场所的写默认工作区的', async () => {
    stubViewport(1440);
    const proj = workspace('w1', { name: '项目甲' });
    const sessions = [
      summary('a', { title: '整理周报', place: placeIn(proj) }),
      summary('u', { title: '空记录', place: undefined }),
    ];
    const home = { ...HOME_WORKSPACE, name: '<默认的那一组>' };
    app = await renderApp('/', { 'sessions/list': lists(() => sessions, [], [home, proj]) });
    press({ key: 'k', code: 'KeyK', metaKey: true });
    await vi.waitFor(() =>
      expect(
        within(dialog())
          .getAllByRole('option')
          .map(option => option.textContent),
      ).toEqual(['整理周报项目甲', '空记录<默认的那一组>']),
    );
  });

  it('同名的两个项目工作区里的会话：出处带上区分段', async () => {
    stubViewport(1440);
    const work = workspace('a1', { name: 'app', root: '/zz/work/app' });
    const personal = workspace('a2', { name: 'app', root: '/zz/personal/app' });
    const sessions = [
      summary('a', { title: '周报甲', place: placeIn(work) }),
      summary('b', { title: '周报乙', place: placeIn(personal) }),
    ];
    app = await renderApp('/', { 'sessions/list': lists(() => sessions, [], [HOME_WORKSPACE, work, personal]) });
    press({ key: 'k', code: 'KeyK', metaKey: true });
    await vi.waitFor(() =>
      expect(
        within(dialog())
          .getAllByRole('option')
          .map(option => option.textContent),
      ).toEqual(['周报甲app（work）', '周报乙app（personal）']),
    );
  });

  it('输入了字时另搜已归档的会话：接在没归档的后面，出处前写「已归档」；空的输入不列已归档的', async () => {
    stubViewport(1440);
    const archived = [summary('z', { title: '旧周报', archived: true })];
    app = await renderApp('/', {
      'sessions/list': lists(params =>
        (params.archived ? archived : mine).filter(s => s.title.includes(params.query ?? '')),
      ),
    });
    press({ key: 'k', code: 'KeyK', metaKey: true });
    await vi.waitFor(() => expect(groups()).toEqual([['会话', ['整理周报', '读书笔记']]]));
    expect(listRequests().some(p => p.archived)).toBe(false);
    type('周报');
    await vi.waitFor(() =>
      expect(
        within(dialog())
          .getAllByRole('option')
          .map(option => option.textContent),
      ).toEqual(['整理周报默认工作区', '旧周报已归档，默认工作区']),
    );
    expect(listRequests().filter(p => p.query === '周报')).toEqual([
      { query: '周报', limit: 20 },
      { query: '周报', archived: true, limit: 20 },
    ]);
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect(app.where()).toBe('/s/z');
  });

  it('已归档的房间的出处写它所在的组名：组取已归档那一次回应的 archivedGroups', async () => {
    stubViewport(1440);
    const rooms = [room('r1', 'onebot-a', { title: '读书会' })];
    const archived = [room('r2', 'onebot-b', { title: '旧读书会', archived: true })];
    const search = lists(
      params => (params.archived ? archived : rooms).filter(s => s.title.includes(params.query ?? '')),
      [group('onebot-a', { label: 'QQ（甲）', rooms: 1 })],
    );
    app = await renderApp('/', {
      'sessions/list': params => ({
        ...search(params),
        ...(params.archived ? { archivedGroups: [group('onebot-b', { label: 'QQ（乙）', rooms: 1 })] } : {}),
      }),
    });
    press({ key: 'k', code: 'KeyK', metaKey: true });
    type('读书会');
    await vi.waitFor(() =>
      expect(
        within(dialog())
          .getAllByRole('option')
          .map(option => option.textContent),
      ).toEqual(['读书会QQ（甲）', '旧读书会已归档，QQ（乙）']),
    );
  });

  it('页面表与插件列表没取到时写明原因', async () => {
    stubViewport(1440);
    const broken = (error: string) => () => Response.json({ error }, { status: 500 });
    app = await renderApp('/', found, { '/api/pages': broken('页面表坏了'), '/api/plugins': broken('插件列表坏了') });
    press({ key: 'k', code: 'KeyK', metaKey: true });
    type('计划');
    expect(await within(dialog()).findByText('页面表没取到：页面表坏了')).toBeTruthy();
    expect(within(dialog()).getByText('插件列表没取到：插件列表坏了')).toBeTruthy();
  });

  it('左栏顶部的搜索按钮打开同一个框；没有结果时写明', async () => {
    stubViewport(1440);
    app = await renderApp('/', { 'sessions/list': lists(params => (params.query ? [] : mine)) });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    type('没有');
    expect(await within(dialog()).findByText('没有找到')).toBeTruthy();
  });
});

describe('连接状态', () => {
  const bar = () => screen.getByRole('status', { name: '连接状态' });

  it('断线时出现横条，重连上写「已恢复」，两秒后收起', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubViewport(1440);
    app = await renderApp('/', handlers);
    expect(bar().textContent).toBe('');
    act(() => FakeWebSocket.at('/session').drop());
    expect(bar().textContent).toBe('连接断开，正在重连…');
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await app.reconnect();
    expect(bar().textContent).toBe('已恢复');
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(bar().textContent).toBe('');
  });

  it('在场上报跟着会话连接：页面上有键盘或指针活动时报在场', async () => {
    stubViewport(1440);
    app = await renderApp('/', handlers);
    fireEvent.pointerDown(document.body);
    expect(
      FakeWebSocket.at('/session')
        .frames.filter(f => f.method === 'presence/update')
        .map(f => f.params),
    ).toEqual([{ active: true }]);
  });

  it('一次也没连上就断开、页面的请求却正常（升级被来源校验拒绝）连着两回：横条提示检查反向代理是否转发了原始的 Host；请求也不通时照旧写断线', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubViewport(1440);
    let restUp = true;
    app = await renderApp('/', handlers, {
      '/api/auth/status': () => (restUp ? { authed: true } : Response.error()),
    });
    const refuse = async (delay: number) => {
      await act(() => vi.advanceTimersByTimeAsync(delay));
      act(() => FakeWebSocket.at('/session').drop());
      await act(() => vi.advanceTimersByTimeAsync(0));
    };
    act(() => FakeWebSocket.at('/session').drop());
    expect(bar().textContent).toBe('连接断开，正在重连…');
    await refuse(1_000);
    expect(bar().textContent, '只被拒了一回').toBe('连接断开，正在重连…');
    await refuse(2_000);
    await vi.waitFor(() =>
      expect(bar().textContent).toBe(
        '连接一直被服务端拒绝，页面的其他请求却正常：经反向代理访问时，检查代理是否转发了原始的 Host 请求头',
      ),
    );
    restUp = false;
    await refuse(5_000);
    await vi.waitFor(() => expect(bar().textContent).toBe('连接断开，正在重连…'));
    restUp = true;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await app.reconnect();
    expect(bar().textContent).toBe('已恢复');
  });

  it('管理连接断开同样报断线', async () => {
    stubViewport(1440);
    app = await renderApp('/', handlers);
    act(() => FakeWebSocket.at('/admin').drop());
    expect(bar().textContent).toBe('连接断开，正在重连…');
  });

  it('会话连接在界面挂载之前就握手完：功能位照样到位、输入框可用；会话列表、后台任务与会话设置都取了，同一个请求只发一次', async () => {
    stubViewport(1440);
    app = await renderApp('/', handlers, undefined, { handshakeFirst: true });
    const input = within(screen.getByRole('main')).getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    expect(screen.queryByText('没有对话服务，暂时不能发消息')).toBeNull();
    expect(await screen.findByText('整理周报')).toBeTruthy();
    await act(async () => {});
    const sent = FakeWebSocket.at('/session').frames.map(frame => `${frame.method} ${JSON.stringify(frame.params)}`);
    for (const method of ['sessions/list', 'background/list', 'session/config/layer/get']) {
      expect(
        sent.some(line => line.startsWith(`${method} `)),
        method,
      ).toBe(true);
    }
    expect(sent.filter((line, i) => sent.indexOf(line) !== i)).toEqual([]);
  });

  it('会话服务不在（关闭码 4013）不算断线；桌面上只在主区写「没有会话服务」，房间表同样写在主区；手机第一层写在会话列表里', async () => {
    stubViewport(1440);
    app = await renderApp('/', handlers);
    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    expect(bar().textContent).toBe('');
    expect(within(screen.getByRole('main')).getByText('没有会话服务')).toBeTruthy();
    expect(screen.getAllByText('没有会话服务')).toHaveLength(1);

    app.close();
    app = await renderApp('/rooms?platform=onebot', handlers);
    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    expect(within(screen.getByRole('main')).getByText('没有会话服务')).toBeTruthy();
    expect(screen.getAllByText('没有会话服务')).toHaveLength(1);

    app.close();
    stubViewport(390);
    app = await renderApp('/', handlers);
    act(() => FakeWebSocket.at('/session').drop(4013, '会话服务不在'));
    expect(within(screen.getByRole('navigation', { name: '会话' })).getByText('没有会话服务')).toBeTruthy();
  });

  it('服务端关闭：横条写明，管理连接重连上以后整页重新加载；client.reload 立即重新加载', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubViewport(1440);
    // jsdom 不支持整页加载，调用 location.reload() 时报「Not implemented: navigation」
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reloads = () => errors.mock.calls.filter(call => String(call[0]).includes('navigation')).length;
    app = await renderApp('/', handlers);
    const admin = FakeWebSocket.at('/admin');
    act(() => admin.push({ type: 'server.closing' }));
    expect(bar().textContent).toBe('服务端已关闭，连上后自动刷新页面');
    act(() => admin.drop());
    expect(bar().textContent).toBe('服务端已关闭，连上后自动刷新页面');
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(reloads()).toBe(0);
    act(() => FakeWebSocket.at('/admin').open());
    await vi.waitFor(() => expect(reloads()).toBe(1));
    act(() => FakeWebSocket.at('/admin').push({ type: 'client.reload' }));
    expect(reloads()).toBe(2);
  });
});

it.each(['有结果', '查询失败'])('搜索词改变后清除上一次的会话结果与错误（%s）', async outcome => {
  stubViewport(1440);
  app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  await act(async () => {
    if (outcome === '有结果') server().reply('sessions/list', lists(() => [summary('old')])({}));
    else server().fail('sessions/list', '查询中断');
  });
  const search = screen.getByRole('combobox');
  if (outcome === '查询失败') expect(screen.getByText(/查询中断/)).toBeTruthy();
  fireEvent.change(search, { target: { value: 'new' } });
  expect(screen.queryByText(/查询中断/)).toBeNull();
  fireEvent.keyDown(search, { key: 'Enter' });
  await act(async () => {});
  expect(app.where()).toBe('/s/s1');
});

it.each(['回包前', '回包后'])('快速搜索%s收到删除通知，回车不能打开已删除的命中', async when => {
  stubViewport(1440);
  app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  const reply = () => act(async () => server().reply('sessions/list', lists(() => [summary('gone')])({})));
  if (when === '回包后') {
    await reply();
    expect(screen.getByRole('option').textContent).toContain('gone');
  }
  act(() =>
    server().notify('sessions/changed', {
      workspaces: [HOME_WORKSPACE],
      groups: [],
      removes: ['gone'],
      upserts: [],
    }),
  );
  if (when === '回包前') await reply();
  expect(screen.queryByRole('option')).toBeNull();
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  await act(async () => {});
  expect(app.where()).toBe('/s/s1');
});

it('快速搜索中输入法组字时向下选择候选不能切换选中的会话', async () => {
  stubViewport(1440);
  app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  await act(async () => server().reply('sessions/list', lists(() => [summary('s1'), summary('s2')])({})));
  const box = screen.getByRole('combobox');
  const current = box.getAttribute('aria-activedescendant');
  expect(current).toBeTruthy();
  const allowed = fireEvent.keyDown(box, { key: 'ArrowDown', isComposing: true, keyCode: 229 });
  expect([allowed, box.getAttribute('aria-activedescendant')]).toEqual([true, current]);
});

it('抽屉里获得焦点的标签被推送移除后 Esc 先关抽屉', async () => {
  stubViewport(1100);
  const task = plan([{ id: 1, title: '整理资料', status: 'in-progress' }]);
  app = await renderApp('/s/s1/plan', {
    'session/subscribe': () => snapshot([turn('t1'), task], { session: { running: true } }),
  });
  screen.getByRole('tab', { name: '计划' }).focus();
  act(() => push('completed', plan([])));
  expect(shell().dataset.drawer).toBe('right');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape', repeat: true });
  expect(shell().dataset.drawer).toBe('right');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape', isComposing: true });
  expect(shell().dataset.drawer).toBe('right');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(requests('turn/abort')).toEqual([]);
  expect(document.querySelector('.shell-scrim')).toBeNull();
});

it.each([900, 1440])('没有侧栏的页面在宽度 %i 下按侧栏快捷键不显示遮罩也不改布局', async width => {
  stubViewport(width);
  app = await renderApp('/pages', {});
  expect(document.querySelector('.shell-right')).toBeNull();
  expect(fireEvent.keyDown(document, { key: 'b', altKey: true, metaKey: true })).toBe(true);
  expect(fireEvent.keyDown(document, { key: 'b', metaKey: true })).toBe(true);
  expect(document.querySelector('.shell-scrim')).toBeNull();
  expect(localStorage.getItem('aalis.panels')).toBeNull();
});

it('快速搜索中的命中改名后仍匹配时显示新标题', async () => {
  stubViewport(1440);
  let hit = summary('s2', { title: '报告初稿' });
  app = await renderApp('/s/s1', {
    'session/subscribe': () => snapshot([]),
    'sessions/list': lists(p => (p.archived ? [] : [hit])),
  });
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '报告' } });
  await act(async () => {});
  expect(screen.getByRole('option').textContent).toContain('报告初稿');
  const notify = (upserts: (typeof hit)[], removes: string[]) =>
    act(async () =>
      server().notify('sessions/changed', { upserts, removes, groups: [], workspaces: [HOME_WORKSPACE] }),
    );
  hit = { ...hit, title: '报告定稿' };
  await notify([hit], []);
  expect(screen.getByRole('option').textContent).toContain('报告定稿');
  await notify([], [hit.id]);
  expect(screen.queryByRole('option')).toBeNull();
  await notify([hit], []);
  expect(screen.getByRole('option').textContent).toContain('报告定稿');
});

it('对话框打开时，焦点落在正文也不会用 Esc 关掉下面的抽屉', async () => {
  stubViewport(900);
  app = await renderApp('/', handlers);
  fireEvent.keyDown(document, { key: 'b', metaKey: true });
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(shell().dataset.drawer).toBe('left');
});

it.each(['成功', '失败'])('快速搜索取数途中会话变了，这一次%s返回之后再取一次，以后一次为准', async result => {
  stubViewport(1440);
  app = await renderApp('/', {});
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  const asked = () => requests('sessions/list').filter(params => (params as { limit?: number }).limit === 20);
  expect(asked()).toHaveLength(1);
  const hit = summary('target', { title: '新名称' });
  const changed = () =>
    act(() =>
      server().notify('sessions/changed', { upserts: [hit], removes: [], groups: [], workspaces: [HOME_WORKSPACE] }),
    );
  changed();
  changed();
  expect(asked()).toHaveLength(1);
  await act(async () => {
    if (result === '成功') server().reply('sessions/list', lists(() => [summary('old', { title: '旧的一项' })])({}));
    else server().fail('sessions/list', '查询失败');
  });
  expect(asked()).toHaveLength(2);
  expect(screen.getByText(result === '成功' ? '旧的一项' : /查询失败/)).toBeTruthy();
  await act(async () => server().reply('sessions/list', lists(() => [hit])({})));
  expect(screen.getByRole('option').textContent).toContain('新名称');
  expect(screen.queryByText(/查询失败/)).toBeNull();
  expect(asked()).toHaveLength(2);
});

it.each(['成功', '失败'])('换了搜索词之后，上一个词的查询%s才返回，不算数；选中回到第一项', async result => {
  stubViewport(1440);
  app = await renderApp('/', {});
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  const rows = lists(() => [summary('a', { title: '周报甲' }), summary('b', { title: '周报乙' })])({});
  const reply = (id: number, body: object) => act(async () => server().push({ jsonrpc: '2.0', id, ...body }));
  const first = server().request('sessions/list').id!;
  await reply(first, { result: rows });
  const input = screen.getByRole('combobox');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(screen.getByRole('option', { selected: true }).textContent).toContain('周报乙');
  const asked = (query: string) =>
    server().frames.filter(frame => frame.method === 'sessions/list' && frame.params?.query === query);
  fireEvent.change(input, { target: { value: '周' } });
  fireEvent.change(input, { target: { value: '周报' } });
  for (const { id, params } of asked('周报'))
    await reply(id!, { result: params?.archived ? lists(() => [])({}) : rows });
  expect(screen.getByRole('option', { selected: true }).textContent).toContain('周报甲');
  const stale = lists(() => [summary('old', { title: '周历' })])({});
  for (const { id } of asked('周'))
    await reply(id!, result === '成功' ? { result: stale } : { error: { code: -32603, message: '查询过期' } });
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
    expect.stringContaining('周报甲'),
    expect.stringContaining('周报乙'),
  ]);
  expect(screen.queryByText(/查询过期/)).toBeNull();
});

it('快速搜索里选中的一项被推送挪了位置，回车仍打开它；它不在了就回到第一项', async () => {
  stubViewport(1440);
  let rows = [summary('a', { title: '甲' }), summary('b', { title: '乙' })];
  app = await renderApp('/', { 'sessions/list': lists(() => rows) });
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  const input = await screen.findByRole('combobox');
  await act(async () => {});
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  const selected = () => screen.getByRole('option', { selected: true }).textContent;
  expect(selected()).toContain('乙');
  const changed = (removes: string[]) =>
    act(async () =>
      server().notify('sessions/changed', { upserts: rows, removes, groups: [], workspaces: [HOME_WORKSPACE] }),
    );
  rows = [...rows].reverse();
  await changed([]);
  expect(screen.getAllByRole('option')[0].textContent).toContain('乙');
  expect(selected()).toContain('乙');
  rows = [rows[1]];
  await changed(['b']);
  expect(selected()).toContain('甲');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(app.where()).toBe('/s/a');
});

it.each([
  [1100, '/s/s1/settings', 'right'],
  [1100, '/s/s1', undefined],
  [1440, '/s/s1/settings', undefined],
  [390, '/s/s1/settings', undefined],
])('宽度 %i 直接打开 %s，右侧抽屉是 %s', async (width, path, drawer) => {
  stubViewport(width);
  app = await renderApp(path, {
    'session/subscribe': () => snapshot([]),
    'session/config/get': () => ({ items: [] }),
  });
  expect(shell().dataset.drawer).toBe(drawer);
});

it('手机上后退再前进回到用量，关上后再退一次回到会话列表', async () => {
  stubViewport(390);
  app = await renderApp('/', {
    'sessions/list': lists(() => [summary('s1', { title: '整理周报' })]),
    'session/subscribe': () => snapshot([usage({ parts: [{ label: '历史消息', tokens: 10 }] })]),
    'session/config/get': () => ({ items: [] }),
  });
  fireEvent.click(await screen.findByRole('link', { name: /整理周报/ }));
  fireEvent.click(await main().findByRole('button', { name: '上下文已用 42%' }));
  expect(app.where()).toBe('/s/s1/usage');
  app.back();
  app.forward();
  expect(app.where()).toBe('/s/s1/usage');
  const sheet = within(screen.getByRole('dialog', { name: '上下文用量' }));
  fireEvent.click(sheet.getByRole('button', { name: '关闭' }));
  expect(app.where()).toBe('/s/s1');
  app.back();
  expect(app.where()).toBe('/');
});

it('从打开右抽屉的会话后退到没有右栏的页面，遮罩随抽屉消失', async () => {
  stubViewport(1100);
  app = await renderApp(['/pages', '/s/s1'], { ...handlers, 'session/subscribe': () => snapshot([]) });
  fireEvent.click(main().getByRole('button', { name: '会话面板' }));
  expect(within(shell()).getByRole('complementary', { name: '会话面板' })).toBeTruthy();
  expect(shell().querySelector('.shell-scrim')).toBeTruthy();
  app.back();
  expect(app.where()).toBe('/pages');
  expect(shell().querySelector('.shell-right')).toBeNull();
  expect(shell().querySelector('.shell-scrim')).toBeNull();
});

it('工作区设置服务退出时，新会话页的右抽屉与遮罩一起消失', async () => {
  stubViewport(1100);
  app = await renderApp('/', handlers);
  fireEvent.click(main().getByRole('button', { name: '会话面板' }));
  expect(within(shell()).getByRole('complementary', { name: '会话面板' })).toBeTruthy();
  expect(shell().querySelector('.shell-scrim')).toBeTruthy();
  act(() => server().notify('features/changed', { features: { ...INIT.features, settings: false } }));
  expect(shell().querySelector('.shell-right')).toBeNull();
  expect(shell().querySelector('.shell-scrim')).toBeNull();
});

it.each([
  { side: 'left', width: 900, docked: 1024 },
  { side: 'right', width: 1100, docked: 1280 },
])('抽屉 $side 随窗口拉宽变常驻时，首次按 Esc 能停下当前回合', async ({ side, width, docked }) => {
  const viewport = stubViewport(width);
  app = await renderApp('/s/s1', {
    'session/subscribe': () => snapshot([turn('t1')], { session: { running: true } }),
    'turn/abort': () => ({}),
  });
  fireEvent.keyDown(document, { key: 'b', metaKey: true, altKey: side === 'right' });
  expect(shell().dataset.drawer).toBe(side);
  viewport.resize(docked - 1);
  fireEvent(window, new Event('resize'));
  expect(shell().dataset.drawer).toBe(side);
  viewport.resize(docked);
  fireEvent(window, new Event('resize'));
  expect(shell().dataset.drawer).toBeUndefined();
  const input = main().getByRole('textbox', { name: '消息' });
  input.focus();
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(requests('turn/abort')).toEqual([{ sessionId: 's1', turnId: 't1' }]);
});
