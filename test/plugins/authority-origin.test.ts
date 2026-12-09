import { describe, expect, expectTypeOf, it } from 'vitest';
import { type OriginKind, type OriginTurn, originTurnOf, peopleOf } from '../../packages/api-authority/src/index.js';
import { markTriggered } from '../../packages/api-trigger/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import { originKind } from '../../packages/plugin-authority/src/authority-model.js';
import { type FromTurn, type IncomingMessage, onePerson } from '../../packages/schema-message/src/index.js';
import { mkConfig, noFileStorage } from '../fixtures/authority.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 发起回合的类别：按这一轮从哪里来判，不看会话类型与受众，也不判是不是 owner。
// - 人亲手发来的消息（不带来源，含群里没点名、被频率触发挑中的插话）为 hand，不论在哪个会话、是谁；
// - 子任务与续做一样随发起它的那一轮（fromTurn）：与它同一类别；
// - 其余注入（含没带发起它的那一轮的子任务）与不在入站回合里的调用为 autonomous：按这一轮的人判会把 owner 建的定时任务当成
//   owner 亲手；
// - 没有人的一轮（空名单）是她自己开口，也是 autonomous。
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
  people: [who],
});

/** 续做那一轮：工具眼里是发起它的人在调，这一轮的人取发起它的那一轮的 */
const resumed = (sessionId: string, from: FromTurn): OriginTurn => ({
  sessionId,
  platform: from.platform,
  userId: from.userId,
  people: from.people,
  inbound: { source: 'bg:bg_x_1', fromTurn: from },
});

/** 子任务回合：发言者记作父会话，这一轮的人取派它的那一轮的 */
const subtaskOf = (parent: string, from: FromTurn): OriginTurn => ({
  sessionId: `${parent}::abcd1234`,
  platform: from.platform,
  userId: `parent:${parent}`,
  people: from.people,
  inbound: { source: 'subtask', fromTurn: from },
});

/** 子任务那一轮的事实：派它的是 from 那一轮 */
const subtaskFacts = (parent: string, from: FromTurn): FromTurn => ({
  platform: from.platform,
  userId: `parent:${parent}`,
  people: from.people,
  source: 'subtask',
  fromTurn: from,
});

/** 定时任务那一轮的事实：这一轮的人是创建者 owner */
const SCHEDULED: FromTurn = { platform: 'webui', people: [OWNER], source: 'scheduler' };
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
  ['owner 在 WebUI 亲手发来', { sessionId: WEBUI, ...OWNER, people: [OWNER], inbound: {} }, 'hand'],
  [
    'owner 在群里点名她，或没点名而被频率触发挑中：不看会话',
    { sessionId: GROUP, ...OWNER_ON_QQ, people: [OWNER_ON_QQ], inbound: {} },
    'hand',
  ],
  ['群成员在群里发来：不判是不是 owner', { sessionId: GROUP, ...MEMBER, people: [MEMBER], inbound: {} }, 'hand'],
  [
    '几个人的话同在的一轮：人亲手发来',
    { sessionId: GROUP, platform: 'onebot', people: [OWNER_ON_QQ, MEMBER], inbound: {} },
    'hand',
  ],
  ['几个人的话同在的那一轮发起的续做', resumed(GROUP, { platform: 'onebot', people: [OWNER_ON_QQ, MEMBER] }), 'hand'],
  [
    '没有人的一轮（空名单）：她自己开口，物理发言者是谁都一样',
    { sessionId: WEBUI, ...OWNER, people: [], inbound: {} },
    'autonomous',
  ],
  [
    'owner 建的定时任务（这一轮的人是创建者）',
    { sessionId: WEBUI, platform: 'webui', people: [OWNER], inbound: { source: 'scheduler' } },
    'autonomous',
  ],
  [
    '编排的工具节点：不在入站回合里',
    { sessionId: 'workflow::daily', platform: 'workflow', people: [OWNER] },
    'autonomous',
  ],
  ['续做：owner 在群里亲手那一轮发起的', resumed(GROUP, handTurn(OWNER_ON_QQ)), 'hand'],
  [
    '续做：平台请求事件那一轮发起的（申请人是 owner，不按身份推成她亲手）',
    resumed(OWNER_DM, {
      platform: 'onebot',
      userId: OWNER_QQ,
      people: [OWNER_ON_QQ],
      source: 'onebot-request',
    }),
    'autonomous',
  ],
  ['子任务：派自 owner 亲手那一轮', subtaskOf(WEBUI, handTurn(OWNER)), 'hand'],
  ['子任务：派自群成员那一轮', subtaskOf(GROUP, handTurn(MEMBER)), 'hand'],
  ['子任务：派自定时任务那一轮（这一轮的人是 owner）', subtaskOf(WEBUI, SCHEDULED), 'autonomous'],
  [
    '没带发起它的那一轮的子任务（编排的工具节点、mcp-server 派的）',
    {
      sessionId: CHILD,
      platform: 'webui',
      userId: `parent:${WEBUI}`,
      people: [OWNER],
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
    const turn: OriginTurn = { sessionId: GROUP, ...MEMBER, people: [MEMBER], inbound: {} };
    // @ts-expect-error originKind 只收这一轮，不收判 owner 的函数
    expect(originKind(turn, () => true)).toBe('hand');
  });

  it('类别只有 hand 与 autonomous 两值：子任务与续做一样随发起它的那一轮，不单设一类（类型层断言，带测试的类型检查守着）', () => {
    expectTypeOf<OriginKind>().toEqualTypeOf<'hand' | 'autonomous'>();
  });
});

