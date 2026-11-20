// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { RPC_ERROR_CODES } from '../../packages/api-session-protocol/src/index.js';
import type { SessionSummary } from '../../packages/plugin-webui-client/src/protocol/session-client.js';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import { type Harness, HOME_WORKSPACE, installDialog, main, renderApp, requests, server, summary } from './harness.js';
import { snapshot, userMessage } from './items.js';

// ════════════════════════════════════════════════════════════
// 会话头部的目录：摘要带 dirs 时（只有根会话的带），头部右侧一个按钮（文件夹图标、有附加目录时「+N」，悬停写主目录的完整
// 路径，读屏名写「目录」与附加目录数），不带 dirs 的没有；点开是「目录」对话框：主目录、附加目录（逐行移除）与添加（路径框加文件夹
// 列表）。两种出错的原因都写在框里、不关；对话框与按钮都跟着推送来的摘要变，不在本地先改。框开着时焦点不落到框外；在途的
// 增删记在框外，关掉再打开不重发。手机上从「更多」里的「目录」进。
// ════════════════════════════════════════════════════════════

const HOME = '/zz/code/proj';
const NOTES = '/zz/notes';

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
let restoreDialog: () => void;

beforeAll(() => {
  restoreDialog = installDialog();
});
afterAll(() => restoreDialog());

beforeEach(() => {
  FakeWebSocket.install();
  stubPlatform('MacIntel');
  stubViewport(1440);
});

