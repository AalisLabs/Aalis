// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as sessions from '../../packages/plugin-webui-client/src/protocol/session-client.js';
import { type Harness, language, main, renderApp, requests, server, setupDesktop, setupDialogs } from './harness.js';
import { agentMessage, approval, push, queue, snapshot, toolCall, turn, userMessage } from './items.js';

// ════════════════════════════════════════════════════════════
// 审批卡：在排队消息和输入框上面，事实取会话服务按展示种类给出的命令、目录与 diff，没声明的逐字列出全部参数，显示前一律清洗、
// 完整列出，原因、申请项与事实一同滚动；批准、这一轮都批（卡上有这一项时）与拒绝（拒绝可附理由），不显示倒计时，出现时不抢输入框的焦点；结算后收成工具行上的一句
// （结果、原因与时间），刷新后从条目恢复
// ════════════════════════════════════════════════════════════

const CLIENT_SRC = join(import.meta.dirname, '../../packages/plugin-webui-client/src');

let app: Harness | undefined;

setupDialogs();

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date(2026, 9, 3, 15, 0));
  setupDesktop();
  document.title = 'Aalis';
});

afterEach(() => {
  app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const timeline = () => main().findByRole('region', { name: '对话' });
const card = () => within(screen.getByRole('region', { name: '审批' }));

const exec = toolCall('c1', 'exec', {
  status: 'running',
  args: { command: 'npm run lint', cwd: '/repo' },
  display: { kind: 'command', command: 'npm run lint', cwd: '/repo' },
  approvalId: 'ap1',
});
const execApproval = approval('ap1', { facts: { command: 'npm run lint', cwd: '/repo', params: {} } });

describe('审批卡', () => {
  it('同一调用的下一张审批仍展示作品网址、文件与批准按钮', async () => {
    const row = toolCall('p1', 'site_publish', {
      status: 'running',
      args: { path: 'demo', name: 'demo' },
      approvalId: 'a1',
    });
    const fields = {
      tool: 'site_publish',
      callId: 'p1',
      asks: ['发到 https://demo.example.test', 'index.html（12 B）', '共 1 个文件，12 B'],
    };
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), row], { approvals: [approval('a1', fields)] }),
    });
    await timeline();
    expect(card().getByText(/demo\.example\.test/).textContent).toContain('index.html');
    expect(card().getByRole('button', { name: '批准' })).toBeTruthy();
    expect(card().getByRole('button', { name: '拒绝' })).toBeTruthy();
    const old = { state: 'approved' as const, source: 'answer' as const, at: Date.now() };
    act(() => server().notify('approval/settled', { approvalId: 'a1', ...old }));
    act(() => push('started', { ...row, settlement: old }));
    expect(screen.queryByRole('region', { name: '审批' })).toBeNull();
    act(() => push('started', { ...row, approvalId: 'a2' }));
    act(() =>
      server().notify('approval/requested', { approval: approval('a2', { ...fields, asks: ['更新作品 demo'] }) }),
    );
    expect(card().getByText(/更新作品 demo/)).toBeTruthy();
    expect(card().getByRole('button', { name: '批准' })).toBeTruthy();
  });

  it('只在排队消息和输入框上方按时间线顺序画本会话收到的审批，优先用推送，撤卡不等工具行更新', async () => {
    const second = toolCall('c2', 'write', { status: 'running', approvalId: 'ap2' });
    const waiting = toolCall('c3', 'read', { status: 'running', approvalId: 'ap3' });
    const queued = queue([
      { speaker: { platform: 'webui', userId: 'console', owner: true }, text: '排着', attachments: 0 },
    ]);
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), exec, second, waiting, agentMessage('m1', '后续内容'), queued], {
          approvals: [approval('ap2', { tool: 'write', callId: 'c2' }), execApproval, approval('other')],
        }),
    });
    const log = within(await timeline());
    expect(log.queryAllByRole('region', { name: '审批' })).toHaveLength(0);
    expect(log.getAllByRole('button', { name: /等你批准/ })).toHaveLength(3);
    const [first, last] = main().getAllByRole('region', { name: '审批' });
    const list = main().getByRole('list', { name: '排着的消息' });
    expect(first.previousElementSibling?.matches('.panel-body[data-anchor="end"]')).toBe(true);
    expect(first.nextElementSibling).toBe(last);
    expect(last.nextElementSibling).toBe(list);
    expect(list.nextElementSibling?.matches('form.composer')).toBe(true);
    expect(first.textContent).toContain('npm run lint');
    expect(last.textContent).toContain('write');
    act(() => server().notify('approval/requested', { approval: { ...execApproval, reason: '新原因' } }));
    expect(first.textContent).toContain('新原因');
    act(() =>
      server().notify('approval/settled', { approvalId: 'ap1', state: 'approved', source: 'answer', at: Date.now() }),
    );
    expect(main().getAllByRole('region', { name: '审批' })).toEqual([last]);
  });

  it('卡片最高半屏，长原因、申请项和事实同区滚动，标题、审批人和应答控件留在外面', async () => {
    const request = approval('ap1', {
      reason: '需要访问项目目录。'.repeat(80),
      asks: ['访问目录'],
      facts: { command: 'make', cwd: '/repo', params: { debug: true } },
    });
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), exec], { approvals: [request] }),
    });
    const node = main().getByRole('region', { name: '审批' });
    const content = card().getByRole('region', { name: '审批内容' });
    expect(content.tabIndex).toBe(0);
    expect(content.textContent).toContain(request.reason);
    expect(content.textContent).toContain('申请的项：访问目录');
    expect(content.textContent).toContain('make');
    expect(content.textContent).toContain('/repo');
    expect(content.textContent).toContain('debug: true');
    expect(within(content).getByText('其他参数')).toBeTruthy();
    expect(content.textContent).not.toMatch(/要执行|owner/);
    expect(within(content).queryByRole('button')).toBeNull();
    fireEvent.click(card().getByRole('button', { name: '拒绝并附理由' }));
    expect(content.contains(card().getByRole('textbox', { name: '拒绝的理由' }))).toBe(false);
    expect(within(content).queryByRole('button')).toBeNull();
    const style = document.createElement('style');
    style.textContent = readFileSync(join(CLIENT_SRC, 'workbench/ApprovalCard.css'), 'utf-8');
    document.head.append(style);
    onTestFinished(() => style.remove());
    expect(getComputedStyle(node).display).toBe('flex');
    expect(getComputedStyle(node).flexDirection).toBe('column');
    expect(getComputedStyle(node).overflowWrap).toBe('anywhere');
    expect(getComputedStyle(node).maxHeight).toBe('50dvh');
    expect(getComputedStyle(content).overflowY).toBe('auto');
  });

  it('只有目录时也能在审批内容区查看，空命令仍按命令展示', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), exec], { approvals: [approval('ap1', { facts: { cwd: '/repo', params: {} } })] }),
    });
    expect(card().getByRole('region', { name: '审批内容' }).textContent).toContain('/repo');
    act(() =>
      server().notify('approval/requested', { approval: approval('ap1', { facts: { command: '', params: {} } }) }),
    );
    expect(card().getByText('要执行一条命令：exec')).toBeTruthy();
    expect(card().getByRole('region', { name: '审批内容' }).querySelector('pre')?.textContent).toBe('');
  });

  it('只在有审批卡时增加会话连接状态监听，撤卡即释放', async () => {
    const session = sessions.createSessionClient();
    vi.spyOn(sessions, 'createSessionClient').mockReturnValue(session);
    const { onState } = session;
    let active = 0;
    vi.spyOn(session, 'onState').mockImplementation(listener => {
      const off = onState(listener);
      active++;
      return () => {
        active--;
        off();
      };
    });
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([turn('t1'), exec]) });
    await timeline();
    const before = active;
    act(() => server().notify('approval/requested', { approval: execApproval }));
    expect(active).toBe(before + 1);
    act(() =>
      server().notify('approval/settled', { approvalId: 'ap1', state: 'approved', source: 'answer', at: Date.now() }),
    );
    expect(active).toBe(before);
  });

  it('会话服务停用时连同时间线收起审批，只显示一次停用原因', async () => {
    app = await renderApp('/s/s1', { 'session/subscribe': () => waiting('a1') });
    expect(card().getByRole('button', { name: '批准' })).toBeTruthy();
    act(() => server().drop(4013, '会话服务不在'));
    expect(main().getByText('会话服务未启用')).toBeTruthy();
    expect(main().queryByRole('region', { name: '审批' })).toBeNull();
  });

  it('重连后订阅失败时不显示快照里的审批', async () => {
    let fail = false;
    app = await renderApp('/s/s1', {
      'session/subscribe': () => {
        if (fail) throw new Error('会话读不了');
        return waiting('a1');
      },
    });
    expect(card().getByRole('button', { name: '批准' })).toBeTruthy();
    fail = true;
    act(() => app?.session.reconnect());
    await app.reconnect();
    await main().findByText(/会话读不了/);
    expect(main().queryByRole('region', { name: '审批' })).toBeNull();
  });

  it('没有事实时审批内容仍可聚焦并显示原因，提交期间所有应答按钮禁用', async () => {
    app = await renderApp('/s/s1', { 'session/subscribe': () => waiting('a1') });
    const content = card().getByRole('region', { name: '审批内容' });
    expect(content.tabIndex).toBe(0);
    expect(content.textContent).toBe('原因：申请a1');
    fireEvent.click(card().getByRole('button', { name: '批准' }));
    for (const button of card().getAllByRole('button')) expect(button.hasAttribute('disabled')).toBe(true);
    await act(async () => server().reply('approval/respond', {}));
    expect(card().getByRole('button', { name: '批准' }).hasAttribute('disabled')).toBe(false);
  });

  it('标题带工具名，命令与目录，只有批准与拒绝两种决定（拒绝可附理由），没有倒计时；工具行写「等你批准」', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), exec], { approvals: [execApproval] }),
    });
    const log = within(await timeline());
    expect(log.getByRole('button', { name: /执行 npm run lint/ }).textContent).toContain('等你批准');
    expect(card().getByText('要执行一条命令：exec')).toBeTruthy();
    expect(card().getByText('npm run lint')).toBeTruthy();
    expect(card().queryByText(/超出的部分在框内滚动/)).toBeNull();
    expect(card().getByText('/repo')).toBeTruthy();
    expect(
      card()
        .getAllByRole('button')
        .map(button => button.textContent),
    ).toEqual(['批准', '拒绝', '拒绝并附理由']);
    expect(card().queryByText(/秒后/)).toBeNull();
  });

  it('卡上写要什么人批与原因，不写谁要的：几级以上能批或只有 owner 能批；原因显示前经过清洗', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), exec, toolCall('c3', 'web_fetch', { status: 'running', approvalId: 'ap3' })], {
          approvals: [
            approval('ap1', {
              origin: { actor: { platform: 'onebot', userId: '30001' } },
              approver: 1,
              reason: '清掉‮构建缓存',
            }),
            approval('ap3', { tool: 'web_fetch', callId: 'c3', origin: { actor: { platform: 'onebot', userId: '' } } }),
          ],
        }),
    });
    await timeline();
    const [member, several] = screen.getAllByRole('region', { name: '审批' }).map(node => within(node));
    expect(member.queryByText(/谁要的|onebot:30001/)).toBeNull();
    expect(member.getByText(/1 级以上能批/)).toBeTruthy();
    const reason = member.getByText(/^原因：/).textContent ?? '';
    expect(reason).toContain('⟨U+202E⟩');
    expect(reason).not.toContain('‮');
    expect(several.queryByText(/谁要的|这一轮有几个人说话/)).toBeNull();
    expect(several.getByText(/只有 owner 能批/)).toBeTruthy();
    expect(several.getByText('原因：<原因>')).toBeTruthy();
  });

  it('判定里有要问的：卡上写申请的项；没有的不写这一行', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), exec, toolCall('c3', 'web_fetch', { status: 'running', approvalId: 'ap3' })], {
          approvals: [
            approval('ap1', { asks: ['读 /u/x：不在这个会话可读的范围里', '写 /u/y：超出了可写范围'] }),
            approval('ap3', { tool: 'web_fetch', callId: 'c3' }),
          ],
        }),
    });
    await timeline();
    const [asked, plain] = screen.getAllByRole('region', { name: '审批' }).map(node => within(node));
    expect(asked.getByText('申请的项：读 /u/x：不在这个会话可读的范围里；写 /u/y：超出了可写范围')).toBeTruthy();
    expect(plain.queryByText(/申请的项/)).toBeNull();
  });

  it('英文界面：申请的项以英文的分隔相接', async () => {
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([turn('t1'), exec], {
            approvals: [
              approval('ap1', { asks: ['Read /u/x: outside readable scope', 'Write /u/y: outside writable scope'] }),
            ],
          }),
      },
      language(['en']),
    );
    await main().findByRole('region', { name: 'Conversation' });
    expect(
      within(screen.getByRole('region', { name: 'Approval' })).getByText(
        'Requested access: Read /u/x: outside readable scope; Write /u/y: outside writable scope',
      ),
    ).toBeTruthy();
  });

  it('改文件的审批给出路径与差异（行首的空格、-、+ 是上下文、删、加，画成增删标记）；没声明展示的逐字列出全部参数（一项一行，字符串按原文换行），显示前经过清洗', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            turn('t1'),
            toolCall('c1', 'file_write', { status: 'running', approvalId: 'ap1' }),
            toolCall('c3', 'web_fetch', { status: 'running', approvalId: 'ap3' }),
          ],
          {
            approvals: [
              approval('ap1', {
                tool: 'file_write',
                facts: { diff: { path: 'src/a.ts', patch: ' keep\n-old\n+new\u202E' }, params: { encoding: 'utf8' } },
              }),
              approval('ap3', {
                tool: 'web_fetch',
                callId: 'c3',
                facts: { params: { url: 'https://a.example/‮gnp.exe', depth: 2, body: '第一行\n第二行' } },
              }),
            ],
          },
        ),
    });
    await timeline();
    const [diff, generic] = screen.getAllByRole('region', { name: '审批' }).map(node => within(node));
    expect(diff.getByText('要改动文件：file_write')).toBeTruthy();
    expect(diff.getByText('src/a.ts')).toBeTruthy();
    expect(diff.getByText('其他参数')).toBeTruthy();
    expect(diff.getByText('encoding: utf8')).toBeTruthy();
    const rows = [...(diff.getByText('keep').closest('pre')?.children ?? [])];
    expect(rows.map(row => [(row as HTMLElement).dataset.op, row.textContent])).toEqual([
      ['context', ' keep'],
      ['removed', '-old'],
      ['added', '+new⟨U+202E⟩'],
    ]);
    expect(generic.getByText('要调用 web_fetch')).toBeTruthy();
    expect(generic.queryByText('其他参数')).toBeNull();
    expect(generic.getByText(/depth: 2/).textContent).toBe(
      'url: https://a.example/⟨U+202E⟩gnp.exe\ndepth: 2\nbody: 第一行\n  第二行',
    );
  });

  it('改文件的审批差异为空（写入空文件）时只有路径，没有差异的行', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), toolCall('c1', 'file_write', { status: 'running', approvalId: 'ap1' })], {
          approvals: [
            approval('ap1', { tool: 'file_write', facts: { diff: { path: 'empty.txt', patch: '' }, params: {} } }),
          ],
        }),
    });
    await timeline();
    const card = screen.getByRole('region', { name: '审批' });
    expect(within(card).getByText('empty.txt')).toBeTruthy();
    expect(card.querySelector('.diff-view')?.children).toHaveLength(0);
  });

  it('卡上的命令、参数与 diff 完整显示，在可聚焦的审批内容区滚动，不截行：长串空白后面的半截照样在卡上', async () => {
    const hidden = `echo ok${' '.repeat(500)}&& rm -rf ~`;
    const script = Array.from({ length: 8 }, (_, i) => `step ${i}`).join('\n');
    const patch = Array.from({ length: 30 }, (_, i) => `+line ${i}`).join('\n');
    const params = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`key${i}`, i]));
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            turn('t1'),
            toolCall('c1', 'exec', { status: 'running', approvalId: 'ap1' }),
            toolCall('c2', 'exec', { status: 'running', approvalId: 'ap2' }),
            toolCall('c3', 'file_write', { status: 'running', approvalId: 'ap3' }),
            toolCall('c4', 'web_fetch', { status: 'running', approvalId: 'ap4' }),
          ],
          {
            approvals: [
              approval('ap1', { facts: { command: hidden, params: {} } }),
              approval('ap2', { callId: 'c2', facts: { command: script, params: {} } }),
              approval('ap3', {
                callId: 'c3',
                tool: 'file_write',
                facts: { diff: { path: 'a.txt', patch }, params: {} },
              }),
              approval('ap4', { callId: 'c4', tool: 'web_fetch', facts: { params } }),
            ],
          },
        ),
    });
    await timeline();
    const cards = screen.getAllByRole('region', { name: '审批' });
    const [long, lines, diff, generic] = cards.map(node =>
      within(within(node).getByRole('region', { name: '审批内容' })),
    );
    expect(long.getByText(hidden, { normalizer: text => text })).toBeTruthy();
    expect(lines.getByText(script, { normalizer: text => text })).toBeTruthy();
    expect(diff.getAllByText(/^line \d+$/)).toHaveLength(30);
    expect(generic.getByText(/key19: 19/)).toBeTruthy();
    for (const card of cards) expect(card.textContent).not.toMatch(/滚动|共 \d+ 行/);
  });

  it('批准与拒绝发 approval/respond，带回内容哈希；拒绝可附理由', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), exec, toolCall('c2', 'exec', { status: 'running', approvalId: 'ap2' })], {
          approvals: [execApproval, approval('ap2', { callId: 'c2' })],
        }),
      'approval/respond': () => ({}),
    });
    await timeline();
    const [first, second] = screen.getAllByRole('region', { name: '审批' }).map(node => within(node));
    fireEvent.click(first.getByRole('button', { name: '批准' }));
    await vi.waitFor(() =>
      expect(requests('approval/respond')).toEqual([
        { approvalId: 'ap1', decision: 'approve', contentHash: 'hash-ap1' },
      ]),
    );
    fireEvent.click(second.getByRole('button', { name: '拒绝并附理由' }));
    fireEvent.change(second.getByRole('textbox', { name: '拒绝的理由' }), { target: { value: '写错了' } });
    fireEvent.click(second.getByRole('button', { name: '取消' }));
    fireEvent.click(second.getByRole('button', { name: '拒绝并附理由' }));
    expect((second.getByRole('textbox', { name: '拒绝的理由' }) as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(second.getByRole('textbox', { name: '拒绝的理由' }), { target: { value: '  先别动生产  ' } });
    fireEvent.click(second.getByRole('button', { name: '拒绝' }));
    await vi.waitFor(() =>
      expect(requests('approval/respond')[1]).toEqual({
        approvalId: 'ap2',
        decision: 'deny',
        contentHash: 'hash-ap2',
        note: '先别动生产',
      }),
    );
  });

  it.each(['理由框', '旁边的按钮'])('附理由时焦点在%s按 Esc 收起理由框，不停掉这一轮', async where => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), exec], { approvals: [execApproval], session: { running: true } }),
      'turn/abort': () => ({}),
    });
    await timeline();
    fireEvent.click(card().getByRole('button', { name: '拒绝并附理由' }));
    const reason = card().getByRole('textbox', { name: '拒绝的理由' });
    expect(document.activeElement).toBe(reason);
    fireEvent.change(reason, { target: { value: '写错了' } });
    if (where === '旁边的按钮') card().getByRole('button', { name: '拒绝' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(card().queryByRole('textbox', { name: '拒绝的理由' })).toBeNull();
    expect(card().getByRole('button', { name: '拒绝并附理由' })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(requests('turn/abort')).toEqual([]);
  });

  it('应答时审批已经结算（别处先答了）不算出错：等结算的推送', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), exec], { approvals: [execApproval] }),
      'approval/respond': () => {
        throw Object.assign(new Error('这个审批已经结算'), { code: 'approval-settled' });
      },
    });
    await timeline();
    fireEvent.click(card().getByRole('button', { name: '批准' }));
    await vi.waitFor(() => expect(requests('approval/respond')).toHaveLength(1));
    await vi.waitFor(() =>
      expect((card().getByRole('button', { name: '批准' }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(card().queryByRole('alert')).toBeNull();
  });

  it('应答被拒（内容哈希对不上）时原因写在卡上', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), exec], { approvals: [execApproval] }),
      'approval/respond': () => {
        throw Object.assign(new Error('内容哈希对不上'), { code: 'hash-mismatch' });
      },
    });
    await timeline();
    fireEvent.click(card().getByRole('button', { name: '拒绝' }));
    const alert = await card().findByRole('alert');
    expect(alert.textContent).toContain('内容哈希对不上');
    expect(card().getByRole('region', { name: '审批内容' }).contains(alert)).toBe(false);
  });

  it('输入框里发消息时带上正显示的卡里最上面的一张（turn/send 的 answering），会话服务据此认打字回的「同意」应答哪一张；没有卡时不带', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), exec, toolCall('c2', 'exec', { status: 'running', approvalId: 'ap2' })], {
          approvals: [execApproval, approval('ap2', { callId: 'c2' })],
        }),
      'turn/send': () => ({}),
    });
    await timeline();
    const input = () => main().getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
    const send = (text: string) => {
      fireEvent.change(input(), { target: { value: text } });
      fireEvent.keyDown(input(), { key: 'Enter', keyCode: 13 });
    };
    send('同意');
    await vi.waitFor(() =>
      expect(requests('turn/send')).toEqual([
        {
          sessionId: 's1',
          content: '同意',
          attachments: [],
          answering: { approvalId: 'ap1', contentHash: 'hash-ap1' },
        },
      ]),
    );
    await vi.waitFor(() => expect(input().value).toBe(''));
    for (const approvalId of ['ap1', 'ap2'])
      act(() =>
        server().notify('approval/settled', { approvalId, state: 'approved', source: 'answer', at: Date.now() }),
      );
    expect(screen.queryByRole('region', { name: '审批' })).toBeNull();
    send('好的');
    await vi.waitFor(() =>
      expect(requests('turn/send')[1]).toEqual({ sessionId: 's1', content: '好的', attachments: [] }),
    );
  });

  it('推来时不抢输入框的焦点；结算后收成工具行上的一句，卡片消失', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u1', '检查一下'), turn('t1')]),
    });
    await timeline();
    const input = main().getByRole('textbox', { name: '消息' });
    input.focus();
    act(() => push('started', exec));
    act(() => server().notify('approval/requested', { approval: execApproval }));
    expect(card().getByText('npm run lint')).toBeTruthy();
    expect(document.activeElement).toBe(input);

    const at = new Date(2026, 9, 3, 10, 35).getTime();
    act(() => server().notify('approval/settled', { approvalId: 'ap1', state: 'expired', source: 'absent', at }));
    act(() => push('started', { ...exec, status: 'denied', settlement: { state: 'expired', source: 'absent', at } }));
    expect(screen.queryByRole('region', { name: '审批' })).toBeNull();
    expect(main().getByRole('button', { name: /执行 npm run lint/ }).textContent).toContain(
      '已按拒绝，没人在场，10:35',
    );
  });

  it('工具行在没翻出的更早历史里（快照从一轮中间切开）的审批照样画出、排在最前；只换已有的推送带来结算后收起，工具行到了时间线上按时间线画、不重画', async () => {
    const cut = approval('ap0', { tool: 'write', callId: 'c0' });
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), exec], { approvals: [execApproval, cut] }),
    });
    await timeline();
    const regions = () => main().getAllByRole('region', { name: '审批' });
    expect(regions().map(region => region.textContent?.includes('write'))).toEqual([true, false]);
    // 别的会话的、不对应工具调用的不画
    act(() => {
      server().notify('approval/requested', { approval: approval('ap7', { sessionId: 's2', callId: 'c7' }) });
      server().notify('approval/requested', { approval: approval('ap8', { callId: undefined }) });
    });
    expect(regions()).toHaveLength(2);

    // 之后推出的审批，工具行同样不在时间线上：行的推送只换已有的
    const read = toolCall('c9', 'read', { status: 'running', approvalId: 'ap9' });
    act(() => push('started', read, 's1', { replace: true }));
    act(() => server().notify('approval/requested', { approval: approval('ap9', { tool: 'read', callId: 'c9' }) }));
    expect(regions()).toHaveLength(3);
    // 同一调用又发起一次：只画工具行指着的那一张
    const again = { ...read, approvalId: 'ap10' };
    act(() => push('started', again, 's1', { replace: true }));
    act(() => server().notify('approval/requested', { approval: approval('ap10', { tool: 'read', callId: 'c9' }) }));
    expect(regions()).toHaveLength(3);
    const at = Date.now();
    act(() =>
      push('completed', { ...again, status: 'denied', settlement: { state: 'expired', source: 'timeout', at } }, 's1', {
        replace: true,
      }),
    );
    expect(regions()).toHaveLength(2);

    // 工具行到了时间线上：按时间线画，不另画一张
    act(() =>
      push('started', toolCall('c0', 'write', { status: 'running', approvalId: 'ap0' }), 's1', { insertBefore: 'c1' }),
    );
    expect(regions().map(region => region.textContent?.includes('write'))).toEqual([true, false]);
  });

  it('快照里的审批：工具卡带上结算后卡片收起，这条连接没收到 approval/settled 也一样', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), exec], { approvals: [execApproval] }),
    });
    await timeline();
    expect(card().getByText('npm run lint')).toBeTruthy();
    const at = new Date(2026, 9, 3, 10, 40).getTime();
    act(() => push('started', { ...exec, status: 'denied', settlement: { state: 'expired', source: 'timeout', at } }));
    expect(screen.queryByRole('region', { name: '审批' })).toBeNull();
    expect(main().getByRole('button', { name: /执行 npm run lint/ }).textContent).toContain(
      '已按拒绝，等待超时，10:40',
    );
  });

  it('要的人自己批不了却回批准：写「已按拒绝，要的人自己批不了」', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), exec], { approvals: [execApproval] }),
    });
    await timeline();
    const at = new Date(2026, 9, 3, 10, 41).getTime();
    act(() =>
      push('started', { ...exec, status: 'denied', settlement: { state: 'denied', source: 'unqualified', at } }),
    );
    expect(main().getByRole('button', { name: /执行 npm run lint/ }).textContent).toContain(
      '已按拒绝，要的人自己批不了，10:41',
    );
  });

  it('刷新后从条目恢复结算：批准、owner 拒绝与撤销各写成一句', async () => {
    const at = new Date(2026, 9, 3, 9, 5).getTime();
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'exec', {
            batch: 'b1',
            display: { kind: 'command', command: 'make' },
            approvalId: 'ap1',
            settlement: {
              state: 'approved',
              source: 'answer',
              at,
              by: { platform: 'webui', userId: 'console', owner: true },
            },
          }),
          toolCall('c2', 'exec', {
            batch: 'b1',
            status: 'denied',
            display: { kind: 'command', command: 'rm -rf build' },
            approvalId: 'ap2',
            settlement: {
              state: 'denied',
              source: 'answer',
              at,
              by: { platform: 'webui', userId: 'console', owner: true },
            },
          }),
          toolCall('c3', 'exec', {
            batch: 'b1',
            status: 'denied',
            display: { kind: 'command', command: 'sleep 9' },
            approvalId: 'ap3',
            settlement: { state: 'cancelled', source: 'turn-ended', at },
          }),
        ]),
    });
    const log = within(await timeline());
    // 三条都结算了，同一批收成一行：点开看
    fireEvent.click(log.getByRole('button', { name: '执行了 3 条命令' }));
    expect(log.getByRole('button', { name: /执行 make/ }).textContent).toContain('已批准，09:05');
    expect(log.getByRole('button', { name: /执行 rm -rf build/ }).textContent).toContain('已拒绝，09:05');
    expect(log.getByRole('button', { name: /执行 sleep 9/ }).textContent).toContain('已撤销，回合已结束，09:05');
    expect(screen.queryByRole('region', { name: '审批' })).toBeNull();
  });

  it('卡上有「这一轮都批」的：按钮排在批准之后，点它发 approve-turn；没有这一项的卡不显示它', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1'), exec, toolCall('c2', 'exec', { status: 'running', approvalId: 'ap2' })], {
          approvals: [
            { ...execApproval, options: ['approve', 'approve-turn', 'deny'] },
            approval('ap2', { callId: 'c2' }),
          ],
        }),
      'approval/respond': () => ({}),
    });
    await timeline();
    const [first, second] = screen.getAllByRole('region', { name: '审批' }).map(node => within(node));
    expect(first.getAllByRole('button').map(button => button.textContent)).toEqual([
      '批准',
      '这一轮都批',
      '拒绝',
      '拒绝并附理由',
    ]);
    expect(second.queryByRole('button', { name: '这一轮都批' })).toBeNull();
    fireEvent.click(first.getByRole('button', { name: '这一轮都批' }));
    await vi.waitFor(() =>
      expect(requests('approval/respond')).toEqual([
        { approvalId: 'ap1', decision: 'approve-turn', contentHash: 'hash-ap1' },
      ]),
    );
  });

  it('按「这一轮都批」批准的（点的那张与之后免卡的）：结算句写明', async () => {
    const at = new Date(2026, 9, 3, 9, 5).getTime();
    const member = { platform: 'onebot', userId: '30001', nickname: '<群友>', owner: false };
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'exec', {
            display: { kind: 'command', command: 'make' },
            approvalId: 'ap1',
            settlement: {
              state: 'approved',
              source: 'answer',
              at,
              by: { platform: 'webui', userId: 'console', owner: true },
              forTurn: true,
            },
          }),
          toolCall('c2', 'exec', {
            display: { kind: 'command', command: 'npm test' },
            approvalId: 'ap2',
            settlement: { state: 'approved', source: 'answer', at, by: member, forTurn: true },
          }),
        ]),
    });
    const log = within(await timeline());
    expect(log.getByRole('button', { name: /执行 make/ }).textContent).toContain('已批准，这一轮都批，09:05');
    expect(log.getByRole('button', { name: /执行 npm test/ }).textContent).toContain(
      '已批准，这一轮都批，<群友>，09:05',
    );
  });

  it('不是 owner 批的、拒的：结算句写出是谁', async () => {
    const at = new Date(2026, 9, 3, 9, 5).getTime();
    const member = { platform: 'onebot', userId: '30001', nickname: '<群友>', owner: false };
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'exec', {
            display: { kind: 'command', command: 'make' },
            approvalId: 'ap1',
            settlement: { state: 'approved', source: 'answer', at, by: member },
          }),
          toolCall('c2', 'exec', {
            status: 'denied',
            display: { kind: 'command', command: 'rm -rf build' },
            approvalId: 'ap2',
            settlement: { state: 'denied', source: 'answer', at, by: { ...member, nickname: undefined } },
          }),
        ]),
    });
    const log = within(await timeline());
    expect(log.getByRole('button', { name: /执行 make/ }).textContent).toContain('已批准，<群友>，09:05');
    expect(log.getByRole('button', { name: /执行 rm -rf build/ }).textContent).toContain('已拒绝，30001，09:05');
  });

  it('英文界面：卡的标题与按钮、工具行的「等你批准」与结算句', async () => {
    const at = new Date(2026, 9, 3, 9, 5).getTime();
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot(
            [
              turn('t1'),
              exec,
              agentMessage('m1', 'next'),
              toolCall('c2', 'exec', {
                status: 'denied',
                display: { kind: 'command', command: 'sleep 9' },
                approvalId: 'ap2',
                settlement: { state: 'cancelled', source: 'turn-ended', at },
              }),
            ],
            { approvals: [execApproval] },
          ),
      },
      language(['en']),
    );
    const log = within(await main().findByRole('region', { name: 'Conversation' }));
    const approvalCard = within(screen.getByRole('region', { name: 'Approval' }));
    expect(log.getByRole('button', { name: /Run npm run lint/ }).textContent).toContain('Awaiting your approval');
    expect(approvalCard.getByRole('region', { name: 'Approval details' }).tabIndex).toBe(0);
    expect(approvalCard.getByText('Wants to run a command: exec')).toBeTruthy();
    expect(approvalCard.getAllByRole('button').map(button => button.textContent)).toEqual([
      'Approve',
      'Deny',
      'Deny with a reason',
    ]);
    expect(log.getByRole('button', { name: /Run sleep 9/ }).textContent).toContain('Cancelled, Turn ended, 09:05');
  });

  it('工具行的结算句放不下时句末省略，状态区最多占一行的一半、工具名始终看得见（jsdom 不排版，核作用在状态区上的样式规则与悬停提示）：完整的一句在 title 里', async () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(join(CLIENT_SRC, 'workbench/ToolCall.css'), 'utf-8');
    document.head.append(style);
    onTestFinished(() => style.remove());
    const at = new Date(2026, 9, 3, 9, 5).getTime();
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([
            turn('t1'),
            toolCall('c1', 'exec', {
              status: 'denied',
              display: { kind: 'command', command: 'make' },
              approvalId: 'ap1',
              settlement: { state: 'cancelled', source: 'settings-changed', at },
            }),
          ]),
      },
      language(['en']),
    );
    const log = within(await main().findByRole('region', { name: 'Conversation' }));
    const status = log.getByRole('button', { name: /Run make/ }).querySelector('.tool-line-status') as HTMLElement;
    expect(status.getAttribute('title')).toBe(
      'Cancelled, The session’s access tier, approval settings or permissions changed, 09:05',
    );
    expect(getComputedStyle(status).maxWidth).toBe('50%');
  });
});

