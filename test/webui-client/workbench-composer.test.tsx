// @vitest-environment jsdom
import { act, fireEvent, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreDraft, useDraft } from '../../packages/plugin-webui-client/src/workbench/drafts.js';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { deferred } from '../helpers/deferred.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  choose,
  type Harness,
  HOME_WORKSPACE,
  INIT,
  lists,
  main,
  optionsOf,
  reconnectAdmin,
  renderApp,
  requests,
  restCalls,
  room,
  server,
  setupDialogs,
  summary,
  workspace,
} from './harness.js';
import { agentMessage, rewind, row, snapshot, turn, userMessage } from './items.js';

// ════════════════════════════════════════════════════════════
// 输入框：Enter 发送、Shift+Enter 换行，输入法组字的回车（isComposing 与 keyCode 229）不发送，触屏上回车换行、按钮发送；
// 附件一律接收，只有附件也能发；首页的新会话先建会话再发；没有对话服务时不可用并写明原因；正在跑时发送键换成停止；
// 左侧是 composer 档设置项的快捷切换，改了即存，收到 session/config/changed 重取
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

const input = () => main().getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });

const MODELS = {
  providers: [
    { model: 'alpha', provider: '服务甲', contextId: '@aalis/llm-a', capabilities: [] },
    { model: 'beta', provider: '服务甲', contextId: '@aalis/llm-a', capabilities: [] },
  ],
};

