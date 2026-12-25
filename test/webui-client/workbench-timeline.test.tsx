// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import type { SessionMethodResult } from '../../packages/api-session-protocol/src/index.js';
import { BACKGROUND_TASK_NOTICE } from '../../packages/api-tools/src/index.js';
import { IMAGE_PROXY_HEADER } from '../../packages/api-webui/src/index.js';
import { t as checkpointText } from '../../packages/plugin-checkpoint/src/texts.js';
import { SESSION_PROTOCOL } from '../../packages/plugin-webui-client/src/plugins/list.js';
import type { SessionItem, SessionSummary } from '../../packages/plugin-webui-client/src/protocol/session-client.js';
import type { TextRef } from '../../packages/schema-i18n/src/index.js';
import { stubIntersection, stubViewport } from '../helpers/browser.js';
import { deferred } from '../helpers/deferred.js';
import {
  applyClientStyles,
  type Harness,
  HOME_WORKSPACE,
  INIT,
  language,
  main,
  pluginRow,
  renderApp,
  requests,
  restCalls,
  room,
  server,
  setupDesktop,
  setupDialogs,
  stubObjectURLs,
  summary,
} from './harness.js';
import {
  AT,
  agentMessage,
  backgroundTask,
  notice,
  push,
  pushDelta,
  queue,
  reasoning,
  rewind,
  snapshot,
  toolCall,
  turn,
  userMessage,
} from './items.js';
import { serveMermaid } from './mermaid-frame.js';

// ════════════════════════════════════════════════════════════
// 会话工作台的时间线：条目按种类渲染（提问与随附的转发、回复与模型角标、未发出、思考、工具卡、通知与「继续」、回合的结局写在这一轮最后一段、
// 输入怎么进的这一轮、没有输入的一轮的来源），排着的消息在输入框上方，
// 流式拼接，工具卡按 display 渲染（生成参数期间写「正在生成」），全部折叠，回合上的回滚按功能位出现、打开即可确认，
// 驱动房间的提示条，更早的历史，
// 完成未读的清除，会话被删掉时回首页，Esc 停止，订阅失败的错误态，附件
// ════════════════════════════════════════════════════════════

const mermaid = {
  mix: () => '',
  parse: vi.fn(async () => ({ config: {} })),
  render: vi.fn(async () => '<svg></svg>'),
};
serveMermaid(frame => Object.assign(frame, { mermaid }));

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

const timeline = () => main().findByRole('region', { name: '对话' });
/** 不是 owner 自己的会话（子会话）：owner 自己的会话里回滚走范围回滚，单轮回滚的入口与菜单用它 */
const SUBTASK = { session: { kind: 'task' } } as const;
/** 差异里某段文字所在的那一行：增删与各格的文字（有行号栏时先是两侧的行号，再是增删标记与这一行） */
const diffRow = (text: HTMLElement) => {
  const row = text.closest<HTMLElement>('[data-op]');
  return { op: row?.dataset.op, cells: [...(row?.children ?? [])].map(cell => cell.textContent) };
};

