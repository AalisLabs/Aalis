import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Approval,
  type ApprovalAttendance,
  type ApprovalOutcome,
  type ApprovalRequest,
  type ApprovalResponse,
  type ApprovalSettlement,
  type ApprovalSurface,
  approvals,
} from '../../packages/api-approval/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type SessionItem, sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, type Logger, optional, provide } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { roomInbound, seedRooms } from '../fixtures/rooms.js';
import { client, DETACHED_SURFACE } from '../fixtures/session-client.js';
import { declareToolSystemDisplays } from '../fixtures/tool-display.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 会话服务提供的审批（approvals）：卡上写的、客户端在场才问、聊天窗口里的直接推、同会话排队、先答先得与两项核验、这一轮的
// 那个人撤自己的卡、这一轮都批、各种结算（没人在场、等满时限、在场的面消失、发起方撤卡、回合结束或中止、拆卸）、回给模型的话、成对的审计，
// 以及审批在会话协议上的样子（推送、快照、工具卡、会话列表）。能不能出卡由发起方（执行守卫）判，不在这里测。
// 审批面由测试插件登记；WebUI 的连接经会话协议上报在场与应答，聊天窗口的推送与应答经带聊天窗口推送的审批面。时钟用假的，不真等。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

const OWNER = { platform: 'webui', userId: 'console' };
/** 会话协议里写成说话人的 owner：结算的应答人 */
const OWNER_SPEAKER = { ...OWNER, owner: true };
/** owner 在 QQ 上的账号：配置里的 owner */
const OWNER_QQ = { platform: 'onebot', userId: '99999' };
const MEMBER = { platform: 'onebot', userId: '30001' };
/** 不能批、也不在这一轮里的群友 */
const STRANGER = { platform: 'onebot', userId: '30002' };
/** 机器人账号 */
const SELF = '10000';
const ROOM = `onebot:${SELF}:group:20001`;
/** owner 与机器人的 QQ 私聊：会话列表里归在房间 */
const OWNER_DM = `onebot:${SELF}:private:99999`;

const WAIT_MS = 60_000;
const PRESENCE_MS = 10 * 60_000;
/** 在场的面全部消失之后的重连宽限 */
const GRACE_MS = 30_000;

const isOwner = (p: string, u?: string) =>
  ((p === 'webui' || p === 'cli') && u === 'console') || (p === OWNER_QQ.platform && u === OWNER_QQ.userId);

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const adapterPlugin = (name: string, adapter: Partial<PlatformAdapter>) =>
  definePlugin({
    name,
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(platform, { getConnections: () => [], sendMessage: async () => {}, ...adapter } as never);
    },
  });

/** 登记一个审批面的插件：登记身份是这个插件实例。与 webui-server 一样可选地用 approvals，审批服务停了它照常在 */
const surfacePlugin = (pluginName: string, surfaceName: string, out: Record<string, ApprovalSurface>) =>
  definePlugin({
    name: pluginName,
    uses: { approvals: optional(approvals) },
    apply: ({ approvals }) => {
      out[surfaceName] = approvals.use.registerSurface(surfaceName);
    },
  });

/** 推给聊天窗口的审批与结算 */
interface Windows {
  got: Approval[];
  settled: Array<[string, ApprovalSettlement]>;
}

/** 登记带聊天窗口推送的审批面 chat 的插件：推来的审批与结算记进 into */
const chatSurfacePlugin = (out: Record<string, ApprovalSurface>, into: Windows) =>
  definePlugin({
    name: '@test/chat-surface',
    uses: { approvals: optional(approvals) },
    apply: ({ approvals }) => {
      out.chat = approvals.use.registerSurface('chat', {
        requested: approval => void into.got.push(approval),
        settled: (approvalId, settlement) => void into.settled.push([approvalId, settlement]),
      });
    },
  });

/** 对一张审批的应答：原样带回内容哈希 */
const answerOf = (approval: Approval, decision: 'approve' | 'deny') => ({
  approvalId: approval.id,
  decision,
  contentHash: approval.contentHash,
});

interface AuditLine {
  type: 'request' | 'decision';
  id: string;
  [key: string]: unknown;
}

/** chat 为真时另登记带聊天窗口推送的审批面 chat（插件 @test/chat-surface），推给它的记在 windows */
async function setup({ chat = false }: { chat?: boolean } = {}) {
  /** 记下的 info 日志 */
  const infos: string[] = [];
  const logger: Logger = { ...silent, info: message => void infos.push(message), child: () => logger };
  const app = new App({ logger });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  const home = mkdtempSync(join(tmpdir(), 'aalis-approvals-'));
  homes.push(home);
  provideHostPaths(app, home);
  const state = join(home, 'state');
  const host = app.bind({ provide, events, hooks, memory, sessionManager, sessionProtocol, approvals, tools });
  host.provide.use(storage, memoryStorage(new Map(), home));
  // 会话表里预置的房间（旧写法 id）：群与 owner 与机器人的私聊
  const rooms = [ROOM, OWNER_DM];
  await seedRooms(
    host.memory.use,
    Object.fromEntries(rooms.map(room => [room, room === OWNER_DM ? 'owner 私聊' : '读书会'])),
  );
  host.provide.use(authority, { isOwner } as never);
  // 卡上的事实按工具定义上声明的展示种类取：登记与系统工具同样声明的空工具
  await app.plugins.register(toolsPlugin, {});
  declareToolSystemDisplays(host.tools.use);
  await app.plugins.register(
    adapterPlugin('onebot-a', {
      platform: 'onebot',
      canHandle: id => id.startsWith(`onebot:${SELF}:`),
    }),
  );
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionSettingsPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  const surfaces: Record<string, ApprovalSurface> = {};
  await app.plugins.register(surfacePlugin('@test/webui-surface', 'webui', surfaces));
  const windows: Windows = { got: [], settled: [] };
  if (chat) await app.plugins.register(chatSurfacePlugin(surfaces, windows));
  for (const name of [sessionServerPlugin.name, '@test/webui-surface', ...(chat ? ['@test/chat-surface'] : [])]) {
    const state = app.plugins.getPlugin(name)?.state;
    if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
  }
  const sm = host.sessionManager.use;
  const mine = (await sm.createSession({ name: '我的' }, { createdFrom: 'webui' })).id;
  for (const room of rooms) await roomInbound(sm, room);

  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

  const service = () => host.approvals.use;
  /** 名字对的第一条登记的 alias；没登记的工具就用名字 */
  const aliasOf = (tool: string) => host.tools.use.getAll().find(entry => entry.name === tool)?.alias ?? tool;
  /** 一条 WebUI 连接：握手，active 为真时上报在场 */
  const connect = async ({ identity = OWNER, active = true }: { identity?: typeof OWNER; active?: boolean } = {}) => {
    const c = client(host.sessionProtocol.use, { identity, surface: surfaces.webui });
    await c.init();
    if (active) await c.call('presence/update', { active: true });
    return c;
  };
  const request = (sessionId: string, over: Partial<ApprovalRequest> = {}, signal?: AbortSignal) => {
    const box: { outcome?: ApprovalOutcome } = {};
    const promise = service().request(
      {
        sessionId,
        people: [OWNER],
        tool: 'exec',
        alias: aliasOf(over.tool ?? 'exec'),
        args: { command: 'ls' },
        rule: 'tool:exec 声明需确认',
        approver: 'owner',
        reason: '<原因>',
        canAnswer: who => isOwner(who.platform, who.userId),
        ...over,
      },
      signal,
    );
    void promise.then(outcome => {
      box.outcome = outcome;
    });
    return Object.assign(box, { promise });
  };
  /** 让排着的微任务执行完毕（不推进时钟） */
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const auditFile = join(state, 'audit', 'approvals.jsonl');
  /** 换回真时钟，等审计写到 n 条为止，回全部记录 */
  const audit = async (n: number) => {
    vi.useRealTimers();
    const read = () =>
      readFileSync(auditFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as AuditLine);
    await vi.waitFor(() => expect(read()).toHaveLength(n));
    return read();
  };
  let turnSeq = 0;
  /** 开一轮一直不结束，end 收尾；tool 发这一轮的工具调用事件 */
  const openTurn = (sessionId: string) => {
    const turnId = `turn-${++turnSeq}`;
    const message = { content: '<提问>', sessionId, ...OWNER };
    const release = deferred();
    const ended = host.hooks.use.run(
      'agent:turn:before',
      { turnId, sessionId: message.sessionId, inputs: [{ message }] },
      () => release.promise,
    );
    const tool = (phase: 'start' | 'end', callId: string, args: Record<string, unknown>, result?: string) =>
      host.events.use.emit('tool:execute', {
        sessionId,
        turnId,
        callId,
        platform: OWNER.platform,
        toolName: 'exec',
        args,
        phase,
        result,
      });
    return {
      turnId,
      tool,
      end: async () => {
        release.resolve();
        await ended;
      },
    };
  };
  /** 假时钟下停用、启用一个插件，等它落定 */
  const toggle = async (name: string, on: boolean) => {
    const done = on ? app.plugins.enable(name) : app.plugins.disable(name);
    await vi.advanceTimersByTimeAsync(0);
    await done;
  };
  return {
    app,
    host,
    sm,
    mine,
    surfaces,
    windows,
    service,
    connect,
    request,
    flush,
    audit,
    auditFile,
    openTurn,
    infos,
    toggle,
  };
}