describe('输入框', () => {
  const session = { 'session/subscribe': () => snapshot([userMessage('u1', '在吗')]), 'turn/send': () => ({}) };

  it('Enter 发送、Shift+Enter 不发送；输入法组字时的回车（isComposing 与 keyCode 229）不发送', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', session);
    await main().findByRole('region', { name: '对话' });
    type('第一句');
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    expect(requests('turn/send')).toEqual([]);
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() =>
      expect(requests('turn/send')).toEqual([{ sessionId: 's1', content: '第一句', attachments: [] }]),
    );
    await vi.waitFor(() => expect(input().value).toBe(''));
  });

  it('触屏上回车换行，用按钮发送', async () => {
    stubViewport(390, { coarse: true });
    app = await renderApp('/s/s1', session);
    await main().findByRole('region', { name: '对话' });
    type('第二句');
    expect(fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 })).toBe(true);
    expect(requests('turn/send')).toEqual([]);
    fireEvent.click(main().getByRole('button', { name: '发送' }));
    await vi.waitFor(() =>
      expect(requests('turn/send')).toEqual([{ sessionId: 's1', content: '第二句', attachments: [] }]),
    );
  });

  it('附件一律接收：只有附件也能发，随 turn/send 以 data URL 发出，只带内容与名字，不带浏览器报的类型（种类由服务端按内容定）；可以移除', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', session);
    await main().findByRole('region', { name: '对话' });
    const send = main().getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const files = [
      new File(['hello'], 'note.txt', { type: 'text/plain' }),
      new File([new Uint8Array([137, 80, 78, 71])], 'pic.png', { type: 'image/png' }),
    ];
    fireEvent.change(picker, { target: { files } });
    const attached = within(await main().findByRole('list', { name: '附件' }));
    await vi.waitFor(() => expect(attached.getAllByRole('listitem')).toHaveLength(2));
    fireEvent.click(attached.getByRole('button', { name: '移除 note.txt' }));
    expect(attached.getAllByRole('listitem')).toHaveLength(1);
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await vi.waitFor(() => expect(requests('turn/send')).toHaveLength(1));
    expect(requests('turn/send')[0]).toEqual({
      sessionId: 's1',
      content: '',
      attachments: [{ name: 'pic.png', data: 'data:application/octet-stream;base64,iVBORw==' }],
    });
  });

  it('空文件照常发出：Chromium 读空文件给的是不带内容段的「data:」', async () => {
    // 照 Chromium 的读法：空文件的结果是裸「data:」，别的照常
    class ChromiumReader extends FileReader {
      private empty = false;
      override get result() {
        return this.empty ? 'data:' : super.result;
      }
      override readAsDataURL(blob: Blob) {
        if (blob.size > 0) return super.readAsDataURL(blob);
        this.empty = true;
        queueMicrotask(() => this.onload?.call(this, new ProgressEvent('load') as ProgressEvent<FileReader>));
      }
    }
    vi.stubGlobal('FileReader', ChromiumReader);
    stubViewport(1440);
    app = await renderApp('/s/s1', session);
    await main().findByRole('region', { name: '对话' });
    type('看看');
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(picker, { target: { files: [new File([], 'empty.txt', { type: 'text/plain' })] } });
    const send = main().getByRole('button', { name: '发送' }) as HTMLButtonElement;
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await vi.waitFor(() => expect(requests('turn/send')).toHaveLength(1));
    expect(requests('turn/send')[0]).toEqual({
      sessionId: 's1',
      content: '看看',
      attachments: [{ name: 'empty.txt', data: 'data:application/octet-stream;base64,' }],
    });
  });

  it('发送在途时接着打的字与新加的附件，回应到了也不清掉；清掉的只是发出去的', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([userMessage('u1', '在吗')]) });
    await main().findByRole('region', { name: '对话' });
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(picker, { target: { files: [new File(['one'], 'first.txt')] } });
    type('第一句');
    await vi.waitFor(() =>
      expect(main().getByRole<HTMLButtonElement>('button', { name: '发送' }).disabled).toBe(false),
    );
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect(requests('turn/send')).toMatchObject([{ attachments: [{ name: 'first.txt' }] }]);
    type('第二句');
    fireEvent.change(picker, { target: { files: [new File(['hello'], 'note.txt', { type: 'text/plain' })] } });
    await main().findByRole('list', { name: '附件' });
    act(() => server().reply('turn/send', {}));
    await vi.waitFor(() => expect(main().getByRole('button', { name: '发送' }).getAttribute('aria-busy')).toBeNull());
    expect(input().value).toBe('第二句');
    expect(main().queryByText('first.txt')).toBeNull();
    expect(main().getByText('note.txt')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('aalis.drafts') ?? '{}').s1?.text).toBe('第二句');
    expect(within(main().getByRole('list', { name: '附件' })).getAllByRole('listitem')).toHaveLength(1);
  });

  // 剪贴板里有哪几种：表格软件复制一段带文字、HTML 与它的图；网页上复制图片的 HTML 里只有一个 img，有的浏览器另带图片地址作文字；
  // 复制文件没有 HTML，有的系统另带文件名作文字
  it.each([
    ['表格里的一段', '甲\t1', '<style>td { color: red }</style><table><tr><td>甲</td><td>1</td></tr></table>', false],
    ['网页上的图片', '', '<meta charset="utf-8"><img src="https://example.com/a.png" alt="图">', true],
    ['网页上的图片（带地址）', 'https://example.com/a.png', '<p>&nbsp;<img src="https://example.com/a.png"></p>', true],
    ['文件', 'image.png', '', true],
    ['带说明的图，没有纯文字', '\n', '<figure><img src="x"><figcaption>图一</figcaption></figure>', true],
  ])('粘贴%s：剪贴板里带着一张图', async (_, plain, html, attached) => {
    stubViewport(1440);
    app = await renderApp('/s/s1', session);
    await main().findByRole('region', { name: '对话' });
    const clipboardData = {
      files: [new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' })],
      getData: (type: string) => ({ 'text/plain': plain, 'text/html': html })[type] ?? '',
    };
    // 交给浏览器照常粘文字的不拦
    expect(fireEvent.paste(input(), { clipboardData })).toBe(!attached);
    expect(main().queryByRole('list', { name: '附件' }) !== null).toBe(attached);
  });

  it('附件合计超过上限时写明原因，这次选的不加上', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', session);
    await main().findByRole('region', { name: '对话' });
    const big = new File(['x'], 'huge.bin');
    Object.defineProperty(big, 'size', { value: 65 * 1024 * 1024 });
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [big] } });
    expect(main().getByRole('alert').textContent).toContain('64 MB');
    expect(main().queryByRole('list', { name: '附件' })).toBeNull();
  });

  it('首页的新会话：先建会话再发消息，然后打开它', async () => {
    stubViewport(1440);
    app = await renderApp('/', {
      'session/create': () => ({ session: summary('fresh', { title: '新会话' }) }),
      'turn/send': () => ({}),
    });
    type('帮我查一下');
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh'));
    expect(requests('session/create')).toEqual([{}]);
    expect(requests('turn/send')).toEqual([{ sessionId: 'fresh', content: '帮我查一下', attachments: [] }]);
  });

  it.each([
    ['桌面（新会话就是首页）', 1440, ['/plugins', '/'], '/plugins'],
    ['手机（新会话是会话列表之后的一层）', 390, ['/', '/new'], '/'],
  ])('%s：发第一条后，新会话页那一层换成这个会话，后退回到再上一层', async (_, width, entries, before) => {
    stubViewport(width);
    app = await renderApp(entries, {
      'session/create': () => ({ session: summary('fresh', { title: '新会话' }) }),
      'turn/send': () => ({}),
    });
    type('帮我查一下');
    fireEvent.click(main().getByRole('button', { name: '发送' }));
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh'));
    app.back();
    expect(app.where()).toBe(before);
  });

  it('新会话建好了、消息没发出去时，再发用同一个会话，不另建', async () => {
    stubViewport(1440);
    let accept = false;
    app = await renderApp('/', {
      'session/create': () => ({ session: summary('fresh', { title: '新会话' }) }),
      'turn/send': () => {
        if (!accept) throw new Error('网关没收下');
        return {};
      },
    });
    type('帮我查一下');
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    expect((await main().findByRole('alert')).textContent).toContain('网关没收下');
    expect(input().value).toBe('帮我查一下');
    accept = true;
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/fresh'));
    expect(requests('session/create')).toHaveLength(1);
    expect(requests('turn/send')).toHaveLength(2);
  });

  it('没有对话服务时输入框不可用并写明原因，服务回来后恢复', async () => {
    stubViewport(1440);
    app = await renderApp('/', {});
    act(() => server().notify('features/changed', { features: { ...INIT.features, send: false } }));
    expect(input().disabled).toBe(true);
    expect(main().getByText('没有对话服务，暂时不能发消息')).toBeTruthy();
    act(() => server().notify('features/changed', { features: INIT.features }));
    expect(input().disabled).toBe(false);
  });

  it('握手之后、界面挂上之前推来的能力变化，挂上后照样生效：对话服务后来才认出时输入框可用', async () => {
    stubViewport(1440);
    app = await renderApp(
      '/',
      { initialize: () => ({ ...INIT, features: { ...INIT.features, send: false } }) },
      undefined,
      { handshakeFirst: socket => socket.notify('features/changed', { features: INIT.features }) },
    );
    expect(input().disabled).toBe(false);
    expect(main().queryByText('没有对话服务，暂时不能发消息')).toBeNull();
  });

  it('正在跑的回合：发送键换成停止，停止带这一轮的 turnId；发新消息照常可以', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u1', '跑一下'), turn('t5')], { session: { running: true } }),
      'turn/abort': () => ({}),
    });
    await main().findByRole('region', { name: '对话' });
    expect(main().queryByRole('button', { name: '发送' })).toBeNull();
    const stop = main().getByRole('button', { name: '停止' });
    // 实心方块单独看像个勾选框：停止用带圆圈的停止图标
    expect(stop.querySelector('svg.lucide-circle-stop')).toBeTruthy();
    fireEvent.click(stop);
    await vi.waitFor(() => expect(requests('turn/abort')).toEqual([{ sessionId: 's1', turnId: 't5' }]));
    type('换个方向');
    expect(main().getByRole('button', { name: '发送' })).toBeTruthy();
  });

  it('输入框旁是 composer 档设置项的快捷切换：只显示生效值，名字在读屏标签与悬停提示里；改了即存；收到 session/config/changed 重取', async () => {
    stubViewport(1440);
    let rows = [
      row('llm', {
        field: { type: 'llm-ref', label: '模型' },
        prominence: 'composer',
        effective: { provider: '@aalis/llm-a', model: 'alpha' },
        source: 'global',
      }),
      row('zz-flag', { field: { type: 'boolean', label: '开关项' }, prominence: 'common' }),
    ];
    app = await renderApp(
      '/s/s1',
      {
        ...session,
        'session/config/get': () => ({ items: rows }),
        'session/config/update': () => ({ items: rows }),
      },
      { '/api/models/llm': MODELS },
    );
    const model = await main().findByRole('combobox', { name: '模型' });
    await vi.waitFor(() => expect(model.textContent).toBe('alpha'));
    expect(model.title).toBe('模型');
    expect(main().queryByRole('combobox', { name: '开关项' })).toBeNull();
    choose(model, 'beta');
    await vi.waitFor(() =>
      expect(requests('session/config/update')).toEqual([
        { sessionId: 's1', plugin: '@aalis/demo', key: 'llm', value: { provider: '@aalis/llm-a', model: 'beta' } },
      ]),
    );

    rows = [rows[1]];
    act(() => server().notify('session/config/changed', {}));
    await vi.waitFor(() => expect(main().queryByRole('combobox', { name: '模型' })).toBeNull());
  });

  it('快捷切换里可选项依赖另一项的，带上那一项的生效值去取，它变了就重取', async () => {
    stubViewport(1440);
    const levels = (name: string) =>
      `/api/models/llm-thinking?dependency=${encodeURIComponent(`@aalis/llm-a/${name}`)}`;
    const rowsFor = (name: string) => [
      row('llm', {
        field: { type: 'llm-ref', label: '模型' },
        prominence: 'composer',
        effective: { provider: '@aalis/llm-a', model: name },
        source: 'global',
      }),
      row('think', {
        field: {
          type: 'select',
          label: '深度思考',
          dynamicOptions: 'llm-thinking',
          session: { dependsOn: 'llm', unset: '按模型的默认档' },
        },
        prominence: 'composer',
      }),
    ];
    let rows = rowsFor('alpha');
    app = await renderApp(
      '/s/s1',
      { ...session, 'session/config/get': () => ({ items: rows }) },
      {
        '/api/models/llm': MODELS,
        [levels('alpha')]: { details: [{ value: 'deep', label: '深', default: true }] },
        [levels('beta')]: { details: [{ value: 'light', label: '浅' }] },
      },
    );
    const think = () => main().getByRole('combobox', { name: '深度思考' });
    await vi.waitFor(() => expect(optionsOf(think())).toEqual(['深（默认）']));
    expect(think().textContent, '没设时按钮上只写此刻的值').toBe('深');
    rows = rowsFor('beta');
    act(() => server().notify('session/config/changed', {}));
    await vi.waitFor(() => expect(optionsOf(think())).toEqual(['浅']));
  });

  it('快捷切换的可选项没取到时写明原因；落到作者默认的项按生效值显示', async () => {
    stubViewport(1440);
    const rows = [
      row('llm', {
        field: { type: 'llm-ref', label: '模型' },
        prominence: 'composer',
        effective: { provider: '@aalis/llm-a', model: 'alpha' },
        source: 'global',
      }),
      row('extra', {
        field: { type: 'string', label: '额外提示', default: '<默认提示>' },
        prominence: 'composer',
        effective: '<默认提示>',
        source: 'default',
      }),
    ];
    app = await renderApp(
      '/s/s1',
      { ...session, 'session/config/get': () => ({ items: rows }) },
      { '/api/models/llm': () => Response.json({ error: '模型服务不在' }, { status: 503 }) },
    );
    const model = await main().findByRole('combobox', { name: '模型' });
    await vi.waitFor(() => expect(model.title).toContain('可选项没取到'));
    fireEvent.click(model);
    expect(screen.getByRole('option', { name: /可选项没取到/ }).getAttribute('aria-disabled')).toBe('true');
    const extra = main().getByRole('link', { name: '额外提示：<默认提示>' });
    expect([extra.textContent, extra.title]).toEqual(['<默认提示>', '额外提示：<默认提示>']);
  });

  it('快捷切换里不能就地选的项按可选项的标签显示；没有生效值的写声明给的「没设时」，都没有才写名字', async () => {
    stubViewport(1440);
    let groupLabel = '全部分组';
    const rows = [
      row('groups', {
        field: { type: 'multiselect', label: '工具分组', dynamicOptions: 'toolGroups' },
        prominence: 'composer',
        effective: ['*'],
        source: 'global',
      }),
      row('note', { field: { type: 'string', label: '备注' }, prominence: 'composer' }),
      row('limit', { field: { type: 'number', label: '上限', session: { unset: '<不限>' } }, prominence: 'composer' }),
      row('style', {
        field: { type: 'string', label: '风格', session: { unset: '自动' } },
        prominence: 'composer',
        actual: { value: 'short', label: '简洁' },
      }),
    ];
    app = await renderApp(
      '/s/s1',
      { ...session, 'session/config/get': () => ({ items: rows }) },
      { '/api/models/toolGroups': () => ({ details: [{ value: '*', label: groupLabel }] }) },
    );
    expect((await main().findByRole('link', { name: '工具分组：全部分组' })).textContent).toBe('全部分组');
    expect(main().getByRole('link', { name: '备注' }).textContent).toBe('备注');
    expect(main().getByRole('link', { name: '上限：<不限>' }).textContent).toBe('<不限>');
    expect(main().getByRole('link', { name: '风格：简洁' }).textContent).toBe('简洁');
    groupLabel = '所有工具';
    await act(async () => FakeWebSocket.at('/admin').push({ type: 'plugins.changed' }));
    expect((await main().findByRole('link', { name: '工具分组：所有工具' })).textContent).toBe('所有工具');
  });

  it('草稿按会话存在本浏览器：切会话、刷新后还在，发出去就清掉；首页的新会话也一样', async () => {
    stubViewport(1440);
    const mine = [summary('s1', { title: '甲' }), summary('s2', { title: '乙' })];
    const handlers = {
      ...session,
      'sessions/list': lists(params => (params.section === 'owner' ? mine : [])),
      'session/create': () => ({ session: summary('s3') }),
    };
    app = await renderApp('/s/s1', handlers);
    await main().findByRole('region', { name: '对话' });
    type('给甲的半句话');
    fireEvent.click(await screen.findByRole('link', { name: /乙/ }));
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s2'));
    expect(input().value).toBe('');
    type('给乙的');
    fireEvent.click(screen.getByRole('link', { name: /甲/ }));
    await vi.waitFor(() => expect(input().value).toBe('给甲的半句话'));

    app.close();
    app = await renderApp('/s/s2', handlers);
    await main().findByRole('region', { name: '对话' });
    expect(input().value).toBe('给乙的');
    fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() => expect(input().value).toBe(''));
    app.close();
    app = await renderApp('/s/s2', handlers);
    await main().findByRole('region', { name: '对话' });
    expect(input().value).toBe('');

    app.close();
    app = await renderApp('/', handlers);
    type('新会话的开头');
    app.close();
    app = await renderApp('/', handlers);
    expect(input().value).toBe('新会话的开头');
    fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s3'));
    app.close();
    app = await renderApp('/', handlers);
    expect(input().value).toBe('');
  });

  it('发送在途时切到别的会话，回应到了以后切回来，输入框是空的：发出去的不当草稿留着', async () => {
    stubViewport(1440);
    const mine = [summary('s1', { title: '甲' }), summary('s2', { title: '乙' })];
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u1', '在吗')]),
      'sessions/list': lists(params => (params.section === 'owner' ? mine : [])),
    });
    await main().findByRole('region', { name: '对话' });
    type('发出去的话');
    fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() => expect(requests('turn/send')).toHaveLength(1));
    fireEvent.click(await screen.findByRole('link', { name: /乙/ }));
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s2'));
    await act(async () => server().reply('turn/send', {}));
    fireEvent.click(screen.getByRole('link', { name: /甲/ }));
    await vi.waitFor(() => expect(app?.where()).toBe('/s/s1'));
    await main().findByRole('region', { name: '对话' });
    expect(input().value).toBe('');
  });

  it('打开存着草稿的会话不算改过：草稿的先后不因打开而变', async () => {
    stubViewport(1440);
    localStorage.setItem('aalis.drafts', JSON.stringify({ s1: { text: '存着的半句', at: 1 } }));
    app = await renderApp('/s/s1', session);
    await main().findByRole('region', { name: '对话' });
    expect(input().value).toBe('存着的半句');
    expect(JSON.parse(localStorage.getItem('aalis.drafts') ?? '{}')).toEqual({ s1: { text: '存着的半句', at: 1 } });
  });

  it('浏览器存储不可用时输入框照常能打字、发送', async () => {
    stubViewport(1440);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('存储被禁用');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('存储被禁用');
    });
    app = await renderApp('/s/s1', session);
    await main().findByRole('region', { name: '对话' });
    type('照常');
    expect(input().value).toBe('照常');
    fireEvent.keyDown(input(), { key: 'Enter' });
    await vi.waitFor(() =>
      expect(requests('turn/send')).toEqual([{ sessionId: 's1', content: '照常', attachments: [] }]),
    );
  });

  it('文件拖到会话里就成为附件，与附件按钮同一条路；拖着时输入框标出能放下', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', session);
    const log = await main().findByRole('region', { name: '对话' });
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    const dataTransfer = { types: ['Files'], files: [file] };
    const form = main().getByRole('form', { name: '发消息' });
    fireEvent.dragOver(log, { dataTransfer });
    expect(form.hasAttribute('data-dropping')).toBe(true);
    fireEvent.drop(log, { dataTransfer });
    expect(form.hasAttribute('data-dropping')).toBe(false);
    const attachments = await main().findByRole('list', { name: '附件' });
    expect(within(attachments).getByText('note.txt')).toBeTruthy();
    await vi.waitFor(() =>
      expect((main().getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(main().getByRole('button', { name: '发送' }));
    await vi.waitFor(() => expect(requests('turn/send')).toHaveLength(1));
    expect((requests('turn/send')[0] as { attachments: unknown[] }).attachments).toEqual([
      { name: 'note.txt', data: 'data:application/octet-stream;base64,aGVsbG8=' },
    ]);

    // 拖的不是文件（选中的文字）：不拦
    const text = fireEvent.dragOver(log, { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(text).toBe(true);
    expect(form.hasAttribute('data-dropping')).toBe(false);
  });

  it('不能用时拖进来的文件照样拦下（浏览器不离开页面去打开它），不加附件、不标能放下；拖着时变得不能用，标记随之撤掉', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', session);
    const log = await main().findByRole('region', { name: '对话' });
    const dataTransfer = { types: ['Files'], files: [new File(['hello'], 'note.txt', { type: 'text/plain' })] };
    const form = main().getByRole('form', { name: '发消息' });
    fireEvent.dragOver(log, { dataTransfer });
    expect(form.hasAttribute('data-dropping')).toBe(true);
    act(() => server().notify('features/changed', { features: { ...INIT.features, send: false } }));
    expect(form.hasAttribute('data-dropping')).toBe(false);
    expect(fireEvent.dragOver(log, { dataTransfer })).toBe(false);
    expect(form.hasAttribute('data-dropping')).toBe(false);
    expect(fireEvent.drop(log, { dataTransfer })).toBe(false);
    expect(main().queryByRole('list', { name: '附件' })).toBeNull();
  });
});

describe('斜杠菜单', () => {
  const LISTING = {
    prefix: '/',
    commands: [
      { name: 'clear', summary: '清空当前会话记忆' },
      { name: 'clear all', summary: '清空全部会话' },
      { name: 'help', summary: '列出能用的指令' },
      { name: 'model show', summary: '查看生效的模型' },
      { name: 'show', summary: '查看状态' },
    ],
  };
  const handlers = {
    'session/subscribe': () => snapshot([userMessage('u1', '在吗')]),
    'turn/send': () => ({}),
    'commands/list': () => LISTING,
  };
  const menu = () => main().queryByRole('listbox', { name: '指令' });
  const options = () => within(menu() as HTMLElement).getAllByRole('option');
  const texts = () => options().map(option => option.textContent);
  const selected = () => options().find(option => option.getAttribute('aria-selected') === 'true')?.textContent;
  const key = (name: string) => fireEvent.keyDown(input(), { key: name });

  it('输入框开头敲 / 弹出这个会话能用的指令（写法与一句说明），按打的字筛选、开头对上的在前；上下键选，回车补全成写法加空格、不发送', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', handlers);
    await main().findByRole('region', { name: '对话' });
    type('/');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    expect(requests('commands/list')).toContainEqual({ sessionId: 's1' });
    expect(texts()).toEqual([
      '/clear清空当前会话记忆',
      '/clear all清空全部会话',
      '/help列出能用的指令',
      '/model show查看生效的模型',
      '/show查看状态',
    ]);
    type('/sh');
    expect(texts(), '开头对上的在前').toEqual(['/show查看状态', '/model show查看生效的模型']);
    type('/cl');
    expect(selected()).toBe('/clear清空当前会话记忆');
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    key('ArrowDown');
    expect(selected()).toBe('/clear all清空全部会话');
    expect(scrolled.mock.contexts.at(-1), '选中的一项滚进视野').toBe(options()[1]);
    expect(input().getAttribute('aria-activedescendant')).toBe(options()[1].id);
    key('ArrowDown');
    expect(selected(), '到底回到第一项').toBe('/clear清空当前会话记忆');
    key('ArrowUp');
    key('Enter');
    expect(input().value).toBe('/clear all ');
    expect(menu(), '补全之后没有对得上的').toBeNull();
    expect(requests('turn/send')).toEqual([]);
    key('Enter');
    await vi.waitFor(() =>
      expect(requests('turn/send')).toEqual([{ sessionId: 's1', content: '/clear all', attachments: [] }]),
    );
  });

  it('Tab 同样补全；补全成分组的写法时接着列它下面的；Esc 关上，接着打字不再弹，删掉前缀再敲时重新弹出、重取列表', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', handlers);
    await main().findByRole('region', { name: '对话' });
    type('/');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    const fetched = requests('commands/list').length;
    key('ArrowDown');
    type('/c');
    expect(selected(), '打的字变了回到第一项').toBe('/clear清空当前会话记忆');
    fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
    expect(input().value, 'Shift+Enter 与组字时的回车不补全').toBe('/c');
    type('/cle');
    key('Tab');
    expect(input().value).toBe('/clear ');
    expect(texts()).toEqual(['/clear all清空全部会话']);
    key('Escape');
    expect(menu()).toBeNull();
    type('/clear a');
    expect(menu()).toBeNull();
    expect(requests('commands/list')).toHaveLength(fetched);
    type('clear a');
    type('/');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    expect(requests('commands/list')).toHaveLength(fetched + 1);
  });

  it('打的字已与选中的一项相同：回车照常发出，不补全；选了别的项时回车补全，Tab 照旧补全', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', handlers);
    await main().findByRole('region', { name: '对话' });
    type('/clear');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    expect(selected()).toBe('/clear清空当前会话记忆');
    key('Tab');
    expect(input().value).toBe('/clear ');
    type('/clear');
    key('Enter');
    await vi.waitFor(() =>
      expect(requests('turn/send')).toEqual([{ sessionId: 's1', content: '/clear', attachments: [] }]),
    );
    type('/clear');
    key('ArrowDown');
    key('Enter');
    expect(input().value, '选了别的项').toBe('/clear all ');
  });

  it('点一项补全', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', handlers);
    await main().findByRole('region', { name: '对话' });
    type('/he');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    expect(fireEvent.mouseDown(options()[0]), '按下时不把焦点从输入框移走').toBe(false);
    fireEvent.click(options()[0]);
    expect(input().value).toBe('/help ');
  });

  it('重新弹出时没取到（指令服务下线了）：不弹，不留着上次的列表', async () => {
    stubViewport(1440);
    let calls = 0;
    app = await renderApp('/s/s1', {
      ...handlers,
      'commands/list': () => {
        if (++calls === 1) return LISTING;
        throw Object.assign(new Error('没有指令服务'), { code: 'unsupported' });
      },
    });
    await main().findByRole('region', { name: '对话' });
    type('/');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    type('');
    type('/');
    await vi.waitFor(() => expect(menu()).toBeNull());
    expect(calls).toBe(2);
  });

  it('重新弹出时取回的列表变短了：选中的一项落在最后一项上', async () => {
    stubViewport(1440);
    let calls = 0;
    app = await renderApp('/s/s1', {
      ...handlers,
      'commands/list': () => (++calls === 1 ? LISTING : { ...LISTING, commands: LISTING.commands.slice(0, 2) }),
    });
    await main().findByRole('region', { name: '对话' });
    type('/');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    for (let i = 0; i < 4; i++) key('ArrowDown');
    expect(selected()).toBe('/show查看状态');
    type('');
    type('/');
    await vi.waitFor(() => expect(options()).toHaveLength(2));
    expect(selected()).toBe('/clear all清空全部会话');
    key('Enter');
    expect(input().value).toBe('/clear all ');
  });

  it('不在开头的前缀、多行的不弹；取不到列表（没有指令服务）时不弹；首页的新会话不取', async () => {
    stubViewport(1440);
    app = await renderApp('/s/s1', handlers);
    await main().findByRole('region', { name: '对话' });
    type('/');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    type('h');
    expect(menu(), '开头不是前缀').toBeNull();
    type('看看 /clear');
    expect(menu()).toBeNull();
    type('/clear\n第二行');
    expect(menu()).toBeNull();
    app.close();

    app = await renderApp('/s/s1', {
      ...handlers,
      'commands/list': () => {
        throw Object.assign(new Error('没有指令服务'), { code: 'unsupported' });
      },
    });
    await main().findByRole('region', { name: '对话' });
    type('/');
    await vi.waitFor(() => expect(requests('commands/list').length).toBeGreaterThan(0));
    await act(async () => {});
    expect(menu()).toBeNull();
    app.close();

    app = await renderApp('/', handlers);
    type('/');
    await act(async () => {});
    expect(requests('commands/list')).toEqual([]);
    expect(menu()).toBeNull();
  });
});

