import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Approval, type ApprovalSurface, approvals } from '../../packages/api-approval/src/index.js';
import { authority, type Judgment, originTurnOf } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import {
  type AccessTier,
  type BoundaryPolicy,
  reach,
  type SessionBoundary,
} from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallRequest, tools } from '../../packages/api-tools/src/index.js';
import { markTriggered } from '../../packages/api-trigger/src/index.js';
import { type App, definePlugin, hostConfig, optional, provide } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { FromTurn, IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { seedRooms } from '../fixtures/rooms.js';
import { client } from '../fixtures/session-client.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 要人批的工具调用 → 执行守卫 → 审批，整条接线：真实的工具注册表、权限插件与会话服务，一个 WebUI 审批面上有一条在场的
// owner 连接。守卫按次序判：硬禁与封禁拒；门槛不够或要确认的出卡（会话开了免确认时够门槛的直接做、不够的直接拒）；出卡要
// 这一轮是人亲手发起的、要人批时是问、调用里写了原因、审批服务在。能批的人：判定要问的只有 owner，否则够这次门槛的人。
// 上下文按 agent 工具循环的填法构造；房间是会话表里预置的记录；档位与审批设置由触及的替身给。
// ════════════════════════════════════════════════════════════

const OWNER = { platform: 'webui', userId: 'console' };
const OWNER_QQ = { platform: 'onebot', userId: '99999' };
const MEMBER_QQ = { platform: 'onebot', userId: '30001' };
/** 2 级、1 级的群友（各用例里按需登记等级） */
const L2_QQ = { platform: 'onebot', userId: '30002' };
const L1_QQ = { platform: 'onebot', userId: '30003' };
const MINE = 'session-mine';
const ROOM = 'onebot:10000:group:20001';
const OWNER_DM = `onebot:10000:private:${OWNER_QQ.userId}`;
const MEMBER_DM = `onebot:10000:private:${MEMBER_QQ.userId}`;
const PROBE = 'zz_confirm_probe';
const REASON = '清掉旧的构建产物';
/** 写了原因的参数 */
const ARGS = { command: 'rm -rf build', _approval: { reason: REASON } };

/** 守卫回给模型的话（见 plugin-authority 的 texts.ts） */
const NOT_HAND = '这一轮不是人亲手发起的，出不了审批卡';
const BOUNDARY_DENY = '这个会话要人批时直接拒绝';
const NO_REASON = '调用里要写原因才能出审批卡';
const SUBTASK = '子任务里不出审批卡';

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const surfacePlugin = (out: { surface?: ApprovalSurface }) =>
  definePlugin({
    name: '@test/webui-surface',
    uses: { approvals: optional(approvals) },
    apply: ({ approvals }) => {
      out.surface = approvals.use.registerSurface('webui');
    },
  });

interface Setup {
  /** 不登记会话服务（没有审批服务） */
  withoutApprovals?: boolean;
  appConfig?: Record<string, unknown>;
  /** 探针的门槛，缺省 0 */
  level?: number;
  /** 探针声明的确认，缺省要确认 */
  confirm?: boolean;
  /** 触及的替身给的档位与审批设置；不给时没有触及服务 */
  boundary?: SessionBoundary;
  /** 探针声明为起命令的工具（收出沙箱的申请） */
  sandboxed?: true;
  /** 给了时探针声明碰本机的写，处理函数先经 approveFor 交这些判定，没放行回 refused */
  judgments?: readonly Judgment[];
}

async function setup({
  withoutApprovals = false,
  appConfig = {},
  level = 0,
  confirm = true,
  boundary,
  sandboxed,
  judgments,
}: Setup = {}) {
  const { app } = hostedApp({ owners: [OWNER_QQ], ...appConfig });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  const home = mkdtempSync(join(tmpdir(), 'aalis-guard-approvals-'));
  homes.push(home);
  provideHostPaths(app, home);
  const state = join(home, 'state');
  const host = app.bind({ provide, events, memory, tools, sessionManager, sessionProtocol, authority, reach });
  host.provide.use(storage, memoryStorage(new Map(), home));
  if (boundary) host.provide.use(reach, { boundaryOf: () => ({ ...boundary }) } as never);
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(authorityPlugin, {});
  const out: { surface?: ApprovalSurface } = {};
  const expected = [toolsPlugin.name, authorityPlugin.name];
  if (withoutApprovals) {
    // 工具注册表必需会话设置：替身，各会话没有自己的值
    await app.plugins.register(sessionValuesPlugin({}));
  } else {
    // 会话设置（工具注册表必需它）与会话服务都必需会话管理；会话表里预置这几个房间（旧写法 id）
    await seedRooms(host.memory.use, { [ROOM]: undefined, [OWNER_DM]: undefined, [MEMBER_DM]: undefined });
    await app.plugins.register(sessionManagerPlugin, {});
    await app.plugins.register(sessionSettingsPlugin, {});
    await app.plugins.register(sessionServerPlugin, {});
    await app.plugins.register(surfacePlugin(out));
    expected.push(sessionServerPlugin.name, '@test/webui-surface');
  }
  for (const name of expected) {
    const s = app.plugins.getPlugin(name)?.state;
    if (s !== 'active') throw new Error(`${name} 未激活（state=${s}）`);
  }

  /** 探针每次执行收到的参数 */
  const received: Array<Record<string, unknown>> = [];
  host.tools.use.register({
    policy: { level, confirm },
    ...(sandboxed && { sandboxed }),
    ...(judgments && { touches: ['local:write'] }),
    // 卡上的事实按声明的展示种类取：探针把 command 声明成命令
    display: { kind: 'command', fields: { command: 'command' } },
    definition: {
      type: 'function',
      function: {
        name: PROBE,
        description: '探针',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      },
    },
    handler: async (args, ctx) => {
      if (judgments) {
        const verdict = await ctx.approveFor(judgments);
        if (!verdict.ok) return `refused: ${String(verdict.reason)}`;
      }
      received.push(args);
      return 'ran';
    },
  });

  let conn: ReturnType<typeof client> | undefined;
  if (!withoutApprovals) {
    const sm = host.sessionManager.use;
    // owner 自己的会话
    await sm.ensureSession(MINE, { name: '我的' });
    if (!out.surface) throw new Error('审批面没登记上');
    conn = client(host.sessionProtocol.use, { identity: OWNER, surface: out.surface });
    await conn.init();
    await conn.call('presence/update', { active: true });
  }

  let seq = 0;
  /** 按 agent 工具循环的填法调一次探针：带回合与调用 id；不给回合时每次一个新回合 */
  const call = (ctx: Ctx, signal?: AbortSignal, args: Record<string, unknown> = ARGS, turnId?: string) => {
    seq++;
    const full: ToolCallRequest = { ...ctx, turnId: turnId ?? `turn-${seq}`, callId: `call-${seq}`, signal };
    return { ctx: full, result: host.tools.use.execute(PROBE, args, full) };
  };
  const pushed = (): Approval[] => conn?.notifications('approval/requested').map(p => p.approval) ?? [];
  /** 等第 n 张卡推到 WebUI */
  const card = async (n = 1) => {
    await vi.waitFor(() => expect(pushed()).toHaveLength(n));
    return pushed()[n - 1];
  };
  const answer = (approval: Approval, decision: 'approve' | 'approve-turn' | 'deny', note?: string) =>
    conn?.call('approval/respond', { approvalId: approval.id, decision, contentHash: approval.contentHash, note });
  const auditFile = join(state, 'audit', 'approvals.jsonl');
  return {
    app,
    host,
    call,
    pushed,
    card,
    answer,
    received,
    runs: () => received.length,
    auditFile,
    /** 审计的各行，等到有 n 行为止 */
    audit: async (n: number) => {
      const read = () =>
        readFileSync(auditFile, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line));
      await vi.waitFor(() => expect(read()).toHaveLength(n));
      return read();
    },
  };
}