function waiting(id: string) {
  return snapshot([turn('t1'), toolCall('c1', 'exec', { status: 'running', approvalId: id })], {
    session: { running: true },
    approvals: [approval(id, { reason: `申请${id}`, expiresAt: Date.now() + 300000 })],
  });
}
function editReason() {
  fireEvent.click(screen.getByRole('button', { name: '拒绝并附理由' }));
  const field = screen.getByRole('textbox', { name: '拒绝的理由' });
  fireEvent.change(field, { target: { value: '只针对本次申请' } });
  return field;
}

it('重连后同一工具换了审批，上一张卡的拒绝理由不跟过去', async () => {
  let id = 'a1';
  app = await renderApp('/s/s1', { 'session/subscribe': () => waiting(id) });
  editReason();
  id = 'a2';
  act(() => app?.session.reconnect());
  await app.reconnect();
  await screen.findByText(/申请a2/);
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
  expect(server().request('approval/respond').params).toEqual({
    approvalId: 'a2',
    contentHash: 'hash-a2',
    decision: 'deny',
  });
});

it('拒绝理由里用 Esc 取消组字，不丢已经写的理由', async () => {
  app = await renderApp('/s/s1', { 'session/subscribe': () => waiting('a1') });
  fireEvent.keyDown(editReason(), { key: 'Escape', isComposing: true, keyCode: 229 });
  expect(Boolean(screen.queryByDisplayValue('只针对本次申请'))).toBe(true);
});

