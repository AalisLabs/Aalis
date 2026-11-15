// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  type Harness,
  HOME_WORKSPACE,
  installDialog,
  lists,
  renderApp,
  room,
  server,
  summary,
  workspace,
} from './harness.js';
import { snapshot, userMessage } from './items.js';

// ════════════════════════════════════════════════════════════
// 开着的会话页与新会话页不随别的会话的列表推送重渲染：会话列表每来一条 sessions/changed（别处的回合进出、token 记账、
// 标题更新）就换一份新的值，订阅它的组件跟着重渲染。会话页自己不订阅，只有头部写场所的那一小块订阅；新会话页订阅的那一层
// 只算出几个字符串交给下面，字符串没变下面就不重渲染。挂在页面级的新建工作区对话框同样：订阅列表的只有取消登记的确认那
// 一块。时间线、输入框与新建工作区对话框的渲染次数由包着它们的计数替身数（对话框按标题认）。
// ════════════════════════════════════════════════════════════

const counter = vi.hoisted(() => ({ timeline: 0, composer: 0, addWorkspace: 0 }));

vi.mock('../../packages/plugin-webui-client/src/components/Dialog.tsx', async importOriginal => {
  const mod = await importOriginal<typeof import('../../packages/plugin-webui-client/src/components/Dialog.js')>();
  return {
    ...mod,
    Dialog(props: Parameters<typeof mod.Dialog>[0]) {
      if (props.title === '新建工作区') counter.addWorkspace++;
      return mod.Dialog(props);
    },
  };
});

vi.mock('../../packages/plugin-webui-client/src/workbench/Timeline.tsx', async importOriginal => {
  const mod = await importOriginal<typeof import('../../packages/plugin-webui-client/src/workbench/Timeline.js')>();
  return {
    ...mod,
    Timeline(props: Parameters<typeof mod.Timeline>[0]) {
      counter.timeline++;
      return mod.Timeline(props);
    },
  };
});

vi.mock('../../packages/plugin-webui-client/src/workbench/Composer.tsx', async importOriginal => {
  const mod = await importOriginal<typeof import('../../packages/plugin-webui-client/src/workbench/Composer.js')>();
  return {
    ...mod,
    Composer(props: Parameters<typeof mod.Composer>[0]) {
      counter.composer++;
      return mod.Composer(props);
    },
  };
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const mine = lists(p => (p.section === 'owner' ? [summary('s1', { title: '整理周报' })] : []));

/** 别处一个房间的几条推送，各带着此刻的各个工作区 */
function pushRooms(workspaces: (index: number) => (typeof HOME_WORKSPACE)[]) {
  for (let i = 0; i < 5; i++) {
    act(() =>
      server().notify('sessions/changed', {
        upserts: [room(`r${i}`, 'im-a', { updatedAt: 1_000 + i })],
        removes: [],
        groups: [],
        workspaces: workspaces(i),
      }),
    );
  }
}

describe('别的会话的列表推送', () => {
  it('不让开着的会话的时间线重渲染；头部的场所照样跟着列表变', async () => {
    app = await renderApp('/s/s1', {
      'sessions/list': mine,
      'session/subscribe': () => snapshot([userMessage('u1', '在吗')]),
    });
    await screen.findByRole('region', { name: '对话' });
    await act(async () => {});
    const before = counter.timeline;
    pushRooms(i => [{ ...HOME_WORKSPACE, name: `工作区${i}` }]);
    await act(async () => {});
    expect(counter.timeline - before).toBe(0);
    expect(document.querySelector('.panel-meta')?.textContent).toContain('工作区4');
  });

  it('不让新会话页的输入框重渲染；标题里工作区的名字照样跟着列表变', async () => {
    const proj = workspace('p1', { name: '项目甲', root: '/zz/code/proj' });
    app = await renderApp(`/new?workspace=${encodeURIComponent(proj.key)}`, {
      'sessions/list': lists(
        p => (p.section === 'owner' ? [summary('s1', { title: '整理周报' })] : []),
        [],
        [HOME_WORKSPACE, proj],
      ),
    });
    await screen.findByRole('heading', { name: '新会话 · 项目甲' });
    await act(async () => {});
    const before = counter.composer;
    pushRooms(() => [HOME_WORKSPACE, proj]);
    await act(async () => {});
    expect(counter.composer - before).toBe(0);

    pushRooms(() => [HOME_WORKSPACE, { ...proj, name: '项目乙' }]);
    await screen.findByRole('heading', { name: '新会话 · 项目乙' });
  });

  it('不让新建工作区的对话框重渲染：列着文件夹开着时不，关上之后也不', async () => {
    app = await renderApp('/', {
      'sessions/list': mine,
      'dirs/list': () => ({ path: '/zz/code', parent: '/zz', dirs: ['proj-a', 'proj-b'] }),
    });
    fireEvent.click(await screen.findByRole('button', { name: '新建工作区' }));
    const dialog = screen.getByRole('dialog', { name: '新建工作区' });
    await within(dialog).findByRole('button', { name: 'proj-a' });
    await act(async () => {});
    const opened = counter.addWorkspace;
    pushRooms(() => [HOME_WORKSPACE]);
    await act(async () => {});
    expect(counter.addWorkspace - opened).toBe(0);

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await act(async () => {});
    const closed = counter.addWorkspace;
    pushRooms(() => [HOME_WORKSPACE]);
    await act(async () => {});
    expect(counter.addWorkspace - closed).toBe(0);
  });
});