// ════════════════════════════════════════════════════════════
// 一条输入按说它的人算：点名只决定她回不回，没点名、被频率触发挑中的插话照样按说话的人算，不看 triggerType；引用与转发进某条
// 输入的内容算发这条的人的。
// ════════════════════════════════════════════════════════════

describe('一条输入按说它的人算', () => {
  it.each(['immediate', 'interval'] as const)('经触发器放行的一句（%s）：这条的人是说话的人', type => {
    expect(peopleOf(said(MEMBER, {}, type))).toEqual([MEMBER]);
  });

  it('owner 引用或转发群友的消息再点名她：引用转发进她这条输入的内容算她的', () => {
    const quoting = said(
      OWNER_ON_QQ,
      { replyTo: { messageId: 'm1', userId: MEMBER.userId, content: '<被引用的话>' } },
      'immediate',
    );
    expect(originTurnOf([quoting]).people).toEqual([OWNER_ON_QQ]);
  });
});

// ════════════════════════════════════════════════════════════
// 一轮的人：一条输入的人（peopleOf）是发起它的那一轮的名单（续做与子任务），没有时是它自己带的名单（定时任务等注入方写的），再
// 没有时是发言者，没有发言者的是空名单。一轮的人是各条输入的人按先后接起来、平台与账号都相同的只留第一个；有一条输入的人为空时
// 整轮是空名单。拼的时候不查权限服务、不算等级、不判 owner。物理发言者在各条输入的发言者相同时是他，不同时没有（没有时取发起它
// 的那一轮的）。
// ════════════════════════════════════════════════════════════