it('快照里的审批收到结算，工具条目更新丢失时也收起审批卡', async () => {
  const request = approval('ap1', { expiresAt: Date.now() + 30000 });
  const call = toolCall('c1', 'exec', { status: 'running', approvalId: 'ap1' });
  app = await renderApp('/s/s1', {
    'session/subscribe': () => snapshot([turn('t1'), call], { session: { running: true }, approvals: [request] }),
  });
  await main().findByRole('region', { name: '审批' });
  act(() =>
    server().notify('approval/settled', { approvalId: 'other', state: 'approved', source: 'answer', at: Date.now() }),
  );
  expect(main().getByRole('region', { name: '审批' })).toBeTruthy();
  act(() => server().notify('approval/requested', { approval: request }));
  await main().findByRole('region', { name: '审批' });
  act(() =>
    server().notify('approval/settled', { approvalId: 'ap1', state: 'approved', source: 'answer', at: Date.now() }),
  );
  expect(main().queryAllByRole('region', { name: '审批' }).length).toBe(0);
});

it('订阅在途时收到审批结算，迟到的快照不能让审批卡重新可点', async () => {
  app = await renderApp('/s/s1', {});
  const row = toolCall('c1', 'exec', { status: 'running', approvalId: 'a1' });
  const old = snapshot([turn('t1'), row], { approvals: [approval('a1')] });
  act(() =>
    server().notify('approval/settled', { approvalId: 'a1', state: 'approved', source: 'answer', at: Date.now() }),
  );
  await act(async () => server().reply('session/subscribe', old));
  expect(main().getByRole('region', { name: '对话' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '批准' })).toBeNull();
});