/** 收到的审批推送 */
const pushed = (c: ReturnType<typeof client>) => c.notifications('approval/requested').map(p => p.approval);

const approve = (c: ReturnType<typeof client>, approval: Approval, note?: string) =>
  c.call('approval/respond', { approvalId: approval.id, decision: 'approve', contentHash: approval.contentHash, note });

describe('卡上写的', () => {
  it('审批对象带提请求的人、要什么人批与原因，照请求原样', async () => {
    const { connect, request, flush } = await setup();
    const c = await connect();
    request(ROOM, { people: [MEMBER], approver: 2, reason: '整理群文件' });
    await flush();
    expect(pushed(c)[0]).toMatchObject({ origin: { actor: MEMBER }, approver: 2, reason: '整理群文件' });
  });
});

describe('这一轮的人：审计记名单，推给审批面的提请求的人由名单得出', () => {
  it('名单恰好一个人时提请求的人是他，几个人时账号为空串；审计的请求行记名单，不记提请求的人', async () => {
    const { connect, request, flush, audit } = await setup();
    const c = await connect();
    request(ROOM, { people: [MEMBER, OWNER_QQ] });
    await flush();
    expect(pushed(c)[0].origin).toEqual({ actor: { platform: '', userId: '' } });
    await approve(c, pushed(c)[0]);
    await flush();
    request(ROOM, { people: [MEMBER] });
    await flush();
    expect(pushed(c)[1].origin).toEqual({ actor: MEMBER });
    const lines = (await audit(3)).filter(line => line.type === 'request');
    expect(lines.map(line => line.people)).toEqual([[MEMBER, OWNER_QQ], [MEMBER]]);
    expect(lines.filter(line => 'origin' in line)).toEqual([]);
  });
});

describe('在场才问', () => {
  it('没人在场：立即按拒绝结算，调用方马上拿到原因，不推卡', async () => {
    const { mine, connect, request, flush } = await setup();
    // 连着但从没上报过活动，不算在场
    const idle = await connect({ active: false });
    const r = request(mine);
    await flush();
    expect(r.outcome).toMatchObject({ approved: false, source: 'absent' });
    expect(r.outcome?.approved === false && r.outcome.message).toContain('没人在场');
    expect(pushed(idle)).toEqual([]);
  });

  it('页面可见但 10 分钟没有键盘或指针活动：不在场；差一点不到 10 分钟仍在场', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    await vi.advanceTimersByTimeAsync(PRESENCE_MS - 1);
    const early = request(mine);
    await flush();
    expect(pushed(c)).toHaveLength(1);
    expect(early.outcome).toBeUndefined();
    await approve(c, pushed(c)[0]);

    await vi.advanceTimersByTimeAsync(1);
    const late = request(mine);
    await flush();
    expect(late.outcome).toMatchObject({ approved: false, source: 'absent' });
    expect(pushed(c)).toHaveLength(1);
  });

  it('页面转到后台（上报不在场）之后发起：按没人在场拒绝', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    await c.call('presence/update', { active: false });
    const r = request(mine);
    await flush();
    expect(r.outcome).toMatchObject({ approved: false, source: 'absent' });
  });

  it('只推给在场的连接；不在场的连接变为在场时补推还没结的审批；结算只推给拿到过它的连接', async () => {
    const { mine, connect, request, flush } = await setup();
    const here = await connect();
    const away = await connect({ active: false });
    const idle = await connect({ active: false });
    request(mine);
    await flush();
    expect(pushed(here)).toHaveLength(1);
    expect(pushed(away)).toEqual([]);
    await away.call('presence/update', { active: true });
    expect(pushed(away)).toEqual(pushed(here));
    await approve(here, pushed(here)[0]);
    for (const c of [here, away]) expect(c.notifications('approval/settled')).toHaveLength(1);
    expect(idle.frames.filter(f => f.method?.startsWith('approval/'))).toEqual([]);
  });

  it('身份不是 owner 的连接：上报活动也不算在场，收不到推送，也撑不住等待中的审批', async () => {
    const { mine, connect, request, flush } = await setup();
    const stranger = await connect({ identity: MEMBER });
    const alone = request(mine);
    await flush();
    expect(alone.outcome).toMatchObject({ approved: false, source: 'absent' });

    const owner = await connect();
    const r = request(mine);
    await flush();
    await stranger.call('presence/update', { active: true });
    expect(pushed(owner)).toHaveLength(1);
    expect(pushed(stranger)).toEqual([]);
    await owner.call('presence/update', { active: false });
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(r.outcome).toMatchObject({ approved: false, source: 'absent' });
    expect(stranger.notifications('approval/settled')).toEqual([]);
  });

  it('等满 60 秒没人应答：按超时结算，状态 expired，推给拿到过它的连接', async () => {
    const { mine, connect, request } = await setup();
    const c = await connect();
    const r = request(mine);
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.outcome).toMatchObject({ approved: false, source: 'timeout' });
    expect(r.outcome?.approved === false && r.outcome.message).toContain('60 秒');
    expect(r.outcome?.approved === false && r.outcome.message, '不指名应答人').not.toContain('owner');
    expect(c.notifications('approval/settled')).toEqual([
      { approvalId: pushed(c)[0].id, state: 'expired', source: 'timeout', at: Date.now() },
    ]);
  });

  it('推给它、还没结的卡让它一直算在场：推出之后不再上报活动（如终端不按键），最近一次活动满 10 分钟之后在场重算也不进宽限，卡等满 60 秒', async () => {
    const { mine, connect, request } = await setup();
    await connect();
    await vi.advanceTimersByTimeAsync(PRESENCE_MS - 10_000);
    const r = request(mine);
    await vi.advanceTimersByTimeAsync(11_000);
    // 别的连接接入又断开：在场按此刻重算一次，此刻已过了最近一次活动起的 10 分钟（不压在边界上）
    const other = await connect();
    other.conn.close();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(WAIT_MS - 11_000 - GRACE_MS - 1);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.outcome).toMatchObject({ approved: false, source: 'timeout' });
  });

  it('推着的卡让它在场时，别的会话发起的同样推给它；都结了回到最近一次活动起 10 分钟', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    await vi.advanceTimersByTimeAsync(PRESENCE_MS - 30_000);
    request(mine);
    await flush();
    await vi.advanceTimersByTimeAsync(45_000);
    const later = request(ROOM, { people: [OWNER_QQ] });
    await flush();
    expect(later.outcome).toBeUndefined();
    expect(pushed(c).map(a => a.sessionId)).toEqual([mine, ROOM]);
    for (const approval of pushed(c)) await approve(c, approval);
    await flush();
    const after = request(mine);
    await flush();
    expect(after.outcome).toMatchObject({ approved: false, source: 'absent' });
  });

  it('上报离开后，推给它还没结的卡对它算没收到：不再因它算在场，变为在场时补推同一张，结算照旧通知它', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const r = request(mine);
    await flush();
    await c.call('presence/update', { active: false });
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
    expect(r.outcome).toBeUndefined();
    await c.call('presence/update', { active: true });
    const [first, again] = pushed(c);
    // 补推的是同一张：客户端按 id 收，不重复
    expect(again).toEqual(first);
    await approve(c, again);
    await flush();
    expect(r.outcome).toMatchObject({ approved: true });
    expect(c.notifications('approval/settled')).toEqual([
      { approvalId: first.id, state: 'approved', source: 'answer', at: Date.now(), by: OWNER_SPEAKER },
    ]);
  });

  it('审批面的登记撤回（登记它的插件停用）：它的连接都不算在场，等待中的等完宽限后结算', async () => {
    const { app, mine, connect, request, flush } = await setup();
    await connect();
    const r = request(mine);
    await flush();
    const disabled = app.plugins.disable('@test/webui-surface');
    await vi.advanceTimersByTimeAsync(0);
    await disabled;
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.outcome).toMatchObject({ approved: false, source: 'absent' });
  });
});