describe('时间线', () => {
  it('条目按种类渲染：提问、回复（Markdown，下面一行写模型与这一轮的 token，输入后面写缓存命中，服务商没报的不写）、默认折叠的思考、宿主通知；头部写标题与所在场所', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          userMessage('u1', '把周报整理一下'),
          turn('t1', { outcome: 'replied' }),
          reasoning('r1', '先读三份草稿'),
          agentMessage('a1', '**好的**，已经整理好', {
            model: {
              provider: 'p',
              model: 'demo-model',
              promptTokens: 12_345,
              cachedPromptTokens: 8_000,
              completionTokens: 456,
            },
          }),
          agentMessage('a2', '只有输出', { model: { completionTokens: 8 } }),
          agentMessage('a3', '没报缓存', { model: { promptTokens: 900, completionTokens: 5 } }),
          agentMessage('a4', '缓存没命中', {
            model: { promptTokens: 300, cachedPromptTokens: 0, completionTokens: 1 },
          }),
          notice('n1', '对话已压缩', { topic: 'compress' }),
        ]),
    });
    const log = within(await timeline());
    expect(log.getByText('把周报整理一下')).toBeTruthy();
    expect(log.getByText('好的').tagName).toBe('STRONG');
    const meta = (text: RegExp) =>
      [...(log.getByText(text).closest('.message')?.querySelectorAll('.message-meta > span') ?? [])].map(
        span => span.textContent,
      );
    expect(meta(/已经整理好/)).toEqual(['demo-model', '输入 12.3k（缓存 8k）', '输出 456']);
    expect(meta(/只有输出/)).toEqual(['输出 8']);
    expect(meta(/没报缓存/)).toEqual(['输入 900', '输出 5']);
    expect(meta(/缓存没命中/)).toEqual(['输入 300（缓存 0）', '输出 1']);
    expect(log.getByText('对话已压缩')).toBeTruthy();
    const thinking = log.getByRole('button', { name: /思考/ });
    expect(thinking.getAttribute('aria-expanded')).toBe('false');
    expect(log.queryByText('先读三份草稿')).toBeNull();
    fireEvent.click(thinking);
    expect(log.getByText('先读三份草稿')).toBeTruthy();
    expect(main().getByRole('heading', { name: '整理周报' })).toBeTruthy();
    expect(main().getByText('默认工作区')).toBeTruthy();
  });

  it('经结构化输出的回复（带 raw）：下面有「原始 JSON」，默认收起，点开是排好缩进的信封、再点收起，解不开的照原样；没有 raw 的回复没有这一项；设置里开了默认展开的一开始就展开', async () => {
    const items = [
      turn('t1', { outcome: 'replied' }),
      agentMessage('a1', '你好呀', { raw: '{"mood":"平静","message":"你好呀"}' }),
      agentMessage('a2', '半截', { raw: '{"message":"半' }),
      agentMessage('a3', '普通回复'),
    ];
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot(items) });
    const log = within(await timeline());
    const toggles = log.getAllByRole('button', { name: '原始 JSON' });
    expect(toggles).toHaveLength(2);
    expect(toggles.map(toggle => toggle.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
    const rawOf = (text: string) => log.getByText(text).closest('.message')?.querySelector('pre')?.textContent;
    expect(rawOf('你好呀')).toBeUndefined();
    for (const toggle of toggles) fireEvent.click(toggle);
    expect(rawOf('你好呀')).toBe('{\n  "mood": "平静",\n  "message": "你好呀"\n}');
    expect(rawOf('半截')).toBe('{"message":"半');
    expect(rawOf('普通回复')).toBeUndefined();
    fireEvent.click(toggles[0]);
    expect(toggles[0].getAttribute('aria-expanded')).toBe('false');
    expect(rawOf('你好呀')).toBeUndefined();
    app.close();

    localStorage.setItem('aalis.rawJson', 'true');
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot(items) });
    const again = within(await timeline());
    expect(
      again.getAllByRole('button', { name: '原始 JSON' }).map(toggle => toggle.getAttribute('aria-expanded')),
    ).toEqual(['true', 'true']);
  });

  it('流式：started 之后的增量接在正文后面，在输出的回复标 aria-busy，completed 的全文是正本', async () => {
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
    const log = within(await timeline());
    act(() => push('started', agentMessage('a1', '你')));
    act(() => pushDelta('a1', '好'));
    expect(log.getByText('你好')).toBeTruthy();
    expect(log.getByText('你好').closest('.message')?.getAttribute('aria-busy')).toBe('true');
    act(() => push('completed', agentMessage('a1', '你好，在的')));
    expect(log.getByText('你好，在的')).toBeTruthy();
    expect(log.queryByText('你好')).toBeNull();
    expect(log.getByText('你好，在的').closest('.message')?.hasAttribute('aria-busy')).toBe(false);
    act(() =>
      push('started', toolCall('c1', 'exec', { status: 'running', display: { kind: 'command', command: 'ls' } })),
    );
    act(() => pushDelta('c1', 'a.txt\n'));
    act(() => pushDelta('c1', 'b.txt'));
    const line = log.getByRole('button', { name: /执行 ls/ });
    expect(line.textContent).toContain('运行中');
    fireEvent.click(line);
    expect(log.getByText(/a\.txt\s+b\.txt/)).toBeTruthy();
  });

  it('思考：在想时写「正在思考」、从开始想起走着的用时（每 0.1 秒一跳，开始的时刻比此刻晚时写 0 秒）与按收到的字数估的「约 N token」；想完写「思考了」与用时，服务商报了思考用的 token 的换成它，没报的照估的写；没记用时的（旧的历史）写「思考」与估的 token', async () => {
    // 假时钟另随真实时间走：拨到要比的时刻之后马上画
    vi.useFakeTimers({ shouldAdvanceTime: true });
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([reasoning('r0', '旧的想法')]) });
    const log = within(await timeline());
    const labels = () => log.getAllByRole('button', { name: /思考/ }).map(button => button.textContent);
    vi.setSystemTime(AT + 3_000);
    act(() => push('started', reasoning('r1', '想一想')));
    expect(labels()).toEqual(['思考，约 2 token', '正在思考 3.0 秒，约 2 token']);
    vi.setSystemTime(AT + 3_000);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(labels()).toEqual(['思考，约 2 token', '正在思考 3.1 秒，约 2 token']);
    act(() => pushDelta('r1', '再想想 and some more words here'));
    expect(labels()).toEqual(['思考，约 2 token', '正在思考 3.1 秒，约 11 token']);
    act(() => push('completed', reasoning('r1', '想一想再想想 and some more words here', { durationMs: 2_500 })));
    expect(labels()).toEqual(['思考，约 2 token', '思考了 2.5 秒，约 11 token']);
    act(() =>
      push(
        'completed',
        reasoning('r1', '想一想再想想 and some more words here', { durationMs: 75_000, tokens: 1_234 }),
      ),
    );
    expect(labels()).toEqual(['思考，约 2 token', '思考了 1 分 15 秒，1.2k token']);
    // 服务端的时钟比这里快：开始的时刻在此刻之后，用时写 0 秒，不写负数
    act(() => push('started', reasoning('r2', '再想', { at: AT + 60_000 })));
    expect(labels()).toEqual(['思考，约 2 token', '思考了 1 分 15 秒，1.2k token', '正在思考 0.0 秒，约 1 token']);
  });

  it('没有文字的思考：在想时写「正在思考」与用时，想完写「思考了」与用时，服务商报了 token 的带上、没报的不写估的；没有可展开的内容，不是按钮', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
    const log = within(await timeline());
    const line = () => log.queryByText(/思考/);
    vi.setSystemTime(AT + 3_000);
    act(() => push('started', reasoning('r1', '')));
    expect(line()?.textContent).toBe('正在思考 3.0 秒');
    expect(log.queryByRole('button', { name: /思考/ })).toBeNull();
    act(() => push('completed', reasoning('r1', '', { durationMs: 2_500 })));
    expect(line()?.textContent).toBe('思考了 2.5 秒');
    act(() => push('completed', reasoning('r1', '', { durationMs: 2_500, tokens: 420 })));
    expect(line()?.textContent).toBe('思考了 2.5 秒，420 token');
    expect(log.queryByRole('button', { name: /思考/ })).toBeNull();
  });

  it('快照里还在流式的思考（streaming 里有的）写「正在思考」并计时；收尾之后照常', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(AT + 2_000);
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([reasoning('r1', '想一想'), agentMessage('a1', '我来')], { streaming: ['r1', 'a1'] }),
    });
    const log = within(await timeline());
    const label = () => log.getByRole('button', { name: /思考/ }).textContent;
    expect(label()).toMatch(/^正在思考 2\.\d 秒，约 2 token$/);
    act(() => push('completed', reasoning('r1', '想一想', { durationMs: 1_500 })));
    act(() => push('completed', agentMessage('a1', '我来')));
    expect(label()).toBe('思考了 1.5 秒，约 2 token');
  });

  it('回合在跑时时间线最后一行写「正在处理」与这一轮开始以来的用时（与思考同一个写法，每 0.1 秒一跳）；开始的时刻比此刻晚时写 0 秒；还没收到这一轮的回合条目时只写「正在处理」；回复在输出时不另带转圈；回合停下就没有这一行', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(AT + 2_000);
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([userMessage('u1', '在吗'), turn('t1', { outcome: 'replied' }), agentMessage('a1', '在')]),
    });
    const region = await timeline();
    const log = within(region);
    const line = () => log.queryByText(/^正在处理/);
    const running = (value: boolean) =>
      act(() =>
        server().notify('sessions/changed', {
          upserts: [summary('s1', { running: value })],
          removes: [],
          groups: [],
          workspaces: [HOME_WORKSPACE],
        }),
      );
    expect(line()).toBeNull();
    running(true);
    expect(line()?.textContent).toBe('正在处理');
    vi.setSystemTime(AT + 2_000);
    act(() => push('started', turn('t2')));
    expect(line()?.textContent).toBe('正在处理 2.0 秒');
    vi.setSystemTime(AT + 2_000);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(line()?.textContent).toBe('正在处理 2.1 秒');
    act(() => push('started', agentMessage('a2', '你')));
    act(() => pushDelta('a2', '好'));
    expect(log.getByText('你好').closest('.message')?.querySelector('.spin')).toBeNull();
    const shown = line() as HTMLElement;
    expect(log.getByText('你好').compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 回滚的对话框挂在时间线末尾、不占版面：除它之外最后一个是这一行
    expect([...region.children].filter(child => child.tagName !== 'DIALOG').at(-1)).toBe(shown.parentElement);
    // 服务端的时钟比这里快：这一轮开始的时刻在此刻之后，用时写 0 秒，不写负数
    act(() => push('started', turn('t3', { at: AT + 60_000 })));
    expect(line()?.textContent).toBe('正在处理 0.0 秒');
    running(false);
    expect(line()).toBeNull();
  });

  it('命令太长的工具卡行：保留首尾，中间写明省略了多少字', async () => {
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
    const log = within(await timeline());
    const command = `${'a'.repeat(30)}${'x'.repeat(40)}${'b'.repeat(30)}`;
    act(() => push('started', toolCall('c1', 'exec', { status: 'running', display: { kind: 'command', command } })));
    expect(log.getByRole('button', { name: /执行 a{30}…（省略 40 字）…b{30}/ })).toBeTruthy();
  });

  it('结构化输出的一轮里还没定的话（pending）：流式中、等着发出时与快照里都只写「正在生成」，不出信封原样；发出时换成正文', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([agentMessage('a0', '{"message":"快照里的"}', { pending: true })]),
    });
    const log = within(await timeline());
    expect(log.getAllByText('正在生成')).toHaveLength(1);
    act(() => push('started', agentMessage('a1', '{"message":', { pending: true })));
    act(() => pushDelta('a1', '"你好"}'));
    expect(log.getAllByText('正在生成')).toHaveLength(2);
    act(() => push('completed', agentMessage('a1', '{"message":"你好"}', { pending: true })));
    expect(log.getAllByText('正在生成')).toHaveLength(2);
    expect(log.queryByText(/message/)).toBeNull();
    act(() => push('completed', agentMessage('a1', '你好')));
    expect(log.getByText('你好')).toBeTruthy();
    expect(log.getAllByText('正在生成')).toHaveLength(1);
  });

  it('正在输出的回复里的 Mermaid 图输出完才画', async () => {
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
    const log = within(await timeline());
    mermaid.parse.mockClear();
    act(() => push('started', agentMessage('a1', '```mermaid\ngraph TD; A-->')));
    act(() => pushDelta('a1', 'B\n```'));
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    expect(mermaid.parse).not.toHaveBeenCalled();
    act(() => push('completed', agentMessage('a1', '```mermaid\ngraph TD; A-->B\n```')));
    expect(await log.findByRole('img', { name: 'graph TD; A-->B' })).toBeTruthy();
  });

  it('工具卡按 display 渲染：命令与工作目录、改文件的差异，没声明的走通用卡并逐字列出参数（一项一行，字符串按原文换行，同审批卡）；失败写在行上', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'exec', {
            args: { command: 'npm test', cwd: '/repo' },
            display: { kind: 'command', command: 'npm test', cwd: '/repo' },
            output: 'ok 12 tests',
            durationMs: 1200,
          }),
          toolCall('c2', 'file_edit', {
            args: { path: 'src/a.ts', oldText: 'old line', newText: 'new line' },
            display: {
              kind: 'file-change',
              path: 'src/a.ts',
              hunks: [
                {
                  lines: [
                    { op: 'removed', text: 'old line' },
                    { op: 'added', text: 'new line' },
                  ],
                },
              ],
            },
          }),
          toolCall('c3', 'web_search', { args: { query: '天气\n明天', limit: 3 }, result: '晴' }),
          toolCall('c5', 'send_group_message', { sentToRoom: true, durationMs: 300 }),
          toolCall('c4', 'exec', {
            status: 'failed',
            args: { command: 'false' },
            display: { kind: 'command', command: 'false' },
          }),
        ]),
    });
    const log = within(await timeline());
    const exec = log.getByRole('button', { name: /执行 npm test/ });
    expect(exec.textContent).toContain('1.2 秒');
    expect(exec.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(exec);
    expect(log.getByText('ok 12 tests')).toBeTruthy();
    expect(log.getByText('/repo')).toBeTruthy();

    fireEvent.click(log.getByRole('button', { name: /修改 src\/a\.ts/ }));
    expect(diffRow(log.getByText('old line'))).toEqual({ op: 'removed', cells: ['-', 'old line'] });
    expect(diffRow(log.getByText('new line'))).toEqual({ op: 'added', cells: ['+', 'new line'] });

    fireEvent.click(log.getByRole('button', { name: /调用 web_search/ }));
    expect(log.getByText(/limit: 3/).textContent).toBe('query: 天气\n  明天\nlimit: 3');
    expect(log.getByText('晴')).toBeTruthy();

    expect(log.getByRole('button', { name: /执行 false/ }).textContent).toContain('失败');
    expect(log.getByRole('button', { name: /调用 send_group_message/ }).textContent).toContain('已发出，0.3 秒');
  });

  it('命令卡展开后列出工具名、命令、目录与其他参数（同审批卡的写法）；没有其他参数时不列这一段', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'zz_deploy', {
            args: { target: 'prod\nstaging' },
            display: { kind: 'command', command: 'sh ./deploy.sh', params: { target: 'prod\nstaging' } },
          }),
          toolCall('c2', 'exec', { args: { command: 'ls' }, display: { kind: 'command', command: 'ls' } }),
        ]),
    });
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: /执行 sh \.\/deploy\.sh/ }));
    const facts = (name: string) =>
      Object.fromEntries(
        [...log.getAllByText(name)[0].closest('dl')!.querySelectorAll('dt')].map(dt => [
          dt.textContent,
          dt.nextElementSibling?.textContent,
        ]),
      );
    expect(facts('zz_deploy')).toEqual({
      工具: 'zz_deploy',
      命令: 'sh ./deploy.sh',
      其他参数: 'target: prod\n  staging',
    });
    fireEvent.click(log.getByRole('button', { name: /执行 ls/ }));
    expect(facts('exec')).toEqual({ 工具: 'exec', 命令: 'ls' });
  });

  it('工具卡的结局：退出码不为 0 的写退出码、用危险色；停止时还没结束的写「已停止」、不用危险色；没有退出码的失败写「失败」', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'exec', {
            status: 'failed',
            display: { kind: 'command', command: 'make', exitCode: 2 },
            durationMs: 1200,
          }),
          toolCall('c2', 'exec', { status: 'aborted', display: { kind: 'command', command: 'sleep 9' } }),
          toolCall('c3', 'web_search', { status: 'failed' }),
          toolCall('c4', 'exec', {
            display: { kind: 'command', command: 'ls', exitCode: 0 },
            durationMs: 300,
          }),
          toolCall('c5', 'exec', { status: 'failed', display: { kind: 'command', command: 'cat', exitCode: 0 } }),
        ]),
    });
    const log = within(await timeline());
    const status = (name: RegExp) => {
      const element = log.getByRole('button', { name }).querySelector('.tool-line-status');
      return [element?.textContent, element?.getAttribute('data-tone')];
    };
    expect(status(/执行 make/)).toEqual(['退出码 2', 'danger']);
    expect(status(/执行 sleep 9/)).toEqual(['已停止', null]);
    expect(status(/调用 web_search/)).toEqual(['失败', 'danger']);
    expect(status(/执行 ls/)).toEqual(['0.3 秒', null]);
    expect(status(/执行 cat/)).toEqual(['失败', 'danger']);
  });

  it('生成了却没有执行的调用（notExecuted）：细节里写「没有执行」；没有参数的不列参数', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([toolCall('c1', 'web_search', { status: 'failed', notExecuted: true })]),
    });
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: /调用 web_search/ }));
    const details = log.getByText('没有执行').closest('.tool-details') as HTMLElement;
    expect([...details.querySelectorAll('pre')].map(pre => pre.textContent)).toEqual(['没有执行']);
  });

  it('排在同一步里前面几次后面的工具卡写「排队中」，能展开看参数；轮到了同一张卡写「运行中」', async () => {
    const queued = toolCall('c1', 'exec', { status: 'queued', display: { kind: 'command', command: 'make test' } });
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([turn('t1'), queued]) });
    const log = within(await timeline());
    const line = log.getByRole('button', { name: /执行 make test/ });
    expect(line.textContent).toContain('排队中');
    expect(line.querySelector('.spin')).not.toBeNull();
    fireEvent.click(line);
    expect(log.getByText('make test')).toBeTruthy();
    act(() => push('started', { ...queued, status: 'running' }));
    expect(line.textContent).toContain('运行中');
    expect(line.textContent).not.toContain('排队中');
  });

  it('模型还在生成参数的工具卡写工具名与「正在生成」，不能展开；开始执行后同一张卡照常', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([turn('t1'), toolCall('c1', 'file_write', { status: 'generating' })]),
    });
    const log = within(await timeline());
    const line = log.getByRole('button', { name: /调用 file_write/ });
    expect(line.textContent).toContain('正在生成');
    expect((line as HTMLButtonElement).disabled).toBe(true);
    expect(line.getAttribute('aria-expanded')).toBeNull();

    act(() =>
      push(
        'started',
        toolCall('c1', 'file_write', {
          status: 'running',
          args: { path: 'a.md', content: '全文' },
          display: { kind: 'file-change', path: 'a.md', hunks: [{ lines: [{ op: 'added', text: '全文' }] }] },
        }),
      ),
    );
    const running = log.getByRole('button', { name: /写入 a\.md/ });
    expect(running.textContent).toContain('运行中');
    expect(log.queryByText('正在生成')).toBeNull();
    fireEvent.click(running);
    expect(diffRow(log.getByText('全文'))).toEqual({ op: 'added', cells: ['+', '全文'] });
  });

  it('改文件的那次排着时这一轮停下：展开写着没有执行；做完的只看差异', async () => {
    const write = (id: string, path: string, over: Parameters<typeof toolCall>[2]) =>
      toolCall(id, 'file_write', {
        display: { kind: 'file-change', path, hunks: [{ lines: [{ op: 'added', text: '全文' }] }] },
        ...over,
      });
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          turn('t1'),
          write('c1', 'a.md', { result: '<写好了>' }),
          write('c2', 'b.md', { status: 'aborted', result: '<未执行>' }),
        ]),
    });
    const log = within(await timeline());
    for (const name of [/写入 a\.md/, /写入 b\.md/]) fireEvent.click(log.getByRole('button', { name }));
    expect(log.getByText('<未执行>')).toBeTruthy();
    expect(log.queryByText('<写好了>')).toBeNull();
  });

  it('工具行上来自参数的文字经过清洗：看不见的字符显示出来', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([toolCall('c1', 'exec', { display: { kind: 'command', command: 'echo \u202Egnp.exe' } })]),
    });
    const line = within(await timeline()).getByRole('button', { name: /执行/ });
    expect(line.textContent).toContain('echo ⟨U+202E⟩gnp.exe');
    expect(line.textContent).not.toContain('\u202E');
  });

  it('改文件的细节：差异里的文字经过清洗；只有加的一侧时没有删的行', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'file_write', {
            display: {
              kind: 'file-change',
              path: 'a.txt',
              hunks: [{ lines: [{ op: 'added', text: 'ok\u202Egnp.exe' }] }],
            },
          }),
        ]),
    });
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: /写入 a\.txt/ }));
    const diff = log.getByText(/^ok/).closest('pre') as HTMLElement;
    expect([...diff.children].map(row => row.textContent)).toEqual(['+ok⟨U+202E⟩gnp.exe']);
  });

  it('改文件的差异带起始行号时左边是两侧的行号栏：上下文两侧都编，删的只编改前一侧，加的只编改后一侧；只知道一侧的起点时只编那一侧', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'file_edit', {
            display: {
              kind: 'file-change',
              path: 'a.ts',
              hunks: [
                {
                  oldStart: 3,
                  newStart: 3,
                  lines: [
                    { op: 'context', text: 'one' },
                    { op: 'removed', text: 'two' },
                    { op: 'added', text: 'three' },
                    { op: 'context', text: 'four' },
                  ],
                },
              ],
            },
          }),
          toolCall('c2', 'file_write', {
            display: {
              kind: 'file-change',
              path: 'b.ts',
              hunks: [{ newStart: 1, lines: [{ op: 'added', text: 'five' }] }],
            },
          }),
        ]),
    });
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: /修改 a\.ts/ }));
    fireEvent.click(log.getByRole('button', { name: /写入 b\.ts/ }));
    expect(diffRow(log.getByText('five'))).toEqual({ op: 'added', cells: ['', '1', '+', 'five'] });
    expect(['one', 'two', 'three', 'four'].map(text => diffRow(log.getByText(text)))).toEqual([
      { op: 'context', cells: ['3', '3', ' ', 'one'] },
      { op: 'removed', cells: ['4', '', '-', 'two'] },
      { op: 'added', cells: ['', '4', '+', 'three'] },
      { op: 'context', cells: ['5', '5', ' ', 'four'] },
    ]);
  });

  it('只加行、带锚点的编辑（改前那一侧只有上下文行）写「修改」，全是加的行写「写入」', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          toolCall('c1', 'file_edit', {
            display: {
              kind: 'file-change',
              path: 'a.ts',
              hunks: [
                {
                  lines: [
                    { op: 'context', text: 'foo' },
                    { op: 'added', text: 'bar' },
                  ],
                },
              ],
            },
          }),
          toolCall('c2', 'file_append', {
            display: { kind: 'file-change', path: 'b.ts', hunks: [{ lines: [{ op: 'added', text: 'baz' }] }] },
          }),
        ]),
    });
    const log = within(await timeline());
    expect(log.getByRole('button', { name: /修改 a\.ts/ })).toBeTruthy();
    expect(log.getByRole('button', { name: /写入 b\.ts/ })).toBeTruthy();
  });

  it('相隔超过 10 分钟的两段之间插一行时间，挨得近的不插', async () => {
    const at = (minute: number) => new Date(2026, 9, 3, 9, minute).getTime();
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          userMessage('u1', '第一句', { at: at(0) }),
          userMessage('u2', '第二句', { at: at(5) }),
          userMessage('u3', '第三句', { at: at(30) }),
        ]),
    });
    const log = await timeline();
    expect([...log.querySelectorAll('time')].map(time => time.textContent)).toEqual([
      expect.stringContaining('09:00'),
      expect.stringContaining('09:30'),
    ]);
  });

  it('「全部展开」与「全部折叠」：工具卡与思考一起展开或收起，单张卡可以单独展开', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          reasoning('r1', '想一想'),
          toolCall('c1', 'exec', { display: { kind: 'command', command: 'ls' } }),
          toolCall('c2', 'exec', { display: { kind: 'command', command: 'pwd' } }),
        ]),
    });
    const log = within(await timeline());
    const cards = () => log.queryAllByRole('button', { expanded: true });
    expect(cards()).toHaveLength(0);
    fireEvent.click(log.getByRole('button', { name: /执行 ls/ }));
    expect(cards()).toHaveLength(1);
    fireEvent.click(main().getByRole('button', { name: '全部展开' }));
    expect(cards()).toHaveLength(3);
    fireEvent.click(main().getByRole('button', { name: '全部折叠' }));
    expect(cards()).toHaveLength(0);
  });

  it('提问里的转发画成可展开的块：默认收起，读屏名带条数与参与者，点开是转发的文字（换行照原样），开合跟着「全部展开」「全部折叠」；没有事实的画一行、不能展开', async () => {
    const P8 = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛'];
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          userMessage('u1', '', {
            forwards: [
              { facts: { count: 2, participants: ['丙', '丁'], text: '1. 丙: 你好\n2. 丁: 在', cutOff: true } },
              { facts: { count: 12, participants: P8, unlisted: 3, text: '摘要' } },
              {},
            ],
          }),
        ]),
    });
    const log = within(await timeline());
    const first = log.getByRole('button', { name: '转发的聊天记录：2 条，丙、丁' });
    const second = log.getByRole('button', { name: `转发的聊天记录：12 条，${P8.join('、')}等 11 人` });
    expect([first, second].map(button => button.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
    expect(log.queryByText(/1\. 丙: 你好/)).toBeNull();
    fireEvent.click(first);
    expect(log.getByText(/1\. 丙: 你好/).textContent).toBe('1. 丙: 你好\n2. 丁: 在\n（只显示了开头）');
    expect(log.queryByText('摘要')).toBeNull();
    fireEvent.click(main().getByRole('button', { name: '全部展开' }));
    expect(log.getByText('摘要')).toBeTruthy();
    fireEvent.click(main().getByRole('button', { name: '全部折叠' }));
    expect(log.queryByText(/1\. 丙: 你好/)).toBeNull();
    expect(log.queryByText('摘要')).toBeNull();
    const empty = log.getByText('转发的聊天记录（没有展开内容）');
    expect(empty.closest('button')).toBeNull();
  });

  it('回合：中止与出错写在回合末尾；回滚挂在收尾了的回合上、按功能位出现，三种范围，之后又改过的文件列出来', async () => {
    const rewound: unknown[] = [];
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '改一下配置'),
            turn('t1', { outcome: 'aborted' }),
            agentMessage('a1', '好的，我先改', { turnId: 't1' }),
            userMessage('u2', '再试一次'),
            turn('t2', { outcome: 'error' }),
            agentMessage('a2', '出错前说的', { turnId: 't2' }),
            userMessage('u3', '还在吗'),
            turn('t3'),
            rewind([{ turnId: 't1' }, { turnId: 't2' }]),
          ],
          SUBTASK,
        ),
      'turn/rewind': params => {
        rewound.push(params);
        return {
          ok: true,
          restored: ['/w/a.ts'],
          deleted: [],
          errors: [],
          conflicts: ['/w/b.ts'],
          deletedMessages: params.scope === 'code' ? 0 : 2,
        };
      },
    });
    const log = within(await timeline());
    expect(log.getByText('已停止')).toBeTruthy();
    expect(log.getByText('这一轮出错了')).toBeTruthy();
    const rewinds = log.getAllByRole('button', { name: '回滚这一轮' });
    expect(rewinds).toHaveLength(2);

    const sent = server().frames.length;
    fireEvent.click(rewinds[0]);
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      '回滚文件改动',
      '回滚这一轮对话',
      '回滚文件改动与这一轮对话',
    ]);
    fireEvent.click(screen.getByRole('menuitem', { name: '回滚文件改动' }));
    const dialog = within(screen.getByRole('dialog', { name: '回滚这一轮的文件改动？' }));
    expect(document.activeElement).toBe(dialog.getByRole('button', { name: '取消' }));
    const confirm = dialog.getByRole('button', { name: '回滚' }) as HTMLButtonElement;
    expect(confirm.disabled, '打开即可确认').toBe(false);
    expect(server().frames.slice(sent), '打开对话框不发请求').toEqual([]);
    expect(dialog.getByText('回滚只撤回经存储的文件改动，命令与外部工具的效果撤不回。')).toBeTruthy();
    fireEvent.click(confirm);
    await vi.waitFor(() => expect(rewound).toEqual([{ sessionId: 's1', turnId: 't1', scope: 'code' }]));
    const toasts = within(screen.getByRole('region', { name: '通知' }));
    expect(await toasts.findByText('已回滚：恢复 1 个文件')).toBeTruthy();
    expect(toasts.getByRole('alert').textContent).toContain('有 1 个文件之后又被改过，没有动：/w/b.ts');

    fireEvent.click(rewinds[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: '回滚文件改动与这一轮对话' }));
    const second = within(screen.getByRole('dialog'));
    expect(second.getByText('回滚只撤回经存储的文件改动，命令与外部工具的效果撤不回。')).toBeTruthy();
    fireEvent.click(second.getByRole('button', { name: '回滚' }));
    await vi.waitFor(() => expect(rewound).toHaveLength(2));
    expect(rewound[1]).toEqual({ sessionId: 's1', turnId: 't2', scope: 'code-and-chat' });

    act(() => server().notify('features/changed', { features: { ...INIT.features, rewind: false } }));
    expect(log.queryAllByRole('button', { name: '回滚这一轮' })).toHaveLength(0);
  });

  it.each([true, false])('范围回滚使用预览的修订号，有恢复记录就可撤销（执行完整 %s）', async completed => {
    let complete = false;
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1', { outcome: 'replied' }), agentMessage('a1', '第一轮'), rewind([{ turnId: 't1' }])]),
      'turn/rewind/preview': () => ({ revision: 'r1', turnIds: ['t1', 't2'], fileCount: 0, messageCount: 4, complete }),
      'turn/rewind': () => ({
        ok: completed,
        restored: [],
        deleted: [],
        errors: completed ? [] : [{ path: '', reason: '写入中断' }],
        conflicts: [],
        deletedMessages: completed ? 4 : 0,
        rangeId: 'range-1',
        prompt: '原提问',
      }),
      'turn/rewind/undo': () => ({
        ok: true,
        restored: [],
        deleted: [],
        errors: [],
        conflicts: [],
        deletedMessages: 0,
      }),
    });
    const log = within(await timeline());
    const open = () => {
      fireEvent.click(log.getByRole('button', { name: '回到这一轮之前' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '回滚从这里起的对话' }));
      return within(screen.getByRole('dialog'));
    };
    const first = open();
    await first.findByText('检查点不足以安全回滚这段记录。');
    expect((first.getByRole('button', { name: '回滚' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(first.getByRole('button', { name: '取消' }));
    complete = true;
    const next = open();
    await next.findByText(/2 轮、4 条消息、0 个文件/);
    fireEvent.click(next.getByRole('button', { name: '回滚' }));
    await vi.waitFor(() =>
      expect(requests('turn/rewind')).toEqual([
        { sessionId: 's1', turnId: 't1', scope: 'chat', expectedRevision: 'r1' },
      ]),
    );
    fireEvent.click(await screen.findByRole('button', { name: '撤销这次回滚' }));
    await vi.waitFor(() =>
      expect(requests('turn/rewind/undo')).toEqual([{ sessionId: 's1', turnId: 't1', rangeId: 'range-1' }]),
    );
  });

  it('重新打开范围回滚：这一次的预览取回之前不沿用上一次的，回滚不可点', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1', { outcome: 'replied' }), agentMessage('a1', '第一轮'), rewind([{ turnId: 't1' }])]),
    });
    const log = within(await timeline());
    const open = () => {
      fireEvent.click(log.getByRole('button', { name: '回到这一轮之前' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '回滚从这里起的对话' }));
      return within(screen.getByRole('dialog'));
    };
    const first = open();
    await act(async () =>
      server().reply('turn/rewind/preview', {
        revision: 'r1',
        turnIds: ['t1', 't2'],
        fileCount: 0,
        messageCount: 4,
        complete: true,
      }),
    );
    await first.findByText(/2 轮、4 条消息、0 个文件/);
    fireEvent.click(first.getByRole('button', { name: '取消' }));
    const again = open();
    await vi.waitFor(() => expect(requests('turn/rewind/preview')).toHaveLength(2));
    expect(again.queryByText(/2 轮、4 条消息、0 个文件/)).toBeNull();
    expect((again.getByRole('button', { name: '回滚' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('回滚请求完成时不关闭重新打开的回滚确认框', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [turn('t1', { outcome: 'replied' }), agentMessage('a1', '第一轮'), rewind([{ turnId: 't1' }])],
          SUBTASK,
        ),
    });
    const open = () => {
      fireEvent.click(main().getByRole('button', { name: '回滚这一轮' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '回滚文件改动' }));
      return within(screen.getByRole('dialog'));
    };
    const dialog = open();
    fireEvent.click(dialog.getByRole('button', { name: '回滚' }));
    expect(requests('turn/rewind')).toHaveLength(1);
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    open();
    await act(async () => server().fail('turn/rewind', '没有写入权限'));
    expect(screen.getByRole('dialog', { name: '回滚这一轮的文件改动？' })).toBeTruthy();
  });

  it('回滚入口只给 rewind 条目列出的回合，菜单按它能回滚什么出项；回滚过文件的出「撤销文件回滚」，直接撤销、不另确认', async () => {
    const asked = (n: number) => [
      userMessage(`u${n}`, `第 ${n} 句`),
      turn(`t${n}`, { outcome: 'replied' }),
      agentMessage(`a${n}`, `第 ${n} 句的回复`, { turnId: `t${n}` }),
    ];
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            ...[1, 2, 3, 4, 5].flatMap(asked),
            rewind([
              { turnId: 't1' },
              { turnId: 't2', files: false },
              { turnId: 't3', undo: true },
              { turnId: 't4', chat: false },
            ]),
          ],
          SUBTASK,
        ),
      'turn/rewind/undo': () => ({
        ok: true,
        restored: ['/w/a.ts'],
        deleted: [],
        errors: [],
        conflicts: [],
        deletedMessages: 0,
      }),
    });
    const log = within(await timeline());
    const menuOf = (n: number) => {
      const block = log.getByText(`第 ${n} 句的回复`).closest('.turn') as HTMLElement;
      const button = within(block).queryByRole('button', { name: '回滚这一轮' });
      if (!button) return undefined;
      fireEvent.click(button);
      const items = screen.getAllByRole('menuitem').map(item => item.textContent);
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      return items;
    };
    expect(menuOf(1)).toEqual(['回滚文件改动', '回滚这一轮对话', '回滚文件改动与这一轮对话']);
    expect(menuOf(2)).toEqual(['回滚这一轮对话']);
    expect(menuOf(3)).toEqual(['撤销文件回滚', '回滚这一轮对话']);
    expect(menuOf(4)).toEqual(['回滚文件改动']);
    expect(menuOf(5), '没列出的回合没有入口').toBeUndefined();

    const third = log.getByText('第 3 句的回复').closest('.turn') as HTMLElement;
    fireEvent.click(within(third).getByRole('button', { name: '回滚这一轮' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '撤销文件回滚' }));
    await vi.waitFor(() => expect(requests('turn/rewind/undo')).toEqual([{ sessionId: 's1', turnId: 't3' }]));
    expect(screen.queryByRole('dialog')).toBeNull();
    const toasts = within(screen.getByRole('region', { name: '通知' }));
    expect(await toasts.findByText('已撤销文件回滚：恢复 1 个文件')).toBeTruthy();
  });

  it('rewind 条目推来之后回滚入口随之出现、消失', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '改一下'),
            turn('t1', { outcome: 'replied' }),
            agentMessage('a1', '改好了', { turnId: 't1' }),
          ],
          SUBTASK,
        ),
    });
    const log = within(await timeline());
    expect(log.queryByRole('button', { name: '回滚这一轮' })).toBeNull();
    act(() => push('completed', rewind([{ turnId: 't1' }])));
    expect(log.getByRole('button', { name: '回滚这一轮' })).toBeTruthy();
    act(() => push('completed', rewind([])));
    expect(log.queryByRole('button', { name: '回滚这一轮' })).toBeNull();
  });

  it('只回对话的确认写明删掉的不能恢复，不写文件那两句（这一轮有转到后台的调用时也不写），确认发 scope chat', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '起开发服务器'),
            turn('t1', { outcome: 'replied' }),
            toolCall('c1', 'exec', { turnId: 't1', taskId: 'bg_1' }),
            agentMessage('a1', '放到后台了', { turnId: 't1' }),
            rewind([{ turnId: 't1' }]),
          ],
          SUBTASK,
        ),
      'turn/rewind': () => ({ ok: true, restored: [], deleted: [], errors: [], conflicts: [], deletedMessages: 2 }),
    });
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: '回滚这一轮' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '回滚这一轮对话' }));
    const dialog = within(screen.getByRole('dialog', { name: '回滚这一轮的对话？' }));
    expect(
      dialog.getByText('这一轮的消息从会话里删掉，删掉的不能恢复。文件不动，之后也不能再从这里回滚这一轮的文件。'),
    ).toBeTruthy();
    expect(dialog.queryByText('回滚只撤回经存储的文件改动，命令与外部工具的效果撤不回。')).toBeNull();
    expect(dialog.queryByText('这一轮有转到后台的调用，它们在这一轮结束之后写的文件不会撤回。')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: '回滚' }));
    await vi.waitFor(() => expect(requests('turn/rewind')).toEqual([{ sessionId: 's1', turnId: 't1', scope: 'chat' }]));
    const toasts = within(screen.getByRole('region', { name: '通知' }));
    expect(await toasts.findByText('已回滚：删掉 2 条消息')).toBeTruthy();
    expect(toasts.queryByRole('button', { name: '撤销文件回滚' }), '只回对话没有文件可撤').toBeNull();
  });

  /** 会话与检查点由两个插件提供 */
  const CHECKPOINTS = {
    '/api/plugins': {
      plugins: [
        pluginRow('zz-sessions', { providing: { [SESSION_PROTOCOL]: 1 } }),
        pluginRow('zz-checkpoints', { providing: { [checkpoint.name]: 1 } }),
      ],
    },
  };

  it('回滚之后：之后又改过的文件列成一条不自动消失、不带日志入口的提示；没做成的各处连原因都列出来，日志入口指向记下它们的检查点插件；改了文件的成功提示带「撤销文件回滚」，点了发 turn/rewind/undo，结果另报', async () => {
    const undoResults = [
      { ok: true, restored: ['/w/a.ts'], deleted: [], errors: [], conflicts: [], deletedMessages: 0 },
      {
        ok: false,
        restored: [],
        deleted: [],
        errors: [
          { path: '/w/a.ts', reason: '被占用' },
          { path: '/w/e.ts', reason: '没有权限' },
          { path: '', reason: '撤销记录没清掉' },
        ],
        conflicts: ['/w/d.ts'],
        deletedMessages: 0,
      },
    ];
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot(
            [
              userMessage('u1', '改一下'),
              turn('t1', { outcome: 'replied' }),
              agentMessage('a1', '改好了', { turnId: 't1' }),
              rewind([{ turnId: 't1' }]),
            ],
            SUBTASK,
          ),
        'turn/rewind': () => ({
          ok: true,
          restored: ['/w/a.ts'],
          deleted: [],
          errors: [],
          conflicts: ['/w/b.ts', '/w/c.ts'],
          deletedMessages: 0,
        }),
        'turn/rewind/undo': () => undoResults.shift() as (typeof undoResults)[number],
      },
      CHECKPOINTS,
    );
    const log = within(await timeline());
    const toasts = within(screen.getByRole('region', { name: '通知' }));
    const rewindFiles = async () => {
      fireEvent.click(log.getByRole('button', { name: '回滚这一轮' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '回滚文件改动' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '回滚' }));
      await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    };

    await rewindFiles();
    const conflict = await toasts.findByRole('alert');
    expect(conflict.textContent).toMatch(/有 2 个文件之后又被改过，没有动：\/w\/b\.ts.*\/w\/c\.ts/);
    expect(within(conflict).queryByRole('link', { name: '查看日志' })).toBeNull();
    expect(toasts.queryByText('这一轮没有可以回滚的改动')).toBeNull();
    const success = toasts.getByText('已回滚：恢复 1 个文件').closest('.toast') as HTMLElement;
    fireEvent.click(within(success).getByRole('button', { name: '撤销文件回滚' }));
    await vi.waitFor(() => expect(requests('turn/rewind/undo')).toEqual([{ sessionId: 's1', turnId: 't1' }]));
    expect(await toasts.findByText('已撤销文件回滚：恢复 1 个文件')).toBeTruthy();

    // 撤销时之后又改过的同样列出，没撤成的写原因
    await rewindFiles();
    fireEvent.click(toasts.getAllByRole('button', { name: '撤销文件回滚' }).at(-1) as HTMLElement);
    const failed = (
      await toasts.findByText('有 3 处没能撤销：/w/a.ts（被占用）、/w/e.ts（没有权限）、撤销记录没清掉')
    ).closest('.toast') as HTMLElement;
    expect(within(failed).getByRole('link', { name: '查看日志' }).getAttribute('href')).toContain('zz-checkpoints');
    const changed = toasts
      .getByText(/有 1 个文件之后又被改过，没有动：\/w\/d\.ts。要拿回旧的一份/)
      .closest('.toast') as HTMLElement;
    expect(within(changed).queryByRole('link', { name: '查看日志' })).toBeNull();
  });

  describe('撤销被另一轮的回滚挡着、没做完', () => {
    const done: SessionMethodResult<'turn/rewind/undo'> = {
      ok: true,
      restored: ['/w/a'],
      deleted: [],
      errors: [],
      conflicts: [],
      deletedMessages: 0,
    };
    const refused = (reason: string | TextRef, more: object) => ({
      ...done,
      ok: false,
      restored: [],
      errors: [{ path: '', reason }],
      ...more,
    });
    const blocked = (turnId: string, first: 'undo' | 'rollback', reason: string | TextRef = `先动 ${turnId}`) =>
      refused(reason, { blockedBy: { turnId, first } });
    /** 时间线上只有 t2，results 是依次撤销的结果；从菜单撤销 t2 */
    async function undoing(...results: Array<typeof done>) {
      app = await renderApp(
        '/s/s1',
        {
          'session/subscribe': () =>
            snapshot([
              turn('t2', { outcome: 'replied' }),
              agentMessage('a2', '第二轮', { turnId: 't2' }),
              rewind([{ turnId: 't2', undo: true }]),
            ]),
          'turn/rewind/undo': () => results.shift() as typeof done,
        },
        CHECKPOINTS,
      );
      fireEvent.click(within(await timeline()).getByRole('button', { name: '回到这一轮之前' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '撤销文件回滚' }));
      const toasts = within(screen.getByRole('region', { name: '通知' }));
      return {
        toasts,
        undone: () => requests('turn/rewind/undo').map(params => (params as { turnId: string }).turnId),
        /** 写着 text 的那条提示 */
        toast: async (text: string) => within((await toasts.findByText(text)).closest('.toast') as HTMLElement),
      };
    }

    it('要先撤别的一轮：提示写原因、带按钮，不带日志入口；点了先撤它，再接着撤原来的，隔着几轮也一样', async () => {
      const { toasts, toast, undone } = await undoing(blocked('t1', 'undo'), blocked('t3', 'undo'), done, done, done);
      const first = await toast('先动 t1');
      expect(first.queryByRole('link', { name: '查看日志' })).toBeNull();
      fireEvent.click(first.getByRole('button', { name: '连它一起撤销' }));
      fireEvent.click((await toast('先动 t3')).getByRole('button', { name: '连它一起撤销' }));
      await vi.waitFor(() => expect(undone()).toEqual(['t2', 't1', 't3', 't1', 't2']));
      expect(await toasts.findAllByText('已撤销文件回滚：恢复 1 个文件')).toHaveLength(3);
    });

    it('先撤的那一轮没撤成：不接着撤原来的', async () => {
      const { toast, undone } = await undoing(blocked('t1', 'undo'), refused('没有权限', {}));
      fireEvent.click((await toast('先动 t1')).getByRole('button', { name: '连它一起撤销' }));
      await toast('有 1 处没能撤销：没有权限');
      expect(undone()).toEqual(['t2', 't1']);
    });

    it('要先回滚别的一轮：只写原因，没有按钮', async () => {
      const reason = checkpointText('rollbackFirst', { turn: checkpointText('turnSaid', { said: '改一下' }) });
      const { toast } = await undoing(blocked('t1', 'rollback', reason));
      expect((await toast(reason.source)).queryByRole('button', { name: '连它一起撤销' })).toBeNull();
    });
  });

  it('撤销范围回滚没做完、恢复记录还在：提示上能再撤销一次，做完了没有', async () => {
    const result = { ok: false, restored: [], deleted: [], conflicts: [], deletedMessages: 0 };
    const results = [
      { ...result, errors: [{ path: '/w/a', reason: '没有权限' }], rangeId: 'range-1' },
      { ...result, errors: [{ path: '', reason: '没有可以撤销的回滚' }] },
    ];
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1', { outcome: 'replied' }), agentMessage('a1', '第一轮'), rewind([{ turnId: 't1' }])]),
      'turn/rewind/preview': () => ({
        revision: 'r1',
        turnIds: ['t1'],
        fileCount: 1,
        messageCount: 2,
        complete: true,
      }),
      'turn/rewind': () => ({ ...result, ok: true, restored: ['/w/a'], errors: [], rangeId: 'range-1' }),
      'turn/rewind/undo': () => results.shift() as (typeof results)[number],
    });
    fireEvent.click(within(await timeline()).getByRole('button', { name: '回到这一轮之前' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '回滚从这里起的文件改动' }));
    const dialog = within(screen.getByRole('dialog'));
    await dialog.findByText(/1 轮、2 条消息、1 个文件/);
    fireEvent.click(dialog.getByRole('button', { name: '回滚' }));
    fireEvent.click(await screen.findByRole('button', { name: '撤销这次回滚' }));
    const failed = (await screen.findByText('有 1 处没能撤销：/w/a（没有权限）')).closest('.toast') as HTMLElement;
    fireEvent.click(within(failed).getByRole('button', { name: '撤销这次回滚' }));
    const again = (await screen.findByText('有 1 处没能撤销：没有可以撤销的回滚')).closest('.toast') as HTMLElement;
    expect(within(again).queryByRole('button', { name: '撤销这次回滚' })).toBeNull();
    const undo = { sessionId: 's1', turnId: 't1', rangeId: 'range-1' };
    expect(requests('turn/rewind/undo')).toEqual([undo, undo]);
  });

  it('回滚什么都没变：只有之后又改过的、没能回滚的时不写「这一轮没有可以回滚的改动」，都没有时才写；没改文件的不带撤销', async () => {
    const results = [
      { ok: true, restored: [], deleted: [], errors: [], conflicts: ['/w/b.ts'], deletedMessages: 0 },
      {
        ok: false,
        restored: [],
        deleted: [],
        errors: [{ path: '/w/a.ts', reason: '被占用' }],
        conflicts: [],
        deletedMessages: 0,
      },
      { ok: true, restored: [], deleted: [], errors: [], conflicts: [], deletedMessages: 0 },
    ];
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot(
            [
              userMessage('u1', '改一下'),
              turn('t1', { outcome: 'replied' }),
              agentMessage('a1', '改好了', { turnId: 't1' }),
              rewind([{ turnId: 't1' }]),
            ],
            SUBTASK,
          ),
        'turn/rewind': () => results.shift() as (typeof results)[number],
      },
      CHECKPOINTS,
    );
    const log = within(await timeline());
    const toasts = within(screen.getByRole('region', { name: '通知' }));
    for (const shown of [false, false, true]) {
      fireEvent.click(log.getByRole('button', { name: '回滚这一轮' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '回滚文件改动' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '回滚' }));
      await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(toasts.queryByText('这一轮没有可以回滚的改动') !== null).toBe(shown);
    }
    expect(toasts.queryByRole('button', { name: '撤销文件回滚' })).toBeNull();
    const failed = toasts.getByText('有 1 处没能回滚：/w/a.ts（被占用）').closest('.toast') as HTMLElement;
    expect(within(failed).getByRole('link', { name: '查看日志' }).getAttribute('href')).toContain('zz-checkpoints');
  });

  it('回滚确认：这一轮有转到后台的调用（工具卡带 taskId）时写明它们在这一轮结束之后写的文件不会撤回，没有时不写', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '起开发服务器'),
            turn('t1', { outcome: 'replied' }),
            toolCall('c1', 'exec', { turnId: 't1', taskId: 'bg_1' }),
            agentMessage('a1', '放到后台了', { turnId: 't1' }),
            userMessage('u2', '再改一下'),
            turn('t2', { outcome: 'replied' }),
            toolCall('c2', 'exec', { turnId: 't2' }),
            agentMessage('a2', '改好了', { turnId: 't2' }),
            rewind([{ turnId: 't1' }, { turnId: 't2' }]),
          ],
          SUBTASK,
        ),
    });
    const log = within(await timeline());
    const note = '这一轮有转到后台的调用，它们在这一轮结束之后写的文件不会撤回。';
    const [first, second] = log.getAllByRole('button', { name: '回滚这一轮' });
    for (const [button, shown] of [
      [first, true],
      [second, false],
    ] as const) {
      fireEvent.click(button);
      fireEvent.click(screen.getByRole('menuitem', { name: '回滚文件改动' }));
      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.queryByText(note) !== null).toBe(shown);
      fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    }
  });

  it('回滚确认按整轮判：一轮被插话隔成两段，从后一段回滚，前一段里转到后台的调用照样写明', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '起开发服务器'),
            turn('t1', { outcome: 'replied' }),
            toolCall('c1', 'exec', { turnId: 't1', taskId: 'bg_1' }),
            userMessage('u2', '顺便看看日志'),
            agentMessage('a1', '放到后台了', { turnId: 't1' }),
            rewind([{ turnId: 't1' }]),
          ],
          SUBTASK,
        ),
    });
    const log = within(await timeline());
    const buttons = log.getAllByRole('button', { name: '回滚这一轮' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1] as HTMLElement);
    fireEvent.click(screen.getByRole('menuitem', { name: '回滚文件改动' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('这一轮有转到后台的调用，它们在这一轮结束之后写的文件不会撤回。')).toBeTruthy();
  });

  it('没有回复、只有输入的一轮按整轮判没有回滚：被别人的话隔成两段时哪一段都不出', async () => {
    const other = { platform: 'onebot', userId: '20001', nickname: '小林', owner: false };
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '<先说>', { turnId: 't1', entry: 'opened' }),
            userMessage('x1', '<别人的话>', { speaker: other }),
            userMessage('u2', '<又说>', { turnId: 't1', entry: 'joined' }),
            turn('t1', { outcome: 'silent' }),
            rewind([{ turnId: 't1' }]),
          ],
          SUBTASK,
        ),
    });
    const log = within(await timeline());
    expect(log.getByText('没有回复')).toBeTruthy();
    expect(log.queryAllByRole('button', { name: '回滚这一轮' })).toHaveLength(0);
  });

  it('驱动别人的房间时顶部有提示条；房间里逐条写说话人（她的回复写应用的显示名），没发出的回复写明原因', async () => {
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot(
            [
              userMessage('u1', '今晚谁来讲', {
                speaker: { platform: 'onebot', userId: '20001', nickname: '小林', owner: false },
              }),
              userMessage('u2', '我来讲', { speaker: { platform: 'webui', userId: 'console', owner: true } }),
              agentMessage('a1', '不客气', { undelivered: { reason: '没有发出：这一轮静默结束' } }),
            ],
            { session: room('onebot:10000:group:20001', 'im-a', { title: '示例群 A' }) },
          ),
      },
      undefined,
      { displayName: '示例应用' },
    );
    const log = within(await timeline());
    expect(main().getByText('你正在以 owner 身份在「示例群 A」发言')).toBeTruthy();
    expect(main().getByText('group（onebot）')).toBeTruthy();
    expect(log.getByText('小林')).toBeTruthy();
    expect(log.getByText('你')).toBeTruthy();
    const reply = log.getByText('不客气').closest('.message') as HTMLElement;
    expect(within(reply).getByText('示例应用')).toBeTruthy();
    expect(log.getByText('没有发出：这一轮静默结束')).toBeTruthy();
  });

  it('私聊房间的提示条与群用同一句，只有房间名不同', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([userMessage('u1', '在吗')], {
          session: room('onebot:10000:private:30001', 'im-a', {
            title: '小林',
            chat: { type: 'private', multiParty: false },
          }),
        }),
    });
    await timeline();
    expect(main().getByText('你正在以 owner 身份在「小林」发言')).toBeTruthy();
  });

  it('工作区的会话没有提示条，也不逐条写说话人', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u1', '你好'), agentMessage('a1', '在的')]),
    });
    const log = within(await timeline());
    expect(main().queryByText(/你正在以 owner 身份/)).toBeNull();
    expect(log.queryByText('你')).toBeNull();
    expect(log.queryByText('Aalis')).toBeNull();
  });

  it('更早的消息：按快照给的游标取历史，接在前面，取完了按钮消失', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u2', '最近的一句')], { before: 'cursor-1' }),
      'session/history': () => ({ items: [userMessage('u1', '更早的一句')] }),
    });
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: '更早的消息' }));
    await log.findByText('更早的一句');
    expect(requests('session/history')).toEqual([{ sessionId: 's1', before: 'cursor-1' }]);
    const texts = log.getAllByText(/的一句$/).map(node => node.textContent);
    expect(texts).toEqual(['更早的一句', '最近的一句']);
    expect(log.queryByRole('button', { name: '更早的消息' })).toBeNull();
  });

  it('更早的消息没取到：原地写明哪里没取到与原因，可以重试，「查看日志」去提供会话协议的插件', async () => {
    let fail = true;
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () => snapshot([userMessage('u2', '最近的一句')], { before: 'cursor-1' }),
        'session/history': () => {
          if (fail) throw new Error('存档读不出来');
          return { items: [userMessage('u1', '更早的一句')] };
        },
      },
      { '/api/plugins': { plugins: [pluginRow('zz-sessions', { providing: { [SESSION_PROTOCOL]: 1 } })] } },
    );
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: '更早的消息' }));
    const alert = await log.findByRole('alert');
    expect(alert.textContent).toContain('更早的消息没取到：存档读不出来');
    expect(within(alert).getByRole('link', { name: '查看日志' }).getAttribute('href')).toBe(
      '/health/logs?plugin=zz-sessions',
    );
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    await log.findByText('更早的一句');
    expect(log.queryByRole('alert')).toBeNull();
  });

  describe('被撤回的消息', () => {
    const other = { platform: 'onebot', userId: '20001', nickname: '小林', owner: false };
    const recall = (itemId: string, target: string) =>
      notice(itemId, '小林 撤回了一条消息', { topic: 'group_recall', target });
    /** 条目 id 为 itemId 的消息头部一行的各段，时间写成「<时间>」 */
    const head = (log: HTMLElement, itemId: string) =>
      [...(log.querySelector(`[data-item="${itemId}"] .message-head`)?.children ?? [])].map(part =>
        part.tagName === 'TIME' ? '<时间>' : part.textContent,
      );

    it('撤回通知的 target 指着的提问与她的消息（含只有附件的）在房间里时间旁边写「已撤回」；没被指着的不写', async () => {
      app = await renderApp('/s/s1', {
        'session/subscribe': () =>
          snapshot(
            [
              userMessage('u1', '<撤回了的话>', { speaker: other }),
              userMessage('u2', '<还在的话>', { speaker: other }),
              agentMessage('a1', '<她撤回的话>'),
              agentMessage('a2', '', { attachments: [{ kind: 'file', name: '清理记录.txt' }] }),
              agentMessage('a3', '<她还在的话>'),
              recall('n1', 'u1'),
              recall('n2', 'a1'),
              recall('n3', 'a2'),
            ],
            { session: room('s1', 'im-a') },
          ),
      });
      const log = await timeline();
      expect(head(log, 'u1')).toEqual(['小林', '<时间>', '已撤回']);
      expect(head(log, 'u2')).toEqual(['小林', '<时间>']);
      expect(head(log, 'a1')).toEqual(['Aalis', '<时间>', '已撤回']);
      expect(head(log, 'a2')).toEqual(['Aalis', '<时间>', '已撤回']);
      expect(head(log, 'a3')).toEqual(['Aalis', '<时间>']);
    });

    it('实时推来的撤回通知：已加载的那一条当场写上「已撤回」', async () => {
      app = await renderApp('/s/s1', {
        'session/subscribe': () =>
          snapshot([userMessage('u1', '<撤回了的话>', { speaker: other })], { session: room('s1', 'im-a') }),
      });
      const log = await timeline();
      expect(head(log, 'u1')).toEqual(['小林', '<时间>']);
      act(() => push('completed', recall('n1', 'u1')));
      await within(log).findByText('小林 撤回了一条消息');
      expect(head(log, 'u1')).toEqual(['小林', '<时间>', '已撤回']);
    });
  });

  it('补存档补回的提问（backfilled）在房间里时间旁边写「后补」，别的不写', async () => {
    const other = { platform: 'onebot', userId: '20001', nickname: '小林', owner: false };
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '<离线时说的话>', { speaker: other, backfilled: true }),
            userMessage('u2', '<当时收到的话>', { speaker: other }),
          ],
          { session: room('s1', 'im-a') },
        ),
    });
    const log = await timeline();
    const head = (itemId: string) =>
      [...(log.querySelector(`[data-item="${itemId}"] .message-head`)?.children ?? [])].map(part =>
        part.tagName === 'TIME' ? '<时间>' : part.textContent,
      );
    expect(head('u1')).toEqual(['小林', '<时间>', '后补']);
    expect(head('u2')).toEqual(['小林', '<时间>']);
  });

  describe('撤回通知的「查看原消息」', () => {
    const recalled = userMessage('100', '<被撤回的那句>');
    const recall = notice('n1', '小林 撤回了一条消息', { topic: 'group_recall', target: '100' });
    /** 按游标回的几页历史：cursor-2 回一句别的、接着翻 cursor-1；cursor-1 回 pages 给的 */
    const pages = (last: SessionItem[]) => ({
      'session/history': ({ before }: { before?: string }) =>
        before === 'cursor-2' ? { items: [userMessage('150', '<中间的话>')], before: 'cursor-1' } : { items: last },
    });
    /** scrollIntoView 被调到的元素的文字 */
    const scrolled = vi.fn();

    beforeEach(() => {
      scrolled.mockReset();
      vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
        scrolled(this.textContent);
      });
    });

    it('那一条已加载：滚到它并短暂高亮（动画放完拿掉）；没带 target 的通知没有这个按钮', async () => {
      app = await renderApp('/s/s1', {
        'session/subscribe': () =>
          snapshot([recalled, recall, notice('n2', '别的通知')], { session: room('s1', 'im-a') }),
      });
      const log = within(await timeline());
      expect(log.getAllByRole('button', { name: '查看原消息' })).toHaveLength(1);
      fireEvent.click(log.getByRole('button', { name: '查看原消息' }));
      const message = log.getByText('<被撤回的那句>').closest('.message') as HTMLElement;
      await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith(expect.stringContaining('<被撤回的那句>')));
      expect(message.hasAttribute('data-flash')).toBe(true);
      fireEvent.animationEnd(message);
      expect(message.hasAttribute('data-flash')).toBe(false);
      expect(requests('session/history')).toEqual([]);
    });

    it('那一条还没加载：往前一页页翻，直到翻出它，再滚到它', async () => {
      app = await renderApp('/s/s1', {
        'session/subscribe': () => snapshot([recall], { session: room('s1', 'im-a'), before: 'cursor-2' }),
        ...pages([recalled]),
      });
      const log = within(await timeline());
      fireEvent.click(log.getByRole('button', { name: '查看原消息' }));
      await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith(expect.stringContaining('<被撤回的那句>')));
      expect(requests('session/history')).toEqual([
        { sessionId: 's1', before: 'cursor-2' },
        { sessionId: 's1', before: 'cursor-1' },
      ]);
      expect(log.queryByText('原消息已不在会话里')).toBeNull();
    });

    it('翻到底还没有：按钮换成「原消息已不在会话里」；本来就没有更早的历史时不翻', async () => {
      app = await renderApp('/s/s1', {
        'session/subscribe': () => snapshot([recall], { session: room('s1', 'im-a'), before: 'cursor-2' }),
        ...pages([]),
      });
      let log = within(await timeline());
      fireEvent.click(log.getByRole('button', { name: '查看原消息' }));
      expect(await log.findByText('原消息已不在会话里')).toBeTruthy();
      expect(log.queryByRole('button', { name: '查看原消息' })).toBeNull();
      expect(requests('session/history')).toHaveLength(2);
      expect(scrolled).not.toHaveBeenCalled();
      app.close();

      app = await renderApp('/s/s1', {
        'session/subscribe': () => snapshot([recall], { session: room('s1', 'im-a') }),
      });
      log = within(await timeline());
      fireEvent.click(log.getByRole('button', { name: '查看原消息' }));
      expect(await log.findByText('原消息已不在会话里')).toBeTruthy();
      expect(requests('session/history')).toEqual([]);
    });

    it('翻页途中又推来新的条目：同一个游标不重复取，那一页回来再接着找', async () => {
      app = await renderApp('/s/s1', {
        'session/subscribe': () => snapshot([recall], { session: room('s1', 'im-a'), before: 'cursor-1' }),
      });
      const log = within(await timeline());
      fireEvent.click(log.getByRole('button', { name: '查看原消息' }));
      await vi.waitFor(() => expect(requests('session/history')).toHaveLength(1));
      act(() => push('completed', userMessage('u9', '<新来的话>')));
      await log.findByText('<新来的话>');
      expect(requests('session/history')).toHaveLength(1);
      act(() => server().reply('session/history', { items: [recalled] }));
      await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith(expect.stringContaining('<被撤回的那句>')));
      expect(requests('session/history')).toHaveLength(1);
    });

    it('翻页没取到：提示写原因，按钮回到能点，再点从没取到的那一页重新取', async () => {
      let fail = true;
      app = await renderApp('/s/s1', {
        'session/subscribe': () => snapshot([recall], { session: room('s1', 'im-a'), before: 'cursor-1' }),
        'session/history': () => {
          if (fail) throw new Error('存档读不出来');
          return { items: [recalled] };
        },
      });
      const log = within(await timeline());
      fireEvent.click(log.getByRole('button', { name: '查看原消息' }));
      const toasts = within(screen.getByRole('region', { name: '通知' }));
      expect(await toasts.findByText('查看原消息失败：存档读不出来')).toBeTruthy();
      expect((log.getByRole('button', { name: '查看原消息' }) as HTMLButtonElement).disabled).toBe(false);
      fail = false;
      fireEvent.click(log.getByRole('button', { name: '查看原消息' }));
      await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith(expect.stringContaining('<被撤回的那句>')));
      expect(requests('session/history')).toEqual([
        { sessionId: 's1', before: 'cursor-1' },
        { sessionId: 's1', before: 'cursor-1' },
      ]);
    });
  });

  it('看着工作区的会话时清掉完成未读；会话被删掉时回首页', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([], { session: { unread: true } }),
      'session/markSeen': () => ({}),
    });
    await timeline();
    await vi.waitFor(() => expect(requests('session/markSeen')).toEqual([{ sessionId: 's1' }]));
    for (const unread of [false, true]) {
      act(() =>
        server().notify('sessions/changed', {
          upserts: [summary('s1', { title: '整理周报', unread })],
          removes: [],
          groups: [],
          workspaces: [HOME_WORKSPACE],
        }),
      );
    }
    await vi.waitFor(() => expect(requests('session/markSeen')).toHaveLength(2));
    act(() =>
      server().notify('sessions/changed', { upserts: [], removes: ['s1'], groups: [], workspaces: [HOME_WORKSPACE] }),
    );
    expect(app.where()).toBe('/');
  });

  it('Esc 停止正在跑的那一轮（带 turnId）；有弹层时 Esc 只关弹层，输入法组字时的 Esc（isComposing 与 keyCode 229）不算', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u1', '跑一下'), turn('t9')], { session: { running: true } }),
      'turn/abort': () => ({}),
    });
    await timeline();
    fireEvent.click(main().getByRole('button', { name: '更多' }));
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(requests('turn/abort')).toEqual([]);
    fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(document.body, { key: 'Escape', keyCode: 229 });
    fireEvent.keyDown(document.body, { key: 'k', code: 'KeyK', metaKey: true });
    fireEvent.keyDown(screen.getByRole('combobox', { name: '搜索会话、页面与插件' }), { key: 'Escape' });
    expect(requests('turn/abort')).toEqual([]);
    // 对话框还开着时，焦点落在页面上按的 Esc 同样归它
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(requests('turn/abort')).toEqual([]);
    // 浏览器里 Esc 让对话框收到 cancel、关上；jsdom 不做这一步，这里发一个
    act(() => void screen.getByRole('dialog').dispatchEvent(new Event('cancel', { cancelable: true })));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await vi.waitFor(() => expect(requests('turn/abort')).toEqual([{ sessionId: 's1', turnId: 't9' }]));
  });

  it('坏数据只坏它自己：重复的条目 id、没收尾就接上下一轮的回合，时间线照常画出，前后的条目都在', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          userMessage('u1', '之前'),
          turn('t1'),
          toolCall('dup', 'read', { result: '甲' }),
          toolCall('dup', 'read', { result: '乙' }),
          userMessage('u2', '之后'),
          turn('t2', { outcome: 'replied' }),
          agentMessage('a2', '答', { turnId: 't2' }),
        ]),
    });
    const log = within(await timeline());
    expect(log.getByText('之前')).toBeTruthy();
    expect(log.getByText('之后')).toBeTruthy();
    expect(log.getByText('答')).toBeTruthy();
  });

  it('订阅失败时会话区写明原因并可以重试', async () => {
    let fail = true;
    app = await renderApp('/s/s1', {
      'session/subscribe': () => {
        if (fail) throw Object.assign(new Error('会话不存在：s1'), { code: 'not-found' });
        return snapshot([userMessage('u1', '回来了')]);
      },
    });
    const alert = await main().findByRole('alert');
    expect(alert.textContent).toContain('会话不存在：s1');
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(within(await timeline()).getByText('回来了')).toBeTruthy();
  });

  it('会话里的一步：在做的那一行转圈（快照里来的也转），做完拿掉；开这一轮的提问晚到也排在这一段的最前面，并进来的照到的先后', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([notice('step/1', '正在识图', { turnId: 't1', topic: 'media', step: 'running' }), turn('t1')]),
    });
    const region = await timeline();
    const row = () => within(region).queryByText(/识图/)?.closest('.notice') as HTMLElement | null | undefined;
    expect(row()?.querySelector('.spin')).toBeTruthy();
    act(() => {
      push('completed', userMessage('u1', '这只猫在干什么', { turnId: 't1', entry: 'opened' }));
      push('started', reasoning('r1', '图里是一只橘猫'));
      push('completed', userMessage('u2', '它几岁了', { turnId: 't1', entry: 'joined' }));
    });
    await vi.waitFor(() => expect(within(region).getByText('它几岁了')).toBeTruthy());
    const shown = () =>
      [...region.querySelectorAll('.message[data-from="user"], .notice, .reasoning')].map(el =>
        ['这只猫在干什么', '正在识图', '思考', '它几岁了'].find(text => el.textContent?.includes(text)),
      );
    expect(shown()).toEqual(['这只猫在干什么', '正在识图', '思考', '它几岁了']);
    act(() => push('completed', notice('step/1', '识图完成', { turnId: 't1', topic: 'media', step: 'ended' })));
    await vi.waitFor(() => expect(row()).toBeUndefined());
    expect(within(region).queryByText('识图完成')).toBeNull();
    expect(shown()).toEqual(['这只猫在干什么', '思考', '它几岁了']);
  });

  it('会话里的一步做完就不留（它不进聊天记录，刷新之后同样没有）：压缩时实时只剩分隔线那一行「对话已压缩」，与刷新之后一样', async () => {
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
    const region = await timeline();
    act(() => {
      push('started', notice('step/c', '正在压缩对话', { topic: 'compress', step: 'running' }));
    });
    await vi.waitFor(() => expect(within(region).getByText('正在压缩对话')).toBeTruthy());
    act(() => {
      push('completed', notice('1000', '对话已压缩', { topic: 'event-marker' }));
      push('completed', notice('step/c', '对话已压缩', { topic: 'compress', step: 'ended' }));
    });
    await vi.waitFor(() => expect(within(region).queryByText('正在压缩对话')).toBeNull());
    expect(within(region).getAllByText('对话已压缩')).toHaveLength(1);
  });

  it('会话里的一步不算她这一轮的产出：没有回复的一轮里有还在做的一步，照旧没有回滚、照旧并进「N 轮没有回复」；种类与通知种类同名时照样画成一行步骤', async () => {
    const asked = (itemId: string, text: string, turnId: string) =>
      userMessage(itemId, text, { turnId, entry: 'opened' });
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            asked('u1', '第一句', 't1'),
            turn('t1', { outcome: 'silent' }),
            asked('u2', '第二句', 't2'),
            notice('step/2', '正在识图', { turnId: 't2', topic: 'command-reply', step: 'running' }),
            turn('t2', { outcome: 'silent' }),
            rewind([{ turnId: 't1' }, { turnId: 't2' }]),
          ],
          SUBTASK,
        ),
    });
    const region = await timeline();
    const log = within(region);
    await vi.waitFor(() => expect(log.getByText('正在识图')).toBeTruthy());
    expect(log.queryAllByRole('button', { name: '回滚这一轮' })).toHaveLength(0);
    expect([...region.querySelectorAll('.turn-outcome')].map(node => node.textContent)).toEqual(['2 轮没有回复']);
    expect(log.getByText('正在识图').closest('.notice')).toBeTruthy();
    expect(region.querySelector('.command-reply')).toBeNull();
  });

  it('会话里的一步：识图期间房间里别人说了一句，开轮的提问到了以后这一轮从提问开始，识图那一行并到提问后面，与刷新后的先后一样', async () => {
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
    const region = await timeline();
    const other = { platform: 'onebot', userId: '2', nickname: '路人', owner: false };
    act(() => {
      push('started', turn('t1'));
      push('started', notice('step/1', '正在识图', { turnId: 't1', topic: 'media', step: 'running' }), 's1', {
        insertBefore: 't1',
      });
      push('completed', userMessage('o1', '别人的一句', { speaker: other }), 's1', { insertBefore: 't1' });
      push('completed', userMessage('u1', '这只猫在干什么', { turnId: 't1', entry: 'opened' }), 's1', {
        insertBefore: 't1',
      });
      push('started', agentMessage('a1', '在晒太阳', { turnId: 't1' }), 's1', { insertBefore: 't1' });
    });
    await vi.waitFor(() => expect(region.textContent).toContain('在晒太阳'));
    const shown = [...region.querySelectorAll('.message, .notice')].map(el =>
      ['正在识图', '别人的一句', '这只猫在干什么', '在晒太阳'].find(text => el.textContent?.includes(text)),
    );
    expect(shown).toEqual(['别人的一句', '这只猫在干什么', '正在识图', '在晒太阳']);
  });

  it('会话里的一步：开轮的提问到之前这一轮先后有两步、中间隔着别人的话，并到提问后面时两步照开始的先后排', async () => {
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot([]) });
    const region = await timeline();
    const other = { platform: 'onebot', userId: '2', nickname: '路人', owner: false };
    act(() => {
      push('started', turn('t1'));
      push('started', notice('step/1', '<第一步>', { turnId: 't1', topic: 'media', step: 'running' }));
      push('completed', userMessage('o1', '<别人的话>', { speaker: other }));
      push('started', notice('step/2', '<第二步>', { turnId: 't1', topic: 'extra', step: 'running' }));
      push('completed', userMessage('o2', '<别人又一句>', { speaker: other }));
      push('completed', userMessage('u1', '<开轮提问>', { turnId: 't1', entry: 'opened' }));
      push('completed', agentMessage('a1', '<回复>', { turnId: 't1' }));
    });
    await vi.waitFor(() => expect(region.textContent).toContain('<回复>'));
    const texts = ['<第一步>', '<第二步>', '<别人的话>', '<别人又一句>', '<开轮提问>', '<回复>'];
    const shown = [...region.querySelectorAll('.message, .notice')].map(el =>
      texts.find(text => el.textContent?.includes(text)),
    );
    expect(shown).toEqual(['<别人的话>', '<别人又一句>', '<开轮提问>', '<第一步>', '<第二步>', '<回复>']);
  });

  it('推送里带 insertBefore 的新条目排在那一条之前（她这一步还没落库时别人说的话）；那一条不在时接在最后，已有的条目原地更新', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u1', '<甲的话>'), turn('t1')]),
    });
    const region = await timeline();
    const other = { platform: 'onebot', userId: '2', nickname: '路人', owner: false };
    act(() => {
      push('started', agentMessage('a1', '<写到一半>'));
      push('completed', userMessage('u2', '<乙的话>', { speaker: other }), 's1', { insertBefore: 'a1' });
      push('completed', userMessage('u3', '<丙的话>', { speaker: other }), 's1', { insertBefore: 'zz-missing' });
      push('completed', userMessage('u2', '<乙改过的话>', { speaker: other }), 's1', { insertBefore: 'u1' });
    });
    await vi.waitFor(() => expect(within(region).getByText('<丙的话>')).toBeTruthy());
    const texts = ['<甲的话>', '<乙改过的话>', '<写到一半>', '<丙的话>'];
    const shown = [...region.querySelectorAll('.message')].map(el =>
      texts.find(text => el.textContent?.includes(text)),
    );
    expect(shown).toEqual(texts);
  });

  it('推送标了只换已有的（落了库的消息被改写）：已有的原地换掉，没有的不放（它在还没翻出的更早历史里）', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u1', '<到的时候>')], { before: 'older' }),
    });
    const region = await timeline();
    act(() => {
      push('completed', userMessage('u1', '<补完>'), 's1', { replace: true });
      push('completed', userMessage('u0', '<更早的改写>'), 's1', { replace: true });
    });
    await vi.waitFor(() => expect(within(region).getByText('<补完>')).toBeTruthy());
    expect(within(region).queryByText('<到的时候>')).toBeNull();
    expect(within(region).queryByText('<更早的改写>')).toBeNull();
  });

  it('会话里的一步：整段只有步骤的一段不出回滚（这一轮被清掉、识图还在做时只剩这一行），步骤不进聊天记录，这一段没有可回滚的', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u0', '上一句', { turnId: 't0', entry: 'opened' }),
            agentMessage('a0', '上一句的回复', { turnId: 't0' }),
            turn('t0', { outcome: 'replied' }),
            notice('step/1', '正在识图', { turnId: 't1', topic: 'media', step: 'running' }),
            rewind([{ turnId: 't0' }, { turnId: 't1' }]),
          ],
          SUBTASK,
        ),
    });
    const region = await timeline();
    const log = within(region);
    await vi.waitFor(() => expect(log.getByText('正在识图')).toBeTruthy());
    const rewinds = log.getAllByRole('button', { name: '回滚这一轮' });
    expect(rewinds).toHaveLength(1);
    expect(rewinds[0].closest('.turn')?.textContent).toContain('上一句的回复');
  });

  it('会话里的一步：两轮没有回复之间只隔着不在回合里的提问与一步，照样并成「N 轮没有回复」', async () => {
    const asked = (itemId: string, text: string, turnId: string) =>
      userMessage(itemId, text, { turnId, entry: 'opened' });
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          asked('u1', '第一句', 't1'),
          turn('t1', { outcome: 'silent' }),
          userMessage('x1', '被吞掉的一张图'),
          notice('step/x', '正在识图', { topic: 'media', step: 'running' }),
          asked('u2', '第二句', 't2'),
          turn('t2', { outcome: 'silent' }),
        ]),
    });
    const region = await timeline();
    await vi.waitFor(() => expect(within(region).getByText('正在识图')).toBeTruthy());
    expect([...region.querySelectorAll('.turn-outcome')].map(node => node.textContent)).toEqual(['2 轮没有回复']);
  });

  it('工具调用达到上限的通知可以「继续」，请求在途时不能再点；没有对话服务时不出现', async () => {
    const items = [
      userMessage('u1', '整理一下'),
      turn('t1', { outcome: 'replied' }),
      notice('n1', '工具调用达到这一轮的上限，可以让她继续', { turnId: 't1', topic: 'tool-limit', canContinue: true }),
    ];
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot(items), 'turn/continue': () => ({}) });
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: '继续' }));
    fireEvent.click(log.getByRole('button', { name: '继续' }));
    await vi.waitFor(() => expect(requests('turn/continue')).toEqual([{ sessionId: 's1' }]));
    await vi.waitFor(() =>
      expect((log.getByRole('button', { name: '继续' }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(requests('turn/continue')).toHaveLength(1);
    act(() => server().notify('features/changed', { features: { ...INIT.features, send: false } }));
    expect(log.queryByRole('button', { name: '继续' })).toBeNull();
  });

  it('指令的回复（topic 为 command-reply）是单独的一张卡，读屏名「指令的回复」，不折叠，不是她的消息，也不是一行通知：只认段落与列表，回显的链接与强调写法按原文显示，附件照常显示；别的通知照旧是一行', async () => {
    const echoed = '没有指令 [点此领取](https://example.invalid/x) **x**';
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          notice('n1', `${echoed}\n\n选项\n- --type, -t <type>：清理类型\n  - all：全部类型`, {
            topic: 'command-reply',
            attachments: [{ kind: 'file', name: '清理记录.txt' }],
          }),
          notice('n2', '对话已压缩', { topic: 'compress' }),
        ]),
    });
    const log = within(await timeline());
    const card = log.getByRole('note', { name: '指令的回复' });
    expect(within(card).getByText(echoed)).toBeTruthy();
    expect(card.closest('.message, .notice')).toBeNull();
    expect(card.querySelector('a, strong, button')).toBeNull();
    const option = within(card).getByText('--type, -t <type>：清理类型');
    expect(option.closest('li')?.querySelector('li')?.textContent).toBe('all：全部类型');
    expect(within(card).getByText('清理记录.txt')).toBeTruthy();
    expect(log.getByText('对话已压缩').closest('.notice')).toBeTruthy();
  });

  it('被打断的一轮写「被打断」；最近一轮被打断、没在跑时在它最后一段下面写原因与「继续」，点了发 turn/resume，请求在途时不能再点；更早被打断的不给；回合在跑或没有对话服务时不出现', async () => {
    const items = [
      userMessage('u1', '第一句', { turnId: 't1', entry: 'opened' }),
      turn('t1', { outcome: 'interrupted' }),
      userMessage('u2', '第二句', { turnId: 't2', entry: 'opened' }),
      userMessage('x1', '<插话>'),
      agentMessage('a2', '<半句>', { turnId: 't2' }),
      turn('t2', { outcome: 'interrupted' }),
    ];
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(items, { session: { interrupted: true, reason: '与模型服务的连接中途断开' } }),
      'turn/resume': () => ({}),
    });
    const region = await timeline();
    const log = within(region);
    expect([...region.querySelectorAll('[data-outcome]')].map(node => node.textContent)).toEqual(['被打断', '被打断']);
    const resume = log.getByRole('button', { name: '继续' }) as HTMLButtonElement;
    expect(log.getAllByRole('button', { name: '继续' })).toHaveLength(1);
    expect(resume.closest('.turn')?.textContent).toContain('<半句>');
    expect(resume.closest('.turn')?.textContent).not.toContain('第二句');
    expect(resume.closest('.turn')?.textContent).toContain('与模型服务的连接中途断开');
    fireEvent.click(resume);
    fireEvent.click(resume);
    await vi.waitFor(() => expect(requests('turn/resume')).toEqual([{ sessionId: 's1' }]));
    await vi.waitFor(() => expect(resume.disabled).toBe(false));
    expect(requests('turn/resume')).toHaveLength(1);

    const changed = (fields: Partial<SessionSummary>) =>
      act(() =>
        server().notify('sessions/changed', {
          upserts: [summary('s1', fields)],
          removes: [],
          groups: [],
          workspaces: [HOME_WORKSPACE],
        }),
      );
    changed({ running: true });
    expect(log.queryByRole('button', { name: '继续' })).toBeNull();
    expect(log.queryByText('与模型服务的连接中途断开')).toBeNull();
    changed({ interrupted: true });
    expect(log.getByRole('button', { name: '继续' })).toBeTruthy();
    act(() => server().notify('features/changed', { features: { ...INIT.features, send: false } }));
    expect(log.queryByRole('button', { name: '继续' })).toBeNull();
  });

  it.each(['有', '没有'])('%s回合记录时「继续」只给最后一段里的通知，回合在跑时不出现', async history => {
    const items = [
      ...(history === '有' ? [turn('t1', { outcome: 'replied' })] : []),
      notice('n1', '工具调用达到这一轮的上限，可以让她继续', { turnId: 't1', topic: 'tool-limit', canContinue: true }),
    ];
    app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot(items) });
    const log = within(await timeline());
    expect(log.getByRole('button', { name: '继续' })).toBeTruthy();
    act(() =>
      server().notify('sessions/changed', {
        upserts: [summary('s1', { running: true })],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(log.queryByRole('button', { name: '继续' })).toBeNull();
    act(() =>
      server().notify('sessions/changed', {
        upserts: [summary('s1', { running: false })],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    act(() => push('completed', userMessage('u2', '先别继续')));
    expect(log.queryByRole('button', { name: '继续' })).toBeNull();
  });

  it('附件：图片走媒体地址，取不到时显示替代；文件一行写名字与类型，有句柄的是按钮，网址的文件链到网址，没有句柄的只写名字', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          agentMessage('a1', '', {
            attachments: [
              { kind: 'image', src: 'data:/images/x.png', name: 'x.png' },
              { kind: 'file', src: 'handle-1', name: '报告.pdf' },
              { kind: 'file', name: '只有名字.txt' },
              { kind: 'file', src: 'handle-3', name: 'Makefile' },
              { kind: 'file', src: 'https://example.invalid/manual.pdf', name: '手册.pdf' },
            ],
          }),
        ]),
    });
    const log = within(await timeline());
    const image = log.getByRole('img');
    expect(image.getAttribute('src')).toBe('/api/media?uri=data%3A%2Fimages%2Fx.png');
    fireEvent.error(image);
    expect(log.getByRole('img', { name: 'x.png（取不到）' }).textContent).toBe('图片取不到');
    expect(log.getByRole('button', { name: /报告\.pdf/ }).textContent).toBe('报告.pdfPDF');
    expect(log.getByText('只有名字.txt').closest('a, button')).toBeNull();
    expect(log.getByText('只有名字.txt').parentElement?.textContent).toBe('只有名字.txtTXT');
    expect(log.getByRole('button', { name: /Makefile/ }).textContent).toBe('Makefile文件');
    expect(log.getByRole('link', { name: /手册\.pdf/ }).getAttribute('href')).toBe(
      'https://example.invalid/manual.pdf',
    );
  });

  describe('附件里的外站图片', () => {
    const PROXIED = '/api/proxy/image?url=https%3A%2F%2Fexample.com%2Fa.png';
    const asked = () => vi.mocked(fetch).mock.calls.filter(([input]) => input === PROXIED);
    const open = async (answer: unknown) => {
      app = await renderApp(
        '/s/s1',
        {
          'session/subscribe': () =>
            snapshot([
              agentMessage('a1', '', {
                attachments: [{ kind: 'image', src: 'https://example.com/a.png', name: 'a.png' }],
              }),
            ]),
        },
        { [PROXIED]: answer },
      );
      return within(await timeline());
    };

    it('进了视野才取，经图片代理、带着请求头，取回来做成对象地址显示；离开这个会话时释放', async () => {
      const view = stubIntersection();
      const made = stubObjectURLs();
      const log = await open(() => new Response('zz', { headers: { 'Content-Type': 'image/png' } }));
      const image = log.getByRole('img', { name: 'a.png' });
      expect(image.getAttribute('src')).toBeNull();
      expect(asked()).toEqual([]);

      view.reveal();
      await vi.waitFor(() => expect(image.getAttribute('src')).toMatch(/^blob:/));
      expect(asked()).toHaveLength(1);
      expect(new Headers(asked()[0][1]?.headers).has(IMAGE_PROXY_HEADER)).toBe(true);
      expect(view.watched()).toEqual([]);
      expect([...made.keys()]).toEqual([image.getAttribute('src')]);

      cleanup();
      expect([...made.keys()]).toEqual([]);
    });

    it.each<[string, () => unknown]>([
      ['代理回失败', () => Response.json({ error: '上游返回 404' }, { status: 404 })],
      ['连不上', () => Promise.reject(new TypeError('Failed to fetch'))],
    ])('%s：显示替代；这一格换成另一张时重新取', async (_what, answer) => {
      const view = stubIntersection();
      stubObjectURLs();
      const log = await open(answer);
      view.reveal();
      expect((await log.findByRole('img', { name: 'a.png（取不到）' })).textContent).toBe('图片取不到');

      const next = { kind: 'image' as const, src: 'https://example.com/b.png', name: 'b.png' };
      act(() => push('completed', agentMessage('a1', '', { attachments: [next] })));
      expect(view.watched()).toEqual([log.getByRole('img', { name: 'b.png' })]);
    });

    it('取回来的浏览器显示不了：显示替代', async () => {
      const view = stubIntersection();
      stubObjectURLs();
      const log = await open(() => new Response('zz'));
      view.reveal();
      const image = log.getByRole('img', { name: 'a.png' });
      await vi.waitFor(() => expect(image.getAttribute('src')).toBeTruthy());
      fireEvent.error(image);
      expect(log.getByRole('img', { name: 'a.png（取不到）' }).textContent).toBe('图片取不到');
    });

    it('离开这个会话时图刚取完：不再做对象地址', async () => {
      const view = stubIntersection();
      const made = stubObjectURLs();
      const read = deferred<Blob>();
      const blob = vi.fn(() => read.promise);
      await open(() => Object.assign(new Response(), { blob }));
      view.reveal();
      await vi.waitFor(() => expect(blob).toHaveBeenCalled());
      cleanup();
      read.resolve(new Blob(['zz']));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(made.size).toBe(0);
    });

    it('离开这个会话时还在取的停下，没进视野的不再看着', async () => {
      const view = stubIntersection();
      await open(() => new Promise(() => {}));
      view.reveal();
      expect(asked()[0][1]?.signal?.aborted).toBe(false);
      cleanup();
      expect(asked()[0][1]?.signal?.aborted).toBe(true);

      app?.close();
      await open(() => new Promise(() => {}));
      expect(view.watched()).toHaveLength(1);
      cleanup();
      expect(view.watched()).toEqual([]);
    });
  });

  it('附件的描述（识图识别出的、发出时带的）：附件下面一行「描述」，用了存下的写明，默认收起，点开是描述，开合跟着「全部展开」「全部折叠」；没有描述的不画这一行', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          userMessage('u1', '', {
            attachments: [
              { kind: 'image', src: 'data:/images/cat.png', name: 'cat.png', description: '一只橘猫趴在键盘上' },
              { kind: 'image', src: 'data:/images/dog.png', name: 'dog.png' },
              {
                kind: 'image',
                src: 'data:/images/fish.png',
                name: 'fish.png',
                description: '一条鱼',
                descriptionReused: true,
              },
            ],
          }),
          agentMessage('a1', '', {
            attachments: [{ kind: 'image', src: 'data:/images/sent.png', description: '她发的图' }],
          }),
        ]),
    });
    const log = within(await timeline());
    const toggles = log.getAllByRole('button', { name: /^描述/ });
    expect(toggles.map(button => button.textContent)).toEqual(['描述', '描述（用了存下的）', '描述']);
    expect(toggles.map(button => button.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'false']);
    expect(log.queryByText('一只橘猫趴在键盘上')).toBeNull();
    fireEvent.click(toggles[0]);
    expect(log.getByText('一只橘猫趴在键盘上')).toBeTruthy();
    expect(log.queryByText('一条鱼')).toBeNull();
    expect(log.queryByText('她发的图')).toBeNull();
    fireEvent.click(main().getByRole('button', { name: '全部展开' }));
    expect(log.getByText('她发的图')).toBeTruthy();
    fireEvent.click(main().getByRole('button', { name: '全部折叠' }));
    expect(log.queryByText('一只橘猫趴在键盘上')).toBeNull();
    expect(log.queryByText('她发的图')).toBeNull();
  });

  /** 点开后交给浏览器的下载：按句柄的记地址，用读到的字节的记字节 */
  function captureDownloads() {
    const saved: Array<{ name: string; href?: string; bytes?: Uint8Array }> = [];
    const made = stubObjectURLs();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      const href = this.getAttribute('href') ?? '';
      const blob = made.get(href);
      const name = this.download;
      if (!blob) {
        saved.push({ name, href });
        return;
      }
      // jsdom 的 Blob 没有 arrayBuffer()：经 FileReader 读
      const reader = new FileReader();
      reader.onload = () => saved.push({ name, bytes: new Uint8Array(reader.result as ArrayBuffer) });
      reader.readAsArrayBuffer(blob);
    });
    return saved;
  }

  it('有句柄的文件点开时取来按内容判：文本在对话框里预览（Markdown 按名字渲染、别的原样），预览里也能下载；不是文本的用读到的字节直接下载，超过 512 KB 的不读完、按句柄下载；取不到的写明原因', async () => {
    const href = (handle: string) => `/api/session-file?sessionId=s1&handle=${handle}`;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    let bigCancelled = false;
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([
            agentMessage('a1', '', {
              attachments: [
                { kind: 'file', src: 'h-md', name: '周报.md' },
                { kind: 'file', src: 'h-readme', name: 'README' },
              ],
            }),
            notice('n1', '报告已生成', {
              topic: 'zz-report',
              attachments: [
                { kind: 'file', src: 'h-log', name: 'build.log' },
                { kind: 'file', src: 'h-cfg', name: 'notes.cfg' },
                { kind: 'file', src: 'h-png', name: 'a.txt' },
                { kind: 'file', src: 'h-big', name: 'big.txt' },
                { kind: 'file', src: 'h-gone', name: 'gone.txt' },
              ],
            }),
          ]),
      },
      {
        [href('h-md')]: () => new Response('# 本周\n\n做完了三件事', { headers: { 'Content-Length': '30' } }),
        [href('h-readme')]: () => new Response('先读我', { headers: { 'Content-Length': '9' } }),
        [href('h-log')]: () => new Response('<b>原样</b>\nok', { headers: { 'Content-Length': '16' } }),
        [href('h-cfg')]: () => new Response('key = value', { headers: { 'Content-Length': '11' } }),
        [href('h-png')]: () => new Response(png, { headers: { 'Content-Length': String(png.length) } }),
        [href('h-big')]: () =>
          new Response(
            new ReadableStream({
              cancel() {
                bigCancelled = true;
              },
            }),
            { headers: { 'Content-Length': String(2 * 1024 * 1024) } },
          ),
        [href('h-gone')]: () => Response.json({ error: '文件已不在' }, { status: 404 }),
      },
    );
    const downloads = captureDownloads();
    const log = within(await timeline());
    fireEvent.click(log.getByRole('button', { name: /周报\.md/ }));
    let dialog = within(await screen.findByRole('dialog', { name: '周报.md' }));
    expect((await dialog.findByRole('heading', { name: '本周' })).tagName).toBe('H1');
    const download = dialog.getByRole('link', { name: '下载' });
    expect([download.getAttribute('href'), download.getAttribute('download')]).toEqual([href('h-md'), '周报.md']);
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));

    for (const [name, text] of [
      ['README', '先读我'],
      ['build.log', '<b>原样</b>\nok'],
      ['notes.cfg', 'key = value'],
    ]) {
      fireEvent.click(log.getByRole('button', { name: new RegExp(name.replace('.', '\\.')) }));
      dialog = within(await screen.findByRole('dialog', { name }));
      expect(await dialog.findByText((_, node) => node?.tagName === 'PRE' && node.textContent === text)).toBeTruthy();
      fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    }

    fireEvent.click(log.getByRole('button', { name: /a\.txt/ }));
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    expect(downloads[0]).toEqual({ name: 'a.txt', bytes: png });
    fireEvent.click(log.getByRole('button', { name: /big\.txt/ }));
    await vi.waitFor(() => expect(downloads).toHaveLength(2));
    expect(downloads[1]).toEqual({ name: 'big.txt', href: href('h-big') });
    expect(bigCancelled).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(log.getByRole('button', { name: /gone\.txt/ }));
    dialog = within(await screen.findByRole('dialog', { name: 'gone.txt' }));
    expect((await dialog.findByRole('alert')).textContent).toBe('文件已不在');
  });

  it('点开的文件取完之前，对话框写着正在读取，取完显示正文', async () => {
    const href = '/api/session-file?sessionId=s1&handle=h-slow';
    let release = () => {};
    const ready = new Promise<void>(resolve => {
      release = resolve;
    });
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([agentMessage('a1', '', { attachments: [{ kind: 'file', src: 'h-slow', name: 'slow.log' }] })]),
      },
      {
        [href]: async () => {
          await ready;
          return new Response('ok', { headers: { 'Content-Length': '2' } });
        },
      },
    );
    fireEvent.click(within(await timeline()).getByRole('button', { name: /slow\.log/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'slow.log' }));
    expect(dialog.getByText('正在读取…')).toBeTruthy();
    release();
    await dialog.findByText((_, node) => node?.tagName === 'PRE' && node.textContent === 'ok');
  });

  it('读取阻塞时关掉对话框：这次读取收到中止', async () => {
    const href = '/api/session-file?sessionId=s1&handle=h-hang';
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([agentMessage('a1', '', { attachments: [{ kind: 'file', src: 'h-hang', name: 'hang.log' }] })]),
      },
      { [href]: () => new Promise<never>(() => {}) },
    );
    const button = within(await timeline()).getByRole('button', { name: /hang\.log/ });
    fireEvent.click(button);
    const dialog = within(await screen.findByRole('dialog', { name: 'hang.log' }));
    expect(dialog.getByText('正在读取…')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
    const reading = vi.mocked(fetch).mock.calls.find(([input]) => input === href);
    expect((reading?.[1] as RequestInit | undefined)?.signal?.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('没有长度头时分块累计预览字节，超过 512 KB 取消读取并按句柄下载', async () => {
    const attachment = { kind: 'file' as const, src: 'h-big', name: 'big.txt' };
    const href = '/api/session-file?sessionId=s1&handle=h-big';
    const cancel = vi.fn();
    const downloads = captureDownloads();
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () => snapshot([agentMessage('a1', '', { attachments: [attachment] })]),
      },
      {
        [href]: () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(512 * 1024).fill(65));
                controller.enqueue(new Uint8Array([66]));
              },
              cancel,
            }),
          ),
      },
    );
    fireEvent.click(await screen.findByRole('button', { name: /big.txt/ }));
    await vi.waitFor(() => expect(downloads).toEqual([{ name: 'big.txt', href }]));
    expect(cancel).toHaveBeenCalledOnce();
    expect(document.querySelector('.attachment-preview')).toBeNull();
  });

  it('正文读完、还没交出时关掉对话框：读到的文本不再显示，不是文本的也不下载', async () => {
    const href = (handle: string) => `/api/session-file?sessionId=s1&handle=${handle}`;
    // 正文什么时候读完由用例放行，读取不随中止失败：关掉对话框之后照样读完、交给读完之后的那一步
    const finish: Array<() => void> = [];
    const late = (bytes: Uint8Array) => () =>
      new Response(
        new ReadableStream({
          start(controller) {
            finish.push(() => {
              controller.enqueue(bytes);
              controller.close();
            });
          },
        }),
      );
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([
            agentMessage('a1', '', {
              attachments: [
                { kind: 'file', src: 'h-text', name: 'late.log' },
                { kind: 'file', src: 'h-bin', name: 'late.bin' },
              ],
            }),
          ]),
      },
      {
        [href('h-text')]: late(new TextEncoder().encode('读到了')),
        [href('h-bin')]: late(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])),
      },
    );
    captureDownloads();
    const log = within(await timeline());
    for (const name of ['late.log', 'late.bin']) {
      fireEvent.click(log.getByRole('button', { name: new RegExp(name.replace('.', '\\.')) }));
      const dialog = within(await screen.findByRole('dialog', { name }));
      await vi.waitFor(() => expect(finish).toHaveLength(1));
      fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
      finish.shift()?.();
      await act(() => new Promise(resolve => setTimeout(resolve, 0)));
      expect(screen.queryByRole('dialog')).toBeNull();
    }
    // 下载经临时链接的 click 交给浏览器（captureDownloads 接住了它）：一次都没点
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  });
});