type Ctx = Omit<ToolCallRequest, 'turnId' | 'callId'>;

/** 发起它的那一轮：人亲手发来的 */
const handTurn = (who: { platform: string; userId: string }): FromTurn => ({
  platform: who.platform,
  userId: who.userId,
  people: [who],
});

/** 人亲手发起的一轮 */
const hand = (sessionId: string, who: { platform: string; userId: string }): Ctx => ({
  sessionId,
  ...who,
  people: [who],
  inbound: {},
});

/** 子代理那一轮：任务消息不带发言者、带着派它的那一轮，agent 按它填：发言者与这一轮的人取派它的那一轮的 */
const subtask = (sessionId: string, from: FromTurn): Ctx => ({
  sessionId,
  platform: from.platform,
  userId: from.userId,
  people: from.people,
  inbound: { source: 'subagent:task', fromTurn: from },
});

/** 定时任务那一轮：这一轮的人是创建者 owner */
const SCHEDULED: FromTurn = { platform: 'webui', people: [OWNER], source: 'scheduler' };

/** 续做那一轮：按 agent 的填法，工具眼里是发起它的人在调，这一轮的人取发起它的那一轮的 people */
const resumed = (sessionId: string, from: FromTurn): Ctx => ({
  sessionId,
  platform: from.platform,
  userId: from.userId,
  people: from.people,
  inbound: { source: 'bg:bg_x_1', fromTurn: from },
});

/** 几个人的话同在的一轮：这一轮的人是这份名单，没有共同的发言者 */
const several = (sessionId: string, people: Ctx['people']): Ctx => ({
  sessionId,
  platform: 'onebot',
  people,
  inbound: {},
});