describe('重连宽限：在场的面全部消失之后再等 30 秒', () => {
  it('在场的连接全部断开后 30 秒内重连并重报在场：卡片仍在等并推给新连接，应答照常结算；只断开一条时照常等', async () => {
    const { mine, connect, request, flush } = await setup();
    const a = await connect();
    const b = await connect();
    const r = request(mine);
    await flush();
    a.conn.close();
    b.conn.close();
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
    expect(r.outcome).toBeUndefined();
    const back = await connect();
    expect(pushed(back)).toEqual(pushed(a));
    const other = await connect();
    other.conn.close();
    // 合起来不到 60 秒的等待时限
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    expect(r.outcome, '恢复在场之后宽限作废，不会到点结算；还有在场的连接时断开一条不开始宽限').toBeUndefined();
    await approve(back, pushed(back)[0]);
    await flush();
    expect(r.outcome).toMatchObject({ approved: true });
  });

  it('在场的连接全部断开满 30 秒没有恢复：按没人在场结算，推给拿到过它、还连着的连接', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const gone = await connect();
    const r = request(mine);
    await flush();
    await c.call('presence/update', { active: false });
    gone.conn.close();
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.outcome).toMatchObject({ approved: false, source: 'absent' });
    expect(r.outcome?.approved === false && r.outcome.message).toContain('没人在场');
    expect(c.notifications('approval/settled')).toEqual([
      { approvalId: pushed(c)[0].id, state: 'expired', source: 'absent', at: Date.now() },
    ]);
  });

  it('宽限不延长 60 秒总等待：快到时限时全部离开，到 60 秒照常按超时结算', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const r = request(mine);
    await flush();
    await vi.advanceTimersByTimeAsync(WAIT_MS - 10_000);
    await c.call('presence/update', { active: false });
    await vi.advanceTimersByTimeAsync(10_000 - 1);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.outcome).toMatchObject({ approved: false, source: 'timeout' });
  });

  it('宽限期内发起的新请求：发起时没人在场，仍立即拒绝；等着的那张照旧等', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const waiting = request(mine, { callId: 'call-1' });
    await flush();
    await c.call('presence/update', { active: false });
    const fresh = request(OWNER_DM, { people: [OWNER_QQ] });
    await flush();
    expect(fresh.outcome).toMatchObject({ approved: false, source: 'absent' });
    expect(waiting.outcome).toBeUndefined();
  });

  it('宽限期内轮到的下一张卡：照常推出、一起等宽限；有面恢复在场就推给它', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const first = request(mine, { callId: 'call-1' });
    const second = request(mine, { callId: 'call-2' });
    await flush();
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1_000);
    await c.call('presence/update', { active: false });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.outcome).toMatchObject({ approved: false, source: 'timeout' });
    expect(second.outcome, '轮到它时没人在场，但还在宽限内').toBeUndefined();
    await c.call('presence/update', { active: true });
    expect(pushed(c).map(a => a.callId)).toEqual(['call-1', 'call-2']);
    await approve(c, pushed(c)[1]);
    await flush();
    expect(second.outcome).toMatchObject({ approved: true });
  });

  /** 只有这个群友能批的审批：owner 的连接不覆盖它 */
  const onlyMember = (who: { platform: string; userId: string }) =>
    who.platform === MEMBER.platform && who.userId === MEMBER.userId;

  it('宽限按会话算：别的会话在宽限里，不让本会话没有覆盖的下一张推出，它当场按不在场结算', async () => {
    const { mine, surfaces, service, connect, request, flush } = await setup();
    const c = await connect();
    const waiting = request(mine);
    await flush();
    await c.call('presence/update', { active: false });
    // 只覆盖私聊里那两张的客户端在结算回调里上报离开
    const member: { attendance?: ApprovalAttendance } = {};
    member.attendance = surfaces.webui.attend(MEMBER, {
      requested() {},
      settled: () => member.attendance?.presence(false),
    });
    member.attendance.presence(true);
    const people = [OWNER_QQ];
    const first = request(OWNER_DM, { people, callId: 'call-1', canAnswer: onlyMember });
    const second = request(OWNER_DM, { people, callId: 'call-2', canAnswer: onlyMember });
    await flush();
    const [approval] = service().list({ sessionId: OWNER_DM });
    member.attendance.respond(answerOf(approval, 'approve'));
    await flush();
    expect(first.outcome).toMatchObject({ approved: true });
    expect(second.outcome).toMatchObject({ approved: false, source: 'absent' });
    expect(service().list({ sessionId: OWNER_DM })).toEqual([]);
    expect(waiting.outcome, 'mine 的宽限照旧').toBeUndefined();
  });

  it('宽限按会话起算：两个会话先后没了覆盖，各自从没了覆盖那一刻等满 30 秒', async () => {
    const { mine, surfaces, request, flush } = await setup();
    const sink = { requested() {}, settled() {} };
    const web = surfaces.webui.attend(OWNER, sink);
    web.presence(true);
    const member = surfaces.webui.attend(MEMBER, sink);
    member.presence(true);
    const early = request(mine);
    const late = request(OWNER_DM, { people: [OWNER_QQ], canAnswer: onlyMember });
    await flush();
    web.presence(false);
    await vi.advanceTimersByTimeAsync(10_000);
    member.presence(false);
    await vi.advanceTimersByTimeAsync(GRACE_MS - 10_000);
    expect(early.outcome).toMatchObject({ approved: false, source: 'absent' });
    expect(late.outcome, '私聊那张晚 10 秒没了覆盖，还在它自己的宽限里').toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(late.outcome).toMatchObject({ approved: false, source: 'absent' });
  });
});

describe('聊天窗口：根会话是聊天窗口的审批直接推给登记了聊天窗口推送的审批面，不判在场', () => {
  it('群与私聊（连同子会话）里的审批一推出就推给它，不看有没有客户端在场、谁能批；WebUI 里建的会话与它的子会话不推给它，照旧按没人在场结算', async () => {
    const { sm, mine, windows, request, flush } = await setup({ chat: true });
    const nobody = () => false;
    const roomChild = (await sm.createChildSession(ROOM)).id;
    const webChild = (await sm.createChildSession(mine)).id;
    const waiting = [
      request(ROOM, { people: [MEMBER], approver: 1, canAnswer: nobody }),
      request(OWNER_DM, { people: [OWNER_QQ] }),
      request(roomChild, { people: [MEMBER], canAnswer: nobody }),
    ];
    const fromWebui = [request(mine), request(webChild)];
    await flush();
    expect(windows.got.map(a => a.sessionId)).toEqual([ROOM, OWNER_DM, roomChild]);
    for (const r of waiting) expect(r.outcome).toBeUndefined();
    for (const r of fromWebui) expect(r.outcome).toMatchObject({ approved: false, source: 'absent' });
  });

  it('客户端都离开也不进重连宽限：等满 60 秒按超时结算，结算推给它', async () => {
    const { windows, connect, request, flush } = await setup({ chat: true });
    const c = await connect();
    const r = request(ROOM, { people: [MEMBER] });
    await flush();
    await c.call('presence/update', { active: false });
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.outcome).toMatchObject({ approved: false, source: 'timeout' });
    expect(windows.settled).toEqual([[windows.got[0].id, { state: 'expired', source: 'timeout', at: Date.now() }]]);
  });

  it('窗口里的应答带上应答人：不能批的人回 forbidden、卡照旧等；能批的人批准即结算，结算与审计记下应答人与登记身份', async () => {
    const { surfaces, windows, request, flush, audit } = await setup({ chat: true });
    const r = request(ROOM, { people: [MEMBER] });
    await flush();
    const [approval] = windows.got;
    expect(surfaces.chat.respond(STRANGER, answerOf(approval, 'approve'))).toMatchObject({
      ok: false,
      refusal: 'forbidden',
    });
    expect(r.outcome).toBeUndefined();
    expect(surfaces.chat.respond(OWNER_QQ, answerOf(approval, 'approve'))).toEqual({ ok: true });
    await flush();
    expect(r.outcome).toMatchObject({ approved: true });
    expect(windows.settled).toEqual([
      [approval.id, { state: 'approved', source: 'answer', at: Date.now(), by: OWNER_QQ }],
    ]);
    const [, decision] = await audit(2);
    expect(decision).toMatchObject({ responder: OWNER_QQ, surface: { name: 'chat', plugin: '@test/chat-surface' } });
  });

  it('经窗口应答不是窗口里的审批回 not-found，已经结了的回 approval-settled；没登记聊天窗口推送的审批面经它应答窗口里的审批回 not-found', async () => {
    const { mine, surfaces, windows, connect, request, flush } = await setup({ chat: true });
    const c = await connect();
    request(mine);
    request(ROOM, { people: [OWNER_QQ] });
    await flush();
    const [web] = pushed(c).filter(a => a.sessionId === mine);
    expect(surfaces.chat.respond(OWNER_QQ, answerOf(web, 'approve'))).toMatchObject({
      ok: false,
      refusal: 'not-found',
    });
    expect(surfaces.webui.respond(OWNER_QQ, answerOf(windows.got[0], 'approve'))).toMatchObject({
      ok: false,
      refusal: 'not-found',
    });
    await approve(c, web);
    await flush();
    expect(surfaces.chat.respond(OWNER_QQ, answerOf(web, 'approve'))).toMatchObject({
      ok: false,
      refusal: 'approval-settled',
    });
  });

  it('带聊天窗口推送的审批面接上时补推还没结的窗口里的审批；登记撤回之后它不再覆盖，没有在场客户端时宽限过后按没人在场结算', async () => {
    const { windows, connect, request, flush, toggle } = await setup({ chat: true });
    const c = await connect();
    await toggle('@test/chat-surface', false);
    const r = request(ROOM, { people: [OWNER_QQ] });
    await flush();
    expect(windows.got).toEqual([]);
    await toggle('@test/chat-surface', true);
    expect(windows.got.map(a => a.sessionId)).toEqual([ROOM]);
    await toggle('@test/chat-surface', false);
    await c.call('presence/update', { active: false });
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.outcome).toMatchObject({ approved: false, source: 'absent' });
  });

  it('登记撤回之后宽限内重新登记：补推还没结的，宽限到点不按没人在场结算，等满时限按超时结算', async () => {
    const { windows, request, flush, toggle } = await setup({ chat: true });
    const r = request(ROOM, { people: [OWNER_QQ] });
    await flush();
    await toggle('@test/chat-surface', false);
    await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
    await toggle('@test/chat-surface', true);
    expect(windows.got.map(a => a.sessionId)).toEqual([ROOM, ROOM]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(WAIT_MS - GRACE_MS);
    expect(r.outcome).toMatchObject({ approved: false, source: 'timeout' });
  });
});

