// @vitest-environment jsdom
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMethodResult } from '../../packages/api-session-protocol/src/index.js';
import { stubPlatform, stubViewport } from '../helpers/browser.js';
import { FakeWebSocket } from '../helpers/fake-websocket.js';
import {
  type Harness,
  HOME_WORKSPACE,
  INIT,
  installDialog,
  lists,
  renderApp,
  requests,
  server,
  summary,
} from './harness.js';
import { agentMessage, push, rewind, snapshot, turn, userMessage } from './items.js';

// ════════════════════════════════════════════════════════════
// 会话面板的「改动」标签：功能位 changes 在时才有。上方一行说明，下面是这个会话经文件工具改过的文件（状态与路径，改名的写原
// 路径），点开一个显示它的差异（文本差异、与改动前相同、二进制、看不了的原因）。打开标签时取，一轮结束或回滚检查点变化时重取列表与打开着的文件
// ════════════════════════════════════════════════════════════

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

const panel = () => within(screen.getByRole('complementary', { name: '会话面板' }));
const tabs = () =>
  panel()
    .queryAllByRole('tab')
    .map(tab => tab.textContent);

type FileResult = SessionMethodResult<'changes/file'>;

const FILES: SessionMethodResult<'changes/list'>['files'] = [
  { path: '/w/a.txt', status: 'modified' },
  { path: '/w/new.txt', status: 'added' },
  { path: '/w/gone.txt', status: 'deleted' },
  { path: '/w/moved.txt', status: 'renamed', from: '/w/old.txt' },
];

const RESULTS: Record<string, FileResult> = {
  '/w/a.txt': {
    kind: 'text',
    hunks: [
      {
        oldStart: 1,
        newStart: 1,
        lines: [
          { op: 'removed', text: 'old one' },
          { op: 'added', text: 'new one' },
        ],
      },
      {
        oldStart: 20,
        newStart: 20,
        lines: [
          { op: 'context', text: 'far away' },
          { op: 'added', text: 'tail' },
        ],
      },
    ],
  },
  '/w/new.txt': { kind: 'binary' },
  '/w/gone.txt': { kind: 'unavailable', reason: '没留改动前的备份（超过大小上限、读不出或是目录），看不了差异' },
  '/w/moved.txt': { kind: 'text', hunks: [] },
};

/** 会话 s1 与 s2 的处理函数：功能位 changes 按 changes 给，s1 的改动列表是 files */
function handlers({ changes = true, files = FILES } = {}) {
  return {
    initialize: () => ({ ...INIT, features: { ...INIT.features, changes } }),
    'sessions/list': lists(p => (p.parentId ? [] : [summary('s1'), summary('s2')])),
    'session/subscribe': () => snapshot([userMessage('u1', '改一下'), turn('t1', { outcome: 'replied' })]),
    'changes/list': () => ({ files }),
    'changes/file': ({ path }: { path: string }) => RESULTS[path],
  };
}