describe('要确认的出卡：人亲手发起的一轮，不论是谁、在哪个会话', () => {
  const rows: Array<[string, Ctx]> = [
    ['owner 在 WebUI 亲手发起', hand(MINE, OWNER)],
    ['owner 在自己的 QQ 私聊亲手发起（推到 WebUI）', hand(OWNER_DM, OWNER_QQ)],
    ['owner 在群里亲手发起', hand(ROOM, OWNER_QQ)],
    ['owner 从 WebUI 往群里插话发起', hand(ROOM, OWNER)],
    ['群成员在群里发起', hand(ROOM, MEMBER_QQ)],
    ['对端不是 owner 的私聊里对方发起的', hand(MEMBER_DM, MEMBER_QQ)],
    ['owner 会话里后台任务结束后的续做', resumed(MINE, handTurn(OWNER))],
    ['owner 在群里转到后台的调用，结束后的续做', resumed(ROOM, handTurn(OWNER_QQ))],
  ];

  it.each(rows)('%s：卡上带要什么人批（这次的门槛 0 级）与原因，批准后执行，卡上带着回合与调用 id', async (_l, ctx) => {
    const s = await setup();
    const { ctx: full, result } = s.call(ctx);
    const approval = await s.card();
    expect(approval).toMatchObject({ sessionId: ctx.sessionId, turnId: full.turnId, callId: full.callId, tool: PROBE });
    expect(approval).toMatchObject({ approver: 0, reason: REASON });
    expect(approval.facts).toEqual({ command: 'rm -rf build', params: {} });
    expect(s.runs(), '批准之前不得执行').toBe(0);
    await s.answer(approval, 'approve');
    expect((await result).content).toBe('ran');
    expect(s.received, '原因不交给处理函数').toEqual([{ command: 'rm -rf build' }]);
  });

  it('批准后执行的参数与卡上的事实逐字一致（含 ESC 与 U+202E），也与发起调用时的参数一致', async () => {
    const s = await setup();
    const command = 'cat notes‮txt.sh \u001b[2K; rm -rf ./build';
    const { result } = s.call(hand(MINE, OWNER), undefined, { command, _approval: { reason: REASON } });
    const approval = await s.card();
    await s.answer(approval, 'approve');
    expect((await result).content).toBe('ran');
    expect(s.received).toEqual([{ command }]);
    expect(approval.facts.command).toBe(command);
  });

  it.each([
    ['owner 的会话', hand(MINE, OWNER)],
    ['群里群成员发起的', hand(ROOM, MEMBER_QQ)],
  ])('owner 拒绝（%s）：不执行，模型收到拒绝与说明，不指名应答人', async (_label, ctx) => {
    const s = await setup();
    const { result } = s.call(ctx);
    await s.answer(await s.card(), 'deny', '先别删，备份一下');
    const out = (await result).content;
    expect(s.runs()).toBe(0);
    expect(out).toContain('被拒绝了，说明：「先别删，备份一下」。');
    expect(out).not.toContain('owner');
  });

  it('owner 与群成员派的子任务：不出卡，当场拒，模型收到子任务里不出卡、交回主会话；不推给任何面，不执行', async () => {
    const s = await setup();
    const sm = s.host.sessionManager.use;
    const mineChild = (await sm.createChildSession(MINE, { name: '整理资料' })).id;
    const roomChild = (await sm.createChildSession(ROOM, { name: '查资料' })).id;
    for (const ctx of [subtask(mineChild, handTurn(OWNER)), subtask(roomChild, handTurn(MEMBER_QQ))]) {
      const out = (await s.call(ctx).result).content;
      expect(out).toContain(SUBTASK);
      expect(out).toContain('交回主会话');
    }
    expect(s.pushed(), '不得推给任何审批面').toEqual([]);
    expect(s.runs()).toBe(0);
  });

  it('几个人同在的一轮也出卡：够这次门槛的人能批；owner 批了就执行', async () => {
    const s = await setup();
    const { result } = s.call(several(ROOM, [OWNER_QQ, MEMBER_QQ]));
    const approval = await s.card();
    expect(approval).toMatchObject({ approver: 0, reason: REASON });
    expect(s.runs(), '批准之前不得执行').toBe(0);
    await s.answer(approval, 'approve');
    expect((await result).content).toBe('ran');
  });

  it('等待中回合中止：审批撤销，不执行', async () => {
    const s = await setup();
    const turn = new AbortController();
    const { result } = s.call(hand(MINE, OWNER), turn.signal);
    await s.card();
    turn.abort();
    expect((await result).content).toContain('发起它的回合已结束');
    expect(s.runs()).toBe(0);
  });

  it('同名的两条：审批请求带要执行的那一条的 alias，卡上是它的命令', async () => {
    const s = await setup();
    await s.app.plugins.register(
      definePlugin({
        name: 'zz-twin',
        uses: { tools },
        apply: ({ tools }) => {
          tools.use.register({
            policy: { level: 0, confirm: true },
            display: { kind: 'command', command: '<另一条的命令>' },
            yields: true,
            definition: {
              type: 'function',
              function: { name: PROBE, description: '同名的', parameters: { type: 'object', properties: {} } },
            },
            handler: async () => 'ran',
          });
        },
      }),
    );
    const twin = s.host.tools.use.getAll().find(entry => entry.name === PROBE && entry.pluginName === 'zz-twin');
    if (!twin) throw new Error('同名的那条没登记上');
    const ctx: ToolCallRequest = { ...hand(MINE, OWNER), turnId: 'turn-twin', callId: 'call-twin' };
    const result = s.host.tools.use.execute(twin.alias, ARGS, ctx);
    const approval = await s.card();
    expect(approval.facts).toEqual({ command: '<另一条的命令>', params: { command: 'rm -rf build' } });
    await s.answer(approval, 'deny');
    await result;
  });

  it('同一登记方处处可见的与限这个窗口的同名两条：调限场所的那条，卡上是它的命令', async () => {
    const s = await setup();
    const place = s.host.sessionManager.use.placeOf(ROOM).key;
    // 这个实例 id 与它接上场所键，两个 source 的散列前 4 位十六进制相同
    const owner = 'zz-twin-299603';
    await s.app.plugins.register(
      definePlugin({
        name: owner,
        uses: { tools },
        apply: ({ tools }) => {
          for (const [at, command] of [
            [undefined, '<处处可见的那条的命令>'],
            [place, '<这个窗口的那条的命令>'],
          ] as const) {
            tools.use.register({
              policy: { level: 0, confirm: true },
              display: { kind: 'command', command },
              ...(at !== undefined && { place: at }),
              definition: {
                type: 'function',
                function: { name: 'zz_build', description: '同名的', parameters: { type: 'object', properties: {} } },
              },
              handler: async () => 'ran',
            });
          }
        },
      }),
    );
    const local = s.host.tools.use.getAll().find(entry => entry.pluginName === owner && entry.place === place);
    if (!local) throw new Error('限场所的那条没登记上');
    const ctx: ToolCallRequest = { ...hand(ROOM, OWNER_QQ), turnId: 'turn-local', callId: 'call-local' };
    const result = s.host.tools.use.execute(local.exposed, ARGS, ctx);
    const approval = await s.card();
    expect(approval.facts.command).toBe('<这个窗口的那条的命令>');
    await s.answer(approval, 'deny');
    await result;
  });

  it('审计的请求行带卡上写的要什么人批与原因', async () => {
    const s = await setup();
    const { result } = s.call(hand(ROOM, MEMBER_QQ));
    await s.answer(await s.card(), 'approve');
    await result;
    const [request] = await s.audit(2);
    expect(request).toMatchObject({
      type: 'request',
      people: [MEMBER_QQ],
      approver: 0,
      reason: REASON,
      rule: `tool:${PROBE} 声明要确认`,
    });
  });
});

