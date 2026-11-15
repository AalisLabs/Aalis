import { describe, expect, expectTypeOf, it } from 'vitest';
import type { OriginKind } from '../../packages/api-approval/src/index.js';
import {
  type AuthorityService,
  actorOf,
  type OriginTurn,
  originTurnOf,
  type UserIdentity,
} from '../../packages/api-authority/src/index.js';
import { markTriggered } from '../../packages/api-trigger/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import { originKind } from '../../packages/plugin-authority/src/authority-model.js';
import { type FromTurn, type IncomingMessage, selfInitiatedActor } from '../../packages/schema-message/src/index.js';
import { mkConfig, noFileStorage, silentLogger } from '../fixtures/authority.js';

// ════════════════════════════════════════════════════════════
// 发起回合的类别：按这一轮从哪里来判，不看会话类型与受众，也不判是不是 owner。
// - 人亲手发来的消息（不带来源，含群里没点名、被频率触发挑中的插话）为 hand，不论在哪个会话、是谁；
// - 子任务与续做一样随发起它的那一轮（fromTurn）：与它同一类别；
// - 其余注入（含没带发起它的那一轮的子任务）与不在入站回合里的调用为 autonomous：按授权身份判会把 owner 建的定时任务当成
//   owner 亲手。
// 是不是 owner 由用到类别的地方（审批服务等）按身份判，所以类别对 owner 与群成员一样。
// ════════════════════════════════════════════════════════════

const OWNER_QQ = '99999';
const OWNER = { platform: 'webui', userId: 'console' };
const OWNER_ON_QQ = { platform: 'onebot', userId: OWNER_QQ };
const MEMBER = { platform: 'onebot', userId: '30001' };
const WEBUI = 'session-a1b2c3d4';
const GROUP = 'onebot:10000:group:20001';
const OWNER_DM = `onebot:10000:private:${OWNER_QQ}`;

/** 发起它的那一轮：人亲手发来的 */
const handTurn = (who: { platform: string; userId: string }): FromTurn => ({
  platform: who.platform,
  userId: who.userId,
  actor: who,
});

/** 续做那一轮：工具眼里是发起它的人在调，授权身份取发起它的那一轮的 actor */
const resumed = (sessionId: string, from: FromTurn): OriginTurn => ({
  sessionId,
  platform: from.platform,
  userId: from.userId,
  actor: from.actor,
  inbound: { source: 'bg:bg_x_1', fromTurn: from },
});

/** 子任务回合：发言者记作父会话，授权身份取派它的那一轮的 actor */
const subtaskOf = (parent: string, from: FromTurn): OriginTurn => ({
  sessionId: `${parent}::abcd1234`,
  platform: from.platform,
  userId: `parent:${parent}`,
  actor: from.actor,
  inbound: { source: 'subtask', fromTurn: from },
});

/** 子任务那一轮的事实：派它的是 from 那一轮 */
const subtaskFacts = (parent: string, from: FromTurn): FromTurn => ({
  platform: from.platform,
  userId: `parent:${parent}`,
  actor: from.actor,
  source: 'subtask',
  fromTurn: from,
});

/** 定时任务那一轮的事实：授权身份是创建者 owner */
const SCHEDULED: FromTurn = { platform: 'webui', actor: OWNER, source: 'scheduler' };
const CHILD = `${WEBUI}::abcd1234`;

/** 群里的一句：给了 triggerType 即经触发器放行（immediate 是点名，interval 是被频率触发挑中的插话） */
const said = (
  who: { platform: string; userId: string },
  extra: Partial<IncomingMessage> = {},
  triggerType?: 'immediate' | 'interval',
): IncomingMessage => {
  const message: IncomingMessage = { content: '<一句>', sessionId: GROUP, ...who, sessionType: 'group', ...extra };
  if (triggerType) markTriggered(message, triggerType === 'immediate');
  return message;
};