describe('连接与会话切换期间的输入', () => {
  beforeEach(() => stubViewport(1440));
  const chat = { 'session/subscribe': () => snapshot([]) };
  const enter = (repeat = false) => fireEvent.keyDown(input(), { key: 'Enter', code: 'Enter', repeat });
  const listing = (name: string) => ({ prefix: '/', commands: [{ name, summary: '查看信息' }] });

  it('外部改动触发的重取期间快捷切换失败，界面仍应显示服务端的当前值', async () => {
    const mode = (value: string) => ({
      items: [
        row('mode', {
          field: { type: 'select', label: '模式', options: ['甲', '乙', '丙'].map(label => ({ label, value: label })) },
          prominence: 'composer',
          effective: value,
          value,
          source: 'session',
        }),
      ],
    });
    app = await renderApp('/s/s1', chat);
    await act(async () => server().reply('session/config/get', mode('甲')));
    const selector = main().getByRole('combobox', { name: '模式' });
    await act(async () => server().notify('session/config/changed', {}));
    const id = server().request('session/config/get').id;
    choose(selector, '丙');
    server().serve({ 'session/config/get': () => mode('乙') });
    await act(async () => server().push({ id, result: mode('乙') }));
    await act(async () => server().fail('session/config/update', '选项已不可用'));
    expect(requests('session/config/get')).toHaveLength(3);
    expect(selector.textContent).toBe('乙');
  });

  it('断线时收起指令菜单，输入框保留未补全的草稿', async () => {
    app = await renderApp('/s/s1', { ...chat, 'commands/list': () => listing('help') });
    type('/h');
    await main().findByRole('option');
    act(() => server().drop());
    expect(input().disabled).toBe(true);
    expect(main().queryByRole('option')).toBeNull();
    expect(input().value).toBe('/h');
  });

  it('按住回车补全指令，松开前不发送', async () => {
    app = await renderApp('/s/s1', { ...chat, 'commands/list': () => listing('help') });
    type('/h');
    await main().findByRole('option');
    enter();
    expect(input().value).toBe('/help ');
    enter(true);
    expect(requests('turn/send')).toEqual([]);
  });

  it.each(['空输入', '正在写指令', '未匹配的输入'])('前缀变更时按新配置补全，%s', async when => {
    let prefix = '/';
    app = await renderApp('/s/s1', { ...chat, 'commands/list': () => ({ ...listing('help'), prefix }) });
    type('/');
    await main().findByRole('option');
    if (when !== '正在写指令') type(when === '空输入' ? '' : '!h');
    prefix = '!';
    await act(async () => server().notify('session/config/changed', {}));
    expect(main().queryByText('/help')).toBeNull();
    type('!h');
    expect((await main().findByRole('option')).textContent).toBe('!help查看信息');
    // 输入仍是斜杠时，配置推送先刷新一次，键入新前缀另开一轮补全。
    expect(requests('commands/list')).toHaveLength(when === '正在写指令' ? 3 : 2);
  });

  async function refreshDismissedMenu(nextPrefix: string) {
    let prefix = '/';
    app = await renderApp('/s/s1', { ...chat, 'commands/list': () => ({ ...listing('help'), prefix }) });
    type('/h');
    await main().findByRole('option', { name: /help/ });
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(main().queryByRole('option')).toBeNull();
    prefix = nextPrefix;
    await act(async () => server().notify('session/config/changed', {}));
  }

  it('指令菜单按 Esc 收起，前缀未改时配置刷新不应重新接管回车', async () => {
    await refreshDismissedMenu('/');
    enter();
    expect(requests('turn/send')).toMatchObject([{ content: '/h' }]);
  });

  it('关闭指令菜单后，当前输入仍匹配变更后的前缀时重新打开', async () => {
    await refreshDismissedMenu('/h');
    expect(main().getByRole('option').textContent).toContain('/hhelp');
  });

  it('空前缀时清空输入不补全，Esc 关闭后清空再输入会重新打开', async () => {
    app = await renderApp('/s/s1', { ...chat, 'commands/list': () => ({ ...listing('help'), prefix: '' }) });
    type('h');
    await main().findByRole('option');
    type('');
    enter();
    expect(input().value).toBe('');
    type('h');
    await main().findByRole('option');
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(main().queryByRole('option')).toBeNull();
    type('');
    type('h');
    expect((await main().findByRole('option')).textContent).toBe('help查看信息');
  });

  it('另一窗口更换指令前缀后，重连能用新前缀唤出菜单', async () => {
    let prefix = '/';
    app = await renderApp('/s/s1', { ...chat, 'commands/list': () => ({ ...listing('help'), prefix }) });
    type('/');
    await main().findByRole('option');
    type('');
    prefix = '!';
    act(() => app?.session.reconnect());
    await app.reconnect();
    type('!h');
    await act(async () => {});
    expect(main().queryByRole('option')?.textContent).toBe('!help查看信息');
  });

  const existing = {
    'sessions/list': lists(p => (p.section === 'owner' ? [summary('s1'), summary('s2')] : [])),
    'session/subscribe': ({ sessionId }: { sessionId: string }) => snapshot([], { session: { id: sessionId } }),
  };
  async function visit(id: string) {
    fireEvent.click(screen.getByRole('link', { name: new RegExp(id) }));
    await vi.waitFor(() => expect(app?.where()).toBe(`/s/${id}`));
  }

  it.each(['留在会话', '切到别处', '首发'])('%s时发送成功只删去已发的前缀，保留在途期间追加的文字', async where => {
    const first = where === '首发';
    app = await renderApp(first ? '/' : '/s/s1', { ...existing, 'session/create': () => ({ session: summary('s3') }) });
    type('第一句');
    enter();
    await act(async () => {});
    expect(requests('turn/send')).toMatchObject([{ content: '第一句' }]);
    type(`${input().value}第二句`);
    if (where === '切到别处') await visit('s2');
    await act(async () => server().reply('turn/send', {}));
    if (where === '切到别处') await visit('s1');
    expect(input().value).toBe('第二句');
    if (first) {
      expect(app.where()).toBe('/s/s3');
      const drafts = JSON.parse(localStorage.getItem('aalis.drafts')!);
      expect(drafts['']).toBeUndefined();
      expect(drafts.s3.text).toBe('第二句');
    }
    await vi.waitFor(() =>
      expect(main().getByRole<HTMLButtonElement>('button', { name: '发送' }).disabled).toBe(false),
    );
    enter();
    expect(requests('turn/send').at(-1)).toMatchObject({ content: '第二句' });
    await act(async () => server().reply('turn/send', {}));
  });

  it('回合在跑时双击发送，同一按钮收到第二下不应转而中止回合', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1')], { session: { running: true } }),
      'turn/abort': () => ({}),
    });
    type('补充一句');
    const button = main().getByRole('button', { name: '发送' });
    fireEvent.click(button, { detail: 1 });
    expect(requests('turn/send')).toHaveLength(1);
    await act(async () => server().reply('turn/send', {}));
    const stop = main().getByRole('button', { name: '停止' });
    fireEvent.click(stop, { detail: 2 });
    expect(requests('turn/abort')).toEqual([]);
    fireEvent.click(stop, { detail: 1 });
    expect(requests('turn/abort')).toEqual([{ sessionId: 's1', turnId: 't1' }]);
  });

  it('发送在途切走又切回，成功后输入框清掉已经发出的消息', async () => {
    app = await renderApp('/s/s1', existing);
    type('仅发一次');
    enter();
    await visit('s2');
    await visit('s1');
    enter();
    expect(requests('turn/send')).toHaveLength(1);
    await act(async () => server().reply('turn/send', {}));
    expect(input().value).toBe('');
  });

  it('新会话首条发送在途时用户已切走，回执不替换新地址', async () => {
    app = await renderApp('/', { ...existing, 'session/create': () => ({ session: summary('s3') }) });
    type('开场');
    enter();
    await act(async () => {});
    await visit('s2');
    await act(async () => server().reply('turn/send', {}));
    expect(app.where()).toBe('/s/s2');
  });
  const mode = (effective?: string) =>
    row('mode', {
      field: {
        type: 'select',
        label: '模式',
        options: [
          { value: '', label: '自动' },
          { value: 'a', label: '模式甲' },
          { value: 'b', label: '模式乙' },
        ],
        session: { unset: '跟随上级' },
      },
      prominence: 'composer',
      effective,
    });

  it.each([
    ['切回前', '原话', '暂时不能发'],
    ['切回后', '第一条', '服务暂不可用'],
  ])('发送期间切走，%s收到失败回执，原会话保留草稿并显示一次原因', async (when, text, error) => {
    app = await renderApp('/s/s1', existing);
    type(text);
    enter();
    await visit('s2');
    if (when === '切回后') await visit('s1');
    await act(async () => server().fail('turn/send', error, 'unsupported'));
    if (when === '切回前') await visit('s1');
    expect(input().value).toBe(text);
    expect(document.querySelector('.composer')?.textContent).toContain(error);
    await visit('s2');
    await visit('s1');
    expect(document.querySelector('.composer')?.textContent).not.toContain(error);
  });

  it('新会话首条发送期间新加的附件在打开建好的会话后仍能发送', async () => {
    app = await renderApp('/', { ...existing, 'session/create': () => ({ session: summary('s3') }) });
    type('开场');
    enter();
    await act(async () => {});
    expect(requests('turn/send')).toEqual([{ sessionId: 's3', content: '开场', attachments: [] }]);
    type('下一条');
    const picker = document.querySelector('.composer input[type=file]') as HTMLInputElement;
    fireEvent.change(picker, { target: { files: [new File(['new'], 'next.txt')] } });
    await screen.findByText('next.txt');
    await vi.waitFor(() => expect(document.querySelector('.composer-files .spin')).toBeNull());
    await act(async () => server().reply('turn/send', {}));
    expect(app.where()).toBe('/s/s3');
    expect(input().value).toBe('下一条');
    expect(document.querySelector('.composer')?.textContent).toContain('next.txt');
    enter();
    expect(requests('turn/send').at(-1)).toMatchObject({
      sessionId: 's3',
      attachments: [{ name: 'next.txt', data: 'data:application/octet-stream;base64,bmV3' }],
    });
    await act(async () => server().reply('turn/send', {}));
  });

  it('首发失败后收到会话删除事件，重发时重新创建会话', async () => {
    let count = 0;
    app = await renderApp('/', { ...existing, 'session/create': () => ({ session: summary(`made${++count}`) }) });
    type('开场');
    enter();
    await act(async () => {});
    const meta = { groups: [], workspaces: [HOME_WORKSPACE] };
    act(() => server().notify('sessions/changed', { ...meta, upserts: [summary('made1')], removes: [] }));
    await act(async () => server().fail('turn/send', '无法发送', 'unsupported'));
    await screen.findByText('无法发送');
    act(() => server().notify('sessions/changed', { ...meta, upserts: [], removes: ['made1'] }));
    enter();
    await act(async () => {});
    expect(requests('turn/send')).toHaveLength(2);
    expect(requests('turn/send').at(-1)).toMatchObject({ sessionId: 'made2' });
  });

  it('首发在途时切到同一工作区的新会话页，上一条成功后新消息要另建会话', async () => {
    let count = 0;
    app = await renderApp(['/?workspace=workspace%3Adefault', '/'], {
      ...existing,
      'session/create': () => ({ session: summary(`made${++count}`) }),
    });
    type('上一段对话');
    enter();
    await act(async () => {});
    app.back();
    await vi.waitFor(() => expect(app?.where()).toContain('?workspace='));
    await act(async () => server().reply('turn/send', {}));
    expect(input().value).toBe('');
    type('另外一段对话');
    enter();
    await act(async () => {});
    expect(requests('turn/send').at(-1)).toMatchObject({ sessionId: 'made2', content: '另外一段对话' });
  });

  it.each(['切回前', '切回后'])('回滚对话后切走，%s收到回执都把提问放回原会话草稿', async when => {
    let deleted = false;
    app = await renderApp('/s/s1', {
      ...existing,
      'session/subscribe': ({ sessionId }) =>
        snapshot(
          sessionId === 's1' && !deleted
            ? [
                userMessage('u1', '原提问', { turnId: 't1', entry: 'opened' }),
                turn('t1', { outcome: 'replied' }),
                agentMessage('a1', '答复'),
                rewind([{ turnId: 't1' }]),
              ]
            : [],
          { session: { id: sessionId } },
        ),
      'turn/rewind/preview': () => ({ revision: 'r1', turnIds: ['t1'], fileCount: 0, messageCount: 2, complete: true }),
    });
    type('后续编辑');
    fireEvent.click(await main().findByRole('button', { name: '回到这一轮之前' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '回滚从这里起的对话' }));
    const dialog = within(screen.getByRole('dialog'));
    const confirm = dialog.getByRole<HTMLButtonElement>('button', { name: '回滚' });
    await vi.waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    expect(requests('turn/rewind')).toHaveLength(1);
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    await visit('s2');
    deleted = true;
    if (when === '切回后') await visit('s1');
    await act(async () =>
      server().reply('turn/rewind', {
        ok: true,
        restored: [],
        deleted: [],
        errors: [],
        conflicts: [],
        deletedMessages: 2,
        rangeId: 'r1',
        prompt: '原提问',
      }),
    );
    if (when === '切回前') {
      expect(input().value).toBe('');
      await visit('s1');
    }
    expect(input().value).toBe('原提问\n\n后续编辑');
  });

  it('指令菜单第二次请求先回，第一次请求的结果不能覆盖它', async () => {
    app = await renderApp('/s/s1', existing);
    type('/');
    const old = server().request('commands/list').id;
    type('');
    type('/h');
    expect(requests('commands/list')).toHaveLength(2);
    await act(async () => server().reply('commands/list', listing('help')));
    expect(main().getByRole('option').textContent).toContain('/help');
    await act(async () => server().push({ jsonrpc: '2.0', id: old, result: listing('history') }));
    expect(main().getByRole('option').textContent).toContain('/help');
  });

  it('按住回车补全分组，松开前不替用户再选一个子指令', async () => {
    app = await renderApp('/s/s1', {
      ...existing,
      'commands/list': () => ({
        prefix: '/',
        commands: [
          { name: 'model', summary: '选择模型' },
          { name: 'model show', summary: '查看模型' },
        ],
      }),
    });
    type('/mo');
    await main().findAllByRole('option');
    enter();
    expect(input().value).toBe('/model ');
    enter(true);
    fireEvent.keyUp(input(), { key: 'Enter', code: 'Enter' });
    expect(input().value).toBe('/model ');
  });

  it('快捷切换没有生效值时也能选中合法的空字符串', async () => {
    app = await renderApp('/s/s1', { ...existing, 'session/config/get': () => ({ items: [mode()] }) });
    choose(await main().findByRole('combobox', { name: '模式' }), '自动');
    expect(requests('session/config/update')).toMatchObject([{ key: 'mode', value: '' }]);
  });

  async function openModeSelector() {
    const config = { items: [mode('')] };
    app = await renderApp('/s/s1', { ...existing, 'session/config/get': () => config });
    const selector = await main().findByRole('combobox', { name: '模式' });
    return { config, selector };
  }

  it('连续两次改快捷项，第一份回执不覆盖已重取的最新值', async () => {
    const { config, selector } = await openModeSelector();
    choose(selector, '模式甲');
    const id = server().request('session/config/update').id;
    choose(selector, '模式乙');
    expect(requests('session/config/update')).toMatchObject([{ value: 'a' }, { value: 'b' }]);
    config.items = [mode('b')];
    await act(async () => {
      server().reply('session/config/update', config);
      server().notify('session/config/changed', {});
    });
    expect(selector.textContent).toContain('模式乙');
    await act(async () => server().push({ jsonrpc: '2.0', id, result: { items: [mode('a')] } }));
    expect(selector.textContent).toContain('模式乙');
  });

  it('插件与配置刷新后快捷切换列出新模型，管理连接恢复时只重取一次选项', async () => {
    const providers = [{ contextId: 'zz-provider', provider: '示例', model: 'alpha', capabilities: ['chat'] }];
    const model = row('llm', {
      field: { type: 'llm-ref', label: '模型' },
      prominence: 'composer',
      effective: { provider: 'zz-provider', model: 'alpha' },
    });
    app = await renderApp(
      '/s/s1',
      { ...existing, 'session/config/get': () => ({ items: [model] }) },
      {
        '/api/models/llm': () => ({ providers }),
        // 右栏不挂载同一项，只统计快捷切换的请求。
        '/api/layout': { pinned: [], panelTabs: [] },
      },
    );
    const select = await main().findByRole('combobox', { name: '模型' });
    expect(optionsOf(select)).toContain('alpha');
    providers.push({ contextId: 'zz-provider-b', provider: '示例乙', model: 'beta', capabilities: ['chat'] });
    await act(async () => {
      FakeWebSocket.at('/admin').push({ type: 'plugins.changed' });
      server().notify('session/config/changed', {});
    });
    expect(requests('session/config/get').length).toBeGreaterThan(1);
    expect(optionsOf(main().getByRole('combobox', { name: '模型' }))).toContain('beta');

    act(() => FakeWebSocket.at('/admin').drop());
    providers.pop();
    const reads = () => restCalls().filter(call => call.path === '/api/models/llm').length;
    const before = reads();
    await reconnectAdmin();
    expect(optionsOf(main().getByRole('combobox', { name: '模型' }))).not.toContain('beta');
    expect(reads() - before).toBe(1);
  });

  it('切换到全局层后，本会话设置的失败只在通知区显示', async () => {
    app = await renderApp('/s/s1/settings', { ...existing, 'session/config/get': () => ({ items: [mode('a')] }) });
    const panel = within(screen.getByRole('complementary'));
    fireEvent.click(await panel.findByText('模式甲'));
    choose(panel.getByRole('combobox', { name: '模式' }), '模式乙');
    expect(requests('session/config/update')).toHaveLength(1);
    choose(panel.getByRole('combobox', { name: '改到' }), '全局（插件配置）');
    await act(async () => server().fail('session/config/update', '本会话已失效', 'not-found'));
    expect(panel.queryByText('本会话已失效')).toBeNull();
    expect(panel.queryByRole('alert')).toBeNull();
    const toast = screen.getByRole('region', { name: '通知' });
    expect(toast.textContent).toMatch(/模式.*只这个会话.*本会话已失效/);
  });

  it.each(['成功', '失败'])('配置重取后，第一次读取迟到的%s回执不影响当前面板', async outcome => {
    app = await renderApp('/s/s1/settings', existing);
    const id = server().request('session/config/get').id;
    await act(async () => server().notify('session/config/changed', {}));
    expect(requests('session/config/get')).toHaveLength(2);
    await act(async () => server().reply('session/config/get', { items: [mode('b')] }));
    const panel = within(screen.getByRole('complementary'));
    await panel.findByText('模式乙');
    const reply =
      outcome === '成功' ? { result: { items: [mode('a')] } } : { error: { code: -32000, message: '首次取数失败' } };
    await act(async () => server().push({ jsonrpc: '2.0', id, ...reply }));
    expect(panel.queryByText('模式乙')).not.toBeNull();
    expect(panel.queryByText(/首次取数失败/)).toBeNull();
  });

  it('配置刷新时断线，面板保留已取到的行，重连后采用新数据', async () => {
    app = await renderApp('/s/s1/settings', existing);
    await act(async () => server().reply('session/config/get', { items: [mode('a')] }));
    const panel = within(screen.getByRole('complementary'));
    await panel.findByText('模式甲');
    await act(async () => server().notify('session/config/changed', {}));
    await act(async () => server().drop());
    expect(panel.queryByText('模式甲')).not.toBeNull();
    act(() => app?.session.reconnect());
    await app.reconnect();
    await act(async () => server().reply('session/config/get', { items: [mode('b')] }));
    expect(panel.getByText('模式乙')).toBeTruthy();
  });

  it('快捷设置写入期间断线，重连后只按连接事件取一次当前值', async () => {
    const { selector } = await openModeSelector();
    choose(selector, '模式甲');
    await act(async () => server().drop());
    act(() => app?.session.reconnect());
    await app?.reconnect();
    expect(requests('session/config/get')).toHaveLength(1);
  });

  it.each(['成功', '失败'])('快捷写入之后重取的配置优先于在途写入的%s回执', async outcome => {
    const { config, selector } = await openModeSelector();
    choose(selector, '模式甲');
    config.items = [mode('b')];
    await act(async () => server().notify('session/config/changed', {}));
    expect(selector.textContent).toContain('模式乙');
    await act(async () => {
      if (outcome === '成功') server().reply('session/config/update', { items: [mode('a')] });
      else server().fail('session/config/update', '设置写入失败');
    });
    expect(selector.textContent).toContain('模式乙');
    expect(requests('session/config/get')).toHaveLength(2);
  });

  it('首发成功前会话已删除，回执不打开已删除的会话', async () => {
    app = await renderApp('/', { ...existing, 'session/create': () => ({ session: summary('made') }) });
    type('开场');
    enter();
    await act(async () => {});
    act(() =>
      server().notify('sessions/changed', { groups: [], workspaces: [HOME_WORKSPACE], upserts: [], removes: ['made'] }),
    );
    await act(async () => server().reply('turn/send', {}));
    expect(app.where()).toBe('/');
  });

  it('首发失败后断线期间会话被删除，重试得到不存在后下一次应重建', async () => {
    let made = 0;
    app = await renderApp('/', {
      ...existing,
      'session/create': () => ({ session: summary(`made${++made}`) }),
    });
    type('开场');
    enter();
    await act(async () => {});
    await act(async () => server().fail('turn/send', '稍后再试', 'unsupported'));
    act(() => app?.session.reconnect());
    await app.reconnect();
    type('开场');
    enter();
    await act(async () => {});
    expect(requests('turn/send')).toMatchObject([{ sessionId: 'made1' }]);
    await act(async () => server().fail('turn/send', '会话已删除', 'not-found'));
    enter();
    await act(async () => {});
    expect(requests('turn/send').at(-1)).toMatchObject({ sessionId: 'made2' });
    await act(async () => server().reply('turn/send', {}));
  });

  it('再次打开指令菜单，当前列表没回来前不能用已下线的旧指令拦截回车', async () => {
    app = await renderApp('/s/s1', chat);
    type('/h');
    await act(async () =>
      server().reply('commands/list', { prefix: '/', commands: [{ name: 'history', summary: '历史' }] }),
    );
    expect(main().getByRole('option').textContent).toContain('/history');
    type('');
    type('/h');
    expect(requests('commands/list')).toHaveLength(2);
    expect(main().queryByRole('option')).toBeNull();
    expect(fireEvent.keyDown(input(), { key: 'Tab' })).toBe(true);
    type('普通文字');
    type('/h');
    expect(requests('commands/list')).toHaveLength(3);
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(requests('turn/send')).toMatchObject([{ content: '/h' }]);
    await act(async () => server().reply('commands/list', { prefix: '/', commands: [] }));
    await act(async () => server().reply('turn/send', {}));
  });

  it.each(['', '请'])('发出后把开头换成「%s」再打同样的开头，回执保留新草稿', async prefix => {
    app = await renderApp('/s/s1', chat);
    type('不');
    fireEvent.keyDown(input(), { key: 'Enter' });
    type(prefix);
    type('不要继续');
    await act(async () => server().reply('turn/send', {}));
    expect(input().value).toBe('不要继续');
  });

  it('连点移除附件，不应连带移除下一份附件', async () => {
    app = await renderApp('/s/s1', chat);
    const files = ['a.txt', 'b.txt', 'c.txt'].map(name => new File(['x'], name));
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files } });
    const first = () => main().getAllByRole('button', { name: /^移除 [abc]\.txt/ })[0];
    await vi.waitFor(() =>
      expect(main().getByRole<HTMLButtonElement>('button', { name: '发送' }).disabled).toBe(false),
    );
    fireEvent.click(first(), { detail: 1 });
    fireEvent.click(first(), { detail: 2 });
    fireEvent.click(main().getByRole('button', { name: '发送' }));
    await act(async () => {});
    await act(async () => server().reply('turn/send', {}));
    expect(requests('turn/send')).toMatchObject([{ attachments: [{ name: 'b.txt' }, { name: 'c.txt' }] }]);
  });
});