describe('应答', () => {
  it('先答先得：第一个有效应答结算，后到的回 approval-settled；结算推给拿到过它的连接', async () => {
    const { mine, connect, request, flush } = await setup();
    const a = await connect();
    const b = await connect();
    const r = request(mine);
    await flush();
    const [approval] = pushed(a);
    expect(pushed(b)).toEqual([approval]);
    await approve(a, approval);
    await flush();
    expect(r.outcome).toEqual({ approvalId: approval.id, approved: true });
    const late = await b.fail('approval/respond', {
      approvalId: approval.id,
      decision: 'deny',
      contentHash: approval.contentHash,
    });
    expect(late.data?.code).toBe('approval-settled');
    for (const c of [a, b]) {
      expect(c.notifications('approval/settled')).toEqual([
        { approvalId: approval.id, state: 'approved', source: 'answer', at: Date.now(), by: OWNER_SPEAKER },
      ]);
    }
  });

  it('核验：哈希不符、id 不是本服务签发的、应答人不能批这一张，都被拒且审批照旧等待', async () => {
    const { host, mine, connect, request, flush } = await setup();
    const owner = await connect();
    const stranger = await connect({ identity: MEMBER, active: false });
    const r = request(mine);
    await flush();
    const [approval] = pushed(owner);
    const answer = { approvalId: approval.id, decision: 'approve' as const, contentHash: approval.contentHash };

    expect((await owner.fail('approval/respond', { ...answer, contentHash: '0'.repeat(64) })).data?.code).toBe(
      'hash-mismatch',
    );
    expect((await owner.fail('approval/respond', { ...answer, approvalId: 'forged' })).data?.code).toBe('not-found');
    expect((await stranger.fail('approval/respond', answer)).data?.code).toBe('forbidden');
    // 所在审批面接不上审批服务的连接：回 unsupported
    const detached = client(host.sessionProtocol.use, { identity: OWNER, surface: DETACHED_SURFACE });
    await detached.init();
    expect((await detached.fail('approval/respond', answer)).data?.code).toBe('unsupported');
    await flush();
    expect(r.outcome).toBeUndefined();

    await owner.call('approval/respond', answer);
    await flush();
    expect(r.outcome).toMatchObject({ approved: true });
  });

  it('owner 拒绝并附说明：回给模型的话写明被拒绝与说明', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const r = request(mine);
    await flush();
    const [approval] = pushed(c);
    await c.call('approval/respond', {
      approvalId: approval.id,
      decision: 'deny',
      contentHash: approval.contentHash,
      note: '先备份再删',
    });
    await flush();
    expect(r.outcome).toMatchObject({ approved: false, source: 'answer' });
    const message = r.outcome?.approved === false ? r.outcome.message : '';
    expect(message).toContain('被拒绝了，说明：「先备份再删」。');
    expect(c.notifications('approval/settled')).toEqual([
      { approvalId: approval.id, state: 'denied', source: 'answer', at: Date.now(), by: OWNER_SPEAKER },
    ]);
  });
});

describe('这一轮的那个人撤自己的卡', () => {
  it('他拒绝即按拒绝结算（来源有人应答）；别的不能批的人拒绝不认，账号相同、平台不同的也是别人', async () => {
    const { surfaces, windows, request, flush } = await setup({ chat: true });
    const r = request(ROOM, { people: [MEMBER] });
    await flush();
    const respond = (who: typeof MEMBER, decision: 'approve' | 'deny') =>
      surfaces.chat.respond(who, answerOf(windows.got[0], decision));
    const forbidden = { ok: false, refusal: 'forbidden' };
    expect(respond(STRANGER, 'deny')).toMatchObject(forbidden);
    expect(respond({ platform: 'zz-other', userId: MEMBER.userId }, 'deny')).toMatchObject(forbidden);
    expect(respond(MEMBER, 'deny')).toEqual({ ok: true });
    await flush();
    expect(r.outcome).toMatchObject({ approved: false, source: 'answer' });
  });

  it('几个人的一轮不算其中任何一个人：名单里的人拒绝不认，能批的人照常能拒', async () => {
    const { surfaces, windows, request, flush } = await setup({ chat: true });
    const r = request(ROOM, { people: [MEMBER, STRANGER] });
    await flush();
    const deny = answerOf(windows.got[0], 'deny');
    expect(surfaces.chat.respond(MEMBER, deny)).toMatchObject({ ok: false, refusal: 'forbidden' });
    expect(surfaces.chat.respond(OWNER_QQ, deny)).toEqual({ ok: true });
    await flush();
    expect(r.outcome).toMatchObject({ approved: false, source: 'answer' });
  });
});

describe('这一轮的那个人自己批不了却回批准', () => {
  const again = (approver: string) =>
    `需要批准的操作没有执行。原因：要的人自己批不了这一张，回的批准按拒绝算。能否再申请：要${approver}批准；有能批的人在场时可以再申请。`;

  it('当场按拒绝结算（来源 unqualified），回给模型的话写明要谁批；结算推给审批面，审计记下应答人', async () => {
    const { surfaces, windows, request, flush, audit } = await setup({ chat: true });
    const r = request(ROOM, { people: [MEMBER] });
    await flush();
    const [approval] = windows.got;
    expect(surfaces.chat.respond(MEMBER, answerOf(approval, 'approve'))).toEqual({ ok: true });
    await flush();
    expect(r.outcome).toEqual({
      approvalId: approval.id,
      approved: false,
      source: 'unqualified',
      message: again(' owner '),
    });
    expect(windows.settled).toEqual([
      [approval.id, { state: 'denied', source: 'unqualified', at: Date.now(), by: MEMBER }],
    ]);
    const [, decision] = await audit(2);
    expect(decision).toMatchObject({ state: 'denied', source: 'unqualified', responder: MEMBER });
  });

  it('门槛是等级的写「要 2 级以上的人批准」；点「这一轮都批」同样按拒绝结算，不罩这一轮之后的调用', async () => {
    const { surfaces, windows, request, flush } = await setup({ chat: true });
    const first = request(ROOM, { people: [MEMBER], approver: 2, turnId: 'turn-1', callId: 'call-1' });
    await flush();
    const [approval] = windows.got;
    expect(approval.options).toContain('approve-turn');
    const answer = { ...answerOf(approval, 'approve'), decision: 'approve-turn' as const };
    expect(surfaces.chat.respond(MEMBER, answer)).toEqual({ ok: true });
    await flush();
    expect(first.outcome).toMatchObject({ approved: false, source: 'unqualified', message: again(' 2 级以上的人') });
    const second = request(ROOM, { people: [MEMBER], approver: 2, turnId: 'turn-1', callId: 'call-2' });
    await flush();
    expect(windows.got.map(a => a.callId)).toEqual(['call-1', 'call-2']);
    expect(second.outcome).toBeUndefined();
  });

  it('内容哈希对不上的不结算：回 hash-mismatch，卡照旧等', async () => {
    const { surfaces, windows, request, flush } = await setup({ chat: true });
    const r = request(ROOM, { people: [MEMBER] });
    await flush();
    const answer = { ...answerOf(windows.got[0], 'approve'), contentHash: '0'.repeat(64) };
    expect(surfaces.chat.respond(MEMBER, answer)).toMatchObject({ ok: false, refusal: 'hash-mismatch' });
    await flush();
    expect(r.outcome).toBeUndefined();
  });

  it('几个人的一轮里其中一人回批准不认；不在这一轮里的不能批的人回批准不认：原因写要谁批，卡照旧等', async () => {
    const { surfaces, windows, request, flush } = await setup({ chat: true });
    const shared = request(ROOM, { people: [MEMBER, STRANGER] });
    const leveled = request(OWNER_DM, { people: [OWNER_QQ], approver: 2, canAnswer: () => false });
    await flush();
    const [both, two] = windows.got;
    /** 被拒的原因，按中文渲染 */
    const refused = (response: ApprovalResponse) =>
      response.ok ? undefined : [response.refusal, toSource(response.message)];
    expect(refused(surfaces.chat.respond(MEMBER, answerOf(both, 'approve')))).toEqual([
      'forbidden',
      '只有 owner 能批这一张',
    ]);
    expect(refused(surfaces.chat.respond(STRANGER, answerOf(two, 'approve')))).toEqual([
      'forbidden',
      '要 2 级以上的人才能批这一张',
    ]);
    await flush();
    expect(shared.outcome).toBeUndefined();
    expect(leveled.outcome).toBeUndefined();
  });
});

describe('排队', () => {
  it('同一会话的并行两次调用同一时刻只出一张卡；后一张在前一张结算后推出，等待与审批对象的到期时刻都从推出时算起', async () => {
    const { mine, connect, request, flush, service } = await setup();
    const c = await connect();
    const first = request(mine, { callId: 'call-1' });
    const second = request(mine, { callId: 'call-2' });
    await flush();
    expect(pushed(c).map(a => a.callId)).toEqual(['call-1']);
    expect(pushed(c)[0].expiresAt).toBe(Date.now() + WAIT_MS);
    expect(service().list()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(WAIT_MS - 1_000);
    await approve(c, pushed(c)[0]);
    await flush();
    expect(first.outcome).toMatchObject({ approved: true });
    expect(pushed(c)[1]).toMatchObject({ callId: 'call-2', expiresAt: Date.now() + WAIT_MS });
    // 从第一次请求算已过了 60 秒，第二张仍在等；从它推出算满 60 秒才结算
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1);
    expect(second.outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(second.outcome).toMatchObject({ approved: false, source: 'timeout' });
  });

  it('不同会话之间并行：各出一张卡', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    request(mine);
    request(OWNER_DM, { people: [OWNER_QQ] });
    await flush();
    expect(pushed(c).map(a => a.sessionId)).toEqual([mine, OWNER_DM]);
  });

  it('不设频率上限：同一会话接连 12 张，批一张推一张', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    for (let i = 0; i < 12; i++) {
      const r = request(mine);
      await flush();
      await approve(c, pushed(c)[i]);
      await flush();
      expect(r.outcome).toMatchObject({ approved: true });
    }
  });
});

