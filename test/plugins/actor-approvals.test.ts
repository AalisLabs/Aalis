import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Judgment, withinScope } from '../../packages/api-authority/src/index.js';
import type { ToolCallContext } from '../../packages/api-tools/src/index.js';
import type { FromTurn, IncomingMessage } from '../../packages/schema-message/src/index.js';
import { answerOf, approvalApp, cardOf, closeApprovalApps } from '../fixtures/approval-app.js';

// ════════════════════════════════════════════════════════════
// 一轮的人与审批（真的工具注册表、权限插件与会话服务）：
// - 执行守卫判这一轮的人（名单里每个人各自现查）：做得了照常执行；门槛不够的、声明了确认的都出一张够这次门槛的人能批的审批，判定要问的
//   （碰本机）只有 owner 能批；批过的调用不换身份，它派生的（转后台的结束通知）也是；
// - 取别的会话的东西（声明了 touches 的工具，处理函数经 approveFor 交这次要取的目标的判定）：处理函数之前不过守卫，守卫在
//   approveFor 里判；全部在范围内按范围内门槛，否则按普通门槛，不够就出卡，范围外的都属于同一个主人时他本人也能批。
// 房间里发起的审批推到测试审批面的聊天窗口推送，窗口里的应答带上回复的人（`window.answer(who, …)`）；owner 的 WebUI 是一条在场的
// 会话协议连接。
// ════════════════════════════════════════════════════════════

const BOT = '10000';
const ROOM = `onebot:${BOT}:group:20001`;
const OWNER = { platform: 'webui', userId: 'console' };
const OWNER_QQ = { platform: 'onebot', userId: '99999' };
/** 0 级、1 级群友 */
const L0 = { platform: 'onebot', userId: '30000' };
const L1 = { platform: 'onebot', userId: '30001' };

/** 门槛 1 的探针与它声明了确认的一份；声明了确认的 0 级探针与它可转后台的一份；声明了 touches、处理函数里调 approveFor 的探针（普通门槛只有 owner、范围内 0 的，与只有普通门槛 1 的） */
const LEVEL_1 = 'zz_level1_probe';
const LEVEL_1_CONFIRM = 'zz_level1_confirm_probe';
const CONFIRM = 'zz_confirm_probe';
const BG_CONFIRM = 'zz_bg_confirm_probe';
const TAKE = 'zz_take_probe';
const TAKE_PLAIN = 'zz_take_plain_probe';
/** 声明了 touches 的：范围内门槛 1、普通门槛只有 owner 的，与 0 级、要确认的 */
const TAKE_ONE = 'zz_take_one_probe';
const TAKE_CONFIRM = 'zz_take_confirm_probe';
/** 声明了 touches、可转后台的：普通门槛只有 owner，范围内门槛 0 */
const TAKE_BG = 'zz_take_bg_probe';
/** 声明了 touches、两行确认不同的：范围内 0 级不确认、范围外 2 级要确认的，与范围内 0 级要确认、范围外只有 owner 不确认的 */
const TAKE_ROWS = 'zz_take_rows_probe';
const TAKE_IN_CONFIRM = 'zz_take_in_confirm_probe';
/** 声明了确认的两个探针的权限声明：0 级、要确认 */
const CONFIRMED = { level: 0, confirm: true } as const;
/** 取别的会话的探针碰的范围 */
const READ = ['session:read'] as const;

type Identity = { platform: string; userId: string };

afterEach(closeApprovalApps);

