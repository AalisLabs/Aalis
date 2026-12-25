// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { RPC_ERROR_CODES } from '../../packages/api-session-protocol/src/index.js';
import type { SessionSummary, WorkspaceGroup } from '../../packages/plugin-webui-client/src/protocol/session-client.js';
import { stubViewport } from '../helpers/browser.js';
import type { FakeHandlers } from '../helpers/fake-websocket.js';
import {
  type Harness,
  HOME_WORKSPACE,
  lists,
  main,
  renderApp,
  requests,
  server,
  setupDesktop,
  setupDialogs,
  summary,
  workspace,
} from './harness.js';
import { snapshot, turn, userMessage } from './items.js';

// ════════════════════════════════════════════════════════════
// 工作区的目录：左栏每个工作区那一行的「更多」里有「目录」（这一组带 dirs 时才有，有附加目录时写明另有几个），项目工作区另有
// 「取消登记」，两项都没有时不出「更多」；会话页上没有目录的入口。点开是写明工作区的「目录」对话框：主目录、附加目录（逐行
// 移除）与添加（路径框加文件夹列表），增删按工作区的场所键发。两种出错的原因都写在框里、不关；对话框与菜单都跟着推送来的各组
// 变，不在本地先改；这一组不带 dirs 了或工作区没了时框跟着没。关掉后焦点回到打开它的那一行的「更多」；框关掉之后才回的出错弹提示条。
// ════════════════════════════════════════════════════════════

const HOME = '/zz/code/proj';
const NOTES = '/zz/notes';
const KEY = HOME_WORKSPACE.key;

type Dirs = NonNullable<WorkspaceGroup['dirs']>;

// 把一件事卡在「一次渲染提交」与「那次提交的被动副作用」之间：框架的调度器在模块初始化时取走 setImmediate，这里在它加载
// 之前包一层。调度器排下一个宏任务（渲染与提交）时紧跟着排上 between；提交之后调度器让出、另排的那个宏任务（被动副作用）
// 就在 between 之后。fired 记它排上了没有：调度器换了排法、没排上时用例要红，不能悄悄地不再守着这个时间窗
const gap = vi.hoisted(() => {
  const real = globalThis.setImmediate;
  const state: { between?: () => void; fired: number } = { fired: 0 };
  globalThis.setImmediate = ((callback: (...args: unknown[]) => void, ...args: unknown[]) => {
    const handle = real(callback, ...args);
    const { between } = state;
    if (between) {
      state.between = undefined;
      state.fired++;
      real(between);
    }
    return handle;
  }) as typeof setImmediate;
  return state;
});

let app: Harness | undefined;

setupDialogs();

beforeEach(setupDesktop);

