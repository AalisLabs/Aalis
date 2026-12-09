import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Approval,
  type ApprovalOutcome,
  type ApprovalRequest,
  approvals,
} from '../../packages/api-approval/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { openTerminal, settle } from '../fixtures/terminal.js';
import { declareToolSystemDisplays } from '../fixtures/tool-display.js';

// ════════════════════════════════════════════════════════════
// 终端的审批：终端客户端经 WebUI 服务的会话连接接入，审批面是 webui，身份是 WebUI 控制台。有按键才上报在场；审批推来时
// 输入框换成模态的审批卡，卡上的事实经清洗，用方向键加回车或专用快捷键应答，打字与回车不算应答。
// 启动真的会话服务（审批服务）与终端客户端（假 TTY，收集写出的帧），审批直接经 approvals 发起。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const CONSOLE = { platform: 'webui', userId: 'console' };
/** 浏览器里的另一个 WebUI 客户端：用来让审批在终端不在场时也保持未决 */
const BROWSER = { platform: 'webui', userId: 'browser' };
const isOwner = (p: string, u?: string) => p === 'webui' && (u === 'console' || u === 'browser');

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** owner：权限服务认谁是 owner；缺省认终端与浏览器两个身份 */
async function setup({ owner = isOwner }: { owner?: (platform: string, userId?: string) => boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'aalis-cli-approvals-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const app = new App({ logLevel: 'error', logger: silent });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  await app.plugin(memoryInMemoryPlugin);
  provideHostPaths(app, home);
  const state = join(home, 'state');
  const host = app.bind({ provide, events, approvals, tools, sessionManager });
  host.provide.use(storage, memoryStorage(new Map(), home));
  host.provide.use(authority, { isOwner: owner } as never);
  // 卡上的事实按工具声明的展示种类取
  await app.plugin(toolsPlugin, {});
  declareToolSystemDisplays(host.tools.use);
  await app.plugin(sessionManagerPlugin, {});
  await app.plugin(sessionSettingsPlugin, {});
  await app.plugin(sessionServerPlugin, {});
  const term = await openTerminal(app, { rows: 30, columns: 100 });
  cleanups.push(() => void term.exit());

  const inbound: string[] = [];
  host.events.use.on('inbound:message', msg => void inbound.push(msg.content));
  const press = (name: string, mods: { ctrl?: boolean } = {}) => term.key(name, mods);
  const request = (over: Partial<ApprovalRequest> = {}, signal?: AbortSignal) => {
    const box: { outcome?: ApprovalOutcome } = {};
    const promise = host.approvals.use.request(
      {
        sessionId: 'session-a',
        people: [CONSOLE],
        tool: 'exec',
        alias: over.tool ?? 'exec',
        args: { command: 'ls' },
        rule: 'tool:exec 声明需确认',
        canAnswer: who => owner(who.platform, who.userId),
        approver: 'owner',
        reason: '<原因>',
        ...over,
      },
      signal,
    );
    void promise.then(outcome => {
      box.outcome = outcome;
    });
    return Object.assign(box, { promise });
  };
  const pending = () => host.approvals.use.list();
  const audit = async (n: number) => {
    const file = join(state, 'audit', 'approvals.jsonl');
    const read = () =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as Record<string, unknown>);
    await vi.waitFor(() => expect(read()).toHaveLength(n));
    return read();
  };
  /** 浏览器里一个在场的 owner 客户端，回它收到的审批 */
  const browserPresent = () => {
    const received: Approval[] = [];
    term.surface.attend(BROWSER, { requested: a => void received.push(a), settled() {} }).presence(true);
    return received;
  };
  /** 最后一帧原样（带控制序列） */
  const rawFrame = () => term.rawLines().join('\n');
  return {
    ...term,
    writes: term.tty.writes,
    rawFrame,
    press,
    request,
    pending,
    inbound,
    audit,
    browserPresent,
    sm: host.sessionManager.use,
  };
}