async function setup(config: Record<string, unknown> = {}) {
  const s = await approvalApp({
    config: { owners: [OWNER_QQ], ...config },
    rooms: [ROOM],
  });
  const { host } = s;
  host.authority.use.setUserLevel(L1, 1);

  /** 处理函数每次拿到的上下文 */
  const seen: ToolCallContext[] = [];
  /** 取用探针交的判定，用例改它 */
  let judgments: readonly Judgment[] = [];
  const probe = (name: string, extra: Record<string, unknown>, handler?: (ctx: ToolCallContext) => Promise<string>) =>
    host.tools.use.register({
      ...extra,
      definition: {
        type: 'function',
        function: {
          name,
          description: '探针',
          parameters: { type: 'object', properties: { what: { type: 'string' } } },
        },
      },
      handler: async (_args, ctx) => {
        seen.push(ctx);
        return handler ? handler(ctx) : 'ran';
      },
    });
  const take = async (ctx: ToolCallContext) => {
    const verdict = await ctx.approveFor(judgments);
    return verdict.ok ? 'taken' : `refused: ${String(verdict.reason)}`;
  };
  probe(LEVEL_1, { policy: { level: 1, confirm: false } });
  probe(LEVEL_1_CONFIRM, { policy: { level: 1, confirm: true } });
  probe(CONFIRM, { policy: CONFIRMED });
  probe(BG_CONFIRM, { policy: CONFIRMED, background: {} });
  probe(TAKE, { policy: { level: 'owner', inScope: 0, confirm: false }, touches: READ }, take);
  probe(TAKE_PLAIN, { policy: { level: 1, confirm: false }, touches: READ }, take);
  probe(TAKE_ONE, { policy: { level: 'owner', inScope: 1, confirm: false }, touches: READ }, take);
  probe(TAKE_CONFIRM, { policy: CONFIRMED, touches: READ }, take);
  probe(TAKE_BG, { policy: { level: 'owner', inScope: 0, confirm: false }, touches: READ, background: {} }, take);
  probe(TAKE_ROWS, { policy: { level: 2, inScope: 0, confirm: true }, touches: READ }, take);
  probe(
    TAKE_IN_CONFIRM,
    { policy: { level: 'owner', inScope: 0, inScopeConfirm: true, confirm: false }, touches: READ },
    take,
  );

  // 结束通知：转到后台的调用结束时注入的宿主通知
  const notices: IncomingMessage[] = [];
  host.events.use.on('inbound:message', message => {
    if (message.source?.startsWith('bg:')) notices.push(message);
  });

  /** 按 agent 工具循环的填法在 ROOM 里替这个人的一轮调一次，调用里写了原因 */
  const call = (who: Identity, name = LEVEL_1, args: Record<string, unknown> = {}) =>
    s.execute(
      name,
      { _approval: { reason: '<原因>' }, ...args },
      { sessionId: ROOM, platform: 'onebot', people: [who] },
    );
  const answerOnWebui = (...answer: Parameters<typeof answerOf>) =>
    s.conn.call('approval/respond', answerOf(...answer));
  return {
    ...s,
    call,
    seen,
    notices,
    answerOnWebui,
    setJudgments(next: readonly Judgment[]) {
      judgments = next;
    },
  };
}

describe('一个人的一轮：执行守卫判这个人', () => {
  it('这个人做得了：1 级群友调门槛 1 的工具，照常执行，不产生审批', async () => {
    const s = await setup();
    expect(await s.call(L1)).toBe('ran');
    expect(s.webuiCards()).toEqual([]);
    expect(s.window.requested).toEqual([]);
  });

  it('这个人做不了：0 级群友调门槛 1 的工具，出一张 1 级以上能批的审批，发到群窗口；1 级群友在窗口里批了照这一轮的人执行', async () => {
    const s = await setup();
    const result = s.call(L0);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 1, origin: { actor: L0 }, reason: '<原因>' });
    expect(s.seen).toEqual([]);
    expect(s.window.answer(L1, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('ran');
    expect(s.seen[0].people).toEqual([L0]);
  });

  it('声明了确认的 1 级工具：1 级群友自己调，出一张 1 级以上能批的卡，0 级群友批不了，他本人能批', async () => {
    const s = await setup();
    const result = s.call(L1, LEVEL_1_CONFIRM);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 1, origin: { actor: L1 } });
    expect(s.window.answer(L0, card, 'approve')).toMatchObject({ ok: false, refusal: 'forbidden' });
    expect(s.window.answer(L1, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('ran');
    expect(s.seen[0].people).toEqual([L1]);
  });

  it('owner 在 WebUI 批：照这一轮的人执行，结算写明是她批的', async () => {
    const s = await setup();
    const result = s.call(OWNER_QQ, CONFIRM);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    await s.answerOnWebui(s.webuiCards()[0], 'approve');
    expect(await result).toBe('ran');
    expect(s.seen[0].people).toEqual([OWNER_QQ]);
    expect(s.conn.notifications('approval/settled')).toEqual([
      expect.objectContaining({ state: 'approved', source: 'answer', by: { ...OWNER, owner: true } }),
    ]);
  });

  it('批过的调用转到后台：结束通知带着的名单是这一轮的，不是批的人', async () => {
    const s = await setup();
    const result = s.call(OWNER_QQ, BG_CONFIRM, { runInBackground: true });
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    await s.answerOnWebui(s.webuiCards()[0], 'approve');
    expect(await result).toContain('taskId');
    await vi.waitFor(() => expect(s.notices).toHaveLength(1));
    expect((s.notices[0].fromTurn as FromTurn).people).toEqual([OWNER_QQ]);
  });
});