describe('子会话里的审批：按会话树', () => {
  it('推出的审批对象带来源链：根会话以下到所在会话的各级子会话的 id 与标题（没取名的是默认名，WebUI 收到渲染好的文字）；根会话的没有；审计的请求行带同一份', async () => {
    const { sm, connect, request, flush, audit } = await setup();
    const c = await connect();
    const named = await sm.createChildSession(ROOM, { name: '整理资料' });
    const grand = await sm.createChildSession(named.id, { name: '细分' });
    const unnamed = await sm.createChildSession(ROOM);
    const people = [OWNER_QQ];
    for (const sessionId of [ROOM, named.id, grand.id, unnamed.id]) request(sessionId, { people });
    await flush();
    const bySession = new Map(pushed(c).map(approval => [approval.sessionId, approval]));
    expect(bySession.get(ROOM)).not.toHaveProperty('chain');
    expect(bySession.get(named.id)?.chain).toEqual([{ id: named.id, title: '整理资料' }]);
    expect(bySession.get(grand.id)?.chain).toEqual([
      { id: named.id, title: '整理资料' },
      { id: grand.id, title: '细分' },
    ]);
    const [fallback] = bySession.get(unnamed.id)?.chain ?? [];
    expect(fallback.id).toBe(unnamed.id);
    expect(fallback.title).toMatch(/^子任务 \S/);

    const lines = await audit(4);
    const requested = (sessionId: string) =>
      lines.find(line => line.type === 'request' && line.sessionId === sessionId);
    expect(requested(named.id)?.chain).toEqual([{ id: named.id, title: '整理资料' }]);
    expect(requested(ROOM)).not.toHaveProperty('chain');
  });

  it('队列按会话：根会话与它的子会话同时各请求一张，两张都推出，不互相排队', async () => {
    const { sm, connect, request, flush } = await setup();
    const c = await connect();
    const child = (await sm.createChildSession(ROOM)).id;
    const people = [OWNER_QQ];
    request(ROOM, { people });
    request(child, { people });
    await flush();
    expect(pushed(c).map(a => a.sessionId)).toEqual([ROOM, child]);
  });
});

describe('结算', () => {
  it('回合中止：已推出的与还在排队的都按 cancelled 结算', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const abort = new AbortController();
    const shown = request(mine, {}, abort.signal);
    const queued = request(mine, {}, abort.signal);
    await flush();
    abort.abort();
    await flush();
    for (const r of [shown, queued]) expect(r.outcome).toMatchObject({ approved: false, source: 'turn-ended' });
    expect(c.notifications('approval/settled')).toEqual([
      { approvalId: pushed(c)[0].id, state: 'cancelled', source: 'turn-ended', at: Date.now() },
    ]);
    expect(pushed(c)).toHaveLength(1);
  });

  it('已中止的回合发起：不排队、不推卡，直接 cancelled', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    // 同一会话已有一张卡在等：中止了的请求也不排在它后面空等
    request(mine);
    const abort = new AbortController();
    abort.abort();
    const r = request(mine, {}, abort.signal);
    await flush();
    expect(r.outcome).toMatchObject({ approved: false, source: 'turn-ended' });
    expect(pushed(c)).toHaveLength(1);
  });

  it('发起方撤卡（stale 断开）：已推出的与还在排队的都按 cancelled 结算，来源 settings-changed；同会话别的请求照旧', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const stale = new AbortController();
    const shown = request(mine, { stale: stale.signal });
    const queued = request(mine, { stale: stale.signal });
    const other = request(mine);
    await flush();
    stale.abort();
    await flush();
    for (const r of [shown, queued]) expect(r.outcome).toMatchObject({ approved: false, source: 'settings-changed' });
    expect(c.notifications('approval/settled')).toEqual([
      { approvalId: pushed(c)[0].id, state: 'cancelled', source: 'settings-changed', at: Date.now() },
    ]);
    expect(other.outcome).toBeUndefined();
    expect(pushed(c)).toHaveLength(2);
  });

  it('回合结束时还没结的审批按 cancelled 结算', async () => {
    const { mine, connect, request, flush, openTurn } = await setup();
    await connect();
    const turn = openTurn(mine);
    const r = request(mine, { turnId: turn.turnId });
    const other = request(OWNER_DM, { people: [OWNER_QQ], turnId: 'another-turn' });
    await flush();
    await turn.end();
    await flush();
    expect(r.outcome).toMatchObject({ approved: false, source: 'turn-ended' });
    expect(other.outcome).toBeUndefined();
  });

  it('审批面的推送回调抛错：只影响它自己；本条照常结算、审计成对，同会话下一张照常推出、等满时限照常结算', async () => {
    const { mine, surfaces, connect, request, flush, audit } = await setup();
    const boom = () => {
      throw new Error('sink boom');
    };
    surfaces.webui.attend(OWNER, { requested: boom, settled: boom }).presence(true);
    const c = await connect();
    const first = request(mine, { callId: 'call-1' });
    const second = request(mine, { callId: 'call-2' });
    await flush();
    expect(pushed(c).map(a => a.callId)).toEqual(['call-1']);
    await approve(c, pushed(c)[0]);
    await flush();
    expect(first.outcome).toMatchObject({ approved: true });
    expect(pushed(c).map(a => a.callId)).toEqual(['call-1', 'call-2']);
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(second.outcome).toMatchObject({ approved: false, source: 'timeout' });
    const lines = await audit(4);
    expect(lines.map(line => line.type)).toEqual(['request', 'request', 'decision', 'decision']);
  });

  it('会话列表的推送出错（传输层发送抛错）：审批照常推出、等满时限照常结算', async () => {
    const { host, mine, connect, request, flush } = await setup();
    const c = await connect();
    const watcher = client(host.sessionProtocol.use, { identity: OWNER, surface: DETACHED_SURFACE });
    await watcher.init();
    await watcher.call('sessions/watch', {});
    watcher.frames.push = () => {
      throw new Error('send boom');
    };
    const r = request(mine);
    await flush();
    expect(pushed(c)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(r.outcome).toMatchObject({ approved: false, source: 'timeout' });
  });

  it('会话服务拆卸：没结的审批按 cancelled 结算并告诉模型，结算推给拿到过它的连接；停用完成时审计已经写完', async () => {
    const { app, mine, connect, request, flush, auditFile } = await setup();
    const c = await connect();
    const r = request(mine);
    await flush();
    vi.useRealTimers();
    await app.plugins.disable(sessionServerPlugin.name);
    expect(r.outcome).toMatchObject({ approved: false, source: 'shutdown' });
    expect(c.notifications('approval/settled')).toMatchObject([
      { approvalId: pushed(c)[0].id, state: 'cancelled', source: 'shutdown' },
    ]);
    expect(r.outcome?.approved === false && r.outcome.message).toContain('审批服务已停止');
    const lines = readFileSync(auditFile, 'utf8').split('\n').filter(Boolean);
    expect(lines.map(line => JSON.parse(line).type)).toEqual(['request', 'decision']);
  });
});

describe('回给模型的话', () => {
  it('写明被什么拦下、能不能再申请，不论在哪个会话发起；不指名应答人', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect({ active: false });
    const message = (r: { outcome?: ApprovalOutcome }) => (r.outcome?.approved === false ? r.outcome.message : '');
    const absent = request(mine);
    const roomAbsent = request(ROOM, { people: [OWNER_QQ] });
    const changed = request(ROOM, { people: [OWNER_QQ], stale: AbortSignal.abort() });
    const ended = new AbortController();
    ended.abort();
    const roomEnded = request(ROOM, { people: [OWNER_QQ] }, ended.signal);
    await flush();
    expect(message(absent)).toBe(
      '需要批准的操作没有执行。原因：没人在场，没有人能批准。能否再申请：有能批的人在场时可以再申请；不要换别的办法绕过，先说明需要批准什么。',
    );
    expect(message(roomAbsent)).toBe(message(absent));
    expect(message(changed)).toBe(
      '需要批准的操作没有执行。原因：这个会话的档位或审批设置变了，这张卡已撤掉。能否再申请：可以按新的设置再申请。',
    );
    expect(message(roomEnded)).toMatch(/原因：发起它的回合已结束.*能否再申请：/);
    for (const r of [absent, roomAbsent, changed, roomEnded]) expect(message(r)).not.toContain('owner');

    await c.call('presence/update', { active: true });
    const denied = request(ROOM, { people: [OWNER_QQ] });
    await flush();
    const [approval] = pushed(c);
    await c.call('approval/respond', {
      approvalId: approval.id,
      decision: 'deny',
      contentHash: approval.contentHash,
      note: '先备份再删',
    });
    await flush();
    expect(message(denied)).toMatch(/被拒绝了，说明：「先备份再删」。能否再申请：/);
    expect(message(denied)).not.toContain('owner');
  });
});