afterEach(() => {
  app?.close();
  app = undefined;
  // 用例在它被排上之前就失败时不留给下一条：留着会在下一条用例里执行，把那一条也带红
  gap.between = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** 打开会话 s1，摘要带上 fields；服务端照 handlers 回 */
async function open(fields: Partial<SessionSummary>, handlers = {}) {
  app = await renderApp('/s/s1', {
    'session/subscribe': () => snapshot([userMessage('u1', '在吗')], { session: fields }),
    'session/config/get': () => ({ items: [] }),
    'dirs/list': ({ path }: { path?: string }) =>
      path === '/zz/code' ? { path, parent: '/zz', dirs: [] } : { path: '/zz', parent: '/', dirs: ['code'] },
    ...handlers,
  });
  await vi.waitFor(() => expect(document.querySelector('.panel-title')?.textContent).toContain('整理周报'));
}

/** 头部的目录按钮；没有时为 null */
const dirsButton = () => main().queryByRole('button', { name: /^目录/ });
const findDirsButton = () => main().findByRole('button', { name: /^目录/ });
const dialog = () => within(screen.getByRole('dialog', { name: '目录' }));
/** 对话框里列出的附加目录：每行一个移除按钮 */
const extraRows = () =>
  dialog()
    .queryAllByRole('button', { name: /^移除附加目录 / })
    .map(button => button.closest('li')?.textContent);

/** 服务端推一条 s1 的新摘要 */
function pushSummary(fields: Partial<SessionSummary>) {
  act(() =>
    server().notify('sessions/changed', {
      upserts: [summary('s1', { title: '整理周报', ...fields })],
      removes: [],
      groups: [],
      workspaces: [HOME_WORKSPACE],
    }),
  );
}

/**
 * 浏览器在有焦点的按钮变成不可用时把焦点放回页面，别的元素收不到焦点事件；jsdom 不做这一步（对不可用的按钮调 blur 也
 * 不放）。借一个临时的输入框接走焦点，它那一次焦点事件不往下传
 */
function dropFocus() {
  const sink = document.body.appendChild(document.createElement('input'));
  window.addEventListener('focusin', event => event.stopImmediatePropagation(), { capture: true, once: true });
  sink.focus();
  sink.remove();
}

describe('头部的目录按钮', () => {
  it('摘要带目录：头部右侧是文件夹图标的按钮（不在放不下就裁掉的副信息里），有附加目录时写「+N」；悬停写主目录的完整路径，读屏名写附加目录数、不念主目录的文件夹名（窗口的文件夹名是转义过的）', async () => {
    await open({ dirs: { home: HOME, extra: [NOTES] } });
    const button = await findDirsButton();
    expect(button.closest('.panel-actions')).not.toBeNull();
    expect(button.textContent, '主目录的名字多半就是场所名，不在按钮上再写一遍').toBe('+1');
    expect(button.getAttribute('title')).toBe(HOME);
    expect(button.getAttribute('aria-label')).toBe('目录，另有 1 个附加目录');
  });

  it('没有附加目录时按钮上只有图标，不写「+0」', async () => {
    await open({ dirs: { home: HOME, extra: [] } });
    const button = await findDirsButton();
    expect(button.textContent).toBe('');
    expect(button.getAttribute('aria-label')).toBe('目录');
  });

  it('摘要不带目录的会话没有这个按钮', async () => {
    await open({});
    expect(dirsButton()).toBeNull();
  });
});

describe('「目录」对话框', () => {
  it('列出主目录与附加目录；移除调 session/dirs/remove、不另确认；推送来了新摘要，对话框与头部都跟着变', async () => {
    await open({ dirs: { home: HOME, extra: [NOTES] } }, { 'session/dirs/remove': () => ({}) });
    fireEvent.click(await findDirsButton());
    expect(dialog().getByText('同一个工作区或聊天窗口里的会话共用这些目录')).toBeTruthy();
    expect(dialog().getByText(HOME)).toBeTruthy();
    expect(extraRows()).toEqual([NOTES]);

    fireEvent.click(dialog().getByRole('button', { name: `移除附加目录 ${NOTES}` }));
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toEqual([{ sessionId: 's1', path: NOTES }]));
    expect(extraRows(), '不在本地先去掉').toEqual([NOTES]);

    pushSummary({ dirs: { home: HOME, extra: [] } });
    expect(extraRows()).toEqual([]);
    expect(dialog().getByText('没有附加目录')).toBeTruthy();
    expect(dirsButton()?.textContent).toBe('');
  });

  it('移除还没回时这一行的按钮不能再点：连点两下只发一次；别的行照常能点；没做成的原因写在对话框里（页面上的提示条被开着的模态框盖住）、按钮又能点，再点时先清掉', async () => {
    const OTHER = '/zz/home/other';
    await open({ dirs: { home: HOME, extra: [NOTES, OTHER] } });
    fireEvent.click(await findDirsButton());
    const removeOf = (path: string) =>
      dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    fireEvent.click(removeOf(NOTES));
    fireEvent.click(removeOf(NOTES));
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    expect(removeOf(NOTES).disabled).toBe(true);
    expect(removeOf(OTHER).disabled).toBe(false);

    const { id } = server().request('session/dirs/remove');
    act(() =>
      server().push({ jsonrpc: '2.0', id, error: { code: RPC_ERROR_CODES.invalidParams, message: '<没去掉>' } }),
    );
    expect((await dialog().findByRole('alert')).textContent).toBe('移除附加目录「/zz/notes」失败：<没去掉>');
    expect(removeOf(NOTES).disabled).toBe(false);

    fireEvent.click(removeOf(NOTES));
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(2));
    expect(dialog().queryByRole('alert'), '同一句原因再出现时是重新出现的一行').toBeNull();
  });

  it('添加回的错说的不是写法（触及服务不在）：原因照样写在框里，路径框不标成不合', async () => {
    const offline = () => {
      throw Object.assign(new Error('<没有触及服务>'), { code: 'unsupported' });
    };
    await open({ dirs: { home: HOME, extra: [] } }, { 'session/dirs/add': offline });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    fireEvent.change(box, { target: { value: '/zz/x' } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    expect((await dialog().findByRole('alert')).textContent).toContain('<没有触及服务>');
    expect(box.hasAttribute('aria-invalid')).toBe(false);
  });

  it('添加调 session/dirs/add：服务端回原因时原样显示、不关；成功后清空路径框，列表等推送来的摘要', async () => {
    let refusal: string | undefined = '<这个目录不能加：~>';
    await open(
      { dirs: { home: HOME, extra: [] } },
      {
        'session/dirs/add': () => {
          if (refusal) throw Object.assign(new Error(refusal), { rpc: RPC_ERROR_CODES.invalidParams });
          return {};
        },
      },
    );
    fireEvent.click(await findDirsButton());
    const pathBox = () => dialog().getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    await dialog().findByRole('button', { name: 'code' });

    fireEvent.change(pathBox(), { target: { value: '~' } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    const refused = await dialog().findByRole('alert');
    expect(refused.textContent).toBe(`添加附加目录「~」失败：${refusal}`);
    expect(pathBox().getAttribute('aria-invalid')).toBe('true');
    expect(pathBox().value).toBe('~');
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(requests('session/dirs/add')).toHaveLength(2));
    await vi.waitFor(() => expect(dialog().getByRole('alert'), '同一句原因再出现时是重新出现的一行').not.toBe(refused));

    refusal = undefined;
    fireEvent.change(pathBox(), { target: { value: ' /zz/other ' } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(pathBox().value).toBe(''));
    expect(requests('session/dirs/add')).toEqual([
      { sessionId: 's1', path: '~' },
      { sessionId: 's1', path: '~' },
      { sessionId: 's1', path: '/zz/other' },
    ]);
    expect(dialog().queryByRole('alert'), '成功后不留先前的原因').toBeNull();
    expect(extraRows(), '不在本地先插').toEqual([]);

    pushSummary({ dirs: { home: HOME, extra: ['/zz/other'] } });
    expect(extraRows()).toEqual(['/zz/other']);
    expect(dirsButton()?.textContent).toBe('+1');
  });

  it('添加还没回时：连点「添加」只发一次；这期间人点进了另一个文件夹，成功回来不清掉人刚选的', async () => {
    // 不给 session/dirs/add 的回应：请求留着，由用例自己回
    await open({ dirs: { home: HOME, extra: [] } });
    fireEvent.click(await findDirsButton());
    const pathBox = () => dialog().getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    await dialog().findByRole('button', { name: 'code' });
    fireEvent.change(pathBox(), { target: { value: '/zz/first' } });
    const add = dialog().getByRole('button', { name: '添加' });
    fireEvent.click(add);
    fireEvent.click(add);
    await vi.waitFor(() => expect(requests('session/dirs/add')).toHaveLength(1));

    fireEvent.click(dialog().getByRole('button', { name: 'code' }));
    await vi.waitFor(() => expect(pathBox().value).toBe('/zz/code'));
    act(() => server().reply('session/dirs/add', {}));
    await act(async () => {});
    expect(pathBox().value).toBe('/zz/code');
    expect(requests('session/dirs/add')).toHaveLength(1);
  });

  it('点了文件夹、它的列出还没回就按「添加」：交的是框里此刻的写法，晚到的列出照样换列表、不再改路径框，加成之后路径框清空', async () => {
    await open({ dirs: { home: HOME, extra: [] } }, { 'dirs/list': undefined });
    fireEvent.click(await findDirsButton());
    const pathBox = () => dialog().getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    const listed = () => server().frames.filter(frame => frame.method === 'dirs/list');
    const answer = (index: number, result: unknown) =>
      act(() => server().push({ jsonrpc: '2.0', id: listed()[index].id, result }));
    answer(0, { path: '/zz', parent: '/', dirs: ['code'] });
    fireEvent.click(await dialog().findByRole('button', { name: 'code' }));
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    fireEvent.change(pathBox(), { target: { value: '/zz/typed' } });
    // 改了路径框之后再点一次文件夹：这一次的列出在提交之前发出、提交之后才回
    fireEvent.click(dialog().getByRole('button', { name: 'code' }));
    await vi.waitFor(() => expect(listed()).toHaveLength(3));
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(requests('session/dirs/add')).toEqual([{ sessionId: 's1', path: '/zz/typed' }]));
    answer(2, { path: '/zz/code', parent: '/zz', dirs: [] });
    await dialog().findByRole('button', { name: '上一级' });
    expect(pathBox().value).toBe('/zz/typed');
    act(() => server().reply('session/dirs/add', {}));
    await vi.waitFor(() => expect(pathBox().value).toBe(''));
  });

  it('有一行随推送消失、焦点跟着掉到页面上：放到顶上来的那一行的移除键上，它是末尾一行时放到前一行，没有别的行了放到路径框；别的页面移除的也一样，行都还在的推送不动焦点', async () => {
    const [OTHER, THIRD, FOURTH] = ['/zz/home/other', '/zz/home/third', '/zz/home/fourth'];
    const all = [NOTES, OTHER, THIRD, FOURTH];
    await open({ dirs: { home: HOME, extra: all } }, { 'session/dirs/remove': () => ({}) });
    fireEvent.click(await findDirsButton());
    // 先等文件夹列表到：它到的时候焦点在路径框上，不动焦点
    await dialog().findByRole('button', { name: 'code' });
    const removeOf = (path: string) => dialog().getByRole('button', { name: `移除附加目录 ${path}` });
    /** 聚焦并点这一行的移除，等请求发出，再推来去掉它之后的摘要 */
    const removeAndPush = async (path: string, left: string[], sent: number) => {
      removeOf(path).focus();
      fireEvent.click(removeOf(path));
      await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(sent));
      pushSummary({ dirs: { home: HOME, extra: left } });
    };

    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    box.blur();
    pushSummary({ dirs: { home: HOME, extra: all }, title: '改了名' });
    expect(document.activeElement, '行都还在：焦点原先在页面上的照旧').toBe(document.body);

    removeOf(FOURTH).focus();
    pushSummary({ dirs: { home: HOME, extra: [NOTES, OTHER, THIRD] } });
    expect(document.activeElement, '别的页面移除了焦点所在的末尾一行：前一行').toBe(removeOf(THIRD));

    removeOf(OTHER).focus();
    fireEvent.click(removeOf(OTHER));
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    pushSummary({ dirs: { home: HOME, extra: [NOTES, OTHER, THIRD] }, title: '改了名' });
    expect(document.activeElement, '这一行还在').toBe(removeOf(OTHER));
    pushSummary({ dirs: { home: HOME, extra: [NOTES, THIRD] } });
    expect(document.activeElement, '中间一行没了：顶上来的那一行').toBe(removeOf(THIRD));

    await removeAndPush(THIRD, [NOTES], 2);
    expect(document.activeElement, '末尾一行没了：前一行').toBe(removeOf(NOTES));

    await removeAndPush(NOTES, [], 3);
    expect(document.activeElement).toBe(box);
  });

  it('焦点在路径框里（人正在写）时别的页面移除了一行：焦点留在路径框，不被拿到顶上来的那一行的移除键上', async () => {
    const OTHER = '/zz/home/other';
    await open({ dirs: { home: HOME, extra: [NOTES, OTHER] } });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    box.focus();
    fireEvent.change(box, { target: { value: '/zz/typing' } });
    pushSummary({ dirs: { home: HOME, extra: [OTHER] } });
    expect(extraRows()).toEqual([OTHER]);
    expect(document.activeElement).toBe(box);
  });

  it('双击一行的移除、或在它上面按住回车不放：这一行没了、下一行顶上来接到焦点，同一次手势里后面的几下不算在它上面；另起的一下照常', async () => {
    const OTHER = '/zz/home/other';
    await open({ dirs: { home: HOME, extra: [NOTES, OTHER] } }, { 'session/dirs/remove': () => ({}) });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    const removeOf = (path: string) => dialog().getByRole('button', { name: `移除附加目录 ${path}` });
    removeOf(NOTES).focus();
    fireEvent.click(removeOf(NOTES), { detail: 1 });
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    pushSummary({ dirs: { home: HOME, extra: [OTHER] } });
    expect(document.activeElement).toBe(removeOf(OTHER));
    // 连点的第二下落在顶上来的这一行上
    fireEvent.click(removeOf(OTHER), { detail: 2 });
    // 按键的默认动作就是点有焦点的按钮：自动重复的那几下取消默认动作
    expect(fireEvent.keyDown(removeOf(OTHER), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(removeOf(OTHER), { key: 'Enter' }), '另按的一下不取消').toBe(true);
    await act(async () => {});
    expect(requests('session/dirs/remove')).toEqual([{ sessionId: 's1', path: NOTES }]);
    fireEvent.click(removeOf(OTHER), { detail: 1 });
    await vi.waitFor(() =>
      expect(requests('session/dirs/remove')).toEqual([
        { sessionId: 's1', path: NOTES },
        { sessionId: 's1', path: OTHER },
      ]),
    );
  });

  it('在最后一行的移除上按住回车不放：这一行没了、焦点放到路径框，自动重复的回车不提交路径框里写着的目录', async () => {
    await open(
      { dirs: { home: HOME, extra: [NOTES] } },
      { 'session/dirs/remove': () => ({}), 'session/dirs/add': () => ({}) },
    );
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    fireEvent.change(box, { target: { value: '/zz/typed' } });
    const remove = dialog().getByRole('button', { name: `移除附加目录 ${NOTES}` });
    remove.focus();
    fireEvent.click(remove);
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    pushSummary({ dirs: { home: HOME, extra: [] } });
    expect(document.activeElement).toBe(box);
    expect((dialog().getByRole('button', { name: '添加' }) as HTMLButtonElement).disabled).toBe(false);
    // 文本框里回车的默认动作是提交表单：取消了默认动作的那一下不提交
    expect(fireEvent.keyDown(box, { key: 'Enter', repeat: true }), '自动重复的取消默认动作').toBe(false);
    expect(fireEvent.keyDown(box, { key: 'Enter' }), '另按的一下照常').toBe(true);
    expect(fireEvent.keyDown(box, { key: 'ArrowLeft', repeat: true }), '别的键照常重复').toBe(true);
  });

  it('有一行随推送消失、顶上来的那一行自己的移除还在路上（按钮不可用，聚不上焦）：焦点放到下一个能点的移除键上；都不能点时放到路径框', async () => {
    const [A, B, C] = ['/zz/a', '/zz/b', '/zz/c'];
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    await open({ dirs: { home: HOME, extra: [A, B, C] } });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    fireEvent.click(remove(B));
    await vi.waitFor(() => expect(remove(B).disabled).toBe(true));
    remove(A).focus();
    fireEvent.click(remove(A));
    pushSummary({ dirs: { home: HOME, extra: [B, C] } });
    expect(document.activeElement).toBe(remove(C));

    fireEvent.click(remove(C));
    pushSummary({ dirs: { home: HOME, extra: [B] } });
    expect(document.activeElement).toBe(dialog().getByRole('textbox', { name: '文件夹路径' }));
  });

  it('添加的成功回应落在一行没了的那次页面提交与它之后的副作用之间：焦点照样放到顶上来的那一行，不被添加那边拿去路径框', async () => {
    const [A, B] = ['/zz/a', '/zz/b'];
    await open(
      { dirs: { home: HOME, extra: [A, B] } },
      { 'dirs/list': () => ({ path: '/zz', parent: '/', dirs: ['code'] }) },
    );
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    fireEvent.change(dialog().getByRole('textbox', { name: '文件夹路径' }), { target: { value: '/zz/more' } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(requests('session/dirs/add')).toHaveLength(1));
    remove(A).focus();
    fireEvent.click(remove(A));
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    gap.fired = 0;
    gap.between = () => {
      const { id } = server().request('session/dirs/add');
      server().push({ jsonrpc: '2.0', id, result: {} });
    };
    // 不包在 act 里：提交与提交之后的副作用由调度器分成两个任务，像浏览器里那样
    server().notify('sessions/changed', {
      upserts: [summary('s1', { title: '整理周报', dirs: { home: HOME, extra: [B] } })],
      removes: [],
      groups: [],
      workspaces: [HOME_WORKSPACE],
    });
    await vi.waitFor(() => expect(gap.fired).toBe(1));
    await act(async () => {});
    expect(document.activeElement).toBe(remove(B));
  });

  it('两行在同一次页面提交里一起没了（别的页面移除的与这里移除的两条推送挨着到）：焦点放到顶上来接它原先那一行的那一行，不按没了的几行里最靠上的一行算', async () => {
    const [A, B, C, D, E, F] = ['/zz/a', '/zz/b', '/zz/c', '/zz/d', '/zz/e', '/zz/f'];
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    await open({ dirs: { home: HOME, extra: [A, B, C, D, E, F] } });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    remove(D).focus();
    fireEvent.click(remove(D));
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    act(() => {
      pushSummary({ dirs: { home: HOME, extra: [A, C, D, E, F] } });
      pushSummary({ dirs: { home: HOME, extra: [A, C, E, F] } });
    });
    expect(extraRows()).toEqual([A, C, E, F]);
    // 接 D 的是 E：D 前面留下两行，不是最靠上的 B 的位置（C），也不是 D 原来的位置（F）
    expect(document.activeElement).toBe(remove(E));
  });

  it('用鼠标点了一行的移除而按钮没拿到焦点（有的浏览器点按钮不给它焦点），两行在同一次页面提交里一起没了：顶上来的同样按点的那一行算', async () => {
    const [A, B, C, D, E, F] = ['/zz/a', '/zz/b', '/zz/c', '/zz/d', '/zz/e', '/zz/f'];
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    await open({ dirs: { home: HOME, extra: [A, B, C, D, E, F] } });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    // 按在 D 的移除上：按钮不拿焦点，原来有焦点的路径框把焦点放掉，随后的点按落在 D 的按钮上
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(remove(D));
    expect(document.activeElement).toBe(document.body);
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    act(() => {
      pushSummary({ dirs: { home: HOME, extra: [A, C, D, E, F] } });
      pushSummary({ dirs: { home: HOME, extra: [A, C, E, F] } });
    });
    expect(document.activeElement).toBe(remove(E));
  });

  it('两行的移除都在路上、焦点从后点的那一行掉到页面上，先没的是另一行：焦点放到接先没那一行的那一行上，后没的不再挪', async () => {
    const [A, B, C, D] = ['/zz/a', '/zz/b', '/zz/c', '/zz/d'];
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    await open({ dirs: { home: HOME, extra: [A, B, C, D] } });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    remove(A).focus();
    fireEvent.click(remove(A));
    remove(C).focus();
    fireEvent.click(remove(C));
    await vi.waitFor(() => expect(remove(C).disabled).toBe(true));
    dropFocus();
    pushSummary({ dirs: { home: HOME, extra: [B, C, D] } });
    expect(document.activeElement).toBe(remove(B));
    pushSummary({ dirs: { home: HOME, extra: [B, D] } });
    expect(document.activeElement).toBe(remove(B));
  });

  it('一起没了的两行都不是焦点掉下来的那一行（别的页面一次移除了两行）：顶上来的按其中最靠上的一行算', async () => {
    const [A, B, C, D, E, F] = ['/zz/a', '/zz/b', '/zz/c', '/zz/d', '/zz/e', '/zz/f'];
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    await open({ dirs: { home: HOME, extra: [A, B, C, D, E, F] } });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    remove(E).focus();
    fireEvent.click(remove(E));
    await vi.waitFor(() => expect(remove(E).disabled).toBe(true));
    dropFocus();
    pushSummary({ dirs: { home: HOME, extra: [B, D, E, F] } });
    // 接 A 的是 B；按后没的 C 算的话是 D
    expect(document.activeElement).toBe(remove(B));
  });

  it('一行的移除在路上、焦点已经掉到页面上时文件夹才列出来：列表不把焦点拿走；那一行没了以后焦点放到顶上来的那一行', async () => {
    const [A, B] = ['/zz/a', '/zz/b'];
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    await open({ dirs: { home: HOME, extra: [A, B] } }, { 'dirs/list': undefined });
    fireEvent.click(await findDirsButton());
    remove(A).focus();
    fireEvent.click(remove(A));
    await vi.waitFor(() => expect(remove(A).disabled).toBe(true));
    dropFocus();
    const { id } = server().request('dirs/list');
    act(() => server().push({ jsonrpc: '2.0', id, result: { path: '/zz', parent: '/', dirs: ['code'] } }));
    await dialog().findByRole('button', { name: 'code' });
    expect(document.activeElement).toBe(document.body);
    pushSummary({ dirs: { home: HOME, extra: [B] } });
    expect(document.activeElement).toBe(remove(B));
  });

  it('点进文件夹的列出还在路上时去点一行的移除：列出回来不把焦点拿到文件夹列表上；那一行没了以后焦点放到顶上来的那一行', async () => {
    const [A, B] = ['/zz/a', '/zz/b'];
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    const listed = () => server().frames.filter(frame => frame.method === 'dirs/list');
    await open({ dirs: { home: HOME, extra: [A, B] } }, { 'dirs/list': undefined });
    fireEvent.click(await findDirsButton());
    act(() =>
      server().push({ jsonrpc: '2.0', id: listed()[0]?.id, result: { path: '/zz', parent: '/', dirs: ['code'] } }),
    );
    const code = await dialog().findByRole('button', { name: 'code' });
    code.focus();
    fireEvent.click(code);
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    remove(A).focus();
    fireEvent.click(remove(A));
    await vi.waitFor(() => expect(remove(A).disabled).toBe(true));
    dropFocus();
    act(() =>
      server().push({ jsonrpc: '2.0', id: listed()[1]?.id, result: { path: '/zz/code', parent: '/zz', dirs: [] } }),
    );
    await dialog().findByRole('button', { name: '上一级' });
    expect(document.activeElement).toBe(document.body);
    pushSummary({ dirs: { home: HOME, extra: [B] } });
    expect(document.activeElement).toBe(remove(B));
  });

  it('键盘进了文件夹、列出还在路上时用鼠标点一行的移除（有的浏览器里点按钮不给它焦点，只把原来的焦点放掉）：列出回来不把焦点拿走', async () => {
    const [A, B] = ['/zz/a', '/zz/b'];
    const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
    const listed = () => server().frames.filter(frame => frame.method === 'dirs/list');
    await open({ dirs: { home: HOME, extra: [A, B] } }, { 'dirs/list': undefined });
    fireEvent.click(await findDirsButton());
    act(() =>
      server().push({ jsonrpc: '2.0', id: listed()[0]?.id, result: { path: '/zz', parent: '/', dirs: ['code'] } }),
    );
    const code = await dialog().findByRole('button', { name: 'code' });
    code.focus();
    fireEvent.click(code);
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    // 按在移除键上：焦点不到它身上，原来有焦点的那一项被放掉，焦点落到页面上
    fireEvent.pointerDown(remove(A));
    code.blur();
    fireEvent.click(remove(A));
    expect(document.activeElement).toBe(document.body);
    act(() =>
      server().push({ jsonrpc: '2.0', id: listed()[1]?.id, result: { path: '/zz/code', parent: '/zz', dirs: [] } }),
    );
    await dialog().findByRole('button', { name: '上一级' });
    expect(document.activeElement).toBe(document.body);
    pushSummary({ dirs: { home: HOME, extra: [B] } });
    expect(document.activeElement).toBe(remove(B));
  });

  it('焦点在「添加」上按下、加成了：路径框清空后这个按钮不可用，焦点放回路径框；这期间人把焦点挪到了别处的不动', async () => {
    await open({ dirs: { home: HOME, extra: [] } }, { 'session/dirs/add': () => ({}) });
    fireEvent.click(await findDirsButton());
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
    await open({ dirs: { home: HOME, extra: [] } }, { 'session/dirs/add': () => ({}) });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole<HTMLInputElement>('textbox', { name: '文件夹路径' });
    fireEvent.change(box, { target: { value: NOTES } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    box.blur();
    expect(document.activeElement).toBe(document.body);
    await vi.waitFor(() => expect(box.value).toBe(''));
    expect(document.activeElement).toBe(box);
  });

  describe('请求还没回时关掉对话框', () => {
    const OTHER = '/zz/home/other';
    const removeNotes = () => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${NOTES}` });
    const submit = () => dialog().getByRole<HTMLButtonElement>('button', { name: '添加' });
    const type = (path: string) =>
      fireEvent.change(dialog().getByRole('textbox', { name: '文件夹路径' }), { target: { value: path } });
    const close = () => {
      fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
      expect(screen.queryByRole('dialog', { name: '目录' })).toBeNull();
    };
    /** 服务端对这个方法最近的一次请求回成功或出错 */
    const settle = (method: 'session/dirs/remove' | 'session/dirs/add', error?: string) => {
      const { id } = server().request(method);
      const outcome = error ? { error: { code: RPC_ERROR_CODES.invalidParams, message: error } } : { result: {} };
      act(() => server().push({ jsonrpc: '2.0', id, ...outcome }));
    };
    /** 打开对话框，各发一个移除与添加，都不回 */
    const startBoth = async () => {
      await open({ dirs: { home: HOME, extra: [NOTES, OTHER] } });
      fireEvent.click(await findDirsButton());
      fireEvent.click(removeNotes());
      type('/zz/more');
      fireEvent.click(submit());
      await vi.waitFor(() => expect(requests('session/dirs/add')).toHaveLength(1));
      expect(requests('session/dirs/remove')).toHaveLength(1);
    };
    /** 页面上提示条里的字 */
    const notices = () => within(screen.getByRole('region', { name: '通知' })).queryAllByText(/失败/);

    it('再打开：那一行与「添加」照旧不能点，同一个请求不再发一遍；回来之后又能点', async () => {
      await startBoth();
      close();
      fireEvent.click(await findDirsButton());
      type('/zz/more');
      expect(removeNotes().disabled).toBe(true);
      expect(submit().disabled).toBe(true);
      fireEvent.click(removeNotes());
      fireEvent.click(submit());
      await act(async () => {});
      expect(requests('session/dirs/remove')).toHaveLength(1);
      expect(requests('session/dirs/add')).toHaveLength(1);

      settle('session/dirs/remove');
      settle('session/dirs/add');
      await vi.waitFor(() => expect(submit().disabled).toBe(false));
      expect(removeNotes().disabled).toBe(false);
    });

    it('再打开之后才回的出错：原因写在重开的框里，页面上不弹提示条', async () => {
      await startBoth();
      close();
      fireEvent.click(await findDirsButton());
      settle('session/dirs/remove', '<没去掉>');
      settle('session/dirs/add', '<加不了>');
      await vi.waitFor(() =>
        expect(
          dialog()
            .getAllByRole('alert')
            .map(each => each.textContent),
        ).toEqual(['移除附加目录「/zz/notes」失败：<没去掉>', '添加附加目录「/zz/more」失败：<加不了>']),
      );
      expect(notices()).toEqual([]);
      // 重开的框里路径框是空的：先前那次添加的原因说的是它自己的目录，不把现在的路径框标成不合
      expect(dialog().getByRole('textbox', { name: '文件夹路径' }).getAttribute('aria-invalid')).toBeNull();
    });

    it('没再打开时回的出错：页面上弹提示条（框关着，看得到）；之后打开的框里不留这句', async () => {
      await startBoth();
      close();
      settle('session/dirs/remove', '<没去掉>');
      settle('session/dirs/add', '<加不了>');
      await vi.waitFor(() =>
        expect(notices().map(each => each.textContent)).toEqual([
          '移除附加目录「/zz/notes」失败：<没去掉>',
          '添加附加目录「/zz/more」失败：<加不了>',
        ]),
      );
      fireEvent.click(await findDirsButton());
      expect(dialog().queryByRole('alert')).toBeNull();
    });

    it('两行的移除都没做成、两条回包挨着到（中间页面没来得及换）：两条原因各弹一条提示条', async () => {
      await open({ dirs: { home: HOME, extra: [NOTES, OTHER] } });
      fireEvent.click(await findDirsButton());
      fireEvent.click(removeNotes());
      fireEvent.click(dialog().getByRole('button', { name: `移除附加目录 ${OTHER}` }));
      await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(2));
      close();
      const [first, second] = server().frames.filter(frame => frame.method === 'session/dirs/remove');
      const refuse = (id: number | undefined, message: string) =>
        server().push({ jsonrpc: '2.0', id, error: { code: RPC_ERROR_CODES.invalidParams, message } });
      // 不包在 act 里：两条回包之间页面不重渲染
      refuse(first?.id, '<这个没去掉>');
      refuse(second?.id, '<那个也没去掉>');
      await act(async () => {});
      await vi.waitFor(() =>
        expect(notices().map(each => each.textContent)).toEqual([
          '移除附加目录「/zz/notes」失败：<这个没去掉>',
          '移除附加目录「/zz/home/other」失败：<那个也没去掉>',
        ]),
      );
    });

    it('两行的移除都没做成、后一条回包落在前一条的页面提交之后、它的提示条弹出之前：两条原因各弹一条提示条', async () => {
      await open({ dirs: { home: HOME, extra: [NOTES, OTHER] } });
      fireEvent.click(await findDirsButton());
      fireEvent.click(removeNotes());
      fireEvent.click(dialog().getByRole('button', { name: `移除附加目录 ${OTHER}` }));
      await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(2));
      close();
      await act(async () => {});
      const [first, second] = server().frames.filter(frame => frame.method === 'session/dirs/remove');
      const refuse = (id: number | undefined, message: string) =>
        server().push({ jsonrpc: '2.0', id, error: { code: RPC_ERROR_CODES.invalidParams, message } });
      gap.fired = 0;
      gap.between = () => refuse(second?.id, '<那个也没去掉>');
      refuse(first?.id, '<这个没去掉>');
      await vi.waitFor(() => expect(gap.fired).toBe(1));
      await vi.waitFor(() =>
        expect(notices().map(each => each.textContent)).toEqual([
          '移除附加目录「/zz/notes」失败：<这个没去掉>',
          '移除附加目录「/zz/home/other」失败：<那个也没去掉>',
        ]),
      );
    });

    it('框开着，两行的移除先后没做成：框里各写一行、写明各是哪个目录；这时离开会话页，两条各弹一条提示条', async () => {
      await open({ dirs: { home: HOME, extra: [NOTES, OTHER] } });
      fireEvent.click(await findDirsButton());
      fireEvent.click(removeNotes());
      fireEvent.click(dialog().getByRole('button', { name: `移除附加目录 ${OTHER}` }));
      await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(2));
      const [first, second] = server().frames.filter(frame => frame.method === 'session/dirs/remove');
      const refuse = (id: number | undefined) =>
        act(() =>
          server().push({ jsonrpc: '2.0', id, error: { code: RPC_ERROR_CODES.internalError, message: '<写不进去>' } }),
        );
      refuse(first?.id);
      const [earlier] = await dialog().findAllByRole('alert');
      refuse(second?.id);
      await vi.waitFor(() => expect(dialog().getAllByRole('alert')).toHaveLength(2));
      const lines = dialog().getAllByRole('alert');
      expect(lines.map(each => each.textContent)).toEqual([
        '移除附加目录「/zz/notes」失败：<写不进去>',
        '移除附加目录「/zz/home/other」失败：<写不进去>',
      ]);
      expect(lines[0]).toBe(earlier);
      expect(notices()).toEqual([]);

      fireEvent.keyDown(document.body, { key: 'O', code: 'KeyO', metaKey: true, shiftKey: true });
      await vi.waitFor(() => expect(notices()).toHaveLength(2));
    });

    it('一行的移除没做成、原因写在框里，再去移除另一行：先前那一行的原因还在；那一行自己再点时才清掉它的', async () => {
      await open({ dirs: { home: HOME, extra: [NOTES, OTHER] } });
      fireEvent.click(await findDirsButton());
      const alerts = () => dialog().getAllByRole('alert');
      fireEvent.click(removeNotes());
      await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
      settle('session/dirs/remove', '<这个没去掉>');
      await dialog().findByRole('alert');
      fireEvent.click(dialog().getByRole('button', { name: `移除附加目录 ${OTHER}` }));
      await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(2));
      expect(alerts().map(each => each.textContent)).toEqual(['移除附加目录「/zz/notes」失败：<这个没去掉>']);
      settle('session/dirs/remove', '<那个也没去掉>');
      await vi.waitFor(() => expect(alerts()).toHaveLength(2));
      fireEvent.click(removeNotes());
      await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(3));
      expect(alerts().map(each => each.textContent)).toEqual(['移除附加目录「/zz/home/other」失败：<那个也没去掉>']);
    });

    it('框开着就离开了会话页，之后回的出错：页面上弹提示条', async () => {
      await startBoth();
      // 新建会话的快捷键在模态框开着时照样生效：会话页连同框一起卸下
      fireEvent.keyDown(document.body, { key: 'O', code: 'KeyO', metaKey: true, shiftKey: true });
      await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: '目录' })).toBeNull());
      settle('session/dirs/remove', '<没去掉>');
      settle('session/dirs/add', '<加不了>');
      await vi.waitFor(() =>
        expect(notices().map(each => each.textContent)).toEqual([
          '移除附加目录「/zz/notes」失败：<没去掉>',
          '添加附加目录「/zz/more」失败：<加不了>',
        ]),
      );
    });

    /** 两个在途请求各回一个出错，不等页面：像两条帧挨着到，渲染与副作用排在它们之后 */
    const failBoth = () => {
      for (const [method, message] of [
        ['session/dirs/remove', '<没去掉>'],
        ['session/dirs/add', '<加不了>'],
      ] as const) {
        const { id } = server().request(method);
        server().push({ jsonrpc: '2.0', id, error: { code: RPC_ERROR_CODES.invalidParams, message } });
      }
    };
    const BOTH = ['添加附加目录「/zz/more」失败：<加不了>', '移除附加目录「/zz/notes」失败：<没去掉>'];

    it('框随摘要不带目录没了，没做成的回包紧跟着到（页面还没换过来）：页面上弹提示条，原因不丢', async () => {
      await startBoth();
      server().notify('sessions/changed', {
        upserts: [summary('s1', { title: '整理周报' })],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      });
      failBoth();
      await vi.waitFor(() =>
        expect(
          notices()
            .map(each => each.textContent)
            .sort(),
        ).toEqual(BOTH),
      );
      expect(screen.queryByRole('dialog', { name: '目录' })).toBeNull();
    });

    it('离开会话页的那一下与没做成的回包挨着到（会话页还没卸下）：页面上弹提示条，原因不丢', async () => {
      await startBoth();
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'O',
          code: 'KeyO',
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      failBoth();
      await vi.waitFor(() =>
        expect(
          notices()
            .map(each => each.textContent)
            .sort(),
        ).toEqual(BOTH),
      );
      expect(screen.queryByRole('dialog', { name: '目录' })).toBeNull();
    });

    it('框里写着的原因不留到下一次打开；它在框里写出来过，关上时页面上不再弹一遍', async () => {
      await open({ dirs: { home: HOME, extra: [NOTES] } });
      fireEvent.click(await findDirsButton());
      fireEvent.click(removeNotes());
      await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
      settle('session/dirs/remove', '<没去掉>');
      type('/zz/more');
      fireEvent.click(submit());
      await vi.waitFor(() => expect(requests('session/dirs/add')).toHaveLength(1));
      settle('session/dirs/add', '<加不了>');
      await vi.waitFor(() => expect(dialog().getAllByRole('alert')).toHaveLength(2));
      close();
      fireEvent.click(await findDirsButton());
      expect(dialog().queryByRole('alert')).toBeNull();
      expect(notices()).toEqual([]);
    });
  });

  it('焦点在「添加」上按下，请求在路上时人点进了别的文件夹（路径框换了、没被清空，「添加」仍然能用）：加成之后焦点留在「添加」上', async () => {
    await open({ dirs: { home: HOME, extra: [] } });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole<HTMLInputElement>('textbox', { name: '文件夹路径' });
    const submit = dialog().getByRole<HTMLButtonElement>('button', { name: '添加' });
    fireEvent.change(box, { target: { value: '/zz/first' } });
    submit.focus();
    fireEvent.click(submit);
    await vi.waitFor(() => expect(requests('session/dirs/add')).toHaveLength(1));
    // 用鼠标点文件夹（有的浏览器里点按钮不给它焦点）：焦点还在「添加」上，路径框随列出换成点进去的那个
    fireEvent.click(dialog().getByRole('button', { name: 'code' }));
    await vi.waitFor(() => expect(box.value).toBe('/zz/code'));
    const { id } = server().request('session/dirs/add');
    act(() => server().push({ jsonrpc: '2.0', id, result: {} }));
    await vi.waitFor(() => expect(submit.disabled).toBe(false));
    expect(box.value).toBe('/zz/code');
    expect(document.activeElement).toBe(submit);
  });

  it('对话框开着、焦点落在页面上时按 Esc：归对话框，不去停在跑的一轮', async () => {
    await open({ running: true, dirs: { home: HOME, extra: [NOTES] } });
    fireEvent.click(await findDirsButton());
    await dialog().findByRole('button', { name: 'code' });
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    box.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => {});
    expect(requests('turn/abort')).toEqual([]);

    fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await vi.waitFor(() => expect(requests('turn/abort')).toHaveLength(1));
  });

  it('回合在跑时按住 Esc 关掉对话框：同一次按键的自动重复落在页面上，不去停这一轮；另按的一下才停', async () => {
    await open({ running: true, dirs: { home: HOME, extra: [] } }, { 'turn/abort': () => ({}) });
    fireEvent.click(await findDirsButton());
    const box = dialog().getByRole('textbox', { name: '文件夹路径' });
    // 第一下落在框里，归对话框（浏览器随后给它 cancel、关上；jsdom 不做这一步，这里发一个）
    fireEvent.keyDown(box, { key: 'Escape' });
    act(() => void screen.getByRole('dialog').dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(screen.queryByRole('dialog', { name: '目录' })).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape', repeat: true });
    await act(async () => {});
    expect(requests('turn/abort')).toEqual([]);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await vi.waitFor(() => expect(requests('turn/abort')).toEqual([{ sessionId: 's1' }]));
  });

  it('对话框开着时摘要不带目录了（触及服务下线）：对话框跟着没；又带上时再出现，路径框重来', async () => {
    await open({ dirs: { home: HOME, extra: [] } });
    fireEvent.click(await findDirsButton());
    const pathBox = () => dialog().getByRole('textbox', { name: '文件夹路径' }) as HTMLInputElement;
    fireEvent.change(pathBox(), { target: { value: '/zz/typed' } });
    pushSummary({});
    expect(screen.queryByRole('dialog', { name: '目录' })).toBeNull();
    pushSummary({ dirs: { home: HOME, extra: [] } });
    expect(pathBox().value).toBe('');
  });

  it('框里写着没做成的原因时框随摘要不带目录没了（不是人关的）：原因改弹提示条，框再出现时里面不留这句', async () => {
    await open({ dirs: { home: HOME, extra: [NOTES] } });
    fireEvent.click(await findDirsButton());
    fireEvent.click(dialog().getByRole('button', { name: `移除附加目录 ${NOTES}` }));
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    const { id } = server().request('session/dirs/remove');
    const error = { code: RPC_ERROR_CODES.internalError, message: '<写不进去>' };
    act(() => server().push({ jsonrpc: '2.0', id, error }));
    expect((await dialog().findByRole('alert')).textContent).toBe('移除附加目录「/zz/notes」失败：<写不进去>');
    const notices = () => within(screen.getByRole('region', { name: '通知' })).queryAllByText(/失败/);
    expect(notices()).toEqual([]);
    pushSummary({});
    expect(screen.queryByRole('dialog', { name: '目录' })).toBeNull();
    await vi.waitFor(() =>
      expect(notices().map(each => each.textContent)).toEqual(['移除附加目录「/zz/notes」失败：<写不进去>']),
    );
    pushSummary({ dirs: { home: HOME, extra: [NOTES] } });
    expect(dialog().queryByRole('alert')).toBeNull();
  });

  it('对话框随摘要不带目录没了又出现，之后关掉：焦点放回头部的目录按钮（再出现的框不是从它打开的，浏览器还不回去）', async () => {
    await open({ dirs: { home: HOME, extra: [] } });
    (await findDirsButton()).focus();
    fireEvent.click(await findDirsButton());
    pushSummary({});
    pushSummary({ dirs: { home: HOME, extra: [] } });
    fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
    expect(document.activeElement).toBe(dirsButton());
  });

  it('同上，框没了的这段时间里人把焦点放进了输入框：关掉后焦点回到输入框（浏览器还给框打开那一刻有焦点的元素），不拿到目录按钮上', async () => {
    // 共用的对话框替身不还焦点。这里照浏览器的做法：showModal 记下那一刻有焦点的元素，close 时它还在就把焦点还给它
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
    await open({ dirs: { home: HOME, extra: [] } });
    (await findDirsButton()).focus();
    fireEvent.click(await findDirsButton());
    pushSummary({});
    const composer = main().getByRole('textbox', { name: '消息' });
    composer.focus();
    pushSummary({ dirs: { home: HOME, extra: [] } });
    expect(document.activeElement).toBe(dialog().getByRole('textbox', { name: '文件夹路径' }));
    fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
    expect(document.activeElement).toBe(composer);
  });
});

describe('手机', () => {
  it('「更多」里有「目录」（有附加目录时带上个数），打开同一个对话框；头部没有目录按钮', async () => {
    stubViewport(390);
    await open({ dirs: { home: HOME, extra: [NOTES] } });
    await main().findByRole('button', { name: '更多' });
    expect(dirsButton()).toBeNull();
    fireEvent.click(main().getByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '目录，另有 1 个附加目录' }));
    expect(dialog().getByText(HOME)).toBeTruthy();
    expect(extraRows()).toEqual([NOTES]);
    fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
    pushSummary({ dirs: { home: HOME, extra: [] } });
    fireEvent.click(main().getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '目录' }), '没有附加目录时不带数').toBeTruthy();
  });

  it('「更多」开着、焦点在「目录」那一项上时附加目录数变了：还是同一项，焦点不掉', async () => {
    stubViewport(390);
    await open({ dirs: { home: HOME, extra: [NOTES] } });
    fireEvent.click(await main().findByRole('button', { name: '更多' }));
    const item = screen.getByRole('menuitem', { name: '目录，另有 1 个附加目录' });
    item.focus();
    pushSummary({ dirs: { home: HOME, extra: [NOTES, '/zz/more'] } });
    expect(screen.getByRole('menuitem', { name: '目录，另有 2 个附加目录' })).toBe(item);
    expect(document.activeElement).toBe(item);
  });

  it('对话框随摘要不带目录没了又出现，之后关掉：焦点放回「更多」（再出现的框不是从它打开的，浏览器还不回去）', async () => {
    stubViewport(390);
    await open({ dirs: { home: HOME, extra: [] } });
    fireEvent.click(await main().findByRole('button', { name: '更多' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '目录' }));
    pushSummary({});
    pushSummary({ dirs: { home: HOME, extra: [] } });
    fireEvent.click(dialog().getByRole('button', { name: '关闭' }));
    expect(document.activeElement).toBe(main().getByRole('button', { name: '更多' }));
  });

  it('回合在跑、「更多」开着、焦点在「目录」那一项上时这一项随摘要没了：焦点留在菜单里（放到第一项上），之后按 Esc 关的是菜单，不去停这一轮', async () => {
    stubViewport(390);
    await open({ running: true, dirs: { home: HOME, extra: [] } }, { 'turn/abort': () => ({}) });
    fireEvent.click(await main().findByRole('button', { name: '更多' }));
    screen.getByRole('menuitem', { name: '目录' }).focus();
    pushSummary({ running: true });
    expect(screen.queryByRole('menuitem', { name: '目录' })).toBeNull();
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0]);
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    await act(async () => {});
    expect(screen.queryByRole('menu')).toBeNull();
    expect(requests('turn/abort')).toEqual([]);
  });

  it('同上，Esc 按在这次页面提交之后、提交之后的副作用之前：焦点在提交时就放回了菜单的第一项，这一下照样归菜单，不去停这一轮', async () => {
    stubViewport(390);
    await open({ running: true, dirs: { home: HOME, extra: [] } }, { 'turn/abort': () => ({}) });
    fireEvent.click(await main().findByRole('button', { name: '更多' }));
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
    server().notify('sessions/changed', {
      upserts: [summary('s1', { title: '整理周报', running: true })],
      removes: [],
      groups: [],
      workspaces: [HOME_WORKSPACE],
    });
    await vi.waitFor(() => expect(gap.fired).toBe(1));
    await act(async () => {});
    expect(pressedOn).toBe('menuitem');
    expect(requests('turn/abort')).toEqual([]);
  });

  it('摘要不带目录的会话，「更多」里没有「目录」', async () => {
    stubViewport(390);
    await open({});
    fireEvent.click(await main().findByRole('button', { name: '更多' }));
    expect(screen.queryByRole('menuitem', { name: '目录' })).toBeNull();
  });
});

describe('「目录」对话框：掉到页面上的焦点只由它掉下来的那一块接', () => {
  const [A, B] = ['/zz/a', '/zz/b'];
  const remove = (path: string) => dialog().getByRole<HTMLButtonElement>('button', { name: `移除附加目录 ${path}` });
  const listed = () => server().frames.filter(frame => frame.method === 'dirs/list');
  const unreadable = (nth: number) =>
    act(() =>
      server().push({
        jsonrpc: '2.0',
        id: listed()[nth]?.id,
        error: { code: RPC_ERROR_CODES.invalidParams, message: '<读不了>' },
      }),
    );
  const retry = () => dialog().findByRole('button', { name: '重试' });

  it('按了「重试」、焦点掉到页面上，这时先前移除的那一行没了：焦点不放到顶上来的那一行的移除键上；重试又没列出来时回到「重试」，再按回车不移除别的行', async () => {
    await open({ dirs: { home: HOME, extra: [A, B] } }, { 'dirs/list': undefined });
    fireEvent.click(await findDirsButton());
    unreadable(0);
    const first = await retry();
    remove(A).focus();
    fireEvent.click(remove(A));
    await vi.waitFor(() => expect(requests('session/dirs/remove')).toHaveLength(1));
    first.focus();
    fireEvent.click(first);
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    expect(document.activeElement).toBe(document.body);
    act(() => pushSummary({ dirs: { home: HOME, extra: [B] } }));
    expect(document.activeElement).toBe(document.body);
    unreadable(1);
    const again = await retry();
    expect(document.activeElement).toBe(again);
    // 回车的默认动作是点有焦点的按钮（键盘点按的 detail 是 0）
    fireEvent.click(document.activeElement as HTMLElement, { detail: 0 });
    await act(async () => {});
    expect(requests('session/dirs/remove')).toEqual([{ sessionId: 's1', path: A }]);
  });

  it('按了「重试」、焦点掉到页面上，这时先前的添加做成了：焦点不放到路径框；重试又没列出来时回到「重试」', async () => {
    await open({ dirs: { home: HOME, extra: [] } }, { 'dirs/list': undefined });
    fireEvent.click(await findDirsButton());
    unreadable(0);
    const first = await retry();
    fireEvent.change(dialog().getByRole('textbox', { name: '文件夹路径' }), { target: { value: '/zz/more' } });
    fireEvent.click(dialog().getByRole('button', { name: '添加' }));
    await vi.waitFor(() => expect(requests('session/dirs/add')).toHaveLength(1));
    first.focus();
    fireEvent.click(first);
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    act(() => server().reply('session/dirs/add', {}));
    await act(async () => {});
    expect(document.activeElement).toBe(document.body);
    unreadable(1);
    const again = await retry();
    expect(document.activeElement).toBe(again);
  });

  it('点了一行附加目录的路径文字（焦点落到页面上，不在它的按钮上），别的页面移除了另一行：焦点留在页面上，不放到移除键上', async () => {
    const C = '/zz/c';
    await open({ dirs: { home: HOME, extra: [A, B, C] } }, { 'dirs/list': undefined });
    fireEvent.click(await findDirsButton());
    // 在不能聚焦的文字上按下：浏览器放掉原来的焦点，随后的点按落在这段文字上
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(dialog().getByText(B));
    act(() => pushSummary({ dirs: { home: HOME, extra: [B, C] } }));
    expect(document.activeElement).toBe(document.body);
  });

  it('键盘进了一个文件夹，它的列出与别的页面移除一行的推送落进同一次页面提交：焦点放到新列表的第一项上，不是移除键', async () => {
    await open({ dirs: { home: HOME, extra: [A, B] } }, { 'dirs/list': undefined });
    fireEvent.click(await findDirsButton());
    act(() =>
      server().push({ jsonrpc: '2.0', id: listed()[0]?.id, result: { path: '/zz', parent: '/', dirs: ['code'] } }),
    );
    const code = await dialog().findByRole('button', { name: 'code' });
    code.focus();
    fireEvent.click(code);
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    // 两条帧挨着到、不包在 act 里：列出的回应与推送都排在下一次渲染之前，落进同一次提交
    server().push({ jsonrpc: '2.0', id: listed()[1]?.id, result: { path: '/zz/code', parent: '/zz', dirs: ['deep'] } });
    server().notify('sessions/changed', {
      upserts: [summary('s1', { title: '整理周报', dirs: { home: HOME, extra: [B] } })],
      removes: [],
      groups: [],
      workspaces: [HOME_WORKSPACE],
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    await act(async () => {});
    expect(document.activeElement).toBe(await dialog().findByRole('button', { name: '上一级' }));
  });
});