it('输入框已卸载，回滚的提问并入原会话草稿只需读取一次', () => {
  const key = 'aalis.drafts';
  localStorage.setItem(key, JSON.stringify({ s1: { text: '继续编辑', at: 1 }, s2: { text: '另一个会话', at: 2 } }));
  const read = vi.spyOn(Storage.prototype, 'getItem');
  restoreDraft('s1', '原提问');
  const calls = read.mock.calls.filter(([name]) => name === key);
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
    s1: { text: '原提问\n\n继续编辑' },
    s2: { text: '另一个会话', at: 2 },
  });
  expect(calls).toHaveLength(1);
});

function sendAndLeave(text: string, append?: string) {
  const editor = renderHook(() => useDraft('s1', text));
  const sent = deferred();
  let request!: Promise<void>;
  act(() => {
    request = editor.result.current.sendDraft(() => sent.promise);
    if (append) editor.result.current.setText(text + append);
  });
  editor.unmount();
  return { sent, request };
}

it('发送后切走，收到成功回执只需读一次草稿就能保留新写的部分', async () => {
  const key = 'aalis.drafts';
  const { sent, request } = sendAndLeave('已发送', '新输入');
  const read = vi.spyOn(Storage.prototype, 'getItem');
  sent.resolve();
  await request;
  const calls = read.mock.calls.filter(([name]) => name === key);
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ s1: { text: '新输入' } });
  expect(calls).toHaveLength(1);
});