describe('在场：终端最近有输入才算在场', () => {
  it('从没按过键：审批立即按没人在场拒绝，不出卡；按过键之后卡片推到终端', async () => {
    const s = await setup();
    const absent = await s.request().promise;
    expect(absent).toMatchObject({ approved: false, source: 'absent' });
    expect(s.frame()).not.toContain('需要批准');

    await s.type('a');
    const r = s.request();
    await s.shown('需要批准');
    expect(r.outcome).toBeUndefined();
  });

  it('在帮助页按键同样算在场，卡片在帮助页也显示；在帮助页应答，结算的那一行进了聊天区，CHAT 页签带计数', async () => {
    const s = await setup();
    await s.ctrl('g');
    s.request();
    await s.shown('需要批准');
    expect(s.frame()).toContain('[HELP]');
    await s.press('y', { ctrl: true });
    expect(s.frame()).not.toContain('需要批准');
    expect(s.frame()).toContain('CHAT(1)');
  });

  it('按键让终端变为在场时补推来的卡，不接这次按键：这次按键照常处理，从下一次按键起才算应答', async () => {
    const s = await setup();
    const atBrowser = s.browserPresent();
    const r = s.request();
    await settle();
    expect(atBrowser, '审批先挂在浏览器上').toHaveLength(1);
    expect(s.frame()).not.toContain('需要批准');

    // 终端不在场时按下的 ←：补推来的卡这时才出现，owner 还没看到它，← 不选批准
    await s.press('left');
    await s.shown('需要批准');
    expect(s.frame()).not.toContain('❯ 批准');
    await s.press('return');
    expect(r.outcome).toBeUndefined();
    await s.press('left');
    expect(s.frame()).toContain('❯ 批准');
  });

  it('权限服务不认终端身份是 owner：按键也不算在场，收不到卡；审批只推给在场的 owner 客户端', async () => {
    const s = await setup({ owner: (p, u) => p === 'webui' && u === 'browser' });
    const people = [BROWSER];
    await s.type('a');
    expect(await s.request({ people }).promise).toMatchObject({ approved: false, source: 'absent' });

    const atBrowser = s.browserPresent();
    const r = s.request({ people });
    await settle();
    await s.type('b');
    expect(atBrowser).toHaveLength(1);
    expect(s.frame()).not.toContain('需要批准');
    expect(r.outcome).toBeUndefined();
  });

  it('连接断开：卡片撤走；重连之后最近按过键就重报在场，未决的卡重新推来', async () => {
    const s = await setup();
    await s.type('a');
    const r = s.request();
    await s.shown('需要批准');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      s.instance.drop();
      await settle();
      expect(s.frame()).not.toContain('需要批准');
      expect(s.frame()).toContain('连接断开，正在重连');
      // 审批没等到别的在场客户端，仍未决
      expect(r.outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1000);
    } finally {
      vi.useRealTimers();
    }
    await s.shown('已连接');
    await s.shown('需要批准');
    await s.press('y', { ctrl: true });
    expect(r.outcome).toMatchObject({ approved: true });
  });
});