afterEach(() => {
  app?.close();
  app = undefined;
  // 用例在它被排上之前就失败时不留给下一条：留着会在下一条用例里执行，把那一条也带红
  gap.between = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** 默认工作区那一组：带上 dirs（不给时不带） */
const home = (dirs?: Dirs): WorkspaceGroup => (dirs ? { ...HOME_WORKSPACE, dirs } : HOME_WORKSPACE);
/** 项目工作区「项目甲」那一组：带上 dirs（不给时不带） */
const project = (dirs?: Dirs): WorkspaceGroup => workspace('w1', { name: '项目甲', ...(dirs ? { dirs } : {}) });

const left = () => screen.getByRole('navigation', { name: '会话' });

/**
 * 在 url 上打开界面（缺省是会话 s1，场所是默认工作区），工作区的各组是 workspaces；服务端照 handlers 回，s1 的摘要另带
 * session。等会话页与左栏的工作区画出来（手机的会话页上没有左栏）
 */
async function openWith(
  workspaces: WorkspaceGroup[],
  handlers: FakeHandlers = {},
  session: Partial<SessionSummary> = {},
  url: string | string[] = '/s/s1',
) {
  const mine = [summary('s1', { title: '整理周报', ...session })];
  app = await renderApp(url, {
    'sessions/list': lists(p => (p.section === 'owner' ? mine : []), [], workspaces),
    'session/subscribe': () =>
      snapshot([userMessage('u1', '在吗'), ...(session.running ? [turn('t1')] : [])], { session }),
    'session/config/get': () => ({ items: [] }),
    'dirs/list': ({ path }) =>
      path === '/zz/code' ? { path, parent: '/zz', dirs: [] } : { path: '/zz', parent: '/', dirs: ['code'] },
    ...handlers,
  });
  if (url === '/s/s1') {
    await vi.waitFor(() => expect(document.querySelector('.panel-title')?.textContent).toContain('整理周报'));
  }
  if (screen.queryByRole('navigation', { name: '会话' })) {
    await within(left()).findByRole('button', { name: '在「默认工作区」里新建会话' });
  }
}

/** 同上，各组只有默认工作区，带着 dirs */
const open = (dirs: Dirs | undefined, handlers: FakeHandlers = {}, session: Partial<SessionSummary> = {}) =>
  openWith([home(dirs)], handlers, session);

/** 这个工作区那一行的「更多」；没有时为 null */
const more = (name = '默认工作区') => within(left()).queryByRole('button', { name: `「${name}」的更多操作` });
/** 这个工作区那一行的「更多」里各项的名字：打开数一遍，再按 Esc 关上 */
function menuOf(name = '默认工作区'): string[] {
  fireEvent.click(more(name) as HTMLElement);
  const menu = screen.getByRole('menu');
  const names = within(menu)
    .getAllByRole('menuitem')
    .map(item => item.textContent ?? '');
  fireEvent.keyDown(menu, { key: 'Escape' });
  return names;
}
/** 从这个工作区那一行的「更多」里打开「目录」 */
function openDirs(name = '默认工作区') {
  fireEvent.click(more(name) as HTMLElement);
  fireEvent.click(screen.getByRole('menuitem', { name: /^目录/ }));
}
const dialog = (name = '默认工作区') => within(screen.getByRole('dialog', { name: `「${name}」的目录` }));
/** 开着的「目录」对话框，不论是哪个工作区的；没有时为 null */
const dirsDialog = () => screen.queryByRole('dialog', { name: /的目录$/ });
/** 对话框里列出的附加目录：每行一个移除按钮 */
const extraRows = (name?: string) =>
  dialog(name)
    .queryAllByRole('button', { name: /^移除附加目录 / })
    .map(button => button.closest('li')?.textContent);

/** 服务端推一次各组 */
function pushGroups(workspaces: WorkspaceGroup[]) {
  act(() => server().notify('sessions/changed', { upserts: [], removes: [], groups: [], workspaces }));
}
/** 服务端推一次各组：只有默认工作区，带着 dirs（不给时不带），fields 另改这一组 */
const pushDirs = (dirs?: Dirs, fields: Partial<WorkspaceGroup> = {}) => pushGroups([{ ...home(dirs), ...fields }]);

/** 共用的对话框替身不还焦点。这里照浏览器的做法：showModal 记下那一刻有焦点的元素，close 时它还在就把焦点还给它 */
function returnFocus() {
  const stub = { showModal: HTMLDialogElement.prototype.showModal, close: HTMLDialogElement.prototype.close };
  const previous = new WeakMap<HTMLDialogElement, Element>();
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
    const active = document.activeElement;
    if (active && active !== document.body) previous.set(this, active);
    stub.showModal.call(this);
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
    stub.close.call(this);
    const back = previous.get(this);
    if (back instanceof HTMLElement && back.isConnected) back.focus();
  };
  onTestFinished(() => {
    Object.assign(HTMLDialogElement.prototype, stub);
  });
}

describe('会话页', () => {
  it('头部没有目录的入口：工作区的各组带着目录时也没有', async () => {
    await open({ home: HOME, extra: [NOTES] });
    expect(main().queryByRole('button', { name: /^目录/ })).toBeNull();
  });

  it('手机上头部的「更多」里没有「目录」', async () => {
    stubViewport(390);
    await open({ home: HOME, extra: [NOTES] });
    fireEvent.click(await main().findByRole('button', { name: '更多' }));
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0);
    expect(screen.queryByRole('menuitem', { name: /^目录/ })).toBeNull();
  });
});

