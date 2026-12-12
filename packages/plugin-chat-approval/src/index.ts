// ════════════════════════════════════════════════════════════
// 聊天审批：IM 里的审批面（登记名 chat），接着聊天窗口，群与私聊同一条规则：这个窗口发起的审批（连同它的子会话里的）一推出
// 就发在这个窗口里，不看那里有谁、谁最近说过话，不论要什么人批；同一张只发一条，不转发到别的窗口。
// 卡上写工具、谁要的、要什么人批、原因，子会话里的另写一行是哪个子任务（审批对象的来源链），再列事实。
// 在这个窗口里亲手引用那条审批消息回复「同意」「这一轮都同意」（卡上有这一项时）或「拒绝 原因」即结，应答带上回复的人，由审批服务核他能不能批；这一轮的那个人
// 回复「拒绝」撤掉自己这张；回复不交给 agent。发消息与认引用都按聊天窗口（平台、机器人账号、窗口），不按会话 id：那里的会话
// 删掉之后，经会话管理按地址找或建的会话接着用。只经契约组合，不认平台：窗口取会话表记下的聊天窗口，引用取投递结果里的平台消息 id。
// ════════════════════════════════════════════════════════════

import {
  type Approval,
  type ApprovalIdentity,
  approvals,
  clipForCard,
  paramsForCard,
  sanitizeForCard,
} from '@aalis/api-approval';
import { gateway, INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { type RoomAddress, roomAddressOf, roomKey, rootSessionOf, sessionManager } from '@aalis/api-session-manager';
import { type BoundOf, definePlugin, lifecycle, logger, optional } from '@aalis/core';
import { type TextRef, textLines, toSource } from '@aalis/schema-i18n';
import {
  AT_SELF_PATTERN,
  awaitDelivery,
  getSenderLabel,
  type IncomingMessage,
  type OutgoingMessage,
} from '@aalis/schema-message';
import { createBoundedMap } from '@aalis/util-bounded-map';
import { t } from './texts.js';

// 会话管理缺席时认不出聊天窗口：不发、不认应答
const uses = {
  approvals,
  gateway,
  hooks,
  lifecycle,
  logger,
  sessionManager: optional(sessionManager),
};
type Caps = BoundOf<typeof uses>;

/** 每项事实最多显示的字数，超出的保留首尾各一半 */
const FACT_LIMIT = 500;
/** 记住最近这么多条审批消息（引用回复据它认出回的是哪一张）与应答过的入站消息 */
const MEMORY = 1000;

/** 应答首尾不论的一个字：空白（含全角空格）与标点 */
const EDGE = /[\s。！!.~，,？?：:]/;
/**
 * 应答词，英文不分大小写：整条恰为「同意」「approve」为批准（「同意吗」「同意不了」不算），恰为「这一轮都同意」「approve turn」为
 * 这一轮都批；「拒绝」「deny」开头为拒绝，后面可带原因（「denylist」不算）
 */
const APPROVE = /^(?:同意|approve)$/i;
const APPROVE_TURN = /^(?:这一轮都同意|approve turn)$/i;
const DENY = /^(?:拒绝|deny\b)/i;

type Answer = { decision: 'approve' | 'approve-turn' } | { decision: 'deny'; note?: string };
/** 写回执时各应答的说法 */
const WORDS = { approve: 'wordApprove', 'approve-turn': 'wordApproveTurn', deny: 'wordDeny' } as const;

/** 去掉开头的空白与标点（逐字扫描） */
function trimStartEdges(text: string): string {
  let start = 0;
  while (start < text.length && EDGE.test(text[start])) start++;
  return text.slice(start);
}

/**
 * 应答词交出应答，不是的交出 undefined。开头对她的 @（AT_SELF_PATTERN，只认开头：在群里引用她的消息回复时，QQ 客户端会自动在
 * 开头插一个）不算正文；拒绝的原因照原样转交，只去掉它与「拒绝」之间的空白、标点与末尾的空白
 */
function answerOf(content: string): Answer | undefined {
  const at = AT_SELF_PATTERN.exec(content);
  const text = trimStartEdges(at?.index === 0 ? content.slice(at[0].length) : content);
  let end = text.length;
  while (end > 0 && EDGE.test(text[end - 1])) end--;
  const whole = text.slice(0, end);
  if (APPROVE.test(whole)) return { decision: 'approve' };
  if (APPROVE_TURN.test(whole)) return { decision: 'approve-turn' };
  const match = DENY.exec(text);
  if (!match) return undefined;
  const note = trimStartEdges(text.slice(match[0].length)).trimEnd();
  return note ? { decision: 'deny', note } : { decision: 'deny' };
}

/** 一项事实：清洗并截断，截掉的写明省略了多少字 */
function fact(value: string): string | TextRef {
  const { head, omitted, tail } = clipForCard(value, FACT_LIMIT);
  return omitted === 0 ? head : t('clipped', { head, count: omitted, tail });
}

/**
 * 会话名放进卡上的一行：换行与制表符换成空格，再与事实一样清洗并截断（群名、子任务名由别人或模型起，不能另起一行冒充来源或
 * 事实，也不能把消息撑长）
 */
const oneLine = (name: string) => fact(name.replace(/[\n\t]/g, ' '));

/** 「要什么人批」一行：几级以上或只有 owner */
function whoCanApprove(approver: Approval['approver']): TextRef {
  return approver === 'owner' ? t('approverOwner') : t('approverLevel', { level: approver });
}

/**
 * 审批消息：工具，谁要的（这一轮恰好一个人时是他的账号；几个人的一轮没有账号），要什么人批，原因，申请的项，子任务，命令、目录、文件、
 * 改动、参数各起一行（多行的按原文换行，参数一项一行），末行是怎么回复（卡上有「这一轮都批」的另写它的回法；几个人的一轮没有能撤掉
 * 它的人，不写撤回）。子任务一行只在子会话里的审批有，写来源链的各级标题（默认名
 * 是文字对象，原样作参数）。原因由模型写，与会话名一样压成一行再清洗截断。末行写还剩几分钟（按审批的到期时刻算，不足一分钟按一分钟，
 * 墙钟已过到期时刻、等待的计时器还没到时也写一分钟）
 */
function requestText(
  { tool, origin, approver, reason, asks, facts, options, expiresAt, chain }: Approval,
  now: number,
): TextRef {
  const { command, cwd, diff, params } = facts;
  const titles = (chain ?? []).map(({ title }) => (typeof title === 'string' ? oneLine(title) : title));
  const { userId } = origin.actor;
  const minutes = Math.max(1, Math.ceil((expiresAt - now) / 60_000));
  const turn = options.includes('approve-turn') ? 'yes' : 'no';
  return textLines([
    t('request', { tool: sanitizeForCard(tool) }),
    userId === '' ? t('askerSeveral') : t('asker', { who: oneLine(userId) }),
    whoCanApprove(approver),
    t('reason', { value: oneLine(reason) }),
    ...(asks ? [t('asks', { value: oneLine(asks.join('；')) })] : []),
    ...(titles.length === 0
      ? []
      : [t('subtask', { chain: titles.reduce((head, tail) => t('chainStep', { head, tail })) })]),
    ...(command === undefined ? [] : [t('factCommand', { value: fact(command) })]),
    ...(cwd === undefined ? [] : [t('factCwd', { value: fact(cwd) })]),
    ...(diff ? [t('factFile', { value: fact(diff.path) }), t('factPatch', { value: fact(diff.patch) })] : []),
    ...(Object.keys(params).length > 0 ? [t('factParams', { value: fact(paramsForCard(params)) })] : []),
    userId === '' ? t('howToAnswerSeveral', { minutes, turn }) : t('howToAnswer', { minutes, turn }),
  ]);
}

export default definePlugin({
  name: '@aalis/plugin-chat-approval',
  displayName: t('displayName'),
  subsystem: 'authority',
  uses,
  apply: runChatApproval,
});

/** 推到聊天窗口、还没结的一张审批 */
interface Shown {
  approval: Approval;
  /** 发起它的根会话记下的聊天窗口：审批消息与之后的话都发到这里 */
  address: RoomAddress;
  /** 平台确认收下了审批消息 */
  delivered?: true;
}

function runChatApproval({ approvals, gateway, hooks, lifecycle, logger, sessionManager }: Caps): void {
  const { signal } = lifecycle.use;
  /** 推到聊天窗口、还没结的审批，按审批 id */
  const shown = new Map<string, Shown>();
  /** 审批消息的平台消息 id（按聊天窗口）→ 那张审批的 id */
  const quoted = createBoundedMap<string, string>({ max: MEMORY });
  /** 应答过的入站消息 id（按聊天窗口） */
  const answered = createBoundedMap<string, true>({ max: MEMORY });
  const keyOf = (address: RoomAddress, messageId: string) => `${roomKey(address)}\n${messageId}`;

  /**
   * 亲手发这条消息的人：不带 source 的消息的发言者。不带 source 的消息不带 people（触发器不给没点名的话回填身份），按发言者认
   * 与权限服务判这一轮为 hand、这一轮的人就是发言者等价
   */
  function handOf({ platform: from, userId, source }: IncomingMessage): ApprovalIdentity | undefined {
    return source === undefined && userId ? { platform: from, userId } : undefined;
  }

  /**
   * 这条消息所在的聊天窗口：会话是 IM 房间的根会话（只有它们记聊天窗口，群与私聊一样），消息从它的出生平台来（从 WebUI
   * 往群里插话的不是在窗口里说的）。不是在聊天窗口里说的没有
   */
  function windowOf({ sessionId, platform: from }: IncomingMessage): RoomAddress | undefined {
    const room = sessionManager.present ? sessionManager.use.getSession(sessionId) : undefined;
    const address = roomAddressOf(room);
    return address?.platform === from ? address : undefined;
  }

  /** 审批所在会话的根会话记下的聊天窗口；会话管理不在、会话不在表里时没有 */
  function addressOf({ sessionId }: Approval): RoomAddress | undefined {
    if (!sessionManager.present) return undefined;
    const sm = sessionManager.use;
    return roomAddressOf(rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id)));
  }

  /** 发一句到这个聊天窗口，本插件开始关之后不发、不再等回执（关闭时那一句直接用 post）；关于一张审批的话带上它的 id */
  const send = (address: RoomAddress, text: TextRef, approvalId?: string) => post(address, text, signal, approvalId);

  /**
   * 发一句到这个聊天窗口：宿主提示，正文按纯文字发，网关按会话的语言渲染；送达时交回平台给的消息 id（没给时为空），没送达或结果
   * 未知时交回 undefined，不抛。发到这个聊天窗口此刻的会话，还没有会话（那里的会话删掉了）就经会话管理按地址找或建，等它落定再发。
   * 给了 until 的，它断开之后不发、不再等回执。卡与它的结局带上审批 id（approvalId）：会话的客户端已把这张卡画在工具卡上，
   * 不在房间里另画；回别人应答的话不带
   */
  async function post(
    address: RoomAddress,
    text: TextRef,
    until?: AbortSignal,
    approvalId?: string,
  ): Promise<string[] | undefined> {
    if (until?.aborted || !gateway.present || !sessionManager.present) return undefined;
    try {
      const { id } = sessionManager.use.openRoom(address);
      if (!(await sessionManager.use.roomSettled(id)) || until?.aborted) return undefined;
      const message: OutgoingMessage = {
        content: toSource(text),
        text,
        sessionId: id,
        platform: address.platform,
        source: 'system',
        ...(approvalId && { approvalId }),
      };
      await gateway.use.dispatchOutbound(message);
      if (!message.delivery) return undefined;
      const result = await awaitDelivery(message.delivery, until);
      return result?.ok ? (result.messageIds ?? []) : undefined;
    } catch (err) {
      logger.use.warn('聊天审批发消息出错:', err);
      return undefined;
    }
  }

  /**
   * 推一张审批：发到它的聊天窗口（发起它的根会话所在的窗口）。没送达、结果未知的不重发：那里的人可能看不到它，在 WebUI 或终端
   * 处理，否则等满时限过期。送达且平台给了消息 id 才认得出引用它的回复；不给时补一句这里无法应答。送达之前已经结了的只记下消息
   * id（引用它的回复回「已经处理过」）
   */
  async function push(entry: Shown): Promise<void> {
    const { approval, address } = entry;
    const messageIds = await send(address, requestText(approval, Date.now()), approval.id);
    if (!messageIds) return;
    entry.delivered = true;
    for (const id of messageIds) quoted.set(keyOf(address, id), approval.id);
    if (shown.get(approval.id) === entry && messageIds.length === 0)
      await send(address, t('answerElsewhere'), approval.id);
  }

  // 根会话是聊天窗口的审批一推出就推到这里
  const surface = approvals.use.registerSurface('chat', {
    requested: approval => {
      const address = addressOf(approval);
      if (!address) return;
      const entry: Shown = { approval, address };
      shown.set(approval.id, entry);
      push(entry).catch(err => logger.use.warn('聊天审批推送审批出错:', err));
    },
    settled: (approvalId, { state, source }) => {
      const entry = shown.get(approvalId);
      shown.delete(approvalId);
      // 只给送达过的、只在过期与撤销时说一句：在这里回的与在别处处理的，回合自己的回复会说明结果；撤销的（回合被停下、会话
      // 被删、/clear）那一轮不一定有回复。要的人自己批不了却回了同意的，另说一句这次已拒绝、要谁批
      if (!entry?.delivered) return;
      const { approval, address } = entry;
      if (source === 'unqualified')
        void send(
          address,
          approval.approver === 'owner' ? t('unqualifiedOwner') : t('unqualifiedLevel', { level: approval.approver }),
          approval.id,
        );
      else if (state === 'expired' || state === 'cancelled')
        void send(address, t(state, { tool: sanitizeForCard(approval.tool) }), approval.id);
    },
  });

  // 关闭：截应答的中间件已经撤了，之后引用审批消息回的「同意」交给 agent 当成普通的话。送达过、还没结的卡在它的聊天窗口各说
  // 一句这里不再受理（网关是必需的，它等本插件关完才关）
  lifecycle.use.onDispose(async () => {
    const notices = [...shown.values()]
      .filter(({ delivered }) => delivered)
      .map(({ approval, address }) =>
        post(address, t('closed', { tool: sanitizeForCard(approval.tool) }), undefined, approval.id),
      );
    await Promise.all(notices);
  });

  // 应答：在聊天窗口里亲手发的、引用了那里的审批消息、正文是应答词的，在指令相位截下，不进指令解析、不交给 agent；别的
  // （没引用审批消息的、引用了但不是应答词的）照常往下，是交给这一轮的普通消息。应答带上回复的人，能不能批由审批服务核
  hooks.use.middleware(INBOUND_PHASE.COMMAND, async (data, next) => {
    const { message } = data;
    const { replyTo } = message;
    const who = replyTo && handOf(message);
    const address = who && windowOf(message);
    const approvalId = replyTo && address && quoted.get(keyOf(address, replyTo.messageId));
    const answer = approvalId && answerOf(message.content);
    if (!who || !address || !approvalId || !answer) return next();
    if (message.messageId !== undefined) {
      const key = keyOf(address, message.messageId);
      if (answered.get(key)) return;
      answered.set(key, true);
    }
    const entry = shown.get(approvalId);
    if (!entry) {
      await send(address, t('alreadySettled'));
      return;
    }
    const response = surface.respond(who, { approvalId, contentHash: entry.approval.contentHash, ...answer });
    if (response.ok) return;
    // 审批服务不认得的 id（服务重启过）同样是已经不在等的；其余（应答人不能批这一张、这张没有这一项等）写明谁回的什么没有生效，
    // 原因照审批服务给的
    const settled = response.refusal === 'approval-settled' || response.refusal === 'not-found';
    const word = t(WORDS[answer.decision]);
    const speaker = getSenderLabel(message.nickname, who.userId) ?? who.userId;
    await send(
      address,
      settled ? t('alreadySettled') : t('answerRefused', { who: speaker, word, reason: response.message }),
    );
  });
}
