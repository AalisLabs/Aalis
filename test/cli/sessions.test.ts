import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Language, SOURCE_LANGUAGE } from '../../packages/cli/src/language.js';
import { RequestFailed } from '../../packages/cli/src/session-view.js';
import { fingerprint } from '../../packages/schema-i18n/src/index.js';
import { said, scriptedInstance, settle, TERMINAL_ENV, terminalOn } from '../fixtures/terminal.js';

// ════════════════════════════════════════════════════════════
// 终端里换会话：/new 退订当前会话、清空聊天区，下一句话再新建；/resume 列出「我的」区的前 20 个会话（编号、标题、最后活动与
// 状态，当前的标出来），/resume <编号或会话 id> 退订当前会话、清空聊天区、订上它并画出快照里的条目，之后的话发到它。编号指最近
// 一次列出的；没有这一号、订不上、列不出时聊天区写一行原因；参数不对时写用法，什么都不发。/continue 请当前会话接着做被打断的
// 那一轮，没成时写一行原因，还没有会话时写用法。
// 实例是照会话协议回应的替身，终端是假 TTY
// ════════════════════════════════════════════════════════════

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const summary = (id: string, title: string, flags: Record<string, boolean> = {}) => ({
  id,
  title,
  childCount: 0,
  kind: 'owner',
  section: 'owner',
  createdAt: 0,
  updatedAt: Date.UTC(2026, 11, 1, 8, 30),
  running: false,
  error: false,
  interrupted: false,
  unread: false,
  archived: false,
  background: 0,
  ...flags,
});

/** 会话 new1 由第一句话建出；s2、s3 是早先的会话，快照里各有一句她的回复。language 给终端界面的语言（缺省原文） */
async function setup(language?: Language) {
  let created = 0;
  const instance = scriptedInstance(
    {
      'session/create': () => ({ session: { id: `new${++created}` } }),
      'sessions/list': () => ({
        sessions: [
          summary('new1', '<刚建的>'),
          summary('s2', '<早先的>', { running: true, unread: true }),
          summary('s3', '<出过错的>', { error: true }),
          summary('s4', '<断了的>', { interrupted: true }),
        ],
        groups: [],
        workspaces: [],
      }),
      'session/subscribe': ({ sessionId }) => {
        if (sessionId === 'gone') throw new RequestFailed('<会话不在>', 'not-found');
        const items = sessionId === 'new1' ? [] : [said(`${sessionId}/1`, `<${sessionId} 里的回复>`)];
        // s4 的最近一轮被打断，更早的一轮也被打断过
        const cut = (turnId: string) => ({
          kind: 'turn' as const,
          itemId: turnId,
          turnId,
          at: 0,
          outcome: 'interrupted' as const,
        });
        if (sessionId === 's4') {
          items.unshift(cut('t0'));
          items.push(cut('t1'));
        }
        return { epoch: 'e1', seq: 0, items, approvals: [] };
      },
      'turn/resume': ({ sessionId }) => {
        if (sessionId !== 's4') throw new RequestFailed('<最近一轮没有被打断>', 'conflict');
        return {};
      },
    },
    language && (() => language),
  );
  const term = await terminalOn(async () => instance.endpoint, { rows: 30, columns: 100 });
  cleanups.push(() => term.exit());
  const sent = () => instance.called('turn/send').map(r => r.params);
  return { ...term, instance, sent };
}

describe('/new', () => {
  it('退订当前会话、清空聊天区；下一句话新建会话再发出', async () => {
    const s = await setup();
    await s.say('<第一句>');
    await vi.waitFor(() => expect(s.sent()).toEqual([{ sessionId: 'new1', content: '<第一句>' }]));
    await s.say('/resume s2');
    await s.shown('<s2 里的回复>');
    await s.say('/new');
    await vi.waitFor(() =>
      expect(s.instance.requests.at(-1)).toEqual({ method: 'session/unsubscribe', params: { sessionId: 's2' } }),
    );
    expect(s.frame()).not.toContain('<s2 里的回复>');
    await s.say('<另起一句>');
    await vi.waitFor(() => expect(s.sent().at(-1)).toEqual({ sessionId: 'new2', content: '<另起一句>' }));
    expect(s.instance.called('turn/send').every(r => r.params.content !== '/new')).toBe(true);
  });
});