const rows: Array<[string, OriginTurn, OriginKind]> = [
  ['owner 在 WebUI 亲手发来', { sessionId: WEBUI, ...OWNER, actor: OWNER, inbound: {} }, 'hand'],
  [
    'owner 在群里点名她，或没点名而被频率触发挑中：不看会话',
    { sessionId: GROUP, ...OWNER_ON_QQ, actor: OWNER_ON_QQ, inbound: {} },
    'hand',
  ],
  ['群成员在群里发来：不判是不是 owner', { sessionId: GROUP, ...MEMBER, actor: MEMBER, inbound: {} }, 'hand'],
  [
    '几个人的话同在的一轮（授权身份是带等级的无主体）：人亲手发来，不看授权身份有没有账号',
    { sessionId: GROUP, platform: 'onebot', actor: { platform: 'onebot', userId: '', level: 0 }, inbound: {} },
    'hand',
  ],
  [
    '几个人的话同在的那一轮发起的续做',
    resumed(GROUP, { platform: 'onebot', actor: { platform: 'onebot', userId: '', level: 0 } }),
    'hand',
  ],
  [
    '没有人的消息（授权身份没有账号、不带等级）：她自己开口',
    { sessionId: WEBUI, ...OWNER, actor: selfInitiatedActor('webui'), inbound: {} },
    'autonomous',
  ],
  [
    'owner 建的定时任务（创建者回填成授权身份）',
    { sessionId: WEBUI, platform: 'webui', actor: OWNER, inbound: { source: 'scheduler' } },
    'autonomous',
  ],
  [
    '编排的工具节点：不在入站回合里',
    { sessionId: 'workflow::daily', platform: 'workflow', actor: OWNER },
    'autonomous',
  ],
  ['续做：owner 在群里亲手那一轮发起的', resumed(GROUP, handTurn(OWNER_ON_QQ)), 'hand'],
  [
    '续做：平台请求事件那一轮发起的（申请人是 owner，不按身份推成她亲手）',
    resumed(OWNER_DM, {
      platform: 'onebot',
      userId: OWNER_QQ,
      actor: OWNER_ON_QQ,
      source: 'onebot-request',
    }),
    'autonomous',
  ],
  ['子任务：派自 owner 亲手那一轮', subtaskOf(WEBUI, handTurn(OWNER)), 'hand'],
  ['子任务：派自群成员那一轮', subtaskOf(GROUP, handTurn(MEMBER)), 'hand'],
  ['子任务：派自定时任务那一轮（授权身份是 owner）', subtaskOf(WEBUI, SCHEDULED), 'autonomous'],
  [
    '没带发起它的那一轮的子任务（编排的工具节点、mcp-server 派的）',
    {
      sessionId: CHILD,
      platform: 'webui',
      userId: `parent:${WEBUI}`,
      actor: OWNER,
      inbound: { source: 'subtask' },
    },
    'autonomous',
  ],
  [
    '子任务里转后台的调用的续做：派子任务的是 owner 亲手那一轮',
    resumed(CHILD, subtaskFacts(WEBUI, handTurn(OWNER))),
    'hand',
  ],
];

describe('权限服务的 originOf', () => {
  // 判据是 authority-model 的 originKind：不读会话记录，权限服务不用会话管理
  const manager = new AuthorityManager(mkConfig({ owners: [OWNER_ON_QQ] }), silentLogger(), noFileStorage);

  it.each(rows)('%s', (_label, turn, kind) => {
    expect(manager.originOf(turn)).toBe(kind);
  });

  it('类别只看消息事实，不收 isOwner', () => {
    const turn: OriginTurn = { sessionId: GROUP, ...MEMBER, actor: MEMBER, inbound: {} };
    // @ts-expect-error originKind 只收这一轮，不收判 owner 的函数
    expect(originKind(turn, () => true)).toBe('hand');
  });

  it('类别只有 hand 与 autonomous 两值：子任务与续做一样随发起它的那一轮，不单设一类（类型层断言，带测试的类型检查守着）', () => {
    expectTypeOf<OriginKind>().toEqualTypeOf<'hand' | 'autonomous'>();
  });
});