describe('几个人同在的一轮：名单里每个人各自过，人人都过才直接做，不够或要确认的出卡', () => {
  /** 名单不是恰好一个人时，推给审批面的「谁要的」 */
  const SEVERAL = { actor: { platform: '', userId: '' } };
  /** 按 agent 工具循环的填法在 ROOM 里替这几个人的一轮调一次（没有共同的发言者），调用里写了原因 */
  const together = (
    s: Awaited<ReturnType<typeof setup>>,
    people: Identity[],
    name = LEVEL_1,
    args: Record<string, unknown> = {},
  ) => s.execute(name, { _approval: { reason: '<原因>' }, ...args }, { sessionId: ROOM, platform: 'onebot', people });

  it('0 级与 1 级的群友同轮调门槛 1 的：出一张卡，谁要的写有几个人、够 1 级的人能批；名单里的 1 级群友在群里批了就执行，执行时这一轮的人照旧是这两人', async () => {
    const s = await setup();
    const result = together(s, [L0, L1]);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 1, origin: SEVERAL, reason: '<原因>' });
    expect(s.window.answer(L1, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('ran');
    expect(s.seen.map(ctx => ctx.people)).toEqual([[L0, L1]]);
  });

  it('同轮调声明了确认的 1 级工具：人人够门槛也出卡，够 1 级的人能批，名单里的 1 级群友在窗口里批了就执行', async () => {
    const s = await setup();
    const result = together(s, [OWNER_QQ, L1], LEVEL_1_CONFIRM);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 1, origin: SEVERAL });
    expect(s.window.answer(L0, card, 'approve')).toMatchObject({ ok: false, refusal: 'forbidden' });
    expect(s.window.answer(L1, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('ran');
  });

  it('同轮碰本机、判定要问的：同样出卡，只有 owner 能批，卡上列出申请的项', async () => {
    const s = await setup();
    s.setJudgments([{ ok: true, inRange: true, ask: '<读围栏外的一项>' }]);
    const result = together(s, [OWNER_QQ, L0], TAKE);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    expect(s.webuiCards()[0]).toMatchObject({ approver: 'owner', origin: SEVERAL, asks: ['<读围栏外的一项>'] });
    await s.answerOnWebui(s.webuiCards()[0], 'approve');
    expect(await result).toBe('taken');
  });

  it('认主：几个人同轮取 0 级群友私聊里的东西按范围外门槛，不够就出卡、卡上带着他，他本人能批；只有他一人的一轮按范围内门槛直接取到', async () => {
    const s = await setup();
    s.setJudgments([{ ok: true, inRange: true, holder: L0 }]);
    expect(await s.call(L0, TAKE)).toBe('taken');
    const result = together(s, [L0, L1], TAKE);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 'owner', holder: L0, origin: SEVERAL });
    expect(s.window.answer(L0, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('taken');
  });
});