it('发送期间切走，回滚补回的提问与发出内容相同也完整保留', async () => {
  const { sent, request } = sendAndLeave('提问');
  restoreDraft('s1', '提问');
  sent.resolve();
  await request;
  expect(JSON.parse(localStorage.getItem('aalis.drafts')!).s1.text).toBe('提问\n\n提问');
});

it('切回会话时回滚补回的提问恰好与发出内容相同，成功回执也保留输入框里的提问', async () => {
  const { sent, request } = sendAndLeave('提问');
  localStorage.removeItem('aalis.drafts');
  restoreDraft('s1', '提问');
  const editor = renderHook(() => useDraft('s1'));
  await act(async () => {
    sent.resolve();
    await request;
  });
  expect(editor.result.current.text).toBe('提问');
});

it('直达房间时，显示发言身份和房间名之前不能发出消息', async () => {
  const target = room('s1', 'im-a', { title: '读书会' });
  stubViewport(1440);
  app = await renderApp('/s/s1', { 'sessions/list': lists(() => []) });
  type('这是一段笔记');
  const warning = '你正在以 owner 身份在「读书会」发言';
  const send = () => main().getByRole<HTMLButtonElement>('button', { name: '发送' });
  expect(send().disabled).toBe(true);
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(input().value).toBe('这是一段笔记');
  expect(requests('turn/send')).toHaveLength(0);
  await act(async () => server().reply('session/subscribe', snapshot([], { session: target })));
  expect(document.body.textContent).toContain(warning);
  expect(send().disabled).toBe(false);
  fireEvent.click(send());
  expect(requests('turn/send')).toMatchObject([{ content: '这是一段笔记' }]);
});