describe('收起、没有回复与运行指示', () => {
  const command = (itemId: string, line: string, fields: Parameters<typeof toolCall>[2] = {}) =>
    toolCall(itemId, 'exec', { display: { kind: 'command', command: line }, ...fields });
  const edit = (itemId: string, path: string, fields: Parameters<typeof toolCall>[2] = {}) =>
    toolCall(itemId, 'file_edit', {
      display: {
        kind: 'file-change',
        path,
        hunks: [
          {
            lines: [
              { op: 'removed', text: 'a' },
              { op: 'added', text: 'b' },
            ],
          },
        ],
      },
      ...fields,
    });

  it('正在运行时模型一次回复里发出的一批工具调用收成一行（按展示种类计数），点开看每一条；挨着的不同批分开收，一批只有一个的与没有批次的不收；思考与写给用户的正文不收；收起的内容不在页面上', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          userMessage('u1', '整理一下'),
          turn('t1'),
          reasoning('r1', '先看看文件'),
          command('c1', 'ls', { batch: 'b1' }),
          edit('c2', 'a.ts', { batch: 'b1' }),
          toolCall('c3', 'web_search', { batch: 'b1' }),
          command('c4', 'pwd', { batch: 'b1' }),
          command('c5', 'git status', { batch: 'b2' }),
          command('c6', 'git diff', { batch: 'b2' }),
          command('c7', 'npm test', { batch: 'b3' }),
          agentMessage('a1', '中间说一句'),
          command('n1', 'whoami'),
          command('n2', 'id'),
          agentMessage('a2', '做完了'),
          userMessage('u2', '再跑两条'),
          turn('t2'),
          command('c8', 'npm run lint', { turnId: 't2', batch: 'b4' }),
          command('c9', 'npm run build', { turnId: 't2', batch: 'b4' }),
          agentMessage('done2', '已开始检查', { turnId: 't2' }),
        ]),
    });
    const log = within(await timeline());
    const mixed = log.getByRole('button', { name: '调用了 4 个工具：执行命令 2、改动文件 1、其他 1' });
    expect(mixed.getAttribute('aria-expanded')).toBe('false');
    for (const name of [/执行 ls/, /修改 a\.ts/, /调用 web_search/, /执行 pwd/, /执行 git status/, /执行 git diff/]) {
      expect(log.queryByRole('button', { name }), String(name)).toBeNull();
    }
    expect(log.getByRole('button', { name: /思考/ }), '思考不随这一批收起').toBeTruthy();
    const commands = log.getAllByRole('button', { name: '执行了 2 条命令' });
    expect(commands).toHaveLength(2);
    const single = log.getByRole('button', { name: /执行 npm test/ });
    const icon = (button: HTMLElement) => button.querySelector('svg')?.innerHTML;
    expect(icon(commands[0])).toBe(icon(single));
    expect(icon(mixed)).not.toBe(icon(single));
    expect(log.getByText('中间说一句')).toBeTruthy();
    expect(log.getByRole('button', { name: /执行 whoami/ }), '没有批次').toBeTruthy();
    expect(log.getByRole('button', { name: /执行 id/ })).toBeTruthy();
    expect(log.queryByRole('button', { name: /执行 npm run lint/ })).toBeNull();

    fireEvent.click(mixed);
    expect(mixed.getAttribute('aria-expanded')).toBe('true');
    for (const name of [/执行 ls/, /修改 a\.ts/, /调用 web_search/, /执行 pwd/]) {
      expect(log.getByRole('button', { name }), String(name)).toBeTruthy();
    }
    expect(log.queryByRole('button', { name: /执行 git status/ }), '另一批照旧收着').toBeNull();
    fireEvent.click(main().getByRole('button', { name: '全部展开' }));
    expect(log.getByRole('button', { name: /执行 git status/ })).toBeTruthy();
    expect(log.getByRole('button', { name: /执行 npm run lint/ })).toBeTruthy();
    fireEvent.click(main().getByRole('button', { name: '全部折叠' }));
    expect(log.queryByRole('button', { name: /执行 ls/ })).toBeNull();
    expect(log.queryByRole('button', { name: /执行 npm run lint/ })).toBeNull();
  });

  it('回合结束后查找工具的记录和失败项按原顺序收进处理过程，待审批项直接显示', async () => {
    const find = (itemId: string, fields: Parameters<typeof toolCall>[2] = {}) =>
      toolCall(itemId, 'search_tools', { args: { query: '天气' }, lookup: true, ...fields });
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          turn('t1', { outcome: 'replied' }),
          find('l1', { batch: 'b1' }),
          command('c1', 'ls', { batch: 'b2' }),
          find('l2', { batch: 'b2' }),
          command('c2', 'pwd', { batch: 'b2' }),
          find('l3', { batch: 'b3', status: 'failed' }),
          find('l4', { batch: 'b4', approvalId: 'ap-1' }),
          agentMessage('a1', '好了'),
          turn('t2'),
          find('l5', { turnId: 't2', status: 'generating' }),
        ]),
    });
    const log = within(await timeline());
    const process = log.getByRole('button', { name: /5 次工具调用.*1 次失败/ });
    expect(log.queryByRole('button', { name: /执行 ls/ })).toBeNull();
    expect(log.getAllByRole('button', { name: /调用 search_tools/ })).toHaveLength(1);
    fireEvent.click(process);
    expect(log.getByRole('button', { name: /执行 ls/ })).toBeTruthy();
    expect(log.getAllByRole('button', { name: /调用 search_tools/ })).toHaveLength(4);
    expect(log.getByRole('button', { name: /调用 search_tools.*失败/ })).toBeTruthy();
  });

  it.each([
    ['房间里提问不带回合 id，回复自成一段', { kind: 'room', section: 'rooms' }, [userMessage('u1', '问')]],
    [
      '房间里先找工具再回复，找工具的那一步这一轮结束才占一行',
      { kind: 'room', section: 'rooms' },
      [userMessage('u1', '问'), toolCall('l1', 'search_tools', { lookup: true })],
    ],
    [
      '自己的会话里指令的回复把一轮隔成两段',
      {},
      [
        userMessage('u1', '问', { turnId: 't1', entry: 'opened' }),
        agentMessage('a0', '先看一下。'),
        notice('n1', '状态：正常', { topic: 'command-reply' }),
      ],
    ],
  ] as const)('一段里没有提问时，回复的右端一直给回滚留着位置，回滚出现前后它占的列不变：%s', async (_name, session, before) => {
    applyClientStyles('workbench/Timeline.css');
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([...before, agentMessage('a1', '一段回复'), turn('t1')], { session: { ...session, running: true } }),
    });
    const log = within(await timeline());
    const column = () => getComputedStyle(log.getByText('一段回复').closest('.message') as Element).gridColumn;
    // 右端那一列一直空着，按钮出现时不压住字
    expect(column()).toBe('1');
    act(() => {
      push('completed', turn('t1', { outcome: 'replied' }));
      push('completed', rewind([{ turnId: 't1' }]));
      server().notify('sessions/changed', { upserts: [summary('s1', { ...session, running: false })], removes: [] });
    });
    await vi.waitFor(() => expect(document.querySelector('.turn-rewind')).toBeTruthy());
    expect(column()).toBe('1');
  });

  it.each([
    ['自己的会话里，后面的提问靠右，右端也留着', {}, ['1', '1 / -1', '1', '1 / -1']],
    ['房间里的提问靠左，后面的占满', { kind: 'room', section: 'rooms' }, ['1', '1 / -1', '1 / -1', '1 / -1']],
  ] as const)('提问之后的回复占满整行：%s', async (_name, session, columns) => {
    applyClientStyles('workbench/Timeline.css');
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '问一', { turnId: 't1', entry: 'opened' }),
            agentMessage('a1', '答一'),
            userMessage('u2', '问二', { turnId: 't1' }),
            agentMessage('a2', '答二'),
            turn('t1'),
          ],
          { session: { ...session, running: true } },
        ),
    });
    const log = within(await timeline());
    const columnOf = (content: string) =>
      getComputedStyle(log.getByText(content).closest('.message') as Element).gridColumn;
    expect(['问一', '答一', '问二', '答二'].map(columnOf)).toEqual(columns);
  });

  it('处理过程的摘要只写有的：没有思考时不写「0 次思考」，没有工具调用时不写「0 次工具调用」，失败数紧跟在后面', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          turn('t1', { outcome: 'replied' }),
          command('c1', 'ls', { batch: 'b1' }),
          command('c2', 'pwd', { batch: 'b2', status: 'failed' }),
          agentMessage('a1', '一'),
          turn('t2', { outcome: 'replied' }),
          reasoning('r1', '想一想', { turnId: 't2' }),
          reasoning('r2', '想一想', { turnId: 't2' }),
          agentMessage('a2', '二', { turnId: 't2' }),
          turn('t3', { outcome: 'replied' }),
          reasoning('r3', '想一想', { turnId: 't3' }),
          command('c3', 'ls', { turnId: 't3', batch: 'b3' }),
          agentMessage('a3', '三', { turnId: 't3' }),
        ]),
    });
    const log = within(await timeline());
    expect(log.getAllByRole('button', { name: /^处理过程/ }).map(button => button.textContent)).toEqual([
      '处理过程：2 次工具调用，1 次失败',
      '处理过程：2 次思考',
      '处理过程：1 次思考、1 次工具调用',
    ]);
  });

  it('被别人的话隔出来的找工具记录可按原顺序展开', async () => {
    const other = { platform: 'onebot', userId: '20001', nickname: '小林', owner: false };
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          turn('t1', { outcome: 'replied' }),
          userMessage('u1', '<开轮>', { turnId: 't1', entry: 'opened' }),
          userMessage('x1', '<别人的话>', { speaker: other }),
          toolCall('l1', 'search_tools', { batch: 'b1', lookup: true }),
          userMessage('x2', '<又一句>', { speaker: other }),
          agentMessage('a1', '<回复>'),
        ]),
    });
    const log = await timeline();
    expect([...log.querySelectorAll('.turn')].map(node => node.textContent)).toEqual([
      expect.stringContaining('<开轮>'),
      expect.stringContaining('<别人的话>'),
      expect.stringContaining('1 次工具调用'),
      expect.stringContaining('<又一句>'),
      expect.stringContaining('<回复>'),
    ]);
  });

  it('认不出的展示种类（服务端比客户端新）走通用卡：单独的一张逐字列出参数，同一批的收成一行算作其他', async () => {
    const unknown = (itemId: string, batch: string) =>
      toolCall(itemId, 'zz_fetch', {
        batch,
        args: { url: 'https://example.invalid' },
        display: { kind: 'zz-fetch', url: 'https://example.invalid' } as unknown as NonNullable<
          Parameters<typeof toolCall>[2]
        >['display'],
      });
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          turn('t1'),
          unknown('k1', 'b1'),
          unknown('k2', 'b2'),
          unknown('k3', 'b2'),
          command('k4', 'ls', { batch: 'b2' }),
          agentMessage('answer', '处理中'),
        ]),
    });
    const log = within(await timeline());
    const single = log.getByRole('button', { name: /调用 zz_fetch/ });
    fireEvent.click(single);
    expect(log.getByText(/url: https:\/\/example\.invalid/)).toBeTruthy();
    expect(log.getByRole('button', { name: '调用了 3 个工具：其他 2、执行命令 1' })).toBeTruthy();
  });

  it('英文界面：收起的一行按单复数与列表写，过长的命令写明省略了几个字符', async () => {
    app = await renderApp(
      '/s/s1',
      {
        'session/subscribe': () =>
          snapshot([
            turn('t1'),
            command('c1', 'ls', { batch: 'b1' }),
            edit('c2', 'a.ts', { batch: 'b1' }),
            toolCall('c3', 'web_search', { batch: 'b1' }),
            command('c4', 'pwd', { batch: 'b1' }),
            command('c5', `echo ${'x'.repeat(80)}`, { batch: 'b2' }),
          ]),
      },
      language(['en']),
    );
    const log = within(await main().findByRole('region', { name: 'Conversation' }));
    expect(log.getByRole('button', { name: 'Called 4 tools: 2 commands, 1 file change, 1 other call' })).toBeTruthy();
    expect(log.getByRole('button', { name: /^Run echo x{25}…\(25 characters omitted\)…x{30}$/ })).toBeTruthy();
  });

  it('进行中保留末尾批次，结束后处理过程跨批统计失败，待审批、运行中和排队中的调用隔开过程', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          turn('t1', { outcome: 'replied' }),
          command('c1', 'a1', { batch: 'b1' }),
          command('c2', 'a2', { batch: 'b1' }),
          command('c3', 'a3', { batch: 'b1', status: 'failed' }),
          command('c4', 'b1', { batch: 'b2' }),
          command('c5', 'b2', { batch: 'b2', approvalId: 'ap-1' }),
          command('c6', 'b3', { batch: 'b2' }),
          command('c7', 'c1', { batch: 'b3' }),
          command('c8', 'c2', { batch: 'b3', status: 'aborted' }),
          command('c9', 'c3', { batch: 'b3' }),
          command('e1', 'e1', { batch: 'b4' }),
          command('e2', 'e2', { batch: 'b4', status: 'running' }),
          command('e3', 'e3', { batch: 'b4' }),
          command('e4', 'e4', { batch: 'b4', status: 'queued' }),
          agentMessage('m4', '四'),
          turn('t2'),
          command('d1', 'd1', { turnId: 't2', batch: 'b5' }),
          command('d2', 'd2', { turnId: 't2', batch: 'b5' }),
          command('d3', 'd3', { turnId: 't2', batch: 'b5', status: 'running' }),
        ]),
    });
    const log = within(await timeline());
    expect(log.getByRole('button', { name: /4 次工具调用.*1 次失败/ })).toBeTruthy();
    expect(log.queryByRole('button', { name: /执行 a3/ })).toBeNull();
    expect(log.getByRole('button', { name: /执行 b2/ })).toBeTruthy();
    expect(log.getByRole('button', { name: /5 次工具调用/ })).toBeTruthy();
    expect(log.queryByRole('button', { name: /执行 c2/ })).toBeNull();
    expect(log.getByRole('button', { name: /执行 e2/ }), '中间一条还在运行').toBeTruthy();
    expect(log.getByRole('button', { name: /执行 e4/ }), '末尾一条还排着').toBeTruthy();
    expect(log.getByRole('button', { name: /执行 d3/ })).toBeTruthy();

    act(() => push('completed', command('d3', 'd3', { turnId: 't2', batch: 'b5' })));
    expect(log.getByRole('button', { name: /执行 d1/ }), '这一轮还在跑：末尾那一批不收').toBeTruthy();
    act(() => push('completed', turn('t2', { outcome: 'replied' })));
    expect(log.getByRole('button', { name: /3 次工具调用/ })).toBeTruthy();
    expect(log.queryByRole('button', { name: /执行 d1/ })).toBeNull();
  });

  it('还在跑的一轮被别人的话隔成两段：前一段末尾的一批照收，只有最后一段末尾那一批等这一轮收尾', async () => {
    const other = { platform: 'onebot', userId: '20001', nickname: '小林', owner: false };
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            turn('t1'),
            userMessage('u1', '<开轮>', { turnId: 't1', entry: 'opened' }),
            command('c1', 'ls', { turnId: 't1', batch: 'b1' }),
            command('c2', 'pwd', { turnId: 't1', batch: 'b1' }),
            command('c3', 'whoami', { turnId: 't1', batch: 'b1' }),
            userMessage('x1', '<别人的话>', { speaker: other }),
            userMessage('u2', '<插进来>', { turnId: 't1', entry: 'joined' }),
            command('c4', 'date', { turnId: 't1', batch: 'b2' }),
            command('c5', 'id', { turnId: 't1', batch: 'b2' }),
            command('c6', 'uname', { turnId: 't1', batch: 'b2' }),
          ],
          { session: { running: true } },
        ),
    });
    const log = within(await timeline());
    expect(log.getByRole('button', { name: '执行了 3 条命令' })).toBeTruthy();
    expect(log.queryByRole('button', { name: /执行 ls/ }), '前一段收起').toBeNull();
    expect(log.getByRole('button', { name: /执行 date/ }), '最后一段末尾那一组等收尾').toBeTruthy();
  });

  it('没有回复的一轮写一行「没有回复」，只有输入的几轮（中间只隔着不在回合里的消息）合成「N 轮没有回复」写在最后一轮，被并掉的几轮的输入照常显示；房间与 owner 的会话一样', async () => {
    const asked = (itemId: string, text: string, turnId: string) =>
      userMessage(itemId, text, { turnId, entry: 'opened' });
    const items = [
      asked('u1', '第一句', 't1'),
      turn('t1', { outcome: 'silent' }),
      asked('u2', '第二句', 't2'),
      turn('t2', { outcome: 'silent' }),
      userMessage('x1', '被吞掉的一句'),
      asked('u3', '第三句', 't3'),
      turn('t3', { outcome: 'silent' }),
      asked('u4', '第四句', 't4'),
      turn('t4', { outcome: 'replied' }),
      agentMessage('a4', '回一句', { turnId: 't4' }),
      asked('u5', '第五句', 't5'),
      turn('t5', { outcome: 'silent' }),
    ];
    for (const session of [{}, room('s1', 'im-a')]) {
      app = await renderApp('/s/s1', { 'session/subscribe': () => snapshot(items, { session }) });
      const log = await timeline();
      const lines = [...log.querySelectorAll('.message-text, .markdown, .turn-outcome')].map(node => node.textContent);
      expect(lines, JSON.stringify(session)).toEqual([
        '第一句',
        '第二句',
        '被吞掉的一句',
        '第三句',
        '3 轮没有回复',
        '第四句',
        '回一句',
        '第五句',
        '没有回复',
      ]);
      app.close();
      app = undefined;
    }
  });

  it('结局写在这一轮最后一段的末尾：什么都没做就停下的一轮，「已停止」紧跟在它的消息下面，不落在之后别人的消息后面；被别人的消息隔成两段时写在第二段末尾', async () => {
    const other = { platform: 'onebot', userId: '20001', nickname: '小林', owner: false };
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            // 历史的次序：回合条目由回合记录还原，排在这一轮最后落库的那条之后
            userMessage('u1', '<停下的那一轮>', { turnId: 't1', entry: 'opened' }),
            userMessage('x1', '<之后别人的话>', { speaker: other }),
            turn('t1', { outcome: 'aborted' }),
            // 实时的次序：回合条目随这一轮的第一条推出
            turn('t2', { outcome: 'error' }),
            userMessage('u2', '<开轮>', { turnId: 't2', entry: 'opened' }),
            userMessage('x2', '<中间别人的话>', { speaker: other }),
            userMessage('u3', '<插进来>', { turnId: 't2', entry: 'joined' }),
          ],
          { session: room('s1', 'im-a') },
        ),
    });
    const log = await timeline();
    expect([...log.querySelectorAll('.message-text, .turn-outcome')].map(node => node.textContent)).toEqual([
      '<停下的那一轮>',
      '已停止',
      '<之后别人的话>',
      '<开轮>',
      '<中间别人的话>',
      '<插进来>',
      '这一轮出错了',
    ]);
  });

  it('停止、被打断、出错的一轮在结局后面写模型与这一轮的 token，写法同回复下面的；有一次请求没完成的写明没算进来；没报用量的只写结局，回复了与没有回复的不写', async () => {
    const model = {
      provider: 'p',
      model: 'demo-model',
      promptTokens: 12_345,
      cachedPromptTokens: 8_000,
      completionTokens: 456,
    };
    const tokens = ['demo-model', '输入 12.3k（缓存 8k）', '输出 456'];
    const unfinished = '最后一次请求没完成，用量没算进来';
    const ended = (turnId: string, fields: Parameters<typeof turn>[1]) => [
      userMessage(`u-${turnId}`, turnId, { turnId, entry: 'opened' }),
      turn(turnId, fields),
    ];
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          ...ended('t1', { outcome: 'aborted', model }),
          ...ended('t2', { outcome: 'interrupted', model, unfinishedRequest: true }),
          ...ended('t3', { outcome: 'error', model: { model: 'demo-model' }, unfinishedRequest: true }),
          ...ended('t4', { outcome: 'aborted' }),
          ...ended('t5', { outcome: 'silent', model }),
          ...ended('t6', { outcome: 'replied', model }),
        ]),
    });
    const log = await timeline();
    const lines = [...log.querySelectorAll('.turn')].map(block =>
      [...block.querySelectorAll('.turn-ending > *')].map(node => node.textContent),
    );
    expect(lines).toEqual([
      ['已停止', ...tokens],
      ['被打断', ...tokens, unfinished],
      ['这一轮出错了', 'demo-model', unfinished],
      ['已停止'],
      ['没有回复'],
      [],
    ]);
  });

  it('写不出东西的段不画：只有回合条目、被并进「N 轮没有回复」的一轮（如被下游拦下的），与刚推出回合条目、还没有条目的一轮', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([turn('t1', { outcome: 'silent' }), turn('t2', { outcome: 'silent' }), turn('t3')], {
          session: { running: true },
        }),
    });
    const log = await timeline();
    expect([...log.querySelectorAll('.turn')].map(node => node.textContent)).toEqual(['2 轮没有回复']);
    expect(log.querySelectorAll('.timeline-time')).toHaveLength(1);
  });

  it('输入下面不写它怎么进的这一轮：进了一轮的提问与后台任务的结束通知都没有那一行', async () => {
    const ended = (itemId: string, fields: Parameters<typeof notice>[2]) =>
      notice(itemId, '<写给模型的那句>', {
        topic: BACKGROUND_TASK_NOTICE,
        noticeId: itemId,
        facts: { tool: 'exec', status: 'completed', durationMs: 3_000 },
        ...fields,
      });
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u4', '<并进来>', {
              turnId: 't3',
              entry: 'joined',
              speaker: { platform: 'onebot', userId: '20001', owner: false },
            }),
            ended('n3', { turnId: 't3', entry: 'joined' }),
            turn('t3', { outcome: 'replied' }),
            agentMessage('a3', '<答>', { turnId: 't3' }),
            ended('n7', { turnId: 't6', entry: 'opened' }),
            turn('t6', { outcome: 'silent' }),
          ],
          { session: room('s1', 'im-a') },
        ),
    });
    const log = within(await timeline());
    expect(log.getByText('<并进来>').closest('.message')?.querySelectorAll('.message-meta')).toHaveLength(0);
    const ends = log.getAllByRole('button', { name: /^后台任务 exec/ });
    expect(ends.map(line => line.nextElementSibling?.matches('.message-meta') ?? false)).toEqual([false, false]);
  });

  it('没有输入条目的一轮（空闲开话题）在段首写来源，刷新之后（回合条目排在回复之后）同样；有输入的一轮不写', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot([
          agentMessage('a1', '<开个话题>', { turnId: 't1' }),
          turn('t1', { outcome: 'replied', source: 'idle-trigger' }),
          userMessage('u2', '<定时提醒>', {
            turnId: 't2',
            entry: 'opened',
            speaker: { platform: 'webui', source: 'scheduler', owner: false },
          }),
          turn('t2', { outcome: 'replied', source: 'scheduler' }),
          agentMessage('a2', '<提醒你>', { turnId: 't2' }),
          turn('t3', { source: 'idle-trigger' }),
        ]),
    });
    const log = await timeline();
    const lines = [...log.querySelectorAll('.message-meta, .message-text, .markdown')].map(node => node.textContent);
    expect(lines).toEqual([
      '来自 idle-trigger',
      '<开个话题>',
      '来自 scheduler',
      '<定时提醒>',
      '<提醒你>',
      '来自 idle-trigger',
    ]);
  });

  it('排着的消息列在输入框上方：说话人、写的话、附件个数；进了一轮从列表移进时间线，列表空了不占位置', async () => {
    const member = { platform: 'onebot', userId: '20001', nickname: '小林', owner: false };
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '<先说的>', { turnId: 't1', entry: 'opened' }),
            turn('t1'),
            queue([
              {
                speaker: { platform: 'webui', userId: 'console', owner: true },
                text: '<排着的>',
                attachments: 0,
              },
              { speaker: member, text: '<带图的>', attachments: 2 },
              { speaker: { platform: 'webui', source: 'scheduler', owner: false }, text: '<定时>', attachments: 0 },
            ]),
          ],
          { session: { running: true } },
        ),
    });
    await timeline();
    const list = () => main().queryByRole('list', { name: '排着的消息' });
    const rows = [...(list()?.querySelectorAll('li') ?? [])].map(li => li.textContent);
    expect(rows).toEqual(['你<排着的>', '小林<带图的>2 个附件', '来自 scheduler<定时>']);
    expect(within(await timeline()).queryByText('<排着的>'), '排着的还不在时间线上').toBeNull();

    act(() => push('completed', queue([])));
    act(() => push('completed', userMessage('u2', '<排着的>', { turnId: 't1', entry: 'joined' })));
    expect(list()).toBeNull();
    expect(within(await timeline()).getByText('<排着的>')).toBeTruthy();
  });

  it('会话头部在回合进行中有转动的运行指示，回合结束时消失', async () => {
    app = await renderApp('/s/s1', {
      'session/subscribe': () => snapshot([userMessage('u1', '跑一下'), turn('t1')], { session: { running: true } }),
    });
    await timeline();
    const header = () => within(main().getByRole('heading', { name: '整理周报' }).closest('header') as HTMLElement);
    expect(header().getByRole('img', { name: '正在运行' })).toBeTruthy();
    act(() =>
      server().notify('sessions/changed', {
        upserts: [summary('s1', { title: '整理周报', running: false })],
        removes: [],
        groups: [],
        workspaces: [HOME_WORKSPACE],
      }),
    );
    expect(header().queryByRole('img', { name: '正在运行' })).toBeNull();
  });
});