// ════════════════════════════════════════════════════════════
// 这一轮的主体：类别为 hand（含随发起它的那一轮的续做与子任务）且这一轮的授权身份是 owner 即 owner，授权身份是这次调用的
// （续做与子任务那一轮取发起它的那一轮的）；其余（自主回合、没带 fromTurn 的子任务、几个人的话同在的一轮）为 other。
// ════════════════════════════════════════════════════════════

/** 那一轮里转后台的调用的续做那一轮的事实 */
const resumedFacts = (from: FromTurn): FromTurn => ({
  platform: from.platform,
  userId: from.userId,
  actor: from.actor,
  source: 'bg:bg_x_1',
  fromTurn: from,
});

const principals: Array<[string, OriginTurn, 'owner' | 'other']> = [
  ['owner 在群里亲手发来', { sessionId: GROUP, ...OWNER_ON_QQ, actor: OWNER_ON_QQ, inbound: {} }, 'owner'],
  ['owner 在 WebUI 亲手发来', { sessionId: WEBUI, ...OWNER, actor: OWNER, inbound: {} }, 'owner'],
  ['群成员在群里亲手发来', { sessionId: GROUP, ...MEMBER, actor: MEMBER, inbound: {} }, 'other'],
  [
    'owner 与群成员的话同在的一轮：授权身份是无主体',
    { sessionId: GROUP, platform: 'onebot', actor: { platform: 'onebot', userId: '', level: 0 }, inbound: {} },
    'other',
  ],
  ['owner 那一轮的续做', resumed(GROUP, handTurn(OWNER_ON_QQ)), 'owner'],
  ['群成员那一轮的续做', resumed(GROUP, handTurn(MEMBER)), 'other'],
  ['子任务：派自 owner 亲手那一轮', subtaskOf(GROUP, handTurn(OWNER_ON_QQ)), 'owner'],
  ['子任务：派自 owner 那一轮的续做', subtaskOf(GROUP, resumedFacts(handTurn(OWNER_ON_QQ))), 'owner'],
  ['子任务：派自群成员那一轮', subtaskOf(GROUP, handTurn(MEMBER)), 'other'],
  ['子任务：派自定时任务那一轮（授权身份是 owner）', subtaskOf(WEBUI, SCHEDULED), 'other'],
  [
    '子任务里转后台的调用的续做：派子任务的是 owner 亲手那一轮',
    resumed(CHILD, subtaskFacts(WEBUI, handTurn(OWNER))),
    'owner',
  ],
  ['子任务里转后台的调用的续做：派子任务的是定时任务那一轮', resumed(CHILD, subtaskFacts(WEBUI, SCHEDULED)), 'other'],
  [
    '没带发起它的那一轮的子任务（授权身份是 owner）',
    {
      sessionId: CHILD,
      platform: 'webui',
      userId: `parent:${WEBUI}`,
      actor: OWNER,
      inbound: { source: 'subtask' },
    },
    'other',
  ],
  [
    '自主回合：owner 建的定时任务',
    { sessionId: WEBUI, platform: 'webui', actor: OWNER, inbound: { source: 'scheduler' } },
    'other',
  ],
];

describe('权限服务的 principalOf', () => {
  const manager = new AuthorityManager(mkConfig({ owners: [OWNER_ON_QQ] }), silentLogger(), noFileStorage);

  it.each(principals)('%s', (_label, turn, principal) => {
    expect(manager.principalOf(turn)).toBe(principal);
  });
});

// ════════════════════════════════════════════════════════════
// 一条输入按说它的人算：点名只决定她回不回，没点名、被频率触发挑中的插话照样按说话的人算，不看 triggerType；引用与转发进某条
// 输入的内容算发这条的人的。
// ════════════════════════════════════════════════════════════