describe('门槛不够的出卡：够门槛的人能批', () => {
  it('不要确认、门槛 1 级，0 级的群成员发起：卡上写 1 级以上的人能批，owner 批准后执行', async () => {
    const s = await setup({ level: 1, confirm: false });
    const { result } = s.call(hand(ROOM, MEMBER_QQ));
    const approval = await s.card();
    expect(approval).toMatchObject({ approver: 1, reason: REASON });
    await s.answer(approval, 'approve');
    expect((await result).content).toBe('ran');
  });

  it('门槛够、不要确认：直接执行，不出卡，不写原因也行', async () => {
    const s = await setup({ level: 1, confirm: false });
    (s.host.authority.use as AuthorityManager).setUserLevel(MEMBER_QQ, 1);
    expect((await s.call(hand(ROOM, MEMBER_QQ), undefined, { command: 'ls' }).result).content).toBe('ran');
    expect(s.pushed()).toEqual([]);
  });

  it('门槛不够又要确认：够门槛（1 级）的人能批', async () => {
    const s = await setup({ level: 1 });
    const { result } = s.call(hand(ROOM, MEMBER_QQ));
    expect(await s.card()).toMatchObject({ approver: 1 });
    await s.answer(s.pushed()[0], 'approve');
    expect((await result).content).toBe('ran');
  });

  it('几个人同在的一轮取最低：2 级的甲与 0 级的乙同轮调门槛 1 的，出卡、卡上写够 1 级的人能批；2 级的甲与 1 级的乙同轮直接做', async () => {
    const s = await setup({ level: 1, confirm: false });
    (s.host.authority.use as AuthorityManager).setUserLevel(L2_QQ, 2);
    (s.host.authority.use as AuthorityManager).setUserLevel(L1_QQ, 1);
    const { result } = s.call(several(ROOM, [L2_QQ, MEMBER_QQ]));
    expect(await s.card()).toMatchObject({ approver: 1 });
    await s.answer(s.pushed()[0], 'approve');
    expect((await result).content).toBe('ran');
    expect((await s.call(several(ROOM, [L2_QQ, L1_QQ]), undefined, { command: 'ls' }).result).content).toBe('ran');
    expect(s.pushed(), '人人都够的不出卡').toHaveLength(1);
  });
});