describe('事实与内容哈希', () => {
  it('声明了命令的工具：命令与工作目录按声明逐字取自参数（含 ESC 与 U+202E），其余参数逐字列出', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const command = 'cat notes\u202Etxt.sh \u001b[2K; rm -rf ./build';
    const args = { command, cwd: 'workspace:/proj', timeout: 5000 };
    request(mine, { args });
    await flush();
    const [approval] = pushed(c);
    expect(approval.facts).toEqual({ command, cwd: 'workspace:/proj', params: { timeout: 5000 } });
  });

  it('声明了改文件的工具（file_edit、file_write、file_append）按声明的两侧生成统一差异的行（共有的行作上下文，行首是空格、-、+，没有行号），内容像密钥、改的是 .env 也照给；没声明的不生成', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const facts = async (tool: string, args: Record<string, unknown>) => {
      const before = pushed(c).length;
      request(mine, { tool, args });
      await flush();
      const approval = pushed(c)[before];
      await approve(c, approval);
      await flush();
      return approval.facts;
    };
    expect(await facts('file_edit', { path: 'workspace:/a.md', oldText: '一\n二', newText: '三' })).toEqual({
      diff: { path: 'workspace:/a.md', patch: '-一\n-二\n+三' },
      params: {},
    });
    expect(await facts('file_edit', { path: 'workspace:/a.md', oldText: '前\n一\n后', newText: '前\n二\n后' })).toEqual(
      {
        diff: { path: 'workspace:/a.md', patch: ' 前\n-一\n+二\n 后' },
        params: {},
      },
    );
    // 只加行、带锚点：锚点那一行是上下文
    expect(await facts('file_edit', { path: 'workspace:/a.md', oldText: 'foo', newText: 'foo\nbar' })).toEqual({
      diff: { path: 'workspace:/a.md', patch: ' foo\n+bar' },
      params: {},
    });
    expect(await facts('file_write', { path: 'workspace:/b.md', content: '新文件\n第二行' })).toEqual({
      diff: { path: 'workspace:/b.md', patch: '+新文件\n+第二行' },
      params: {},
    });
    expect(
      await facts('file_write', { path: 'workspace:/c.ts', content: 'const key = "sk-abcdefghijklmnopqrstuvwx";' }),
    ).toEqual({ diff: { path: 'workspace:/c.ts', patch: '+const key = "sk-abcdefghijklmnopqrstuvwx";' }, params: {} });
    expect(await facts('file_append', { path: 'workspace:/proj/.env.local', content: 'DEBUG=1' })).toEqual({
      diff: { path: 'workspace:/proj/.env.local', patch: '+DEBUG=1' },
      params: {},
    });
    expect(await facts('file_delete', { path: 'workspace:/e.md' })).toEqual({ params: { path: 'workspace:/e.md' } });
  });

  it('同名的两条：事实按请求的 alias 取那一条的声明；命令写在定义里的取定义里的原文，参数（含叫 command 的）全列在其他参数里', async () => {
    const { app, host, mine, connect, request, flush } = await setup();
    const twin = definePlugin({
      name: 'zz-twin',
      uses: { tools },
      apply: ({ tools }) => {
        tools.use.register({
          definition: {
            type: 'function',
            function: { name: 'exec', description: 'zz', parameters: { type: 'object', properties: {} } },
          },
          handler: async () => '',
          display: { kind: 'command', command: '<定义里的命令>' },
          yields: true,
        });
      },
    });
    await app.plugins.register(twin);
    const [system, user] = host.tools.use.getAll().filter(entry => entry.name === 'exec');
    expect(user.exposed).toBe(user.alias);
    const c = await connect();
    const args = { command: '<参数>' };
    for (const alias of [user.alias, system.alias]) {
      request(mine, { alias, args });
      await flush();
      await approve(c, pushed(c).at(-1)!);
      await flush();
    }
    expect(pushed(c).map(approval => approval.facts)).toEqual([
      { command: '<定义里的命令>', params: args },
      { command: '<参数>', params: {} },
    ]);
  });

  it('没声明展示种类的工具：参数名叫 command、path 也不当命令与路径，全部参数逐字列出', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const args = { command: 'deploy', path: 'workspace:/x', content: '新内容', cwd: 'workspace:/' };
    request(mine, { tool: 'zz_custom', args });
    await flush();
    expect(pushed(c)[0].facts).toEqual({ params: args });
  });

  it('同样的请求内容哈希相同；参数、工具或调用不同哈希就不同', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const hash = async (over: Partial<ApprovalRequest>) => {
      const before = pushed(c).length;
      request(mine, over);
      await flush();
      const approval = pushed(c)[before];
      await approve(c, approval);
      await flush();
      return approval.contentHash;
    };
    const base = await hash({ callId: 'c1' });
    expect(await hash({ callId: 'c1' })).toBe(base);
    expect(await hash({ callId: 'c1', args: { command: 'ls -a' } })).not.toBe(base);
    expect(await hash({ callId: 'c1', tool: 'file_write' })).not.toBe(base);
    expect(await hash({ callId: 'c2' })).not.toBe(base);
  });
});

describe('审计', () => {
  it('每个请求都有成对的决定：应答人、登记身份的审批面、决定来源、命中的规则、等待时长', async () => {
    const { mine, connect, request, flush, audit } = await setup();
    const c = await connect();
    const approved = request(mine, { turnId: 't1', callId: 'c1' });
    await flush();
    await vi.advanceTimersByTimeAsync(1_234);
    await approve(c, pushed(c)[0]);
    const changed = request(mine, { stale: AbortSignal.abort() });
    await flush();
    await c.call('presence/update', { active: false });
    const absent = request(mine);
    await flush();

    const lines = await audit(6);
    const pair = (id: string) => lines.filter(line => line.id === id);
    const [request1, decision1] = pair(approved.outcome?.approvalId ?? '');
    expect(request1).toMatchObject({
      type: 'request',
      sessionId: mine,
      turnId: 't1',
      callId: 'c1',
      people: [OWNER],
      tool: 'exec',
      facts: { command: 'ls', params: {} },
      rule: 'tool:exec 声明需确认',
      approver: 'owner',
      reason: '<原因>',
    });
    expect(request1.contentHash).toBe(pushed(c)[0].contentHash);
    expect(decision1).toMatchObject({
      type: 'decision',
      state: 'approved',
      source: 'answer',
      responder: OWNER,
      surface: { name: 'webui', plugin: '@test/webui-surface' },
      waitedMs: 1_234,
    });
    expect(pair(changed.outcome?.approvalId ?? '').map(line => [line.type, line.source])).toEqual([
      ['request', undefined],
      ['decision', 'settings-changed'],
    ]);
    const [, decision3] = pair(absent.outcome?.approvalId ?? '');
    expect(decision3).toMatchObject({ source: 'absent', state: 'expired', waitedMs: 0 });
    expect(decision3).not.toHaveProperty('responder');
  });

  it('审批面取登记身份：另一个插件登记的同名审批面在审计里是另一个身份', async () => {
    const { app, host, mine, request, audit } = await setup();
    const other: Record<string, ApprovalSurface> = {};
    vi.useRealTimers();
    await app.plugins.register(surfacePlugin('@test/other-surface', 'webui', other));
    const c = client(host.sessionProtocol.use, { identity: OWNER, surface: other.webui });
    await c.init();
    await c.call('presence/update', { active: true });
    request(mine);
    await vi.waitFor(() => expect(pushed(c)).toHaveLength(1));
    await approve(c, pushed(c)[0]);
    const lines = await audit(2);
    expect(lines[1]).toMatchObject({ surface: { name: 'webui', plugin: '@test/other-surface' } });
  });
});

describe('日志', () => {
  it('每个审批结算记一行 info：会话、工具、结局与原因；发起时就结算的（发起方已撤卡）也记', async () => {
    const { mine, connect, request, flush, infos } = await setup();
    const c = await connect();
    request(mine, { tool: 'file_write', stale: AbortSignal.abort() });
    request(mine);
    await flush();
    await approve(c, pushed(c)[0]);
    request(mine);
    await flush();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(infos.filter(message => message.startsWith('审批'))).toEqual([
      `审批结算：会话 ${mine}，工具 file_write，撤销（这个会话的档位或审批设置变了，这张卡已撤掉）`,
      `审批结算：会话 ${mine}，工具 exec，批准（有人应答）`,
      `审批结算：会话 ${mine}，工具 exec，过期（等了 60 秒没有人应答）`,
    ]);
  });
});