describe('工作区那一行的「更多」', () => {
  it('默认工作区：这一组带目录时有「更多」，里面只有「目录」；不带时没有「更多」', async () => {
    await openWith([home({ home: HOME, extra: [] }), project()]);
    expect(menuOf()).toEqual(['目录']);
    pushGroups([home(), project()]);
    expect(more()).toBeNull();
  });

  it('项目工作区：带目录时「目录」在「取消登记」前面，有附加目录时这一项写明另有几个（读屏名同样）；不带时只有「取消登记」', async () => {
    await openWith([home(), project({ home: '/zz/w1', extra: [NOTES, '/zz/more'] })]);
    expect(menuOf('项目甲')).toEqual(['目录，另有 2 个附加目录', '取消登记']);
    fireEvent.click(more('项目甲') as HTMLElement);
    expect(screen.getByRole('menuitem', { name: '目录，另有 2 个附加目录' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    pushGroups([home(), project({ home: '/zz/w1', extra: [] })]);
    expect(menuOf('项目甲'), '没有附加目录时不带数').toEqual(['目录', '取消登记']);
    pushGroups([home(), project()]);
    expect(menuOf('项目甲')).toEqual(['取消登记']);
  });

  it('菜单开着、焦点在「目录」上时附加目录数变了：还是同一项，焦点不掉', async () => {
    await open({ home: HOME, extra: [NOTES] });
    fireEvent.click(more() as HTMLElement);
    const item = screen.getByRole('menuitem', { name: '目录，另有 1 个附加目录' });
    item.focus();
    pushDirs({ home: HOME, extra: [NOTES, '/zz/more'] });
    expect(screen.getByRole('menuitem', { name: '目录，另有 2 个附加目录' })).toBe(item);
    expect(document.activeElement).toBe(item);
  });

  it('回合在跑、项目工作区的菜单开着、焦点在「目录」上时这一组不带目录了：焦点放到剩下的一项上，之后按 Esc 关的是菜单，不去停这一轮', async () => {
    await openWith([home(), project({ home: '/zz/w1', extra: [] })], { 'turn/abort': () => ({}) }, { running: true });
    fireEvent.click(more('项目甲') as HTMLElement);
    screen.getByRole('menuitem', { name: '目录' }).focus();
    pushGroups([home(), project()]);
    expect(screen.queryByRole('menuitem', { name: '目录' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '取消登记' }));
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    await act(async () => {});
    expect(screen.queryByRole('menu')).toBeNull();
    expect(requests('turn/abort')).toEqual([]);
  });

  it('同上，Esc 按在这次页面提交之后、提交之后的副作用之前：焦点在提交时就放回了菜单里，这一下照样归菜单，不去停这一轮', async () => {
    await openWith([home(), project({ home: '/zz/w1', extra: [] })], { 'turn/abort': () => ({}) }, { running: true });
    fireEvent.click(more('项目甲') as HTMLElement);
    screen.getByRole('menuitem', { name: '目录' }).focus();
    let pressedOn: string | null | undefined;
    gap.fired = 0;
    gap.between = () => {
      pressedOn = document.activeElement?.getAttribute('role');
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    };
    // 不包在 act 里：渲染与提交、提交之后的副作用由调度器分成两个任务，像浏览器里那样
    server().notify('sessions/changed', { upserts: [], removes: [], groups: [], workspaces: [home(), project()] });
    await vi.waitFor(() => expect(gap.fired).toBe(1));
    await act(async () => {});
    expect(pressedOn).toBe('menuitem');
    expect(requests('turn/abort')).toEqual([]);
  });

  it('手机：第一层工作区那一行的「更多」里有「目录」，打开同一个对话框', async () => {
    stubViewport(390);
    await openWith([home({ home: HOME, extra: [NOTES] })], {}, {}, '/');
    expect(menuOf()).toEqual(['目录，另有 1 个附加目录']);
    openDirs();
    expect(dialog().getByText(HOME)).toBeTruthy();
    expect(extraRows()).toEqual([NOTES]);
  });
});

describe('「目录」对话框', () => {
  it('标题写明是哪个工作区的（同名的带区分段），说明写这个工作区里的会话共用这些目录；列出主目录与附加目录', async () => {
    const first = workspace('w1', { name: '项目甲', root: '/zz/a/项目甲', dirs: { home: '/zz/a/项目甲', extra: [] } });
    const twin = workspace('w2', {
      name: '项目甲',
      root: '/zz/b/项目甲',
      dirs: { home: '/zz/b/项目甲', extra: [NOTES] },
    });
    await openWith([home(), first, twin]);
    openDirs('项目甲（b）');
    expect(dialog('项目甲（b）').getByText('这个工作区里的会话共用这些目录')).toBeTruthy();
    expect(dialog('项目甲（b）').getByText('/zz/b/项目甲')).toBeTruthy();
    expect(extraRows('项目甲（b）')).toEqual([NOTES]);
  });

  it('移除调 workspace/dirs/remove（带这个工作区的场所键）、不另确认；推送来了新的各组，对话框与菜单都跟着变', async () => {
    await open({ home: HOME, extra: [NOTES] }, { 'workspace/dirs/remove': () => ({}) });
    openDirs();
    expect(dialog().getByText(HOME)).toBeTruthy();
    expect(extraRows()).toEqual([NOTES]);

    fireEvent.click(dialog().getByRole('button', { name: `移除附加目录 ${NOTES}` }));
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toEqual([{ key: KEY, path: NOTES }]));
    expect(extraRows(), '不在本地先去掉').toEqual([NOTES]);

    pushDirs({ home: HOME, extra: [] });
    expect(extraRows()).toEqual([]);
    expect(dialog().getByText('没有附加目录')).toBeTruthy();
    fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
    expect(menuOf()).toEqual(['目录']);
  });

  it('项目工作区：增删发的是它自己的场所键', async () => {
    await openWith([home({ home: HOME, extra: [] }), project({ home: '/zz/w1', extra: [NOTES] })], {
      'workspace/dirs/remove': () => ({}),
      'workspace/dirs/add': () => ({}),
    });
    openDirs('项目甲');
    const remove = dialog('项目甲').getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${NOTES}` });
    fireEvent.click(remove);
    await vi.waitFor(() => expect(remove.disabled).toBe(false));
    fireEvent.change(dialog('项目甲').getByRole('textbox', { name: '文件夹路径' }), { target: { value: '/zz/more' } });
    fireEvent.click(dialog('项目甲').getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(requests('workspace/dirs/add')).toEqual([{ key: 'workspace:w1', path: '/zz/more' }]));
    expect(requests('workspace/dirs/remove')).toEqual([{ key: 'workspace:w1', path: NOTES }]);
  });

  it('移除还没回时这一行的按钮不能再点：连点两下只发一次；别的行照常能点；没做成的原因写在对话框里（页面上的提示条被开着的模态框盖住）、按钮又能点，再点时先清掉', async () => {
    const OTHER = '/zz/home/other';
    await open({ home: HOME, extra: [NOTES, OTHER] });
    openDirs();
    const removeOf = (path: string) =>
      dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    fireEvent.click(removeOf(NOTES));
    fireEvent.click(removeOf(NOTES));
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(1));
    expect(removeOf(NOTES).disabled).toBe(true);
    expect(removeOf(OTHER).disabled).toBe(false);

    const { id } = server().request('workspace/dirs/remove');
    act(() =>
      server().push({ jsonrpc: '2.0', id, error: { code: RPC_ERROR_CODES.invalidParams, message: '<没去掉>' } }),
    );
    expect((await dialog().findByRole('alert')).textContent).toBe('移除附加目录「/zz/notes」失败：<没去掉>');
    expect(removeOf(NOTES).disabled).toBe(false);

    fireEvent.click(removeOf(NOTES));
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(2));
    expect(dialog().queryByRole('alert'), '同一句原因再出现时是重新出现的一行').toBeNull();
  });

  it('一行的移除没做成、原因写在框里，再去移除另一行：先前那一行的原因还在；那一行自己再点时才清掉它的', async () => {
    const OTHER = '/zz/home/other';
    const removeNotes = () => dialog().getByRole('button', { name: `移除附加目录 ${NOTES}` });
    await open({ home: HOME, extra: [NOTES, OTHER] });
    openDirs();
    const alerts = () => dialog().getAllByRole('alert');
    fireEvent.click(removeNotes());
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(1));
    await act(async () => server().fail('workspace/dirs/remove', '<这个没去掉>'));
    await dialog().findByRole('alert');
    fireEvent.click(dialog().getByRole('button', { name: `移除附加目录 ${OTHER}` }));
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(2));
    expect(alerts().map(each => each.textContent)).toEqual(['移除附加目录「/zz/notes」失败：<这个没去掉>']);
    await act(async () => server().fail('workspace/dirs/remove', '<那个也没去掉>'));
    await vi.waitFor(() => expect(alerts()).toHaveLength(2));
    fireEvent.click(removeNotes());
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(3));
    expect(alerts().map(each => each.textContent)).toEqual(['移除附加目录「/zz/home/other」失败：<那个也没去掉>']);
  });

  it('添加回的错说的不是写法（触及服务不在）：原因照样写在框里，路径框不标成不合', async () => {
    const offline = () => {
      throw Object.assign(new Error('<没有触及服务>'), { code: 'unsupported' });
    };
    await open({ home: HOME, extra: [] }, { 'workspace/dirs/add': offline });
    openDirs();
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    fireEvent.change(box, { target: { value: '/zz/x' } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    expect((await dialog().findByRole('alert')).textContent).toContain('<没有触及服务>');
    expect(box.hasAttribute('aria-invalid')).toBe(false);
  });

  it('添加调 workspace/dirs/add：服务端回原因时原样显示、不关；成功后清空路径框，列表等推送来的各组', async () => {
    let refusal: string | undefined = '<这个目录不能加：~>';
    await open(
      { home: HOME, extra: [] },
      {
        'workspace/dirs/add': () => {
          if (refusal) throw Object.assign(new Error(refusal), { rpc: RPC_ERROR_CODES.invalidParams });
          return {};
        },
      },
    );
    openDirs();
    const pathBox = () => dialog().getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    await dialog().findByRole('button', { name: 'code' });

    fireEvent.change(pathBox(), { target: { value: '~' } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    const refused = await dialog().findByRole('alert');
    expect(refused.textContent).toBe(`添加附加目录「~」失败：${refusal}`);
    expect(pathBox().getAttribute('aria-invalid')).toBe('true');
    expect(pathBox().value).toBe('~');
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(requests('workspace/dirs/add')).toHaveLength(2));
    await vi.waitFor(() => expect(dialog().getByRole('alert'), '同一句原因再出现时是重新出现的一行').not.toBe(refused));

    refusal = undefined;
    fireEvent.change(pathBox(), { target: { value: ' /zz/other ' } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(pathBox().value).toBe(''));
    expect(document.activeElement, '接着加下一个').toBe(pathBox());
    expect(requests('workspace/dirs/add')).toEqual([
      { key: KEY, path: '~' },
      { key: KEY, path: '~' },
      { key: KEY, path: '/zz/other' },
    ]);
    expect(dialog().queryByRole('alert'), '成功后不留先前的原因').toBeNull();
    expect(extraRows(), '不在本地先插').toEqual([]);

    pushDirs({ home: HOME, extra: ['/zz/other'] });
    expect(extraRows()).toEqual(['/zz/other']);
    fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
    expect(menuOf()).toEqual(['目录，另有 1 个附加目录']);
  });

  it('添加还没回时：连点「添加」只发一次；这期间人点进了另一个文件夹，成功回来不清掉人刚选的', async () => {
    // 不给 workspace/dirs/add 的回应：请求留着，由用例自己回
    await open({ home: HOME, extra: [] });
    openDirs();
    const pathBox = () => dialog().getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    await dialog().findByRole('button', { name: 'code' });
    fireEvent.change(pathBox(), { target: { value: '/zz/first' } });
    const add = dialog().getByRole('button', { name: '添加' });
    fireEvent.click(add);
    fireEvent.click(add);
    await vi.waitFor(() => expect(requests('workspace/dirs/add')).toHaveLength(1));

    fireEvent.click(dialog().getByRole('button', { name: 'code' }));
    await vi.waitFor(() => expect(pathBox().value).toBe('/zz/code'));
    act(() => server().reply('workspace/dirs/add', {}));
    await act(async () => {});
    expect(pathBox().value).toBe('/zz/code');
    expect(requests('workspace/dirs/add')).toHaveLength(1);
  });

  it('有一行随推送消失、焦点跟着掉到页面上：放到顶上来的那一行的移除键上，它是末尾一行时放到前一行，没有别的行了放到路径框；别的页面移除的也一样，行都还在的推送不动焦点', async () => {
    const [OTHER, THIRD, FOURTH] = ['/zz/home/other', '/zz/home/third', '/zz/home/fourth'];
    const all = [NOTES, OTHER, THIRD, FOURTH];
    await open({ home: HOME, extra: all }, { 'workspace/dirs/remove': () => ({}) });
    openDirs();
    // 先等文件夹列表到：它到的时候焦点在路径框上，不动焦点
    await dialog().findByRole('button', { name: 'code' });
    const removeOf = (path: string) => dialog().getByRole('button', { name: `移除附加目录 ${path}` });
    /** 聚焦并点这一行的移除，等请求发出，再推来去掉它之后的各组 */
    const removeAndPush = async (path: string, left: string[], sent: number) => {
      removeOf(path).focus();
      fireEvent.click(removeOf(path));
      await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(sent));
      pushDirs({ home: HOME, extra: left });
    };

    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    box.blur();
    pushDirs({ home: HOME, extra: all }, { sessions: 3 });
    await act(async () => {});
    expect(document.activeElement, '行都还在：焦点原先在页面上的照旧').toBe(document.body);

    removeOf(FOURTH).focus();
    pushDirs({ home: HOME, extra: [NOTES, OTHER, THIRD] });
    await act(async () => {});
    expect(document.activeElement, '别的页面移除了焦点所在的末尾一行：前一行').toBe(removeOf(THIRD));

    removeOf(OTHER).focus();
    fireEvent.click(removeOf(OTHER));
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(1));
    pushDirs({ home: HOME, extra: [NOTES, OTHER, THIRD] }, { sessions: 4 });
    await act(async () => {});
    expect(document.activeElement, '这一行还在').toBe(removeOf(OTHER));
    pushDirs({ home: HOME, extra: [NOTES, THIRD] });
    await act(async () => {});
    expect(document.activeElement, '中间一行没了：顶上来的那一行').toBe(removeOf(THIRD));

    await removeAndPush(THIRD, [NOTES], 2);
    expect(document.activeElement, '末尾一行没了：前一行').toBe(removeOf(NOTES));

    await removeAndPush(NOTES, [], 3);
    expect(document.activeElement).toBe(box);
  });

  it('焦点在路径框里（人正在写）时别的页面移除了一行：焦点留在路径框，不被拿到顶上来的那一行的移除键上', async () => {
    const OTHER = '/zz/home/other';
    await open({ home: HOME, extra: [NOTES, OTHER] });
    openDirs();
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    box.focus();
    fireEvent.change(box, { target: { value: '/zz/typing' } });
    pushDirs({ home: HOME, extra: [OTHER] });
    expect(extraRows()).toEqual([OTHER]);
    expect(document.activeElement).toBe(box);
  });

  it('双击一行的移除、或在它上面按住回车不放：这一行没了、下一行顶上来接到焦点，同一次手势里后面的几下不算在它上面；另起的一下照常', async () => {
    const OTHER = '/zz/home/other';
    await open({ home: HOME, extra: [NOTES, OTHER] }, { 'workspace/dirs/remove': () => ({}) });
    openDirs();
    await dialog().findByRole('button', { name: 'code' });
    const removeOf = (path: string) => dialog().getByRole('button', { name: `移除附加目录 ${path}` });
    removeOf(NOTES).focus();
    fireEvent.click(removeOf(NOTES), { detail: 1 });
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(1));
    pushDirs({ home: HOME, extra: [OTHER] });
    await act(async () => {});
    expect(document.activeElement).toBe(removeOf(OTHER));
    // 连点的第二下落在顶上来的这一行上
    fireEvent.click(removeOf(OTHER), { detail: 2 });
    // 按键的默认动作就是点有焦点的按钮：自动重复的那几下取消默认动作
    expect(fireEvent.keyDown(removeOf(OTHER), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(removeOf(OTHER), { key: 'Enter' }), '另按的一下不取消').toBe(true);
    await act(async () => {});
    expect(requests('workspace/dirs/remove')).toEqual([{ key: KEY, path: NOTES }]);
    fireEvent.click(removeOf(OTHER), { detail: 1 });
    await vi.waitFor(() =>
      expect(requests('workspace/dirs/remove')).toEqual([
        { key: KEY, path: NOTES },
        { key: KEY, path: OTHER },
      ]),
    );
  });

  it('在最后一行的移除上按住回车不放：这一行没了、焦点放到路径框，自动重复的回车不提交路径框里写着的目录', async () => {
    await open(
      { home: HOME, extra: [NOTES] },
      { 'workspace/dirs/remove': () => ({}), 'workspace/dirs/add': () => ({}) },
    );
    openDirs();
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    fireEvent.change(box, { target: { value: '/zz/typed' } });
    const remove = dialog().getByRole('button', { name: `移除附加目录 ${NOTES}` });
    remove.focus();
    fireEvent.click(remove);
    await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(1));
    pushDirs({ home: HOME, extra: [] });
    await act(async () => {});
    expect(document.activeElement).toBe(box);
    expect((dialog().getByRole('button', { name: '添加' }) as HTMLButtonElement).disabled).toBe(false);
    // 文本框里回车的默认动作是提交表单：取消了默认动作的那一下不提交
    expect(fireEvent.keyDown(box, { key: 'Enter', repeat: true }), '自动重复的取消默认动作').toBe(false);
    expect(fireEvent.keyDown(box, { key: 'Enter' }), '另按的一下照常').toBe(true);
    expect(fireEvent.keyDown(box, { key: 'ArrowLeft', repeat: true }), '别的键照常重复').toBe(true);
  });

  it('焦点在「添加」上按下、加成了：路径框清空后这个按钮不可用，焦点放回路径框；这期间人把焦点挪到了别处的不动', async () => {
    await open({ home: HOME, extra: [] }, { 'workspace/dirs/add': () => ({}) });
    openDirs();
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole<HTMLInputElement>('textbox', { name: '文件夹路径' });
    const submit = dialog().getByRole<HTMLButtonElement>('button', { name: '添加' });
    fireEvent.change(box, { target: { value: NOTES } });
    submit.focus();
    fireEvent.click(submit);
    await vi.waitFor(() => expect(box.value).toBe(''));
    expect(document.activeElement).toBe(box);

    fireEvent.change(box, { target: { value: NOTES } });
    submit.focus();
    fireEvent.click(submit);
    const close = dialog().getByRole('button', { name: '关闭' });
    close.focus();
    await vi.waitFor(() => expect(box.value).toBe(''));
    expect(document.activeElement).toBe(close);
  });

  it('在「添加」上按下之后焦点已经落在页面上（有的浏览器点按钮不给它焦点，有的在按钮不可用时就把焦点放掉），加成了：焦点放回路径框', async () => {
    await open({ home: HOME, extra: [] }, { 'workspace/dirs/add': () => ({}) });
    openDirs();
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole<HTMLInputElement>('textbox', { name: '文件夹路径' });
    fireEvent.change(box, { target: { value: NOTES } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    box.blur();
    expect(document.activeElement).toBe(document.body);
    await vi.waitFor(() => expect(box.value).toBe(''));
    expect(document.activeElement).toBe(box);
  });

  it('点了文件夹、它的列出还没回就按「添加」：交的就是点的那个文件夹；之后改了路径框，晚到的列出只换列表', async () => {
    await open({ home: HOME, extra: [] }, { 'dirs/list': undefined });
    openDirs();
    const pathBox = () => dialog().getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    const listed = () => server().frames.filter(frame => frame.method === 'dirs/list');
    const answer = (index: number, result: unknown) =>
      act(() => server().push({ jsonrpc: '2.0', id: listed()[index].id, result }));
    answer(0, { path: '/zz', parent: '/', dirs: ['code'] });
    fireEvent.click(await dialog().findByRole('button', { name: 'code' }));
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(requests('workspace/dirs/add')).toEqual([{ key: KEY, path: '/zz/code' }]));
    fireEvent.change(pathBox(), { target: { value: '/zz/typed' } });
    answer(1, { path: '/zz/code', parent: '/zz', dirs: [] });
    await dialog().findByRole('button', { name: '上一级' });
    expect(pathBox().value).toBe('/zz/typed');
  });

  describe('请求还没回时关掉对话框', () => {
    /** 打开这个工作区的对话框，移除一个附加目录，不回 */
    const startRemove = async (name = '默认工作区', workspaces = [home({ home: HOME, extra: [NOTES] })]) => {
      await openWith(workspaces);
      openDirs(name);
      fireEvent.click(dialog(name).getByRole('button', { name: `移除附加目录 ${NOTES}` }));
      await vi.waitFor(() => expect(requests('workspace/dirs/remove')).toHaveLength(1));
    };
    const refuse = () => {
      const { id } = server().request('workspace/dirs/remove');
      const error = { code: RPC_ERROR_CODES.invalidParams, message: '<没去掉>' };
      act(() => server().push({ jsonrpc: '2.0', id, error }));
    };
    /** 页面上提示条里的字 */
    const notices = () =>
      within(screen.getByRole('region', { name: '通知' }))
        .queryAllByText(/失败/)
        .map(each => each.textContent);
    const close = () => {
      fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
      expect(dirsDialog()).toBeNull();
    };

    it('之后回的出错：页面上弹提示条；重开的框里不写这句', async () => {
      await startRemove();
      close();
      openDirs();
      refuse();
      await vi.waitFor(() => expect(notices()).toEqual(['移除附加目录「/zz/notes」失败：<没去掉>']));
      expect(dialog().queryByRole('alert')).toBeNull();
    });

    it('框开着时这个工作区没了（取消登记），之后回的出错：页面上弹提示条', async () => {
      await startRemove('项目甲', [home(), project({ home: '/zz/w1', extra: [NOTES] })]);
      pushGroups([home()]);
      expect(dirsDialog()).toBeNull();
      refuse();
      await vi.waitFor(() => expect(notices()).toEqual(['移除附加目录「/zz/notes」失败：<没去掉>']));
    });

    it('框里写着的原因不留到下一次打开，关上时页面上不再弹一遍', async () => {
      await startRemove();
      refuse();
      await dialog().findByRole('alert');
      close();
      openDirs();
      expect(dialog().queryByRole('alert')).toBeNull();
      expect(notices()).toEqual([]);
    });
  });

  it('对话框开着、焦点落在页面上时按 Esc：归对话框，不去停在跑的一轮', async () => {
    await open({ home: HOME, extra: [NOTES] }, {}, { running: true });
    openDirs();
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    box.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => {});
    expect(requests('turn/abort')).toEqual([]);

    fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await vi.waitFor(() => expect(requests('turn/abort')).toEqual([{ sessionId: 's1', turnId: 't1' }]));
  });

  it('回合在跑时按住 Esc 关掉对话框：同一次按键的自动重复落在页面上，不去停这一轮；另按的一下才停', async () => {
    await open({ home: HOME, extra: [] }, { 'turn/abort': () => ({}) }, { running: true });
    openDirs();
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    // 第一下落在框里，归对话框（浏览器随后给它 cancel、关上；jsdom 不做这一步，这里发一个）
    fireEvent.keyDown(box, { key: 'Escape' });
    act(() => void screen.getByRole('dialog').dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(dirsDialog()).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape', repeat: true });
    await act(async () => {});
    expect(requests('turn/abort')).toEqual([]);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await vi.waitFor(() => expect(requests('turn/abort')).toEqual([{ sessionId: 's1', turnId: 't1' }]));
  });

  it('关掉之后焦点回到打开它的那一行的「更多」（菜单选了一项时先把焦点还给了它）：按「关闭」与按 Esc 都是', async () => {
    returnFocus();
    await openWith([home({ home: HOME, extra: [] }), project({ home: '/zz/w1', extra: [] })]);
    openDirs('项目甲');
    fireEvent.click(dialog('项目甲').getByRole('button', { name: '关闭' }));
    expect(dirsDialog()).toBeNull();
    expect(document.activeElement).toBe(more('项目甲'));

    openDirs();
    act(() => void screen.getByRole('dialog').dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(dirsDialog()).toBeNull();
    expect(document.activeElement).toBe(more());
  });

  it('对话框开着时这一组不带目录了（触及服务下线）：对话框跟着没，焦点回到这一行的「更多」（它还在时）；又带上时框不自己出来，再打开时路径框重来', async () => {
    returnFocus();
    const dirs = { home: '/zz/w1', extra: [] };
    await openWith([home(), project(dirs)]);
    openDirs('项目甲');
    const pathBox = () => dialog('项目甲').getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    fireEvent.change(pathBox(), { target: { value: '/zz/typed' } });
    pushGroups([home(), project()]);
    expect(dirsDialog()).toBeNull();
    expect(document.activeElement).toBe(more('项目甲'));
    pushGroups([home(), project(dirs)]);
    expect(dirsDialog()).toBeNull();
    openDirs('项目甲');
    expect(pathBox().value).toBe('');
  });

  it('对话框开着时这个工作区没了（取消登记）：对话框跟着没；同一个工作区之后又出现在各组里，框不自己出来', async () => {
    const dirs = { home: '/zz/w1', extra: [NOTES] };
    await openWith([home(), project(dirs)]);
    openDirs('项目甲');
    pushGroups([home()]);
    expect(dirsDialog()).toBeNull();
    pushGroups([home(), project(dirs)]);
    expect(dirsDialog()).toBeNull();
  });
});

describe('「目录」对话框不在左栏里：左栏收起不带走它', () => {
  it('平板宽度下左栏是抽屉：对话框不是左栏的后代，在框里按 Esc，按键不被抽屉取消、抽屉不收起', async () => {
    stubViewport(900);
    await openWith([home({ home: HOME, extra: [] })], {}, {}, '/');
    fireEvent.click(within(screen.getByRole('navigation', { name: '图标栏' })).getByRole('link', { name: '会话' }));
    await within(left()).findByRole('button', { name: '「默认工作区」的更多操作' });
    openDirs();
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    expect(left().contains(box), '不是左栏的后代').toBe(false);
    expect(fireEvent.keyDown(box, { key: 'Escape' }), '按键没被取消').toBe(true);
    expect((document.querySelector('.shell') as HTMLElement).dataset.drawer).toBe('left');
  });
});