describe('卡片显示', () => {
  it('事实经清洗：转义序列与双向控制符都看得见，原样的控制符不写到终端', async () => {
    const s = await setup();
    await s.type('a');
    s.request({ args: { command: 'rm -rf build\x1b[2J\u202Etxt.exe', cwd: '/srv/app', timeout: 5 } });
    await settle();
    const frame = s.frame();
    expect(frame).toContain('rm -rf build\\x1B[2J⟨U+202E⟩txt.exe');
    expect(frame).toContain('/srv/app');
    expect(frame).toContain('{"timeout":5}');
    expect(frame).toContain('exec');
    expect(frame).toContain('session-a');
    const raw = s.writes.join('');
    expect(raw).not.toContain('build\x1b[2J');
    expect(raw).not.toContain('\u202E');
    // 卡片在时输入框让位，不显示光标
    expect(s.rawFrame()).not.toContain('\x1b[?25h');
  });

  it('事实之前依次写谁要的、要什么人批与原因；原因经清洗', async () => {
    const s = await setup();
    await s.type('a');
    s.request({ people: [{ platform: 'onebot', userId: '30001' }], approver: 1, reason: '清掉\u202E缓存' });
    await settle();
    // 卡内的行（两侧是卡的竖边）
    const card = s
      .frame()
      .split('\n')
      .filter(line => line.startsWith('│'));
    const at = (label: string) => card.findIndex(line => line.includes(label));
    const first = at('谁要的');
    expect(card[first]).toContain('onebot:30001');
    expect(card[first + 1]).toContain('要什么人批');
    expect(card[first + 1]).toContain('1 级以上');
    expect(card[first + 2]).toContain('原因');
    expect(card[first + 2]).toContain('清掉⟨U+202E⟩缓存');
    expect(card[first + 3]).toContain('命令');
  });

  it('几个人的话同在的一轮发起的：谁要的写这一轮有几个人说话；只有 owner 能批的写只有 owner', async () => {
    const s = await setup();
    await s.type('a');
    s.request({
      people: [
        { platform: 'onebot', userId: '30001' },
        { platform: 'onebot', userId: '30002' },
      ],
    });
    await settle();
    const lines = s.frame().split('\n');
    expect(lines.find(line => line.includes('谁要的'))).toContain('这一轮有几个人说话');
    expect(lines.find(line => line.includes('要什么人批'))).toContain('只有 owner');
  });

  it('带着来源私聊的对方的：要什么人批写够门槛的人或这个人', async () => {
    const s = await setup();
    await s.type('a');
    const holder = { platform: 'onebot', userId: '30002' };
    s.request({ holder });
    s.request({ approver: 1, holder });
    await settle();
    expect(
      s
        .frame()
        .split('\n')
        .find(line => line.includes('要什么人批')),
    ).toContain('owner，或来源私聊的对方 onebot:30002');
    await s.press('y', { ctrl: true });
    await settle();
    expect(
      s
        .frame()
        .split('\n')
        .find(line => line.includes('要什么人批')),
    ).toContain('1 级以上，或来源私聊的对方 onebot:30002');
  });

  it('判定里有要问的：卡上写申请的项；没有的不写这一行', async () => {
    const s = await setup();
    await s.type('a');
    s.request({ asks: ['读 /u/x：不在这个会话可读的范围里', '写 /u/y：超出了可写范围'] });
    s.request({});
    await settle();
    expect(
      s
        .frame()
        .split('\n')
        .find(line => line.includes('申请的项')),
    ).toContain('读 /u/x：不在这个会话可读的范围里；写 /u/y：超出了可写范围');
    await s.press('y', { ctrl: true });
    await settle();
    expect(s.frame()).not.toContain('申请的项');
  });

  it('diff 逐行显示', async () => {
    const s = await setup();
    await s.type('a');
    s.request({
      tool: 'file_edit',
      args: { path: 'src/app.ts', oldText: 'const a = 1;', newText: 'if (a)\n\treturn 2;' },
    });
    await settle();
    expect(s.frame()).toContain('src/app.ts');
    expect(s.frame()).toContain('-const a = 1;');
    expect(s.frame()).toContain('+if (a)');
    // 制表符按空格显示，不原样写到终端
    expect(s.frame()).toContain('+    return 2;');
    expect(s.rawFrame()).not.toContain('\t');
  });

  it.each([
    ['一行太长', `HEAD${'x'.repeat(5000)}TAIL`, '字'],
    ['行数太多', Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join('\n'), '行'],
  ])('%s：保留首尾，写明省略了多少', async (_case, command, unit) => {
    const s = await setup();
    await s.type('a');
    s.request({ args: { command } });
    await settle();
    const frame = s.frame();
    const [head, tail] = unit === '字' ? ['HEAD', 'TAIL'] : ['line-1 ', 'line-100'];
    expect(frame).toContain(head);
    expect(frame).toContain(tail);
    expect(frame).toMatch(new RegExp(`省略 [\\d,]+ ${unit}`));
    // 卡片挤不掉标题栏与页脚
    expect(frame).toContain('[CHAT]');
    expect(frame).toContain('^C 退出');
  });

  it('子会话里的审批：事实之前多一行「子任务」，写根会话以下的各级标题；名字里的转义序列照清洗显示，换行与别的多行事实一样成续行、缩进到值的那一列；根会话的卡没有这一行', async () => {
    const s = await setup();
    await s.type('a');
    const parent = (await s.sm.createSession({ name: '父会话' }, { createdFrom: 'webui' })).id;
    const named = (await s.sm.createChildSession(parent, { name: '整理资料' })).id;
    const odd = (await s.sm.createChildSession(parent, { name: '坏\x1b[2J\n名字' })).id;
    const lines = () => s.frame().split('\n');
    const lineOf = (text: string) => lines().findIndex(line => line.includes(text));
    /** text 在这一行从第几列显示起：这里出现的汉字各占两列 */
    const columnOf = (line: string, text: string) =>
      [...line.slice(0, line.indexOf(text))].reduce((n, c) => n + (c >= '\u4e00' && c <= '\u9fff' ? 2 : 1), 0);

    s.request({ sessionId: parent });
    await settle();
    expect(lineOf('命令')).toBeGreaterThan(0);
    expect(s.frame()).not.toContain('子任务');
    await s.press('y', { ctrl: true });

    s.request({ sessionId: named });
    await settle();
    expect(lines()[lineOf('子任务')]).toContain('整理资料');
    expect(lineOf('子任务')).toBeLessThan(lineOf('命令'));
    await s.press('y', { ctrl: true });

    s.request({ sessionId: odd });
    await settle();
    const row = lineOf('子任务');
    expect(lines()[row]).toContain('坏\\x1B[2J');
    expect(lines()[row + 1]).toContain('名字');
    expect(columnOf(lines()[row + 1], '名字'), '续行缩进到值的那一列，冒充不了带标签的一行').toBe(
      columnOf(lines()[row], '坏'),
    );
    expect(s.writes.join('')).not.toContain('坏\x1b[2J');
  });

  it('几张卡同时在：先显示先到的并写明还有几张，答完显示下一张', async () => {
    const s = await setup();
    await s.type('a');
    const first = s.request({ args: { command: 'echo first' } });
    const second = s.request({ sessionId: 'session-b', args: { command: 'echo second' } });
    await settle();
    expect(s.frame()).toContain('echo first');
    expect(s.frame()).toContain('还有 1 张');
    expect(s.frame()).not.toContain('echo second');

    await s.press('left');
    await s.press('return');
    expect(first.outcome).toMatchObject({ approved: true });
    expect(s.frame()).toContain('echo second');
    expect(s.frame()).toContain('session-b');
    expect(s.frame()).not.toContain('还有');
    // 下一张从不选中开始：上一张的选择不带过来，回车不算应答
    expect(s.frame()).not.toContain('❯ 批准');
    await s.press('return');
    expect(second.outcome).toBeUndefined();
  });
});

