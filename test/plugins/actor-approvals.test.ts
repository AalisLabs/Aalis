import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Verdict } from '../../packages/api-authority/src/index.js';
import type { ToolCallContext } from '../../packages/api-tools/src/index.js';
import type { FromTurn, IncomingMessage } from '../../packages/schema-message/src/index.js';
import { answerOf, approvalApp, cardOf, closeApprovalApps } from '../fixtures/approval-app.js';
import { memoryStorage } from '../fixtures/memory-files.js';

// ════════════════════════════════════════════════════════════
// 一轮的授权身份与审批（真的工具注册表、权限插件与会话服务）：
// - 执行守卫只判这一轮的授权身份：做得了照常执行；门槛不够的出一张够门槛的人能批的审批，声明了确认的出一张只有 owner 能批的
//   审批，批过的调用不换身份，它派生的（转后台的结束通知）也是；
// - 取用判定（approveFor）按这一轮的授权身份判，不出审批。
// 聊天窗口经测试的审批面接入（`attend(who, scope)`）；owner 的 WebUI 是一条在场的会话协议连接。
// ════════════════════════════════════════════════════════════

const BOT = '10000';
const ROOM = `onebot:${BOT}:group:20001`;
const OWNER = { platform: 'webui', userId: 'console' };
const OWNER_QQ = { platform: 'onebot', userId: '99999' };
/** 0 级、1 级群友 */
const L0 = { platform: 'onebot', userId: '30000' };
const L1 = { platform: 'onebot', userId: '30001' };

/** 门槛 1 的探针；声明了确认的探针与它可转后台的一份；处理函数里调 approveFor 的探针 */
const LEVEL_1 = 'zz_level1_probe';
const CONFIRM = 'zz_confirm_probe';
const BG_CONFIRM = 'zz_bg_confirm_probe';
const TAKE = 'zz_take_probe';
/** 声明了确认的两个探针的权限声明：0 级、要确认 */
const CONFIRMED = { level: 0, confirm: true } as const;

type Identity = { platform: string; userId: string };

afterEach(closeApprovalApps);

async function setup() {
  const s = await approvalApp({
    config: { owners: [OWNER_QQ] },
    files: memoryStorage(new Map()),
    rooms: [ROOM],
  });
  const { host } = s;
  host.authority.use.setUserLevel(L1, 1);

  /** 处理函数每次拿到的上下文 */
  const seen: ToolCallContext[] = [];
  /** 取用探针的判定：按身份判，用例改它 */
  let check: (who: Identity) => Verdict = () => ({ ok: true });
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
    const verdict = await ctx.approveFor(who => check(who));
    return verdict.ok ? 'taken' : `refused: ${String(verdict.reason)}`;
  };
  probe(LEVEL_1, { policy: { level: 1, confirm: false } });
  probe(CONFIRM, { policy: CONFIRMED });
  probe(BG_CONFIRM, { policy: CONFIRMED, background: {} });
  probe(TAKE, { policy: { level: 0, confirm: false } }, take);

  // 结束通知：转到后台的调用结束时注入的宿主通知
  const notices: IncomingMessage[] = [];
  host.events.use.on('inbound:message', message => {
    if (message.source?.startsWith('bg:')) notices.push(message);
  });

  /** 按 agent 工具循环的填法在 ROOM 里替这一轮的授权身份调一次，调用里写了原因 */
  const call = (actor: Identity, name = LEVEL_1, args: Record<string, unknown> = {}) =>
    s.execute(name, { _approval: { reason: '<原因>' }, ...args }, { sessionId: ROOM, platform: 'onebot', actor });
  const answerOnWebui = (...answer: Parameters<typeof answerOf>) =>
    s.conn.call('approval/respond', answerOf(...answer));
  return {
    ...s,
    call,
    seen,
    notices,
    answerOnWebui,
    setCheck(next: (who: Identity) => Verdict) {
      check = next;
    },
  };
}

describe('执行守卫只判这一轮的授权身份', () => {
  it('这个人做得了：1 级群友调门槛 1 的工具，照常执行，不产生审批', async () => {
    const s = await setup();
    const window = s.attend(L1, { window: ROOM });
    expect(await s.call(L1)).toBe('ran');
    expect(s.webuiCards()).toEqual([]);
    expect(window.requested).toEqual([]);
  });

  it('这个人做不了：0 级群友调门槛 1 的工具，出一张 1 级以上能批的审批，群窗口里在场的 1 级群友收到；他批了照这一轮的授权身份执行', async () => {
    const s = await setup();
    const window = s.attend(L1, { window: ROOM });
    const result = s.call(L0);
    const card = await cardOf(window);
    expect(card).toMatchObject({ approver: 1, origin: { actor: L0 }, reason: '<原因>' });
    expect(s.seen).toEqual([]);
    expect(window.answer(card, 'approve')).toEqual({ ok: true });
    expect(await result).toBe('ran');
    expect(s.seen[0].actor).toEqual(L0);
  });

  it('owner 在 WebUI 批：照这一轮的授权身份执行，结算写明是她批的', async () => {
    const s = await setup();
    const result = s.call(OWNER_QQ, CONFIRM);
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    await s.answerOnWebui(s.webuiCards()[0], 'approve');
    expect(await result).toBe('ran');
    expect(s.seen[0].actor).toEqual(OWNER_QQ);
    expect(s.conn.notifications('approval/settled')).toEqual([
      expect.objectContaining({ state: 'approved', source: 'answer', by: { ...OWNER, owner: true } }),
    ]);
  });

  it('批过的调用转到后台：结束通知带着的授权身份是这一轮的，不是批的人', async () => {
    const s = await setup();
    const result = s.call(OWNER_QQ, BG_CONFIRM, { runInBackground: true });
    await vi.waitFor(() => expect(s.webuiCards()).toHaveLength(1));
    await s.answerOnWebui(s.webuiCards()[0], 'approve');
    expect(await result).toContain('taskId');
    await vi.waitFor(() => expect(s.notices).toHaveLength(1));
    expect((s.notices[0].fromTurn as FromTurn).actor).toEqual(OWNER_QQ);
  });
});

describe('取用判定（approveFor）按这一轮的授权身份判，不出审批', () => {
  const onlyOwner = (who: Identity): Verdict =>
    who.userId === OWNER_QQ.userId ? { ok: true } : { ok: false, reason: `${who.userId} 取不到` };

  it('这个人过得了：放行，不出审批', async () => {
    const s = await setup();
    s.setCheck(onlyOwner);
    expect(await s.call(OWNER_QQ, TAKE)).toBe('taken');
    expect(s.webuiCards()).toEqual([]);
  });

  it('这个人过不了：回他的原因，不出审批，过得了的人在场也收不到', async () => {
    const s = await setup();
    s.setCheck(onlyOwner);
    const ownerInRoom = s.attend(OWNER_QQ, { window: ROOM });
    expect(await s.call(L0, TAKE)).toBe(`refused: ${L0.userId} 取不到`);
    expect(ownerInRoom.requested).toEqual([]);
    expect(s.webuiCards()).toEqual([]);
  });
});