it.each(['', 's1'])('发送成功保留其他标签页另写的同前缀草稿，会话为「%s」', async id => {
  stubViewport(1440);
  app = await renderApp(id ? '/s/s1' : '/', {
    'sessions/list': lists(() => []),
    'session/create': () => ({ session: summary('new') }),
    'session/subscribe': () => snapshot([], { session: summary('new') }),
  });
  type('第一条');
  fireEvent.keyDown(input(), { key: 'Enter' });
  await act(async () => {});
  expect(requests('turn/send')).toHaveLength(1);
  const key = 'aalis.drafts';
  const drafts = () => JSON.parse(localStorage.getItem(key) ?? '{}');
  expect(drafts()[id].text).toBe('第一条');
  localStorage.setItem(key, JSON.stringify({ ...drafts(), [id]: { text: '第一条独立笔记', at: drafts()[id].at } }));
  await act(async () => server().reply('turn/send', {}));
  expect(app.where()).toBe(id ? '/s/s1' : '/s/new');
  expect(drafts()[id]?.text).toBe('第一条独立笔记');
});

it('发送回执保留另一标签页重新保存的同文草稿', async () => {
  const { sent, request } = sendAndLeave('开场');
  const key = 'aalis.drafts';
  const draft = { text: '开场', at: Date.now() + 1 };
  localStorage.setItem(key, JSON.stringify({ s1: draft }));
  sent.resolve();
  await request;
  expect(JSON.parse(localStorage.getItem(key)!).s1).toEqual(draft);
});