describe('取别的会话的东西：声明了 touches 的工具经 approveFor 交判定，守卫在那里判门槛与出卡', () => {
  const IN_RANGE: Judgment = { ok: true, inRange: true };
  const OUT_OF_RANGE: Judgment = { ok: true, inRange: false };
  const heldBy = (holder: Identity | 'owner', inRange = true): Judgment => ({ ok: true, inRange, holder });
  const PEER = { platform: 'onebot', userId: '30002' };

  it('全部在范围内按范围内门槛：没主人且在能读到的会话里的、主人就是这一轮的人的（不看能读到的会话），0 级群友直接取到，不出卡', async () => {
    const s = await setup();
    s.setJudgments([IN_RANGE, heldBy(L0, false)]);
    expect(await s.call(L0, TAKE)).toBe('taken');
    s.setJudgments([]);
    expect(await s.call(L0, TAKE)).toBe('taken');
    expect(s.webuiCards()).toEqual([]);
  });

  it('全部在范围内、范围内门槛不够：出卡请够范围内门槛的人批', async () => {
    const s = await setup();
    s.setJudgments([IN_RANGE]);
    const result = s.call(L0, TAKE_ONE);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 1, origin: { actor: L0 } });
    expect(s.window.answer(L1, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('taken');
    // 审计的请求行写的是所用的门槛
    const request = () => JSON.parse(readFileSync(join(s.state, 'audit', 'approvals.jsonl'), 'utf8').split('\n')[0]);
    await vi.waitFor(() => expect(request()).toMatchObject({ type: 'request', rule: `tool:${TAKE_ONE} 的门槛是 1` }));
  });

  it('范围内那一行的确认按 inScopeConfirm（缺省不要）：范围内 0 级、范围外 2 级要确认的工具，0 级群友在范围内直接取到，不出卡', async () => {
    const s = await setup();
    s.setJudgments([IN_RANGE]);
    expect(await s.call(L0, TAKE_ROWS)).toBe('taken');
    expect(s.webuiCards()).toEqual([]);
    expect(s.window.requested).toEqual([]);
  });

  it('范围外那一行的确认按 confirm：同一个工具在范围外，2 级的人调也出确认卡，按范围外门槛（2）批', async () => {
    const s = await setup();
    const L2 = { platform: 'onebot', userId: '30003' };
    s.host.authority.use.setUserLevel(L2, 2);
    s.setJudgments([OUT_OF_RANGE]);
    const result = s.call(L2, TAKE_ROWS);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 2, origin: { actor: L2 } });
    expect(s.window.answer(L1, card, 'approve')).toMatchObject({ ok: false, refusal: 'forbidden' });
    expect(s.window.answer(L2, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('taken');
  });

  it('声明了范围内要确认的：在范围内也出卡，按范围内门槛（0）谁都能批；审计写明是范围内那一行要确认', async () => {
    const s = await setup();
    s.setJudgments([IN_RANGE]);
    const result = s.call(L0, TAKE_IN_CONFIRM);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 0, origin: { actor: L0 } });
    expect(s.window.answer(L0, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('taken');
    const request = () => JSON.parse(readFileSync(join(s.state, 'audit', 'approvals.jsonl'), 'utf8').split('\n')[0]);
    await vi.waitFor(() =>
      expect(request()).toMatchObject({ type: 'request', rule: `tool:${TAKE_IN_CONFIRM} 声明范围内要确认` }),
    );
  });

  it('owner 的覆盖能单改范围内那一行的确认：authorityOverrides 写 inScopeConfirm 后，范围内也出卡，审计写明是覆盖', async () => {
    const s = await setup({ authorityOverrides: { [`tool:${TAKE_ROWS}`]: { inScopeConfirm: true } } });
    s.setJudgments([IN_RANGE]);
    const result = s.call(L0, TAKE_ROWS);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 0 });
    expect(s.window.answer(L0, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('taken');
    const request = () => JSON.parse(readFileSync(join(s.state, 'audit', 'approvals.jsonl'), 'utf8').split('\n')[0]);
    await vi.waitFor(() =>
      expect(request()).toMatchObject({
        type: 'request',
        rule: `authorityOverrides 把 tool:${TAKE_ROWS} 的范围内那一行设为要确认`,
      }),
    );
  });

  it('没有人的一轮（空名单）不是任何人的主人：对端账号记成空的私聊照样在范围外', () => {
    const held: Judgment = { ok: true, inRange: true, holder: { platform: 'onebot', userId: '' } };
    expect(withinScope([], held)).toBe(false);
  });

  it('主人按平台与账号认：账号相同、平台不同的不是主人', async () => {
    const s = await setup();
    s.setJudgments([heldBy({ platform: 'zz-other', userId: L0.userId })]);
    const result = s.call(L0, TAKE);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    expect(s.webuiCards()[0]).toMatchObject({ approver: 'owner', holder: { platform: 'zz-other', userId: L0.userId } });
    await s.answerOnWebui(s.webuiCards()[0], 'deny');
    await result;
  });

  it('能批的主人也按平台与账号认：别的平台上同账号的人批不了', async () => {
    const s = await setup();
    s.setJudgments([heldBy({ platform: 'zz-other', userId: PEER.userId })]);
    const result = s.call(L0, TAKE);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    expect(s.window.answer(PEER, s.webuiCards()[0], 'approve')).toMatchObject({ ok: false, refusal: 'forbidden' });
    await s.answerOnWebui(s.webuiCards()[0], 'deny');
    await result;
  });

  it('可转后台的也一样：范围外的出卡，卡上带调用里写的原因，批了照常取到', async () => {
    const s = await setup();
    s.setJudgments([OUT_OF_RANGE]);
    const result = s.call(L0, TAKE_BG);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    expect(s.webuiCards()[0]).toMatchObject({ approver: 'owner', reason: '<原因>' });
    await s.answerOnWebui(s.webuiCards()[0], 'approve');
    expect(await result).toBe('taken');
  });

  it('声明了确认的：范围外的都属于同一个主人也不带他，按这次的门槛（0 级）谁都能批', async () => {
    const s = await setup();
    s.setJudgments([heldBy(PEER)]);
    const result = s.call(L0, TAKE_CONFIRM);
    const card = await cardOf(s.window);
    expect(card).toMatchObject({ approver: 0 });
    expect(card).not.toHaveProperty('holder');
    expect(s.window.answer(L0, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('taken');
  });

  it('判定里有要问的（碰本机）：要 owner 确认，只有 owner 能批，卡上列出申请的项，审计写判定要问', async () => {
    const s = await setup();
    s.setJudgments([IN_RANGE, { ok: true, inRange: true, ask: '<读围栏外的一项>' }]);
    const result = s.call(L0, TAKE);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    expect(s.webuiCards()[0]).toMatchObject({ approver: 'owner', asks: ['<读围栏外的一项>'] });
    const request = () => JSON.parse(readFileSync(join(s.state, 'audit', 'approvals.jsonl'), 'utf8').split('\n')[0]);
    await vi.waitFor(() => expect(request()).toMatchObject({ type: 'request', rule: '判定要问：<读围栏外的一项>' }));
    await s.answerOnWebui(s.webuiCards()[0], 'approve');
    expect(await result).toBe('taken');
  });

  it('owner 自己的一轮里判定要问的也出卡；没有要问的、门槛够的不出卡', async () => {
    const s = await setup();
    s.setJudgments([{ ok: true, inRange: false, ask: '<写落点>' }]);
    const asked = s.call(OWNER_QQ, TAKE);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    expect(s.webuiCards()[0]).toMatchObject({ approver: 'owner', asks: ['<写落点>'] });
    await s.answerOnWebui(s.webuiCards()[0], 'deny');
    expect(await asked).toMatch(/^refused: /);
    s.setJudgments([{ ok: true, inRange: false }]);
    expect(await s.call(OWNER_QQ, TAKE)).toBe('taken');
  });

  it('没声明范围内门槛的，全部在范围内也按普通门槛', async () => {
    const s = await setup();
    s.setJudgments([IN_RANGE]);
    const result = s.call(L0, TAKE_PLAIN);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    expect(s.webuiCards()[0]).toMatchObject({ approver: 1, origin: { actor: L0 } });
    await s.answerOnWebui(s.webuiCards()[0], 'approve');
    expect(await result).toBe('taken');
  });

  it('有范围外的按普通门槛出卡（处理函数之前不过守卫）；范围外的都属于同一个主人时卡上带着他，他本人能批', async () => {
    const s = await setup();
    s.setJudgments([IN_RANGE, heldBy(PEER), heldBy(PEER, false)]);
    const result = s.call(L0, TAKE);
    const card = await cardOf(s.window);
    expect(
      s.seen.map(ctx => ctx.people),
      '处理函数已经开始',
    ).toEqual([[L0]]);
    expect(card).toMatchObject({ approver: 'owner', holder: PEER, origin: { actor: L0 } });
    expect(s.window.answer(PEER, card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('taken');
  });

  it('范围外的属于几个不同的主人、或夹着没主人的：卡上不带主人，主人批不了', async () => {
    const s = await setup();
    for (const [n, judgments] of [
      [1, [heldBy(PEER), heldBy(L1)]],
      [2, [heldBy(PEER), OUT_OF_RANGE]],
    ] as const) {
      s.setJudgments(judgments);
      const result = s.call(L0, TAKE);
      await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(n));
      const card = s.webuiCards()[n - 1];
      expect(card).not.toHaveProperty('holder');
      expect(s.window.answer(PEER, card, 'approve')).toMatchObject({ ok: false, refusal: 'forbidden' });
      await s.answerOnWebui(card, 'deny');
      expect(await result).toMatch(/^refused: /);
    }
  });

  it('主人是 owner 的不另带（owner 本来就能批）；owner 取范围外的直接取到', async () => {
    const s = await setup();
    for (const [n, holder] of [
      [1, 'owner'],
      [2, OWNER_QQ],
    ] as const) {
      s.setJudgments([heldBy(holder)]);
      const result = s.call(L0, TAKE);
      await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(n));
      expect(s.webuiCards()[n - 1]).not.toHaveProperty('holder');
      await s.answerOnWebui(s.webuiCards()[n - 1], 'deny');
      await result;
    }
    s.setJudgments([OUT_OF_RANGE, heldBy(PEER)]);
    expect(await s.call(OWNER_QQ, TAKE)).toBe('taken');
  });

  it('有拒的（判不出来历）按第一个拒的原因拒，不出卡，群窗口与 WebUI 都收不到', async () => {
    const s = await setup();
    s.setJudgments([OUT_OF_RANGE, { ok: false, reason: '<判不出一>' }, { ok: false, reason: '<判不出二>' }]);
    expect(await s.call(L0, TAKE)).toBe('refused: <判不出一>');
    expect(s.window.requested).toEqual([]);
    expect(s.webuiCards()).toEqual([]);
  });
});