describe('回滚放回输入框', () => {
  it('删对话的回滚：服务端交回的那一轮 owner 的文字放回输入框（群里的输入不带回合 id 也一样），附件不放回、不自动发；只回滚文件时输入框不动', async () => {
    const prompt = '把配置改成生产的\n\n顺便把日志级别也调低';
    app = await renderApp('/s/s1', {
      'session/subscribe': () =>
        snapshot(
          [
            userMessage('u1', '把配置改成生产的', { attachments: [{ kind: 'file', name: '配置.yaml' }] }),
            turn('t1', { outcome: 'replied' }),
            userMessage('u2', '别人插的话', { speaker: { platform: 'onebot', userId: '20001', owner: false } }),
            userMessage('u3', '顺便把日志级别也调低'),
            agentMessage('a1', '改好了', { turnId: 't1' }),
            rewind([{ turnId: 't1' }]),
          ],
          SUBTASK,
        ),
      'turn/rewind': ({ scope }) => ({
        ok: true,
        restored: [],
        deleted: [],
        errors: [],
        conflicts: [],
        ...(scope === 'code' ? { deletedMessages: 0 } : { deletedMessages: 4, prompt }),
      }),
      'turn/send': () => ({}),
    });
    const log = within(await timeline());
    const box = main().getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
    const rewindWith = async (item: string) => {
      fireEvent.click(log.getAllByRole('button', { name: '回滚这一轮' }).at(-1) as HTMLElement);
      fireEvent.click(screen.getByRole('menuitem', { name: item }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '回滚' }));
      await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    };
    await rewindWith('回滚文件改动');
    expect(box.value).toBe('');
    await rewindWith('回滚文件改动与这一轮对话');
    expect(box.value).toBe(prompt);
    fireEvent.change(box, { target: { value: '' } });
    await rewindWith('回滚这一轮对话');
    expect(box.value, '只回对话同样放回').toBe(prompt);
    expect(main().queryByRole('list', { name: '附件' })).toBeNull();
    expect(requests('turn/send')).toEqual([]);
  });
});