describe('模态应答', () => {
  it('推出时不选中，回车不算应答；← 选批准、→ 选拒绝，回车确定；审计记在 webui 审批面名下', async () => {
    const s = await setup();
    await s.type('a');
    const r = s.request();
    await settle();
    await s.press('return');
    expect(r.outcome, '没选就按回车不得应答').toBeUndefined();
    expect(s.pending()).toHaveLength(1);

    await s.press('right');
    expect(s.frame()).toContain('❯ 拒绝');
    await s.press('left');
    expect(s.frame()).toContain('❯ 批准');
    await s.press('return');
    expect(r.outcome).toMatchObject({ approved: true });
    expect(s.frame()).not.toContain('需要批准');
    expect(s.frame()).toContain('审批 exec：已批准');

    const [, decision] = await s.audit(2);
    expect(decision).toMatchObject({
      state: 'approved',
      source: 'answer',
      responder: CONSOLE,
      surface: { name: 'webui', plugin: '@test/webui-surface' },
    });
  });

  it('有回合的卡多一项「这一轮都批」，排在批准与拒绝之间：← → 在三项间移、到头不再动，选它回车即这一轮都批，聊天区写明；同一轮再要这个工具不再出卡', async () => {
    const s = await setup();
    await s.type('a');
    const r = s.request({ turnId: 'turn-a' });
    await settle();
    await s.press('left');
    expect(s.frame()).toContain('❯ 批准');
    await s.press('right');
    expect(s.frame()).toContain('❯ 这一轮都批');
    await s.press('right');
    await s.press('right');
    expect(s.frame()).toContain('❯ 拒绝');
    await s.press('left');
    expect(s.frame()).toContain('❯ 这一轮都批');
    await s.press('return');
    expect(r.outcome).toMatchObject({ approved: true });
    expect(s.frame()).toContain('审批 exec：已批准（这一轮都批）');
    const again = s.request({ turnId: 'turn-a', args: { command: 'pwd' } });
    await settle();
    expect(again.outcome).toMatchObject({ approved: true });
    expect(s.frame()).not.toContain('需要批准');
  });

  it.each([
    ['Ctrl+Y 批准', 'y', { approved: true }],
    ['Ctrl+N 拒绝', 'n', { approved: false, source: 'answer' }],
  ])('专用快捷键：%s', async (_case, key, outcome) => {
    const s = await setup();
    await s.type('a');
    const r = s.request();
    await settle();
    await s.press(key, { ctrl: true });
    expect(r.outcome).toMatchObject(outcome);
    expect(s.frame()).not.toContain('需要批准');
  });

  it('卡片在时打字与回车都不算应答，也不进输入框、不发出去', async () => {
    const s = await setup();
    await s.type('ab');
    const r = s.request();
    await settle();
    await s.type('y');
    await s.press('return');
    await s.type('yes');
    await s.press('return');
    expect(r.outcome).toBeUndefined();
    expect(s.pending()).toHaveLength(1);
    expect(s.inbound).toEqual([]);

    await s.press('y', { ctrl: true });
    expect(r.outcome).toMatchObject({ approved: true });
    // 卡片之前打的字还在输入框里，卡片在时打的字没进去
    expect(s.frame()).toContain('You ab');
    expect(s.frame()).not.toContain('You aby');
  });

  it('应答被拒（卡片推出之后终端身份不再能批这一张）：卡片关掉，写明原因，审批照旧等别的客户端', async () => {
    let terminalIsOwner = true;
    const s = await setup({
      owner: (p, u) => p === 'webui' && (u === 'browser' || (u === 'console' && terminalIsOwner)),
    });
    s.browserPresent();
    await s.type('a');
    const r = s.request({ people: [BROWSER] });
    await settle();
    expect(s.frame()).toContain('需要批准');
    terminalIsOwner = false;
    await s.press('y', { ctrl: true });
    expect(s.frame()).not.toContain('需要批准');
    expect(s.frame()).toContain('审批 exec：应答没有生效：应答人不能批这一张');
    expect(r.outcome).toBeUndefined();
    expect(s.pending()).toHaveLength(1);
  });

  it('卡片在别处结算（回合中止）：卡片关掉，聊天区留一行', async () => {
    const s = await setup();
    await s.type('a');
    const turn = new AbortController();
    const r = s.request({}, turn.signal);
    await settle();
    expect(s.frame()).toContain('需要批准');
    turn.abort();
    await r.promise;
    await settle();
    expect(s.frame()).not.toContain('需要批准');
    expect(s.frame()).toContain('审批 exec：已撤销');
  });
});