describe('审批面的登记', () => {
  it('进程内的审批面：审批服务不在时应答回 unavailable、上报在场不生效；服务上线后下一次上报接上，服务换了也一样', async () => {
    const { app, mine, surfaces, request } = await setup();
    const got: Approval[] = [];
    const attendance = surfaces.webui.attend(OWNER, { requested: a => void got.push(a), settled() {} });
    vi.useRealTimers();
    await app.plugins.disable(sessionServerPlugin.name);
    attendance.presence(true);
    expect(attendance.respond({ approvalId: 'x', decision: 'approve', contentHash: 'h' })).toMatchObject({
      ok: false,
      refusal: 'unavailable',
    });

    await app.plugins.enable(sessionServerPlugin.name);
    await pluginsSettled(app);
    // 登记跟着提供者重挂，pluginsSettled 返回时已接上：不认识的 id 回 not-found
    expect(attendance.respond({ approvalId: 'x', decision: 'approve', contentHash: 'h' })).toMatchObject({
      refusal: 'not-found',
    });
    attendance.presence(true);
    const r = request(mine);
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(attendance.respond({ approvalId: got[0].id, decision: 'approve', contentHash: got[0].contentHash })).toEqual(
      {
        ok: true,
      },
    );
    await vi.waitFor(() => expect(r.outcome).toMatchObject({ approved: true }));
  });

  it('带聊天窗口推送的审批面：审批服务不在时窗口里的应答回 unavailable；服务上线后不等应答就接上，窗口里的审批推给它', async () => {
    const { app, surfaces, windows, request } = await setup({ chat: true });
    vi.useRealTimers();
    await app.plugins.disable(sessionServerPlugin.name);
    expect(surfaces.chat.respond(OWNER_QQ, { approvalId: 'x', decision: 'approve', contentHash: 'h' })).toMatchObject({
      ok: false,
      refusal: 'unavailable',
    });

    await app.plugins.enable(sessionServerPlugin.name);
    await pluginsSettled(app);
    const r = request(ROOM, { people: [OWNER_QQ] });
    await vi.waitFor(() => expect(windows.got).toHaveLength(1));
    expect(surfaces.chat.respond(OWNER_QQ, answerOf(windows.got[0], 'approve'))).toEqual({ ok: true });
    await vi.waitFor(() => expect(r.outcome).toMatchObject({ approved: true }));
  });
});

describe('会话协议上的审批', () => {
  it('握手回登记的审批面名称', async () => {
    const { connect } = await setup();
    const c = await connect({ active: false });
    expect(c.frames.find(f => f.id === 1)?.result).toMatchObject({ surface: 'webui' });
  });

  it('会话列表：有未结审批的会话标「需要我处理」并排在「我的」区最前；房间的组记需要处理的数', async () => {
    const { sm, mine, connect, request, flush } = await setup();
    const c = await connect();
    await vi.advanceTimersByTimeAsync(1);
    const newer = (await sm.createSession({ name: '更新的' }, { createdFrom: 'webui' })).id;
    await c.call('sessions/watch', {});
    request(mine);
    request(OWNER_DM, { people: [OWNER_QQ] });
    await flush();
    const page = await c.list();
    // 需要我处理的排在「我的」区最前，哪怕别的会话更新
    expect(page.sessions.map(s => s.id).slice(0, 2)).toEqual([mine, newer]);
    expect(Object.fromEntries(page.sessions.map(s => [s.id, s.attention]))).toEqual({
      [mine]: true,
      [newer]: false,
      [OWNER_DM]: true,
      [ROOM]: false,
    });
    expect(page.groups).toEqual([
      { platform: 'onebot', instance: 'onebot-a', label: 'onebot-a', rooms: 2, accounts: 1, attention: 1 },
    ]);
    const changed = c.notifications('sessions/changed').flatMap(n => n.upserts);
    expect(changed.filter(s => s.id === mine).at(-1)?.attention).toBe(true);

    for (const approval of pushed(c)) await approve(c, approval);
    await flush();
    expect((await c.summary(mine)).attention).toBe(false);
    expect(
      c
        .notifications('sessions/changed')
        .flatMap(n => n.upserts)
        .filter(s => s.id === mine)
        .at(-1)?.attention,
    ).toBe(false);
  });

  it('子会话里有未结的审批：各级父会话同样标「需要我处理」，排在「我的」区最前；房间的组按房间连同它的子会话计；都批掉之后两处都回落', async () => {
    const { sm, mine, connect, request, flush } = await setup();
    const c = await connect();
    const mineChild = (await sm.createChildSession(mine, { name: '子任务' })).id;
    const roomChild = (await sm.createChildSession(ROOM, { name: '房间的子任务' })).id;
    await vi.advanceTimersByTimeAsync(1);
    const newer = (await sm.createSession({ name: '更新的' }, { createdFrom: 'webui' })).id;
    await c.call('sessions/watch', {});
    request(mineChild);
    request(roomChild, { people: [OWNER_QQ] });
    await flush();
    const page = await c.list();
    expect(page.sessions.map(s => s.id).slice(0, 2)).toEqual([mine, newer]);
    expect(Object.fromEntries(page.sessions.map(s => [s.id, s.attention]))).toEqual({
      [mine]: true,
      [newer]: false,
      [OWNER_DM]: false,
      [ROOM]: true,
    });
    expect(page.groups.map(group => group.attention)).toEqual([1]);
    /** 最近一次推送的 mine 的摘要标没标需要我处理 */
    const pushedAttention = () =>
      c
        .notifications('sessions/changed')
        .flatMap(n => n.upserts)
        .findLast(s => s.id === mine)?.attention;
    expect(pushedAttention()).toBe(true);
    const children = await c.list({ parentId: mine });
    expect(children.sessions.map(s => [s.id, s.attention])).toEqual([[mineChild, true]]);

    for (const approval of pushed(c)) await approve(c, approval);
    await flush();
    expect((await c.summary(mine)).attention).toBe(false);
    expect((await c.summary(ROOM)).attention).toBe(false);
    expect((await c.list()).groups.map(group => group.attention)).toEqual([0]);
    expect(pushedAttention()).toBe(false);
  });

  it('同一工具再申请审批时，新卡清除上一张的结算', async () => {
    const { mine, connect, request, flush, openTurn } = await setup();
    const c = await connect();
    const sub = await c.subscribe(mine);
    const turn = openTurn(mine);
    await turn.tool('start', 'call-1', { path: 'demo', name: 'demo' });
    const ids = { turnId: turn.turnId, callId: 'call-1', tool: 'site_publish' };
    const one = request(mine, { ...ids, asks: ['读取目录'] });
    await flush();
    await approve(c, pushed(c)[0]);
    await one.promise;
    const two = request(mine, { ...ids, asks: ['部署到作品站'] });
    await flush();
    const next = pushed(c).at(-1)!;
    expect(next.asks).toContain('部署到作品站');
    const pending = c.timeline(mine, sub).find(x => x.itemId === 'call-1');
    expect(pending).toMatchObject({ approvalId: next.id });
    expect(pending).not.toHaveProperty('settlement');
    await approve(c, next);
    await two.promise;
    await turn.end();
  });
  it('快照带这个会话未结的审批；工具卡挂上 approvalId、结算后带上结算（订阅着的连接收到重推），被拒的状态是 denied，结算写进工具结果的元数据', async () => {
    const { host, mine, connect, request, flush, openTurn } = await setup();
    const c = await connect();
    const early = await c.subscribe(mine);
    const turn = openTurn(mine);
    await turn.tool('start', 'call-1', { command: 'ls' });
    request(mine, { turnId: turn.turnId, callId: 'call-1' });
    await flush();
    const [approval] = pushed(c);
    const card = (items: SessionItem[]) => items.find(item => item.itemId === 'call-1');
    expect(card(c.timeline(mine, early))).toMatchObject({ status: 'running', approvalId: approval.id });

    const watcher = await connect({ active: false });
    const sub = await watcher.subscribe(mine);
    expect(sub.snapshot.approvals).toEqual([approval]);
    expect(card(sub.snapshot.items)).toMatchObject({ kind: 'tool-call', status: 'running', approvalId: approval.id });

    await c.call('approval/respond', { approvalId: approval.id, decision: 'deny', contentHash: approval.contentHash });
    await flush();
    const settlement = { state: 'denied', source: 'answer', at: Date.now(), by: OWNER_SPEAKER };
    expect(card(watcher.timeline(mine, sub)), '结算时工具卡带上结算再推一次').toMatchObject({
      status: 'denied',
      approvalId: approval.id,
      settlement,
    });
    // 结算随工具结果落库：agent 跑工具结果的钩子时，会话服务写进这次结果的元数据
    const after = {
      name: 'exec',
      result: '{"error":"需要批准的操作没有执行"}',
      toolCallContext: { sessionId: mine, people: [OWNER], turnId: turn.turnId, callId: 'call-1' },
      metadata: {} as Record<string, unknown>,
    };
    await host.hooks.use.run('agent:tool:after', after);
    expect(after.metadata).toEqual({ approval: { id: approval.id, ...settlement } });
    await turn.tool('end', 'call-1', { command: 'ls' }, '{"error":"需要批准的操作没有执行"}');
    expect(card(watcher.timeline(mine, sub))).toMatchObject({ status: 'denied', approvalId: approval.id, settlement });
    const again = await watcher.subscribe(mine);
    expect(again.snapshot.approvals).toEqual([]);
    await turn.end();
  });

  it.each([
    ['没人在场', 'expired', 'absent'],
    ['发起方已撤卡', 'cancelled', 'settings-changed'],
  ] as const)('发起时就结算（%s）：工具卡同样是 denied 并带结算，结算写进工具结果的元数据；不推卡、不算需要我处理', async (_case, state, source) => {
    const { host, mine, connect, request, flush, openTurn } = await setup();
    const c = await connect({ active: source !== 'absent' });
    const sub = await c.subscribe(mine);
    const turn = openTurn(mine);
    await turn.tool('start', 'call-1', { command: 'ls' });
    const r = request(mine, {
      turnId: turn.turnId,
      callId: 'call-1',
      ...(source === 'settings-changed' && { stale: AbortSignal.abort() }),
    });
    await flush();
    expect(r.outcome).toMatchObject({ approved: false, source });
    const approvalId = r.outcome?.approvalId;
    const settlement = { state, source, at: Date.now() };
    const card = () => c.timeline(mine, sub).find(item => item.itemId === 'call-1');
    expect(card()).toMatchObject({ status: 'denied', approvalId, settlement });

    const denial = '{"error":"需要批准的操作没有执行"}';
    const after = {
      name: 'exec',
      result: denial,
      toolCallContext: { sessionId: mine, people: [OWNER], turnId: turn.turnId, callId: 'call-1' },
      metadata: {} as Record<string, unknown>,
    };
    await host.hooks.use.run('agent:tool:after', after);
    expect(after.metadata).toEqual({ approval: { id: approvalId, ...settlement } });
    await turn.tool('end', 'call-1', { command: 'ls' }, denial);
    expect(card()).toMatchObject({ status: 'denied', approvalId, settlement });
    expect(pushed(c)).toEqual([]);
    expect((await c.summary(mine)).attention).toBe(false);
    await turn.end();
  });

  it('批准的工具卡照常按结果收尾', async () => {
    const { mine, connect, request, flush, openTurn } = await setup();
    const c = await connect();
    const sub = await c.subscribe(mine);
    const turn = openTurn(mine);
    await turn.tool('start', 'call-1', { command: 'ls' });
    request(mine, { turnId: turn.turnId, callId: 'call-1' });
    await flush();
    await approve(c, pushed(c)[0]);
    await flush();
    await turn.tool('end', 'call-1', { command: 'ls' }, 'a.txt');
    expect(c.timeline(mine, sub).find(item => item.itemId === 'call-1')).toMatchObject({
      status: 'completed',
      settlement: { state: 'approved', source: 'answer', at: Date.now(), by: OWNER_SPEAKER },
    });
    await turn.end();
  });

  it('事件：推出时发 approval:created，结算时发 approval:settled（带结局）；没推出就结算的不发', async () => {
    const { host, mine, connect, request, flush } = await setup();
    const c = await connect();
    const seen: Array<[string, string]> = [];
    host.events.use.on('approval:created', approval => void seen.push(['created', approval.state]));
    host.events.use.on('approval:settled', approval => void seen.push(['settled', approval.state]));
    request(mine, { stale: AbortSignal.abort() });
    request(mine);
    await flush();
    await approve(c, pushed(c)[0]);
    await flush();
    expect(seen).toEqual([
      ['created', 'pending'],
      ['settled', 'approved'],
    ]);
  });
});