describe('一条输入按说它的人算', () => {
  it.each(['immediate', 'interval'] as const)('经触发器放行的一句（%s）：授权身份是说话的人', type => {
    expect(actorOf(said(MEMBER, {}, type))).toEqual(MEMBER);
  });

  it('owner 引用或转发群友的消息再点名她：引用转发进她这条输入的内容算她的', () => {
    const quoting = said(
      OWNER_ON_QQ,
      { replyTo: { messageId: 'm1', userId: MEMBER.userId, content: '<被引用的话>' } },
      'immediate',
    );
    expect(originTurnOf([quoting]).actor).toEqual(OWNER_ON_QQ);
  });
});

// ════════════════════════════════════════════════════════════
// 一轮的授权身份：一条输入的授权身份（actorOf）是发起它的那一轮的 actor（续做与子任务），没有时是它自己的 actor（定时任务等回填
// 的创建者），再没有时是发言者，没有发言者的是无主体（账号为空串）。一轮的输入可以出自几个人，这一轮的授权身份在权限服务在场时是
// 它的 turnActorOf 按各条输入的授权身份交出的，不在场时只比字面：是有账号的同一个人时是他，否则是不带等级的无主体；物理发言者在
// 各条输入的发言者相同时是他，不同时没有（没有时取发起它的那一轮的）。
// ════════════════════════════════════════════════════════════