describe('一轮的人：peopleOf 与 originTurnOf', () => {
  /** 发起它的那一轮：群成员亲手发来的 */
  const fromMember: FromTurn = { platform: MEMBER.platform, userId: MEMBER.userId, people: [MEMBER] };
  const OTHER = { platform: 'onebot', userId: '30002' };

  it('一条输入的人：带名单的取名单，没有时取发言者；注入方给空名单即没有人', () => {
    expect(
      peopleOf({ content: '<定时>', sessionId: WEBUI, platform: 'webui', source: 'scheduler', people: [OWNER_ON_QQ] }),
    ).toEqual([OWNER_ON_QQ]);
    expect(
      peopleOf({ content: '<通知>', sessionId: WEBUI, platform: 'webui', userId: 'console', source: 'x', people: [] }),
    ).toEqual([]);
  });

  it('续做与子任务的人取发起它的那一轮的名单，不取这条的发言者；物理发言者是这条的，没有时（续做的通知）取发起它的那一轮的', () => {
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
    expect([peopleOf(notice), peopleOf(task)]).toEqual([[MEMBER], [MEMBER]]);
    expect(peopleOf({ ...task, people: [OWNER_ON_QQ] }), '带发起它的那一轮的不看自己带的名单').toEqual([MEMBER]);
    expect(originTurnOf([notice])).toMatchObject({ people: [MEMBER], userId: MEMBER.userId });
    expect(originTurnOf([task])).toMatchObject({ people: [MEMBER], userId: `parent:${GROUP}` });
  });

  it('没有发言者、也没带名单的输入：空名单', () => {
    const idle: IncomingMessage = { content: '<开话题>', sessionId: GROUP, platform: 'onebot', source: 'idle-trigger' };
    expect(peopleOf(idle)).toEqual([]);
    expect(originTurnOf([idle]).people).toEqual([]);
  });

  it('几个人的话：按进这一轮的先后接起来，平台与账号都相同的只留第一个；别的平台上账号相同的是另一个人，owner 的几个账号按字面算几个人', () => {
    const inputs: [IncomingMessage, ...IncomingMessage[]] = [
      said(OWNER_ON_QQ, {}, 'immediate'),
      said(MEMBER, {}, 'interval'),
      said(OTHER, {}, 'interval'),
      said(OWNER_ON_QQ, {}, 'interval'),
      said({ platform: 'zz-other', userId: MEMBER.userId }),
      { content: '<一句>', sessionId: GROUP, ...OWNER },
    ];
    expect(originTurnOf(inputs).people).toEqual([
      OWNER_ON_QQ,
      MEMBER,
      OTHER,
      { platform: 'zz-other', userId: MEMBER.userId },
      OWNER,
    ]);
  });

  it('续做的名单与别的输入的人一样去重', () => {
    const notice: IncomingMessage = {
      content: '<通知>',
      sessionId: GROUP,
      platform: 'onebot',
      source: 'bg:bg_x_1',
      fromTurn: { platform: 'onebot', people: [MEMBER, OTHER] },
    };
    expect(originTurnOf([notice]).people).toEqual([MEMBER, OTHER]);
    expect(originTurnOf([said(OTHER), notice, said(MEMBER)]).people).toEqual([OTHER, MEMBER]);
  });

  it('有一条输入不带人：整轮是空名单', () => {
    const nobody: IncomingMessage = { content: '<一句>', sessionId: GROUP, platform: 'onebot' };
    expect(originTurnOf([said(MEMBER), nobody]).people).toEqual([]);
    expect(originTurnOf([nobody, said(MEMBER)]).people).toEqual([]);
  });

  it('拼的时候不查权限服务：只收这一轮的输入', () => {
    // @ts-expect-error originTurnOf 只收这一轮的输入，不收权限服务
    originTurnOf([said(MEMBER)], { present: true, use: {} });
    expect(originTurnOf.length).toBe(1);
  });

  it('onePerson：名单恰好一个人时是他，几个人与没有人都取不到', () => {
    expect(onePerson([MEMBER])).toEqual(MEMBER);
    expect(onePerson([MEMBER, OTHER])).toBeUndefined();
    expect(onePerson([])).toBeUndefined();
  });

  it('发言者：各条输入的发言者相同时是他，不同时没有；会话与来源取第一条，入站回合的消息 id 取最近一条', () => {
    expect(originTurnOf([said(MEMBER, { messageId: 'm1' }, 'immediate'), said(MEMBER, { messageId: 'm2' })])).toEqual({
      sessionId: GROUP,
      platform: MEMBER.platform,
      userId: MEMBER.userId,
      people: [MEMBER],
      inbound: { messageId: 'm2' },
    });
    expect(originTurnOf([said(MEMBER, {}, 'immediate'), said(OTHER, {}, 'interval')]).userId).toBeUndefined();
    expect(
      originTurnOf([{ content: '<一句>', sessionId: GROUP, ...OWNER }, said(OWNER_ON_QQ)]).userId,
      'owner 的两个身份也是两位发言者',
    ).toBeUndefined();
  });
});