describe('/resume', () => {
  async function resize(term: Awaited<ReturnType<typeof terminalOn>>, columns: number) {
    term.tty.output.columns = columns;
    term.tty.output.emit('resize');
    await settle();
  }

  it('过长的状态译文占满整行时折行显示，保留末尾文字', async () => {
    const text = 'Cette conversation contient une nouvelle réponse';
    const unread = { language: 'fr', text, from: fingerprint('有新回复') };
    const s = await setup({
      chain: ['fr'],
      packs: new Map([['@aalis/cli', new Map([['sessionUnread', [unread]]])]]),
    });
    s.tty.output.columns = 40;
    await s.say('/resume');
    expect(
      s
        .lines()
        .map(line => line.trim())
        .join(' '),
    ).toContain(text);
  });

  it('40 列英文列表省去放不下的时间，保留编号和全部状态，窗口变宽时恢复时间', async () => {
    const instance = scriptedInstance(
      { 'sessions/list': () => ({ sessions: [summary('s1', '示例', { running: true, unread: true })] }) },
      () => ({ chain: ['en'], packs: new Map() }),
    );
    const term = await terminalOn(async () => instance.endpoint, { columns: 40 });
    cleanups.push(() => term.exit());
    await term.say('开始');
    await term.say('/resume');
    expect(term.frame()).toContain('1. current, running, new reply');
    await resize(term, 100);
    const wide = term.lines().find(line => line.includes('示例'))!;
    expect(wide).toMatch(/1\. 示例, .*\d.*, current, running, new reply/);
    // 英文行除标题外每个字符占一列，恰好能放下时间时仍保留它。
    const withoutTitle = wide.replace('示例', '');
    await resize(term, withoutTitle.length);
    expect(term.lines()).toContain(withoutTitle);
    instance.endpoint.language = async () => SOURCE_LANGUAGE;
    instance.push('session/config/changed', {});
    await settle();
    expect(term.frame()).toContain('当前，运行中，有新回复');
  });

  it('长标题只用编号、最后活动和状态剩下的列，窗口变宽或变窄时重新排', async () => {
    const title = '周报'.repeat(18);
    const instance = scriptedInstance({
      'sessions/list': () => ({ sessions: [summary('s1', title, { interrupted: true })] }),
    });
    const term = await terminalOn(async () => instance.endpoint, { columns: 60 });
    cleanups.push(() => term.exit());
    await term.say('开始');
    await term.say('/resume');
    const row = () => term.lines().find(line => line.includes('周报'));
    expect(row()).toMatch(/│ 1\. 周报.*…，.*\d.*，当前，被打断$/);
    await resize(term, 140);
    expect(row()).toContain(title);
    await resize(term, 64);
    expect(row()).toMatch(/│ 1\. 周报.*…，.*\d.*，当前，被打断$/);
  });

  it('会话标题无法显示时按列出失败处理，后续输入仍能发出', async () => {
    const instance = scriptedInstance({
      'sessions/list': () => ({ sessions: [{ ...summary('s1', ''), title: null }] }),
    });
    const term = await terminalOn(async () => instance.endpoint);
    cleanups.push(() => term.exit());
    await term.say('/resume');
    expect(term.frame()).toContain('没能列出会话');
    await term.say('/resume 1');
    expect(term.frame()).toContain('没有第 1 个');
    await term.say('继续');
    expect(instance.called('turn/send')[0].params.content).toBe('继续');
  });

  it('标题里的换行、制表符与控制符按转义显示，会话只占一行', async () => {
    const instance = scriptedInstance({ 'sessions/list': () => ({ sessions: [summary('x', '上行\n下行\t\x1b')] }) });
    const s = await terminalOn(async () => instance.endpoint);
    cleanups.push(() => s.exit());
    await s.say('/resume');
    expect(s.frame()).toMatch(/上行\\x0A下行\\x09\\x1B，.*\d$/m);
    expect(s.lines()).toHaveLength(s.tty.output.rows);
  });
  it('不带参数：列出「我的」区的前 20 个会话，编号、标题、最后活动与状态，当前的标出来', async () => {
    const s = await setup();
    await s.say('<第一句>');
    await vi.waitFor(() => expect(s.sent()).toHaveLength(1));
    await s.say('/resume');
    await s.shown('<出过错的>');
    expect(s.instance.called('sessions/list').map(r => r.params)).toEqual([{ section: 'owner', limit: 20 }]);
    const lines = s.lines();
    const row = (title: string) => lines.find(line => line.includes(title)) ?? '';
    expect(lines.some(line => /◆ System\s+│ 「我的」区的会话/.test(line))).toBe(true);
    expect(row('<刚建的>')).toMatch(/│ 1\. <刚建的>，.*\d.*，当前$/);
    expect(row('<早先的>')).toMatch(/│ 2\. <早先的>，.*\d.*，运行中，有新回复$/);
    expect(row('<出过错的>')).toMatch(/│ 3\. <出过错的>，.*\d.*，出错$/);
    expect(row('<出过错的>'), '出错的会话不写需要处理').not.toContain('需要处理');
    expect(row('<断了的>')).toMatch(/│ 4\. <断了的>，.*\d.*，被打断$/);
    expect(s.instance.called('turn/send')).toHaveLength(1);
  });

  it('英文界面：各行的标题、最后活动与状态之间按英文分隔', async () => {
    const s = await setup({ chain: ['en'], packs: new Map() });
    await s.say('<第一句>');
    await vi.waitFor(() => expect(s.sent()).toHaveLength(1));
    await s.say('/resume');
    await s.shown('<出过错的>');
    const row = (title: string) => s.lines().find(line => line.includes(title)) ?? '';
    expect(row('<刚建的>')).toMatch(/│ 1\. <刚建的>, .*\d.*, current$/);
    expect(row('<早先的>')).toMatch(/│ 2\. <早先的>, .*\d.*, running, new reply$/);
  });

  it('带编号：接回最近一次列出的那一个，退订当前会话、清空聊天区、画出它快照里的条目，之后的话发到它', async () => {
    const s = await setup();
    await s.say('<第一句>');
    await vi.waitFor(() => expect(s.sent()).toHaveLength(1));
    await s.say('/resume');
    await s.shown('<出过错的>');
    await s.say('/resume 3');
    await s.shown('<s3 里的回复>');
    expect(s.instance.requests.slice(-2)).toEqual([
      { method: 'session/unsubscribe', params: { sessionId: 'new1' } },
      { method: 'session/subscribe', params: { sessionId: 's3', env: TERMINAL_ENV } },
    ]);
    expect(s.frame()).not.toContain('<出过错的>');
    await s.say('<接着说>');
    await vi.waitFor(() => expect(s.sent().at(-1)).toEqual({ sessionId: 's3', content: '<接着说>' }));
  });

  it('带会话 id：不用先列出，直接接回；还没有会话时不退订', async () => {
    const s = await setup();
    await s.say('/resume s2');
    await s.shown('<s2 里的回复>');
    expect(s.instance.called('session/unsubscribe')).toEqual([]);
    expect(s.instance.called('session/create')).toEqual([]);
  });

  it('没有这一号（没列过、超出列表）：写明先列出，不换会话', async () => {
    const s = await setup();
    await s.say('/resume 2');
    await s.shown('没有第 2 个：先输入 /resume 列出会话');
    await s.say('/resume');
    await s.shown('<出过错的>');
    await s.say('/resume 9');
    await s.shown('没有第 9 个：先输入 /resume 列出会话');
    expect(s.instance.called('session/subscribe')).toEqual([]);
  });

  it('订不上（会话不在）：写明会话与原因，下一句话新建会话', async () => {
    const s = await setup();
    await s.say('/resume gone');
    await s.shown('没能订上会话 gone：<会话不在>');
    await s.say('<再说>');
    await vi.waitFor(() => expect(s.sent()).toEqual([{ sessionId: 'new1', content: '<再说>' }]));
  });

  it('「我的」区没有会话：写明没有，不写标题', async () => {
    const instance = scriptedInstance({ 'sessions/list': () => ({ sessions: [], groups: [], workspaces: [] }) });
    const s = await terminalOn(async () => instance.endpoint, { rows: 30, columns: 100 });
    cleanups.push(() => s.exit());
    await s.say('/resume');
    await s.shown('「我的」区没有会话');
    expect(s.frame()).not.toContain('/resume <编号> 接回');
  });

  it('没连上时列不出：写明没有连上', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    s.instance.drop();
    await settle();
    await s.say('/resume');
    expect(s.frame()).toContain('没能列出会话：没有连上 Aalis');
  });
});