describe('这一轮都批：只免批的那张卡上的人，后来的人按等级', () => {
  it('门槛 1 级，0 级的群友要、owner 点了这一轮都批：同一轮再调直接执行；进来 1 级的人照样免，进来别的 0 级的人出卡；下一轮照常出卡', async () => {
    const s = await setup({ level: 1, confirm: false });
    (s.host.authority.use as AuthorityManager).setUserLevel(L1_QQ, 1);
    const other = { platform: 'onebot', userId: '30004' };
    const first = s.call(hand(ROOM, MEMBER_QQ), undefined, ARGS, 'turn-x');
    await s.answer(await s.card(), 'approve-turn');
    expect((await first.result).content).toBe('ran');
    expect((await s.call(hand(ROOM, MEMBER_QQ), undefined, ARGS, 'turn-x').result).content).toBe('ran');
    expect((await s.call(several(ROOM, [MEMBER_QQ, L1_QQ]), undefined, ARGS, 'turn-x').result).content).toBe('ran');
    expect(s.pushed()).toHaveLength(1);
    s.call(several(ROOM, [MEMBER_QQ, other]), undefined, ARGS, 'turn-x');
    expect(await s.card(2)).toMatchObject({ approver: 1 });
    await s.answer(s.pushed()[1], 'deny');
    s.call(hand(ROOM, MEMBER_QQ));
    expect(await s.card(3)).toMatchObject({ approver: 1 });
  });
});

describe('出不了卡：直接拒，不推给任何面，不进审批服务', () => {
  const rows: Array<[string, Ctx, string]> = [
    [
      'owner 建的定时任务（创建者回填成这一轮的人）',
      { sessionId: MINE, platform: 'webui', people: [OWNER], inbound: { source: 'scheduler' } },
      NOT_HAND,
    ],
    ['owner 建的定时任务那一轮派的子任务', subtask(`${MINE}::abcd1234`, SCHEDULED), NOT_HAND],
    [
      '没带发起它的那一轮的子任务（编排的工具节点、mcp-server 派的）',
      {
        sessionId: `${MINE}::abcd1234`,
        platform: 'webui',
        people: [OWNER],
        inbound: { source: 'subagent:task' },
      },
      NOT_HAND,
    ],
    ['匿名编排的工具节点', { sessionId: 'workflow::daily', platform: 'workflow', people: [] }, NOT_HAND],
    ['物理发言者是 owner、名单为空的一轮', { ...hand(MINE, OWNER), people: [] }, NOT_HAND],
    [
      '没有人的一轮（空名单）：她自己开口，不出卡',
      { sessionId: ROOM, platform: 'onebot', people: [], inbound: {} },
      NOT_HAND,
    ],
  ];

  it.each(rows)('%s', async (_label, ctx, text) => {
    const s = await setup();
    const out = (await s.call(ctx).result).content;
    expect(out).toContain(text);
    expect(s.pushed(), '不得推给任何审批面').toEqual([]);
    expect(s.runs()).toBe(0);
    expect(existsSync(s.auditFile), '没进审批服务，没有审计').toBe(false);
  });

  it('调用里没写原因：拒，回按这次调用填好的写法；补上原因再调就出卡', async () => {
    const s = await setup();
    const out = (await s.call(hand(MINE, OWNER), undefined, { command: 'rm -rf build' }).result).content;
    expect(out).toContain(NO_REASON);
    expect(out).toContain(
      JSON.stringify(JSON.stringify({ command: 'rm -rf build', _approval: { reason: '…' } })).slice(1, -1),
    );
    expect(s.pushed()).toEqual([]);
    const { result } = s.call(hand(MINE, OWNER));
    await s.answer(await s.card(), 'approve');
    expect((await result).content).toBe('ran');
  });

  it('起命令的工具写了出沙箱的申请、没写原因：回的写法照这次的申请填', async () => {
    const s = await setup({ sandboxed: true });
    const request = { write: ['/zz/out'] };
    const out = (await s.call(hand(MINE, OWNER), undefined, { command: 'make', _approval: { request } }).result)
      .content;
    expect(out).toContain(NO_REASON);
    expect(out).toContain(
      JSON.stringify(JSON.stringify({ command: 'make', _approval: { reason: '…', request } })).slice(1, -1),
    );
  });

  it.each([
    ['原因不是字符串', { reason: 3 }],
    ['不是对象', '清掉旧的'],
    ['多了别的键', { reason: REASON, request: 'host' }],
  ])('_approval 写错（%s）：报出正确写法，不过守卫、不执行', async (_label, approval) => {
    const s = await setup();
    const out = (await s.call(hand(MINE, OWNER), undefined, { command: 'ls', _approval: approval }).result).content;
    expect(JSON.parse(out).error).toContain('"_approval": {"reason": "<为什么要这样做>"}');
    expect(s.pushed()).toEqual([]);
    expect(s.runs()).toBe(0);
  });

  it('要人批时直接拒绝：要确认的与门槛不够的都拒，不出卡；几个人同在的一轮也一样', async () => {
    const confirmCase = await setup({ boundary: { tier: 'workspace', onBoundary: 'deny', noConfirm: false } });
    expect((await confirmCase.call(hand(MINE, OWNER)).result).content).toContain(BOUNDARY_DENY);
    expect((await confirmCase.call(several(ROOM, [OWNER_QQ, MEMBER_QQ])).result).content).toContain(BOUNDARY_DENY);
    const levelCase = await setup({
      level: 1,
      confirm: false,
      boundary: { tier: 'workspace', onBoundary: 'deny', noConfirm: false },
    });
    expect((await levelCase.call(hand(ROOM, MEMBER_QQ)).result).content).toContain(BOUNDARY_DENY);
    expect((await levelCase.call(several(ROOM, [OWNER_QQ, MEMBER_QQ])).result).content).toContain(BOUNDARY_DENY);
    expect([...confirmCase.pushed(), ...levelCase.pushed()]).toEqual([]);
    expect(confirmCase.runs() + levelCase.runs()).toBe(0);
  });

  it('硬禁：能力被全局禁用，owner 也拒，不出卡', async () => {
    const s = await setup({ appConfig: { deniedCapabilities: [`tool:${PROBE}`] } });
    expect((await s.call(hand(MINE, OWNER)).result).content).toContain('已被系统禁用');
    expect(s.pushed()).toEqual([]);
  });

  it('封禁的人：拒，不出卡', async () => {
    const s = await setup({ level: 1, confirm: false });
    (s.host.authority.use as AuthorityManager).setUserLevel(MEMBER_QQ, -1);
    expect((await s.call(hand(ROOM, MEMBER_QQ)).result).content).toContain('权限不足');
    expect(s.pushed()).toEqual([]);
    expect(s.runs()).toBe(0);
  });

  it('审批服务不在：立即拒并说明原因', async () => {
    const s = await setup({ withoutApprovals: true });
    const out = (await s.call(hand(MINE, OWNER)).result).content;
    expect(s.runs()).toBe(0);
    expect(out).toContain('审批服务不在');
  });
});

