// ════════════════════════════════════════════════════════════
// 聊天审批：IM 里的审批面（登记名 chat），接着聊天窗口，群与私聊同一条规则：这个窗口的会话里发起的审批一推出就发在这个窗口里，
// 不看那里有谁、谁最近说过话，不论要什么人批；同一张只发一条，不转发到别的窗口。
// 卡上写工具、要什么人批、原因、申请的项（审批带它时），再列事实，然后写还剩几秒与怎么回；有「这一轮都批」时最后一行是它的回法。
// 在这个窗口里亲手回「同意」「这一轮都同意」（卡上有这一项时）即批：引用那条审批消息的批那一张；不引用（或引用的认不出）的批这个
// 窗口里送达了、在等的那张，私聊里直接回就算，群里要 @ 她。应答带上回复的人，由审批服务核他能不能批；回复不交给 agent。别的话不截下、照常
// 往下，卡在等时叫到她的由审批服务按拒绝结算。发消息与认引用都按聊天窗口（平台、机器人账号、窗口），不按会话 id：那里的会话
// 删掉之后，经会话管理按地址找或建的会话接着用。只经契约组合，不认平台：窗口取会话表记下的聊天窗口，引用取投递结果里的平台消息 id。
// ════════════════════════════════════════════════════════════

import {
  type Approval,
  type ApprovalIdentity,
  answerWordOf,
  approvals,
  clipForCard,
  paramsForCard,
  sanitizeForCard,
} from '@aalis/api-approval';
import { gateway, INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { type ChatAddress, type RoomAddress, roomAddressOf, roomKey, sessionManager } from '@aalis/api-session-manager';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, definePlugin, lifecycle, logger, optional } from '@aalis/core';
import { type TextRef, textLines, toSource } from '@aalis/schema-i18n';
import {
  AT_SELF_PATTERN,
  awaitDelivery,
  getSenderLabel,
  type IncomingMessage,
  type OutgoingMessage,
  withoutAtSelf,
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

/** 写回执时各应答的说法 */
const WORDS = { approve: 'wordApprove', 'approve-turn': 'wordApproveTurn' } as const;

/**
 * 一项事实：续行缩进两格（同 paramsForCard），由模型写的值里的换行冒充不了卡上别的行，顶格的行都是卡自己写的；再清洗并截断，
 * 截掉的写明省略了多少字
 */
function fact(value: string): string | TextRef {
  const { head, omitted, tail } = clipForCard(value.replaceAll('\n', '\n  '), FACT_LIMIT);
  return omitted === 0 ? head : t('clipped', { head, count: omitted, tail });
}

/**
 * 放进卡上一行的文字（原因、申请的项）：换行与制表符换成空格，再与事实一样清洗并截断（由模型写，不能另起一行冒充别的项，也不能
 * 把消息撑长）
 */
const oneLine = (text: string) => fact(text.replace(/[\n\t]/g, ' '));

/** 「要什么人批」一行：几级以上或只有 owner */
function whoCanApprove(approver: Approval['approver']): TextRef {
  return approver === 'owner' ? t('approverOwner') : t('approverLevel', { level: approver });
}

/**
 * 审批消息：工具，要什么人批，原因，申请的项，命令、目录、文件、改动、参数各起一行（多行的按原文换行、续行缩进，参数一项一行），再写还剩
 * 几秒与怎么回：群里引用本卡或 @ 她，私聊里直接回，别的话按拒绝；卡上有「这一轮都批」的另起一行写它的回法。原因与申请的项由模型
 * 写，压成一行再清洗截断。剩几秒按审批的到期时刻算，不足一秒按一秒，墙钟已过到期时刻、等待的计时器还没到时也写一秒
 */
function requestText(
  { tool, approver, reason, asks, facts, options, expiresAt }: Approval,
  multiParty: boolean,
  now: number,
): TextRef {
  const { command, cwd, diff, params } = facts;
  const seconds = Math.max(1, Math.ceil((expiresAt - now) / 1000));
  return textLines([
    t('request', { tool: sanitizeForCard(tool) }),
    whoCanApprove(approver),
    t('reason', { value: oneLine(reason) }),
    ...(asks ? [t('asks', { value: oneLine(asks.join('；')) })] : []),
    ...(command === undefined ? [] : [t('factCommand', { value: fact(command) })]),
    ...(cwd === undefined ? [] : [t('factCwd', { value: fact(cwd) })]),
    ...(diff ? [t('factFile', { value: fact(diff.path) }), t('factPatch', { value: fact(diff.patch) })] : []),
    ...(Object.keys(params).length > 0 ? [t('factParams', { value: fact(paramsForCard(params)) })] : []),
    t(multiParty ? 'howToAnswerGroup' : 'howToAnswer', { seconds }),
    ...(options.includes('approve-turn') ? [t('approveTurn')] : []),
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
  /** 发起它的会话记下的聊天窗口：审批消息与之后的话都发到这里 */
  address: ChatAddress;
  /** 平台确认收下审批消息的时刻；还没有的那里的人看不到 */
  deliveredAt?: number;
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
   * 与权限守卫判这一轮为 hand、这一轮的人就是发言者等价
   */
  function handOf({ platform: from, userId, source }: IncomingMessage): ApprovalIdentity | undefined {
    return source === undefined && userId ? { platform: from, userId } : undefined;
  }

  /**
   * 会话记下的聊天窗口与它是不是多方（群）：只有 IM 房间的根会话记聊天窗口，群与私聊一样。会话管理不在、会话不在表里时没有
   */
  function chatOf(sessionId: string): ChatAddress | undefined {
    const room = sessionManager.present ? sessionManager.use.getSession(sessionId) : undefined;
    const address = roomAddressOf(room);
    return address && room?.originChat ? { ...address, multiParty: room.originChat.multiParty } : undefined;
  }

  /** 这条消息所在的聊天窗口：消息从它的出生平台来（从 WebUI 往群里插话的不是在窗口里说的）。不是在聊天窗口里说的没有 */
  function windowOf({ sessionId, platform: from }: IncomingMessage): ChatAddress | undefined {
    const address = chatOf(sessionId);
    return address?.platform === from ? address : undefined;
  }

  /**
   * 这个聊天窗口里 at 那一刻送达了、还没结的那张审批。没送达、结果未知与还在发的那里的人看不到，窗口里的应答不认它：在 WebUI 或终端
   * 处理，否则等满时限过期
   */
  function waitingIn(address: RoomAddress, at: number): string | undefined {
    const key = roomKey(address);
    for (const entry of shown.values())
      if ((entry.deliveredAt ?? Infinity) <= at && roomKey(entry.address) === key) return entry.approval.id;
    return undefined;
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
   * 推一张审批：发到它的聊天窗口（发起它的会话所在的窗口）。没送达、结果未知的不重发：那里的人可能看不到它，窗口里的应答不认它，
   * 在 WebUI 或终端处理，否则等满时限过期。送达且平台给了消息 id 才认得出引用它的回复，不给的照样能按这个窗口里在等的那张回。
   * 送达之前已经结了的只记下消息 id（引用它的回复回「已经处理过」）
   */
  async function push(entry: Shown): Promise<void> {
    const { approval, address } = entry;
    const messageIds = await send(address, requestText(approval, address.multiParty, Date.now()), approval.id);
    if (!messageIds) return;
    entry.deliveredAt = Date.now();
    for (const id of messageIds) quoted.set(keyOf(address, id), approval.id);
  }

  // 聊天窗口的会话里的审批一推出就推到这里
  const surface = approvals.use.registerSurface('chat', {
    requested: approval => {
      const address = chatOf(approval.sessionId);
      if (!address) return;
      const entry: Shown = { approval, address };
      shown.set(approval.id, entry);
      void push(entry);
    },
    settled: (approvalId, { state, source }) => {
      const entry = shown.get(approvalId);
      shown.delete(approvalId);
      // 只给送达过的、只在过期与撤销时说一句：在这里回的与在别处处理的，回合自己的回复会说明结果；撤销的（回合被停下、会话
      // 被删、/clear）那一轮不一定有回复。要的人自己批不了却回了同意的，另说一句这张已按拒绝结算、要做就让她再申请、新卡要谁批
      if (entry?.deliveredAt === undefined) return;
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
      .filter(({ deliveredAt }) => deliveredAt !== undefined)
      .map(({ approval, address }) =>
        post(address, t('closed', { tool: sanitizeForCard(approval.tool) }), undefined, approval.id),
      );
    await Promise.all(notices);
  });

  // 应答：在聊天窗口里亲手发的、正文（对她的 @ 不算）是应答词的，引用了那里的审批消息就回那一张，否则回这个窗口里送达了、在等的
  // 那张（群里要 @ 她），在指令相位截下，不进指令解析、不交给 agent；别的（不是应答词的、群里没引用审批消息也没 @ 她的、没有送达了
  // 的卡在等的）照常往下，是交给这一轮的普通消息。应答带上回复的人，能不能批由审批服务核
  hooks.use.middleware(INBOUND_PHASE.COMMAND, async (data, next) => {
    const { message } = data;
    const who = handOf(message);
    const address = who && windowOf(message);
    const decision = address && answerWordOf(withoutAtSelf(message.content));
    if (!who || !address || !decision) return next();
    const { replyTo } = message;
    const approvalId =
      (replyTo && quoted.get(keyOf(address, replyTo.messageId))) ??
      (address.multiParty && !AT_SELF_PATTERN.test(message.content)
        ? undefined
        : waitingIn(address, message.receivedAt ?? Date.now()));
    if (!approvalId) return next();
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
    const response = surface.respond(who, { approvalId, contentHash: entry.approval.contentHash, decision });
    if (response.ok) return;
    // 审批服务不认得的 id（服务重启过）同样是已经不在等的；其余（应答人不能批这一张、这张没有这一项等）写明谁回的什么没有生效，
    // 原因照审批服务给的。说话人的昵称由他自己起，与卡上的原因一样压成一行再清洗截断，在群里冒充不了卡上的行
    const settled = response.refusal === 'approval-settled' || response.refusal === 'not-found';
    const word = t(WORDS[decision]);
    const speaker = oneLine(getSenderLabel(message.nickname, who.userId) ?? who.userId);
    await send(
      address,
      settled ? t('alreadySettled') : t('answerRefused', { who: speaker, word, reason: response.message }),
    );
  });
}