describe('/continue', () => {
  it('被打断的一轮在聊天区写「这一轮被打断」，最近一轮的另写怎么接着做；/continue 对当前会话发 turn/resume', async () => {
    const s = await setup();
    await s.say('/resume s4');
    await s.shown('这一轮被打断。输入 /continue 接着做');
    const cuts = s.lines().filter(line => line.includes('这一轮被打断'));
    expect(cuts.map(line => line.includes('/continue'))).toEqual([false, true]);
    await s.say('/continue');
    await vi.waitFor(() => expect(s.instance.called('turn/resume').map(r => r.params)).toEqual([{ sessionId: 's4' }]));
  });

  it('没成（最近一轮没有被打断、在跑）：写一行原因', async () => {
    const s = await setup();
    await s.say('/resume s2');
    await s.shown('<s2 里的回复>');
    await s.say('/continue');
    await s.shown('没能接着做：<最近一轮没有被打断>');
  });
});

describe('参数不对', () => {
  it.each([
    '/new 帮我写个脚本',
    '/resume 2 3',
    '/continue 接着说',
    '/continue',
  ])('%j（还没有会话）：写用法，什么都不发', async line => {
    const s = await setup();
    await s.say(line);
    await s.shown('/continue  接着做当前会话里被打断的那一轮');
    const usage = s.lines().flatMap(line => (line.includes('│') ? [line.split('│')[1].trim()] : []));
    expect(usage.slice(usage.lastIndexOf('用法：'), usage.lastIndexOf('用法：') + 4)).toEqual([
      '用法：',
      '/new  另起一个会话（下一句话新建）',
      '/resume  列出「我的」区的会话；/resume <编号或会话 id> 接回一个',
      '/continue  接着做当前会话里被打断的那一轮',
    ]);
    expect(s.instance.methods()).toEqual(['initialize', 'background/watch', 'background/list']);
  });
});

it('帮助页写着这三条指令', async () => {
  const instance = scriptedInstance();
  const s = await terminalOn(async () => instance.endpoint, { rows: 60, columns: 100 });
  cleanups.push(() => s.exit());
  await s.ctrl('g');
  expect(s.frame()).toMatch(/\/new\s+另起一个会话（下一句话新建）/);
  expect(s.frame()).toMatch(/\/resume\s+列出「我的」区的会话；\/resume <编号或会话 id> 接回一个/);
  expect(s.frame()).toMatch(/\/continue\s+接着做当前会话里被打断的那一轮/);
});