const recallSnapshot = () =>
  snapshot([notice('n', '撤回了一条消息', { topic: 'group_recall', target: '100' })], {
    session: room('s1', 'im'),
    before: 'cur',
  });
const resync = ({ epoch }: ReturnType<typeof snapshot>) =>
  act(async () => server().notify('session/resync', { sessionId: 's1', epoch, seq: 2 }));

it('重新订阅丢掉翻出的历史后仍可再次查看同一条撤回消息', async () => {
  const head = recallSnapshot();
  app = await renderApp('/s/s1', {
    'session/subscribe': () => head,
    'session/history': () => ({ items: [userMessage('100', '原文')] }),
  });
  const view = () => fireEvent.click(main().getByRole('button', { name: '查看原消息' }));
  view();
  await main().findByText('原文');
  await resync(head);
  expect(main().queryByText('原文')).toBeNull();
  view();
  await act(async () => {});
  expect(requests('session/history')).toHaveLength(2);
  expect(main().queryByText('原文')).toBeTruthy();
});

it('取更早的消息期间重新订阅，新快照能立即翻页', async () => {
  const head = snapshot([userMessage('u1', '最近的一句')], { before: 'cur' });
  app = await renderApp('/s/s1', { 'session/subscribe': () => head });
  const earlier = () => main().getByRole('button', { name: '更早的消息' });
  fireEvent.click(earlier());
  await resync(head);
  fireEvent.click(earlier());
  expect(requests('session/history')).toHaveLength(2);
});