describe('免确认：够门槛的直接做，不够门槛的直接拒、不出卡；全机档不免确认', () => {
  it('开了免确认：要确认的工具直接执行，不写原因也行', async () => {
    const s = await setup({ boundary: { tier: 'workspace', onBoundary: 'ask', noConfirm: true } });
    expect((await s.call(hand(ROOM, MEMBER_QQ), undefined, { command: 'ls' }).result).content).toBe('ran');
    expect(s.pushed()).toEqual([]);
  });

  it('子任务里开了免确认：要确认的工具照样直接执行，不出卡', async () => {
    const s = await setup({ boundary: { tier: 'workspace', onBoundary: 'ask', noConfirm: true } });
    const child = (await s.host.sessionManager.use.createChildSession(MINE, { name: '整理资料' })).id;
    expect((await s.call(subtask(child, handTurn(OWNER)), undefined, { command: 'ls' }).result).content).toBe('ran');
    expect(s.pushed()).toEqual([]);
  });

  it('开了免确认：门槛不够的直接拒，不出卡，回话写明要几级', async () => {
    const s = await setup({
      level: 1,
      confirm: false,
      boundary: { tier: 'workspace', onBoundary: 'ask', noConfirm: true },
    });
    const out = (await s.call(hand(ROOM, MEMBER_QQ)).result).content;
    expect(out).toContain('1');
    expect(out).not.toBe('ran');
    expect(s.pushed()).toEqual([]);
    expect(s.runs()).toBe(0);
  });

  it('要人批时是直接拒绝的，免确认不放行：要确认的照样拒', async () => {
    const s = await setup({ boundary: { tier: 'workspace', onBoundary: 'deny', noConfirm: true } });
    expect((await s.call(hand(MINE, OWNER)).result).content).toContain(BOUNDARY_DENY);
    expect(s.runs()).toBe(0);
  });

  it('开了免确认：判定要问的（越出档位、碰受保护的路径）本该 owner 批，门槛按 owner：够普通门槛的群友直接拒、不出卡，owner 直接做', async () => {
    const s = await setup({
      level: 1,
      confirm: false,
      judgments: [{ ok: true, inRange: false, ask: '<写受保护的路径>' }],
      boundary: { tier: 'workspace', onBoundary: 'ask', noConfirm: true },
    });
    (s.host.authority.use as AuthorityManager).setUserLevel(L1_QQ, 1);
    const out = (await s.call(hand(ROOM, L1_QQ)).result).content;
    expect(out).toContain('refused');
    expect(s.pushed()).toEqual([]);
    expect(s.runs()).toBe(0);
    expect((await s.call(hand(MINE, OWNER)).result).content).toBe('ran');
    expect(s.pushed()).toEqual([]);
  });

  it('开了免确认：判定要问的只看这一轮的人是不是全是 owner，权限组与门槛覆盖都不放宽：组员与门槛调到 0 之后的群友都直接拒', async () => {
    const s = await setup({
      level: 1,
      confirm: false,
      judgments: [{ ok: true, inRange: true, ask: '<写受保护的路径>' }],
      boundary: { tier: 'workspace', onBoundary: 'ask', noConfirm: true },
      appConfig: {
        authorityGroups: { helpers: [`tool:${PROBE}`] },
        authorityOverrides: { [`tool:${PROBE}`]: { level: 0, inScope: 0 } },
      },
    });
    (s.host.authority.use as AuthorityManager).setUserGroups(MEMBER_QQ, ['helpers']);
    expect((await s.call(hand(ROOM, MEMBER_QQ)).result).content).toContain('refused');
    expect((await s.call(hand(ROOM, L1_QQ)).result).content).toContain('refused');
    expect((await s.call(several(ROOM, [OWNER_QQ, MEMBER_QQ])).result).content).toContain('refused');
    expect(s.pushed()).toEqual([]);
    expect(s.runs()).toBe(0);
    expect((await s.call(several(ROOM, [OWNER_QQ, OWNER])).result).content).toBe('ran');
  });

  it('全机档没开免确认：确认照问', async () => {
    const s = await setup({ boundary: { tier: 'full', onBoundary: 'ask', noConfirm: false } });
    s.call(hand(MINE, OWNER));
    expect(await s.card()).toMatchObject({ approver: 0 });
  });

  it('没有触及服务时没有免确认：确认照问', async () => {
    const s = await setup();
    s.call(hand(MINE, OWNER));
    expect(await s.card()).toMatchObject({ approver: 0 });
  });
});