describe('这一轮都批：同一回合里同一条登记之后的调用不再出卡', () => {
  /** 点「这一轮都批」 */
  const approveTurn = (c: ReturnType<typeof client>, approval: Approval) =>
    c.call('approval/respond', {
      approvalId: approval.id,
      decision: 'approve-turn',
      contentHash: approval.contentHash,
    });
  /** 群里等级不够的人要的、只有 owner 能批的一张 */
  const memberAsks = (over: Partial<ApprovalRequest> = {}): Partial<ApprovalRequest> => ({
    people: [MEMBER],
    approver: 1,
    turnId: 'turn-x',
    ...over,
  });

  it('有回合、没有判定要问的项的卡才有这一项；没有回合的、带要问的项的只有批准与拒绝', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    request(mine, { turnId: 'turn-a' });
    request(ROOM, memberAsks({ asks: ['<要问的项>'] }));
    request(OWNER_DM, { people: [OWNER_QQ] });
    await flush();
    expect(pushed(c).map(approval => [approval.sessionId, approval.options])).toEqual([
      [mine, ['approve', 'approve-turn', 'deny']],
      [ROOM, ['approve', 'deny']],
      [OWNER_DM, ['approve', 'deny']],
    ]);
  });

  it('点了它：这张批准、结算带 forTurn；之后同一回合同一条登记的调用参数不同也不出卡、直接批准，工具卡带同样的结算，审计记批它的那一张，日志写这一轮都批', async () => {
    const { mine, connect, request, flush, openTurn, audit, infos } = await setup();
    const c = await connect();
    const sub = await c.subscribe(mine);
    const turn = openTurn(mine);
    await turn.tool('start', 'call-1', { command: 'ls' });
    const first = request(mine, { turnId: turn.turnId, callId: 'call-1' });
    await flush();
    const [approval] = pushed(c);
    await approveTurn(c, approval);
    await flush();
    const settlement = { state: 'approved', source: 'answer', at: Date.now(), by: OWNER_SPEAKER, forTurn: true };
    expect(first.outcome).toEqual({ approvalId: approval.id, approved: true });
    expect(c.notifications('approval/settled')).toEqual([{ approvalId: approval.id, ...settlement }]);

    await turn.tool('start', 'call-2', { command: 'pwd' });
    const second = request(mine, { turnId: turn.turnId, callId: 'call-2', args: { command: 'pwd' } });
    await flush();
    expect(second.outcome).toMatchObject({ approved: true });
    expect(pushed(c)).toHaveLength(1);
    expect(c.timeline(mine, sub).find(item => item.itemId === 'call-2')).toMatchObject({ settlement });

    const lines = await audit(4);
    expect(lines[1]).toMatchObject({ type: 'decision', id: approval.id, source: 'answer', forTurn: true });
    expect(lines[3]).toMatchObject({
      type: 'decision',
      id: second.outcome?.approvalId,
      state: 'approved',
      source: 'answer',
      responder: OWNER,
      grant: approval.id,
      waitedMs: 0,
    });
    expect(lines[3]).not.toHaveProperty('surface');
    expect(infos.filter(message => message.startsWith('审批'))).toEqual([
      `审批结算：会话 ${mine}，工具 exec，批准（有人应答，这一轮都批）`,
      `审批结算：会话 ${mine}，工具 exec，批准（这一轮已有人点了这一轮都批）`,
    ]);
    await turn.end();
  });

  it('只免那张卡上的人与此刻能批的人：别的会话、别的回合、别的登记、带要问的项、名单里多了不能批又不在那张卡上的人、点的人此刻批不了，照常出卡；罩着的不排在等着的卡后面', async () => {
    const { connect, request, flush } = await setup();
    const c = await connect();
    // owner 在 QQ 上的账号也在场：只有它能批的卡有人可推
    await connect({ identity: OWNER_QQ });
    request(ROOM, memberAsks());
    await flush();
    await approveTurn(c, pushed(c)[0]);
    await flush();
    const carded = [
      request(OWNER_DM, memberAsks()),
      request(ROOM, memberAsks({ turnId: 'turn-y' })),
      request(ROOM, memberAsks({ tool: 'file_write' })),
      request(ROOM, memberAsks({ asks: ['<要问的项>'] })),
      request(ROOM, memberAsks({ people: [MEMBER, STRANGER] })),
      request(ROOM, memberAsks({ canAnswer: who => who.userId === OWNER_QQ.userId })),
    ];
    // 这个群里此刻有卡在等：罩着的照样当场批准
    const covered = [
      request(ROOM, memberAsks({ args: { command: 'pwd' } })),
      // 后来进来的人能批：照样免
      request(ROOM, memberAsks({ people: [MEMBER, OWNER_QQ] })),
    ];
    await flush();
    for (const r of covered) expect(r.outcome).toMatchObject({ approved: true });
    for (const r of carded) expect(r.outcome).toBeUndefined();
    expect(pushed(c).map(approval => approval.sessionId)).toEqual([ROOM, OWNER_DM, ROOM]);
  });

  it('排着的同一回合同一登记的卡：点了之后当场一并批准，紧接着轮到的不推出，排在别的卡后面的也是；别的卡照常推出', async () => {
    const { connect, request, flush } = await setup();
    const c = await connect();
    const first = request(ROOM, memberAsks());
    const next = request(ROOM, memberAsks({ args: { command: 'pwd' } }));
    const other = request(ROOM, memberAsks({ tool: 'file_write' }));
    const behind = request(ROOM, memberAsks({ args: { command: 'id' } }));
    await flush();
    await approveTurn(c, pushed(c)[0]);
    await flush();
    for (const r of [first, next, behind]) expect(r.outcome).toMatchObject({ approved: true });
    expect(other.outcome).toBeUndefined();
    expect(pushed(c).map(approval => approval.tool)).toEqual(['exec', 'file_write']);
  });

  it('回合结束之后不再算：同一个回合 id 再来的请求照常出卡', async () => {
    const { mine, connect, request, flush, openTurn } = await setup();
    const c = await connect();
    const turn = openTurn(mine);
    request(mine, { turnId: turn.turnId });
    await flush();
    await approveTurn(c, pushed(c)[0]);
    await flush();
    await turn.end();
    const late = request(mine, { turnId: turn.turnId });
    await flush();
    expect(late.outcome).toBeUndefined();
    expect(pushed(c)).toHaveLength(2);
  });

  it('没有这一项的卡点了它：回 forbidden，卡照旧等', async () => {
    const { mine, connect, request, flush } = await setup();
    const c = await connect();
    const r = request(mine);
    await flush();
    const [approval] = pushed(c);
    const failed = await c.fail('approval/respond', {
      approvalId: approval.id,
      decision: 'approve-turn',
      contentHash: approval.contentHash,
    });
    expect(failed.data?.code).toBe('forbidden');
    await flush();
    expect(r.outcome).toBeUndefined();
  });
});