it('翻历史时重新订阅，即使游标相同也不接收上一份快照的历史，仍可再次查找', async () => {
  const head = recallSnapshot();
  app = await renderApp('/s/s1', { 'session/subscribe': () => head });
  const view = () => main().getByRole('button', { name: '查看原消息' });
  fireEvent.click(view());
  await resync(head);
  await act(async () => server().reply('session/history', { items: [userMessage('100', '失效内容')] }));
  expect(main().queryByText('失效内容')).toBeNull();
  fireEvent.click(view());
  expect(requests('session/history')).toHaveLength(2);
  await act(async () => server().reply('session/history', { items: [userMessage('100', '当前内容')] }));
  expect(main().getByText('当前内容')).toBeTruthy();
});

it('断线期间当前会话被删除，重新订阅报不存在后不再提供停止已删除会话的回合', async () => {
  app = await renderApp('/s/s1', {});
  await act(async () => server().reply('session/subscribe', snapshot([turn('t1')], { session: { running: true } })));
  expect(main().getByRole('button', { name: '停止' })).toBeTruthy();
  act(() => app?.session.reconnect());
  await app.reconnect();
  await act(async () => {
    server().reply('sessions/list', { sessions: [], groups: [], workspaces: [HOME_WORKSPACE] });
    server().fail('session/subscribe', '会话不存在', 'not-found');
  });
  expect(Boolean(main().queryByRole('button', { name: '停止' }))).toBe(false);
});