describe('卡没结时会话的档位、审批设置或权限变了：撤卡', () => {
  it('改了档位：没结的卡按撤销结算，模型收到原因；没变的设置变动不撤', async () => {
    const boundary: SessionBoundary = { tier: 'workspace', onBoundary: 'ask', noConfirm: false };
    const s = await setup({ boundary });
    const { result } = s.call(hand(MINE, OWNER));
    await s.card();
    // 别的设置变了，档位与审批设置没变：卡照旧等
    await s.host.events.use.emit('session-settings:changed');
    await new Promise(resolve => setTimeout(resolve, 10));
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    boundary.tier = 'readonly';
    await s.host.events.use.emit('session-settings:changed');
    const out = (await result).content;
    expect(out).toContain('这个会话的档位、审批设置或权限变了');
    expect(s.runs()).toBe(0);
  });

  it('宿主文档变了（平台层与全局层）之后要人批时改成直接拒绝：撤卡', async () => {
    const boundary: SessionBoundary = { tier: 'workspace', onBoundary: 'ask', noConfirm: false };
    const s = await setup({ boundary });
    const { result } = s.call(hand(MINE, OWNER));
    await s.card();
    boundary.onBoundary = 'deny';
    s.app.bind({ hostConfig }).hostConfig.use.set('zz-probe', { v: 1 });
    expect((await result).content).toContain('这个会话的档位、审批设置或权限变了');
  });

  it('开了免确认：没结的卡撤掉', async () => {
    const boundary: SessionBoundary = { tier: 'workspace', onBoundary: 'ask', noConfirm: false };
    const s = await setup({ boundary });
    const { result } = s.call(hand(MINE, OWNER));
    await s.card();
    boundary.noConfirm = true;
    await s.host.events.use.emit('session-settings:changed');
    expect((await result).content).toContain('这个会话的档位、审批设置或权限变了');
    expect(s.runs()).toBe(0);
  });

  it('卡结了就不再盯着：之后的设置变动不再去读档位与审批设置', async () => {
    let reads = 0;
    const boundary = {
      get tier(): AccessTier {
        reads++;
        return 'workspace';
      },
      onBoundary: 'ask' as BoundaryPolicy,
      noConfirm: false,
    };
    const s = await setup({ boundary });
    const { result } = s.call(hand(MINE, OWNER));
    await s.card();
    const before = reads;
    await s.host.events.use.emit('session-settings:changed');
    expect(reads, '卡没结时重读').toBeGreaterThan(before);
    await s.answer(s.pushed()[0], 'approve');
    expect((await result).content).toBe('ran');
    const settled = reads;
    await s.host.events.use.emit('session-settings:changed');
    s.app.bind({ hostConfig }).hostConfig.use.set('zz-probe', { v: 1 });
    // watch 在改动之后的下一个微任务里调：等过这一拍再数
    await Promise.resolve();
    expect(reads).toBe(settled);
  });
});