describe('一轮的授权身份：actorOf 与 originTurnOf', () => {
  /** 发起它的那一轮：群成员亲手发来的 */
  const fromMember: FromTurn = { platform: MEMBER.platform, userId: MEMBER.userId, actor: MEMBER };
  const OTHER = { platform: 'onebot', userId: '30002' };
  /** 在场的权限服务：群成员 1 级，别的群友 0 级 */
  const manager = new AuthorityManager(mkConfig({ owners: [OWNER_ON_QQ] }), silentLogger(), noFileStorage);
  manager.setUserLevel(MEMBER, 1);
  const authority = { present: true, use: manager };

  it('一条输入的授权身份：有 actor 取 actor，没有取发言者', () => {
    expect(
      actorOf({ content: '<定时>', sessionId: WEBUI, platform: 'webui', source: 'scheduler', actor: OWNER_ON_QQ }),
    ).toEqual(OWNER_ON_QQ);
  });

  it('续做与子任务的授权身份取发起它的那一轮的 actor，不取这条的发言者；物理发言者是这条的，没有时（续做的通知）取发起它的那一轮的', () => {
    const notice: IncomingMessage = {
      content: '<通知>',
      sessionId: GROUP,
      platform: 'onebot',
      source: 'bg:bg_x_1',
      fromTurn: fromMember,
    };
    const task: IncomingMessage = {
      content: '<任务>',
      sessionId: `${GROUP}::abcd1234`,
      platform: 'onebot',
      userId: `parent:${GROUP}`,
      source: 'subtask',
      fromTurn: fromMember,
    };
    expect([actorOf(notice), actorOf(task)]).toEqual([MEMBER, MEMBER]);
    expect(originTurnOf([notice])).toMatchObject({ actor: MEMBER, userId: MEMBER.userId });
    expect(originTurnOf([task])).toMatchObject({ actor: MEMBER, userId: `parent:${GROUP}` });
    expect(originTurnOf([notice], authority).actor).toEqual(MEMBER);
    expect(originTurnOf([task], authority).actor).toEqual(MEMBER);
  });

  it('没有账号的是无主体：账号为空串', () => {
    const idle: IncomingMessage = { content: '<开话题>', sessionId: GROUP, platform: 'onebot', source: 'idle-trigger' };
    const selfInitiated: IncomingMessage = {
      content: '<通知>',
      sessionId: WEBUI,
      platform: 'webui',
      source: 'bg:bg_x_1',
      actor: selfInitiatedActor('webui'),
    };
    expect([actorOf(idle), actorOf(selfInitiated)]).toEqual([
      { platform: 'onebot', userId: '' },
      { platform: 'webui', userId: '' },
    ]);
    expect(originTurnOf([idle]).actor).toEqual({ platform: 'onebot', userId: '' });
    expect(originTurnOf([idle], authority).actor).toEqual({ platform: 'onebot', userId: '' });
  });

  it('权限服务在场：授权身份是它的 turnActorOf 按各条输入的授权身份（按输入先后、不去重）交出的', () => {
    const inputs: [IncomingMessage, ...IncomingMessage[]] = [
      said(OWNER_ON_QQ, {}, 'immediate'),
      said(MEMBER, {}, 'interval'),
      said(OTHER, {}, 'interval'),
      said(OWNER_ON_QQ, {}, 'interval'),
    ];
    const offered: unknown[] = [];
    const recording = {
      present: true,
      use: {
        turnActorOf: (identities: readonly [UserIdentity, ...UserIdentity[]]) => {
          offered.push(identities);
          return identities[0];
        },
      } as unknown as AuthorityService,
    };
    originTurnOf(inputs, recording);
    expect(offered).toEqual([[OWNER_ON_QQ, MEMBER, OTHER, OWNER_ON_QQ]]);
    expect(originTurnOf(inputs, authority).actor).toEqual({ platform: 'onebot', userId: '', level: 0 });
  });

  it('权限服务不在场：各条输入的授权身份是有账号、平台与账号字面相同的同一个人时是他，否则是不带等级的无主体（平台取第一条的）', () => {
    const nobody = { platform: 'onebot', userId: '' };
    expect(originTurnOf([said(MEMBER), said(MEMBER)]).actor).toEqual(MEMBER);
    expect(originTurnOf([said(OWNER_ON_QQ), said(MEMBER)]).actor).toEqual(nobody);
    expect(originTurnOf([said(MEMBER), said(OWNER_ON_QQ)], { present: false, use: manager }).actor).toEqual(nobody);
    expect(
      originTurnOf([said(MEMBER), said({ platform: 'zz-other', userId: MEMBER.userId })]).actor,
      '别的平台上账号相同的不是同一个人',
    ).toEqual(nobody);
    expect(
      originTurnOf([{ content: '<一句>', sessionId: GROUP, ...OWNER }, said(OWNER_ON_QQ)]).actor,
      'owner 的几个账号要权限服务才合成一个人',
    ).toEqual({ platform: OWNER.platform, userId: '' });
    const notice: IncomingMessage = {
      content: '<通知>',
      sessionId: GROUP,
      platform: 'onebot',
      source: 'bg:bg_x_1',
      fromTurn: { platform: 'onebot', actor: { ...nobody, level: 2 } },
    };
    expect(originTurnOf([notice]).actor, '只有一条时就是它，带的等级留着').toEqual({ ...nobody, level: 2 });
    expect(
      originTurnOf([notice, { content: '<一句>', sessionId: GROUP, platform: 'onebot' }]).actor,
      '几个无主体不算同一个人，带的等级不留',
    ).toEqual(nobody);
  });

  it('发言者：各条输入的发言者相同时是他，不同时没有；会话与来源取第一条，入站回合的消息 id 取最近一条', () => {
    expect(originTurnOf([said(MEMBER, { messageId: 'm1' }, 'immediate'), said(MEMBER, { messageId: 'm2' })])).toEqual({
      sessionId: GROUP,
      platform: MEMBER.platform,
      userId: MEMBER.userId,
      actor: MEMBER,
      inbound: { messageId: 'm2' },
    });
    expect(
      originTurnOf([said(MEMBER, {}, 'immediate'), said(OTHER, {}, 'interval')], authority).userId,
    ).toBeUndefined();
    expect(
      originTurnOf([{ content: '<一句>', sessionId: GROUP, ...OWNER }, said(OWNER_ON_QQ)], authority).userId,
      'owner 的两个身份也是两位发言者',
    ).toBeUndefined();
  });
});