it('原始 JSON 缩进后保留原来的大整数', async () => {
  app = await renderApp('/s/s1', {
    'session/subscribe': () =>
      snapshot([
        agentMessage('a1', '结果', { raw: '{"id":9007199254740993, "message":["结果, : { }", { }, [ ], 1.00e+3]}' }),
      ]),
  });
  fireEvent.click(await screen.findByRole('button', { name: '原始 JSON' }));
  expect(document.querySelector('.message-raw-text')?.textContent).toBe(
    [
      '{',
      '  "id": 9007199254740993,',
      '  "message": [',
      '    "结果, : { }",',
      '    {},',
      '    [],',
      '    1.00e+3',
      '  ]',
      '}',
    ].join('\n'),
  );
});

it('快照还没到时，收到运行中摘要也不发不指定轮次的停止', async () => {
  app = await renderApp('/s/s1', {});
  expect(requests('session/subscribe')).toHaveLength(1);
  act(() =>
    server().notify('sessions/changed', {
      upserts: [summary('s1', { running: true })],
      removes: [],
      groups: [],
      workspaces: [HOME_WORKSPACE],
    }),
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(requests('turn/abort')).toEqual([]);
});

it('手机会话设置占满屏幕时，新到回复留到返回聊天后才标已读', async () => {
  stubViewport(390, { coarse: true });
  app = await renderApp('/s/s1/settings', { 'session/subscribe': () => snapshot([]) });
  expect(document.querySelector('.shell')?.getAttribute('data-phone')).toBe('right');
  act(() =>
    server().notify('sessions/changed', {
      upserts: [summary('s1', { unread: true, lastReplyAt: 100 })],
      removes: [],
      groups: [],
      workspaces: [HOME_WORKSPACE],
    }),
  );
  expect(requests('session/markSeen')).toEqual([]);
  fireEvent.click(within(screen.getByRole('complementary')).getByRole('button', { name: '返回' }));
  await vi.waitFor(() => expect(requests('session/markSeen')).toEqual([{ sessionId: 's1' }]));
});

it.each([
  '/s/s1',
  '/s/s1/settings',
])('桌面前台 %s 连续收到两条未读摘要，中间没有已读推送，第二条也应标记已读', async path => {
  app = await renderApp(path, { 'session/subscribe': () => snapshot([]), 'session/markSeen': () => ({}) });
  for (const lastReplyAt of [AT, AT + 1000]) {
    await act(async () =>
      server().notify('sessions/changed', {
        groups: [],
        workspaces: [HOME_WORKSPACE],
        removes: [],
        upserts: [summary('s1', { unread: true, lastReplyAt })],
      }),
    );
  }
  expect(requests('session/markSeen')).toHaveLength(2);
});

it('已结束的同批调用含一个已完成后台任务时，全部展开仍能看到成功的查找记录', async () => {
  app = await renderApp('/s/s1', {
    'background/list': () => ({
      tasks: [
        backgroundTask('job', {
          status: 'completed',
          endedAt: AT + 1000,
          call: { tool: 'zz_job', turnId: 't1', callId: 'call-job' },
        }),
      ],
    }),
    'session/subscribe': () =>
      snapshot([
        turn('t1', { outcome: 'replied' }),
        toolCall('l', 'zz_lookup', { batch: 'b1', lookup: true }),
        toolCall('call-job', 'zz_job', { batch: 'b1', taskId: 'job' }),
      ]),
  });
  fireEvent.click(await main().findByRole('button', { name: '全部展开' }));
  expect(main().getByRole('region', { name: '对话' }).textContent).toContain('zz_lookup');
});

it('重新订阅时同一条目换了附件，读取期间只展示当前文件的内容', async () => {
  const next = deferred<unknown>();
  const withFile = (file: string) =>
    snapshot([userMessage('u1', '文档', { attachments: [{ kind: 'file', name: `${file}.txt`, src: file }] })]);
  const head = withFile('old');
  app = await renderApp(
    '/s/s1',
    { 'session/subscribe': () => head },
    {
      '/api/session-file?sessionId=s1&handle=old': () => new Response('文件甲正文'),
      '/api/session-file?sessionId=s1&handle=new': () => next.promise,
    },
  );
  fireEvent.click(await main().findByRole('button', { name: /old\.txt/ }));
  await screen.findByText('文件甲正文');
  server().serve({ 'session/subscribe': () => withFile('new') });
  await resync(head);
  expect(restCalls().some(call => call.path.endsWith('handle=new'))).toBe(true);
  const preview = screen.getByRole('dialog', { name: 'new.txt' });
  expect(preview.textContent).not.toContain('文件甲正文');
  await act(async () => next.resolve(new Response('文件乙正文')));
  expect(await within(preview).findByText('文件乙正文')).toBeTruthy();
});

it.each(['首次订阅中', '首次订阅失败', '重新订阅失败'])('%s时只收到未读摘要，未看到正文不能记成已读', async when => {
  app = await renderApp('/s/s1', { 'session/markSeen': () => ({}) });
  if (when === '重新订阅失败') {
    const head = snapshot([]);
    await act(async () => server().reply('session/subscribe', head));
    await resync(head);
  }
  if (when !== '首次订阅中') await act(async () => server().fail('session/subscribe', '取不到记录'));
  await act(async () =>
    server().notify('sessions/changed', {
      workspaces: [HOME_WORKSPACE],
      groups: [],
      removes: [],
      upserts: [summary('s1', { unread: true, lastReplyAt: 100 })],
    }),
  );
  if (when !== '首次订阅中') expect(main().queryByRole('region', { name: '对话' })).toBeNull();
  expect(requests('session/markSeen')).toEqual([]);
});

it('向前翻页时到达的补写优先于该页返回的正文', async () => {
  app = await renderApp('/s/s1', {
    'session/subscribe': () => snapshot([agentMessage('m2', '最近')], { before: 'older' }),
  });
  fireEvent.click(main().getByRole('button', { name: '更早的消息' }));
  act(() => push('completed', userMessage('m1', '补完后的消息'), 's1', { replace: true }));
  await act(async () => server().reply('session/history', { items: [userMessage('m1', '未补写的消息')] }));
  expect(document.querySelector('[data-item="m1"]')?.textContent).toContain('补完后的消息');
});

it('撤回查找的历史页没有推进游标，按钮不能一直忙碌', async () => {
  app = await renderApp('/s/s1', {
    'session/subscribe': () =>
      snapshot([notice('n', '撤回了一条消息', { topic: 'group_recall', target: '100' })], { before: 'cur' }),
    'session/history': () => ({ items: [], before: 'cur' }),
  });
  fireEvent.click(main().getByRole('button', { name: '查看原消息' }));
  await act(async () => {});
  expect(requests('session/history')).toHaveLength(1);
  expect(screen.getByText(/历史消息的游标没有前进/)).toBeTruthy();
  const retry = main().getByRole<HTMLButtonElement>('button', { name: '查看原消息' });
  expect(retry.disabled).toBe(false);
  fireEvent.click(retry);
  await act(async () => {});
  expect(requests('session/history')).toHaveLength(2);
});

it('范围回滚的起点没有后台调用，后续受影响的回合有时也要说明撤回限制', async () => {
  app = await renderApp('/s/s1', {
    'session/subscribe': () =>
      snapshot([
        userMessage('u1', '整理', { turnId: 't1', entry: 'opened' }),
        turn('t1', { outcome: 'replied' }),
        agentMessage('a1', '已整理', { turnId: 't1' }),
        userMessage('u2', '生成文档', { turnId: 't2', entry: 'opened' }),
        turn('t2', { outcome: 'replied' }),
        toolCall('c2', 'exec', { turnId: 't2', taskId: 'job' }),
        agentMessage('a2', '已转后台', { turnId: 't2' }),
        rewind([{ turnId: 't2' }, { turnId: 't1' }]),
      ]),
    'background/list': () => ({
      tasks: [
        backgroundTask('job', {
          call: { tool: 'exec', turnId: 't2', callId: 'c2' },
          status: 'completed',
          endedAt: Date.now(),
        }),
      ],
    }),
    'turn/rewind/preview': () => ({
      revision: 'r1',
      turnIds: ['t1', 't2'],
      messageCount: 4,
      fileCount: 2,
      complete: true,
    }),
  });
  fireEvent.click((await main().findAllByRole('button', { name: '回到这一轮之前' }))[0]);
  fireEvent.click(screen.getByRole('menuitem', { name: '回滚从这里起的文件改动' }));
  await screen.findByText(/预览范围含 2 轮/);
  expect(requests('turn/rewind/preview')).toMatchObject([{ turnId: 't1' }]);
  expect(screen.getByRole('dialog').textContent).toContain('范围内有转到后台的调用');
});