describe('卡没结时名单或门槛覆盖变了：按此刻重判，有人被拒或要什么人批变了就撤卡', () => {
  /** 门槛 1 级、要确认的探针：1 级的群友调，出一张 1 级以上能批的卡 */
  async function pending() {
    const s = await setup({ level: 1, confirm: true });
    const manager = s.host.authority.use as AuthorityManager;
    manager.setUserLevel(L1_QQ, 1);
    manager.setUserLevel(L2_QQ, 1);
    const { result } = s.call(hand(ROOM, L1_QQ));
    expect(await s.card()).toMatchObject({ approver: 1 });
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    /** owner 在 WebUI 上批这张卡：卡已撤掉时应答被拒（这个审批已经结算）；交回回给模型的话 */
    const approved = async () => {
      const answered = await s.answer(s.pushed()[0], 'approve')?.then(
        () => 'ok',
        (err: Error) => err.message,
      );
      return `${answered}\n${(await result).content}`;
    };
    return { ...s, manager, approved, settled: () => settled, config: s.app.bind({ hostConfig }).hostConfig.use };
  }

  it('提请求的人被封禁：撤卡，不执行', async () => {
    const s = await pending();
    s.manager.setUserLevel(L1_QQ, -1);
    expect(await s.approved()).toMatch(/approval-settled[\s\S]*这张卡已撤掉/);
    expect(s.runs()).toBe(0);
  });

  it('owner 把这个工具的门槛调成只有 owner：撤卡；与这张卡无关的改动（别的工具的覆盖、给别人设等级）不撤', async () => {
    const s = await pending();
    s.config.set('authorityOverrides', { 'tool:zz_other': { level: 'owner' } });
    s.manager.setUserLevel(MEMBER_QQ, 2);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(s.settled()).toBe(false);
    s.config.set('authorityOverrides', { [`tool:${PROBE}`]: { level: 'owner' } });
    // watch 在改动之后的下一个微任务里调
    await Promise.resolve();
    expect(await s.approved()).toMatch(/approval-settled[\s\S]*这张卡已撤掉/);
    expect(s.runs()).toBe(0);
  });

  it('能力被全局禁用：撤卡', async () => {
    const s = await pending();
    s.config.set('deniedCapabilities', [`tool:${PROBE}`]);
    await Promise.resolve();
    expect(await s.approved()).toMatch(/approval-settled[\s\S]*这张卡已撤掉/);
    expect(s.runs()).toBe(0);
  });
});

describe('卡在等时权限插件停用或重载：这次激活出的卡按依据变了撤掉，批了也不执行', () => {
  /**
   * 群友调要确认的探针，出一张卡；act 之后 owner 在 WebUI 上批它。交回应答的结果、回给模型的话、审计里这张卡结算的来源与探针
   * 执行了几次
   */
  async function approveAfter(act: (s: Awaited<ReturnType<typeof setup>>) => unknown) {
    const s = await setup();
    const { result } = s.call(hand(ROOM, MEMBER_QQ));
    const approval = await s.card();
    await act(s);
    const answered = await s.answer(approval, 'approve')?.then(
      () => 'ok',
      (err: Error) => err.message,
    );
    const { content } = await result;
    const [, decision] = await s.audit(2);
    return { answered, content, source: decision.source, runs: s.runs() };
  }
  const withdrawn = {
    answered: expect.stringContaining('approval-settled'),
    content: expect.stringContaining('这个会话的档位、审批设置或权限变了'),
    source: 'settings-changed',
    runs: 0,
  };

  it('停用', async () => {
    expect(await approveAfter(s => s.app.plugins.disable(authorityPlugin.name))).toEqual(withdrawn);
  });

  it('重载：旧激活出的卡在重载之后批不下来', async () => {
    expect(await approveAfter(s => s.app.plugins.reload(authorityPlugin.name))).toEqual(withdrawn);
  });
});

describe('群里没点名、被频率触发挑中的话按说话的人算', () => {
  /** 群里一句没点名的话，触发器挑中放行，agent 按它拼这一轮 */
  const interjection = (who: { platform: string; userId: string }): Ctx => {
    const message: IncomingMessage = { content: '<闲聊>', sessionId: ROOM, ...who, sessionType: 'group' };
    markTriggered(message, false);
    return originTurnOf([message]);
  };

  it('owner 的一句：出卡，这一轮的人是 owner（审计的请求行记的名单），批准即执行', async () => {
    const s = await setup();
    const { result } = s.call(interjection(OWNER_QQ));
    const approval = await s.card();
    expect((await s.audit(1))[0]).toMatchObject({ type: 'request', people: [OWNER_QQ] });
    await s.answer(approval, 'approve');
    expect((await result).content).toBe('ran');
  });

  it('群友的一句：按他的等级裁决，门槛不够的出卡写明够几级能批', async () => {
    const s = await setup({ level: 1, confirm: false });
    const { result } = s.call(interjection(MEMBER_QQ));
    expect(await s.card()).toMatchObject({ approver: 1 });
    await s.answer(s.pushed()[0], 'deny');
    expect((await result).content).toContain('被拒绝了');
  });
});

describe('确认的覆盖', () => {
  const OFF = { authorityOverrides: { [`tool:${PROBE}`]: { confirm: false } } };

  it.each<[string, Ctx]>([
    ['owner 在 WebUI 亲手发起', hand(MINE, OWNER)],
    ['群成员在群里发起', hand(ROOM, MEMBER_QQ)],
    ['物理发言者是 owner、名单为空的一轮', { ...hand(MINE, OWNER), people: [] }],
  ])('覆盖关掉确认不分人（%s）：直接执行，不出卡', async (_label, ctx) => {
    const s = await setup({ appConfig: OFF });
    expect((await s.call(ctx).result).content).toBe('ran');
    expect(s.pushed()).toEqual([]);
  });
});