it.each(['断线重连', '重订'])('%s后收到新快照之前不能批准，收到后只能操作当前审批', async cause => {
  app = await renderApp('/s/s1', {});
  const first = waiting('a1');
  await act(async () => server().reply('session/subscribe', first));
  const approve = () => main().queryByRole('button', { name: '批准' });
  expect(approve()).toBeTruthy();
  if (cause === '断线重连') {
    act(() => server().drop());
    expect(approve()).toBeNull();
    act(() => app?.session.reconnect());
    await app.reconnect();
  } else {
    act(() => server().notify('session/resync', { sessionId: 's1', epoch: first.epoch, seq: first.seq + 1 }));
  }
  expect(approve()).toBeNull();
  expect(requests('approval/respond')).toEqual([]);
  await act(async () => server().reply('session/subscribe', waiting('a2')));
  fireEvent.click(main().getByRole('button', { name: '批准' }));
  expect(requests('approval/respond')).toMatchObject([{ approvalId: 'a2', decision: 'approve' }]);
});

it.each(['批准', '拒绝', '这一轮都批', '附理由拒绝'])('审批卡撤下后，连点不能触发另一张卡的「%s」', async action => {
  const ids = ['a', 'b'];
  app = await renderApp('/s/s1', {
    'session/subscribe': () =>
      snapshot([...ids.map(id => toolCall(`c${id}`, 'write', { approvalId: id, status: 'running' })), turn('t1')], {
        session: { running: true },
        approvals: ids.map(id =>
          approval(id, {
            options: ['approve', 'approve-turn', 'deny'],
            tool: 'write',
            callId: `c${id}`,
            facts: { params: { name: id } },
          }),
        ),
      }),
    'approval/respond': () => ({}),
  });
  fireEvent.click(main().getAllByRole('button', { name: '批准' }).at(-1)!, { detail: 1 });
  await act(async () =>
    server().notify('approval/settled', { approvalId: 'b', state: 'approved', source: 'answer', at: Date.now() }),
  );
  expect(main().getAllByRole('button', { name: '批准' })).toHaveLength(1);
  const note = action === '附理由拒绝';
  if (note) fireEvent.click(card().getByRole('button', { name: '拒绝并附理由' }));
  fireEvent.click(card().getByRole('button', { name: note ? '拒绝' : action }), { detail: 2 });
  await act(async () => {});
  expect(requests('approval/respond')).toMatchObject([{ approvalId: 'b', decision: 'approve' }]);
});