it('重新进入会话后接着编辑另一个标签页的草稿，同样的开头也保留', async () => {
  const { sent, request } = sendAndLeave('说明');
  const key = 'aalis.drafts';
  localStorage.setItem(key, JSON.stringify({ s1: { text: '说明书', at: 1 } }));
  const editor = renderHook(() => useDraft('s1'));
  act(() => editor.result.current.setText('说明书草稿'));
  await act(async () => {
    sent.resolve();
    await request;
  });
  expect(editor.result.current.text).toBe('说明书草稿');
  expect(JSON.parse(localStorage.getItem(key)!).s1.text).toBe('说明书草稿');
});

it('取得过快照的会话重连时无需等待下一份快照即可发送', async () => {
  stubViewport(1440);
  app = await renderApp('/s/s1', {});
  await act(async () => server().reply('session/subscribe', snapshot([])));
  await act(async () => server().drop());
  act(() => app?.session.reconnect());
  await app.reconnect();
  expect(requests('session/subscribe')).toHaveLength(1);
  type('接着聊');
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(requests('turn/send')).toMatchObject([{ content: '接着聊' }]);
});

it('首发成功自动进入新会话，不应清掉另一标签页已在新会话写下的草稿', async () => {
  stubViewport(1440);
  const created = summary('new');
  app = await renderApp('/', {
    'sessions/list': lists(() => []),
    'session/create': () => ({ session: created }),
    'session/subscribe': () => snapshot([], { session: created }),
  });
  type('开场');
  fireEvent.keyDown(input(), { key: 'Enter' });
  await act(async () => {});
  expect(requests('turn/send')).toMatchObject([{ sessionId: 'new', content: '开场' }]);
  const saved = () => JSON.parse(localStorage.getItem('aalis.drafts') ?? '{}');
  const note = '另一页写的下一条消息';
  localStorage.setItem('aalis.drafts', JSON.stringify({ ...saved(), new: { text: note, at: Date.now() } }));
  await act(async () => server().reply('turn/send', {}));
  expect(app.where()).toBe('/s/new');
  expect(input().value).toBe(note);
  expect(saved().new?.text).toBe(note);
});