describe('「改动」标签', () => {
  it('功能位 changes 不在时没有这个标签，在时有', async () => {
    app = await renderApp('/s/s1', handlers({ changes: false }));
    await panel().findByRole('tab', { name: '设置' });
    expect(tabs()).not.toContain('改动');
    app.close();
    app = await renderApp('/s/s1', handlers());
    expect(await panel().findByRole('tab', { name: '改动' })).toBeTruthy();
  });

  it('上方一行说明，下面是改过的文件：状态与路径，改名的写原路径；没有改动时写明', async () => {
    app = await renderApp('/s/s1/changes', handlers());
    expect(
      await panel().findByText(
        '这里只列经文件工具做的改动；命令（如 exec）的改动不在这里，也不能回滚。这个会话不记检查点时为空。',
      ),
    ).toBeTruthy();
    const rows = (await panel().findAllByRole('button', { name: /\/w\// })).map(row => row.textContent);
    expect(rows).toEqual(['修改/w/a.txt', '新建/w/new.txt', '删除/w/gone.txt', '改名/w/moved.txt（原为 /w/old.txt）']);
    app.close();
    app = await renderApp('/s/s1/changes', handlers({ files: [] }));
    expect(await panel().findByText('还没有改动')).toBeTruthy();
  });

  it('点开一个文件显示它的差异，再点一次收起：文本差异的各块之间有分隔；与改动前相同、二进制、看不了的写明', async () => {
    app = await renderApp('/s/s1/changes', handlers());
    const open = async (path: string) =>
      fireEvent.click(await panel().findByRole('button', { name: new RegExp(path) }));
    await open('/w/a.txt');
    const diff = (await panel().findByText('old one')).closest('pre') as HTMLElement;
    expect(diff.querySelectorAll('.diff-gap')).toHaveLength(1);
    expect(within(diff).getByText('tail')).toBeTruthy();
    await open('/w/a.txt');
    expect(panel().queryByText('old one'), '再点一次收起').toBeNull();
    await open('/w/new.txt');
    expect(await panel().findByText('二进制文件，不显示差异')).toBeTruthy();
    await open('/w/gone.txt');
    expect(await panel().findByText('没留改动前的备份（超过大小上限、读不出或是目录），看不了差异')).toBeTruthy();
    await open('/w/moved.txt');
    expect(await panel().findByText('与改动前相同')).toBeTruthy();
  });

  it('一轮结束时（会话摘要里最近一轮的结束时刻变了）重取列表与打开着的文件；别的会话的不算', async () => {
    app = await renderApp('/s/s1/changes', handlers());
    fireEvent.click(await panel().findByRole('button', { name: /\/w\/a\.txt/ }));
    await panel().findByText('old one');
    expect(requests('changes/list')).toHaveLength(1);
    expect(requests('changes/file')).toEqual([{ sessionId: 's1', path: '/w/a.txt' }]);
    const ended = (id: string, endedAt: number) =>
      act(() =>
        server().notify('sessions/changed', {
          upserts: [summary(id, { lastTurn: { outcome: 'replied', endedAt } })],
          removes: [],
          groups: [],
          workspaces: [HOME_WORKSPACE],
        }),
      );
    ended('s2', 2);
    await act(async () => {});
    expect(requests('changes/list'), '别的会话的回合不算').toHaveLength(1);
    ended('s1', 2);
    await vi.waitFor(() => expect(requests('changes/list')).toHaveLength(2));
    await vi.waitFor(() => expect(requests('changes/file')).toHaveLength(2));
  });
});

it('仅回滚文件后，开着的改动页不再显示已经撤销的差异', async () => {
  let undone = false;
  app = await renderApp('/s/s1/changes', {
    initialize: () => ({ ...INIT, features: { ...INIT.features, changes: true } }),
    'session/subscribe': () =>
      snapshot([turn('t1', { outcome: 'replied' }), agentMessage('a1', '已改'), rewind([{ turnId: 't1' }])], {
        session: { kind: 'task', lastTurn: { outcome: 'replied', endedAt: 10 } },
      }),
    'changes/list': () => ({ files: [{ path: '/w/a.txt', status: 'modified' }] }),
    'changes/file': () => ({
      kind: 'text',
      hunks: undone ? [] : [{ oldStart: 1, newStart: 1, lines: [{ op: 'added', text: '回滚将撤销此行' }] }],
    }),
    'turn/rewind': () => {
      undone = true;
      push('completed', rewind([{ turnId: 't1', undo: true }]));
      return { ok: true, restored: ['/w/a.txt'], deleted: [], errors: [], conflicts: [], deletedMessages: 0 };
    },
  });
  fireEvent.click(await screen.findByRole('button', { name: /a\.txt/ }));
  await screen.findByText('回滚将撤销此行');
  const before = requests('changes/list').length;
  fireEvent.click(screen.getByRole('button', { name: '回滚这一轮' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '回滚文件改动' }));
  fireEvent.click(screen.getByRole('button', { name: '回滚' }));
  await screen.findByText('已回滚：恢复 1 个文件');
  await screen.findByText('与改动前相同');
  expect(screen.queryByText('回滚将撤销此行')).toBeNull();
  expect(requests('changes/list')).toHaveLength(before + 1);
  expect(requests('changes/file')).toHaveLength(2);
});