it('模型名和提供者显示名都相同的两个实例，快捷选择器仍能区分', async () => {
  stubViewport(1440);
  const providers = ['zz-demo', 'zz-demo:two'].map(contextId => ({
    contextId,
    model: 'alpha',
    provider: '同一服务 / alpha',
    capabilities: ['chat'],
  }));
  const model = row('llm', {
    field: { type: 'llm-ref', label: '模型' },
    prominence: 'composer',
    effective: { provider: 'zz-demo', model: 'alpha' },
    source: 'session',
  });
  app = await renderApp(
    '/s/s1',
    {
      'session/subscribe': () => snapshot([]),
      'session/config/get': () => ({ items: [model] }),
    },
    { '/api/models/llm': { providers } },
  );
  const choices = optionsOf(main().getByRole('combobox', { name: '模型' }));
  expect(choices).toEqual(providers.map(({ contextId }) => `alpha（同一服务 / alpha）（${contextId}）`));
});

it('连点快捷设置弹层中的开关，在途期间不应提交两次相同的开关值', async () => {
  stubViewport(1440);
  const mode = row('mode', {
    field: { type: 'select', label: '模式', options: [{ label: '普通', value: 'normal' }] },
    prominence: 'composer',
    effective: 'normal',
    source: 'global',
  });
  const detail = row('detail', {
    field: { type: 'boolean', label: '显示详情', default: false, session: { popoverOf: 'mode' } },
    effective: false,
    source: 'default',
  });
  app = await renderApp('/s/s1', {
    'session/subscribe': () => snapshot([]),
    'session/config/get': () => ({ items: [mode, detail] }),
  });
  fireEvent.click(main().getByRole('combobox', { name: '模式' }));
  const toggle = screen.getByRole('checkbox', { name: '显示详情' });
  fireEvent.click(toggle, { detail: 1 });
  fireEvent.click(toggle, { detail: 2 });
  fireEvent.keyDown(toggle, { key: 'Escape' });
  fireEvent.click(main().getByRole('combobox', { name: '模式' }));
  const reopened = () => screen.getByRole<HTMLInputElement>('checkbox', { name: '显示详情' });
  expect(reopened().disabled).toBe(true);
  await act(async () => server().reply('session/config/update', { items: [mode, { ...detail, effective: true }] }));
  expect(reopened().disabled).toBe(false);
  expect(reopened().checked).toBe(true);
  expect(requests('session/config/update')).toEqual([
    { sessionId: 's1', plugin: detail.plugin, key: detail.key, value: true },
  ]);
});

it('首发途中接着打的字带进新会话时，另一标签页已在那里存下的草稿接在后面', async () => {
  stubViewport(1440);
  const created = summary('new');
  app = await renderApp('/', {
    'sessions/list': lists(() => []),
    'session/create': () => ({ session: created }),
    'session/subscribe': () => snapshot([], { session: created }),
  });
  type('开场');
  fireEvent.keyDown(input(), { key: 'Enter' });
  await act(async () => {});
  type('开场，还有一句');
  const saved = () => JSON.parse(localStorage.getItem('aalis.drafts') ?? '{}');
  localStorage.setItem('aalis.drafts', JSON.stringify({ ...saved(), new: { text: '另一页写的', at: Date.now() } }));
  await act(async () => server().reply('turn/send', {}));
  expect(app.where()).toBe('/s/new');
  expect(input().value).toBe('，还有一句\n\n另一页写的');
  expect(saved().new.text).toBe(input().value);
});

it('首发没发出去时切到别的工作区新建，后退回来重发仍用已经建好的会话', async () => {
  stubViewport(1440);
  let count = 0;
  app = await renderApp('/', {
    'sessions/list': lists(() => [], [], [HOME_WORKSPACE, workspace('proj')]),
    'session/create': () => ({ session: summary(`new${++count}`) }),
  });
  type('开场');
  fireEvent.keyDown(input(), { key: 'Enter' });
  await act(async () => {});
  await act(async () => server().fail('turn/send', '暂时无法发送', 'unsupported'));
  fireEvent.click(screen.getByRole('button', { name: '在「proj」里新建会话' }));
  await act(async () => {});
  expect(app.where()).toBe('/?workspace=workspace%3Aproj');
  app.back();
  await act(async () => {});
  expect(input().value).toBe('开场');
  fireEvent.keyDown(input(), { key: 'Enter' });
  await act(async () => {});
  expect(requests('turn/send')).toMatchObject([{ sessionId: 'new1' }, { sessionId: 'new1' }]);
  expect(count).toBe(1);
});
