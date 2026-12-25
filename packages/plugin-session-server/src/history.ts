// ════════════════════════════════════════════════════════════
// 历史：存档里的消息归并成会话条目，以及分页。
//
// 读回的存档先按 schema-message 的 groupToolCalls 归组（夹在工具调用与结果之间的别的消息挪到这组之后）。她一轮的输出在存档里
// 有两种格式：新格式是最后一条带时间线（segments）的回复，覆盖这一轮之前按旧格式落库的工具调用组；旧格式是分条的 assistant
// （带 toolCalls）与 tool 结果。工具执行当中写进存档的条目把一轮隔成几组时，没带时间线的各组按这一轮的时间线画出到自己最后一次
// 调用为止的那一段，执行当中的条目排在这一组之后。
// 同一轮里相邻的 assistant、tool 消息与带时间线的回合记录（没落库回复的一轮）成一组，两种格式都归并成按时间顺序的思考、正文与工具调用
// 条目；每次模型调用说的话各成一条（重试的各版不连在一起）。提问、通知与发出的附件各自单独成条（她发的附件是只有附件的她的
// 消息，插件发的是带附件的通知）；提问的正文、附件与随附的转发取存档另记的发言人写的话（去掉转发的占位）、附件清单与转发，
// 宿主通知另带它的 id 与给界面的事实，通知与事件标记的文字先取存档另记的文字对象（没记的旧记录取正文）。进了一轮的输入（提问
// 与通知）带回合 id 与进入方式；agent 写的回合记录在它之后还原成回合条目（结局与来源），记录它的事件标记不另成条。
// 存档元数据只按 schema-message 登记的键读（WellKnownMetadataKeys），会话服务自己写进工具结果元数据的几个除外：工具卡的审批结算、「已发出」、回合停止时还没结束、命令的退出码与转到后台的
// 任务 id 取自工具结果的元数据（会话服务在结果落库前写上），没有结果的调用（重启或被打断）同样算没结束。
// 房间里她只把最后的回复发进房间（api-agent 的约定）：工具调用之前说的话、没过定稿校验的几版（时间线的 rejected，写原因）、
// 没落库回复的一轮最后说的话（按结局）标「未发出」，平台没收下的回复按适配器记的投递失败标出，与实时推送一致。
// ════════════════════════════════════════════════════════════

import { type MemoryService, readRecent } from '@aalis/api-memory';
import {
  ApprovalSettlementSchema,
  COMMAND_REPLY_TOPIC,
  type SessionItem,
  TurnOutcomeSchema,
} from '@aalis/api-session-protocol';
import { isWebUrl } from '@aalis/api-storage';
import { type RegisteredTool, toolFailed } from '@aalis/api-tools';
import type { Logger } from '@aalis/core';
import { isTextRef, type TextRef } from '@aalis/schema-i18n';
import {
  type ArchivedAttachment,
  type ArchivedForward,
  ATTACHMENT_REF_KINDS,
  buildAttachmentRefMatcher,
  type ContentSegment,
  type ForwardFacts,
  groupToolCalls,
  type Message,
  type MessageAttachment,
  type OutgoingMessage,
  parseAttachmentRefs,
  readableMentions,
  type TurnRecord,
  WellKnownKinds,
  WellKnownMetadataKeys,
  withForwards,
} from '@aalis/schema-message';
import { failure } from './connection.js';
import { resolveDisplay } from './display.js';
import { t } from './texts.js';

/** 说话人是不是 owner */
export type IsOwner = (platform: string, userId?: string) => boolean;

/** 历史一页缺省归并的存档消息条数 */
export const HISTORY_PAGE = 100;

/** 房间里她在工具调用之前说的话：agent 只把最后的回复交给平台 */
export const BEFORE_TOOL_UNSENT = t('beforeToolUnsent');
/** 房间里她没回复就收尾的一轮，最后说的话按怎么收的尾写原因 */
export const UNSENT: Record<Exclude<TurnRecord['outcome'], 'replied'>, TextRef> = {
  silent: t('unsentSilent'),
  aborted: t('unsentAborted'),
  interrupted: t('unsentInterrupted'),
  error: t('unsentError'),
};
/** 房间里没过定稿校验的那一版（时间线的 rejected）：说了话的标这一句，什么也没说的另出一条这个话题的通知（{@link rejectedEmpty}） */
export const unsentRejected = (reason: string | TextRef) => t('unsentRejected', { reason });
export const REJECTED_TOPIC = 'rejected';
export const rejectedEmpty = (reason: string | TextRef) => t('rejectedEmpty', { reason });
/**
 * 平台没收下她发出的消息，error 是投递结果给的原因原话：逐条发出停在中途的（sentPieces 是已发出的条数）写只发出了前几条，
 * 其余结果未知的（unconfirmed，可能已经送达）写可能已经发出，剩下的写没有发出
 */
export const notAccepted = (
  error: string | TextRef,
  { sentPieces, unconfirmed }: { sentPieces?: number; unconfirmed?: boolean } = {},
) =>
  sentPieces
    ? t('partlySent', { sent: sentPieces, error })
    : unconfirmed
      ? t('unconfirmed', { error })
      : t('notAccepted', { error });

/**
 * 事件标记还原成的通知的 topic：来源（出站消息的 source，存档记在 Source 键上）是 command 的是指令的回复，
 * 其余（宿主提示、压缩分隔线等）是事件标记
 */
const markerTopic = (source: unknown) => (source === 'command' ? COMMAND_REPLY_TOPIC : WellKnownKinds.EventMarker);

/** 给会话里的文件签发下载句柄（绑定所在的会话）：存储地址与文件名 → 句柄；不签发的回 undefined */
type SignFile = (uri: string, name: string) => string | undefined;

/** 归并一个会话的存档要的东西 */
export interface MergeContext {
  isOwner: IsOwner;
  /** 是房间的存档 */
  room: boolean;
  signFile: SignFile;
  declared(tool: string): Pick<RegisteredTool, 'display' | 'lookup'> | undefined;
}

type Item<K extends SessionItem['kind']> = Extract<SessionItem, { kind: K }>;

/** 她说的话，正文还是原文：其中的 @ 与引用标记由 marks.ts 的 drawSaid 换成给界面看的写法 */
export type Said = Omit<Item<'agent-message'>, 'text'> & { text: string };

type Attachment = Pick<ArchivedAttachment, 'kind' | 'name' | 'description' | 'descriptionReused'> & { src?: string };

const OUTBOUND_KINDS: Readonly<Record<string, Attachment['kind']>> = {
  [WellKnownKinds.OutboundImage]: 'image',
  [WellKnownKinds.OutboundVideo]: 'video',
  [WellKnownKinds.OutboundAudio]: 'audio',
  [WellKnownKinds.OutboundFile]: 'file',
};

const ATTACHMENT_KINDS: ReadonlySet<string> = new Set(Object.values(OUTBOUND_KINDS));

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 发出的附件归档成 outbound-* 的消息（她发的 role assistant，插件发的 role notice），正文是附件引用占位符；认不出引用的
 * 回 undefined（她的按普通回复）
 */
function sentRefs(message: Message) {
  const kind = message.kind ? OUTBOUND_KINDS[message.kind] : undefined;
  if ((message.role !== 'assistant' && message.role !== 'notice') || !kind) return undefined;
  const refs = parseAttachmentRefs(message.content ?? '');
  return refs.length > 0 ? { kind, refs } : undefined;
}

/**
 * 一个附件还原成条目里的附件：图片、音频、视频的来源就是地址（存储地址或网址）；文件的地址是网址时直接给网址，存储地址不给，
 * 给句柄；名字没有时取地址的最后一段
 */
function restored(
  kind: Attachment['kind'],
  ref: string | undefined,
  name: string | undefined,
  signFile: SignFile,
): Attachment {
  if (kind !== 'file' || ref === undefined) {
    return { kind, ...(ref === undefined ? {} : { src: ref }), ...(name === undefined ? {} : { name }) };
  }
  const fileName = name ?? ref.slice(ref.lastIndexOf('/') + 1);
  return { kind, name: fileName, src: isWebUrl(ref) ? ref : signFile(ref, fileName) };
}

/** 附件带上描述，用了存下的另标明；没有描述的不带 */
const described = (attachment: Attachment, description: string | undefined, reused = false): Attachment =>
  description ? { ...attachment, description, ...(reused ? { descriptionReused: true } : {}) } : attachment;

/**
 * 发出的附件还原成条目里的附件。文件的地址与名字先取存档时元数据里原样记下的（占位符里的地址遇到「]」会截断，
 * 描述位的「]」「|」换成了全角），没有时取占位符的引用与描述位；图片、音频、视频的描述位是描述
 */
function sentAttachments(message: Message, signFile: SignFile): Attachment[] | undefined {
  const sent = sentRefs(message);
  return sent?.refs.map(({ ref: parsed, desc }) =>
    sent.kind === 'file'
      ? restored(
          'file',
          text(message.metadata?.[WellKnownMetadataKeys.SentRef]) ?? parsed,
          text(message.metadata?.[WellKnownMetadataKeys.SentName]) ?? desc,
          signFile,
        )
      : described(restored(sent.kind, parsed, undefined, signFile), desc),
  );
}

/** 存档里提问的附件清单认得的项：不是数组、种类不认识的项不认，名字、地址与描述不是字符串的当没有 */
function askedEntries(
  value: unknown,
): Array<{ kind: Attachment['kind']; ref?: string; name?: string; description?: string; reused: boolean }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry =>
    isRecord(entry) && typeof entry.kind === 'string' && ATTACHMENT_KINDS.has(entry.kind)
      ? [
          {
            kind: entry.kind as Attachment['kind'],
            ref: text(entry.ref),
            name: text(entry.name),
            description: text(entry.description),
            reused: entry.descriptionReused === true,
          },
        ]
      : [],
  );
}

/** 存档里提问随附的转发：按类型取，不是数组的不认，id 不是字符串的项不认，事实不合形状的当没有（见 {@link forwardFacts}） */
function archivedForwards(value: unknown): ArchivedForward[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (!isRecord(entry) || typeof entry.id !== 'string') return [];
    const facts = forwardFacts(entry.facts);
    return [facts ? { id: entry.id, facts } : { id: entry.id }];
  });
}

/**
 * 一段转发给界面的事实，按类型取：count 是有限数、participants 是字符串数组、text 是字符串，有一样不合就当没有事实；unlisted
 * 不是有限数、cutOff 不是 true 的当没有这一项（存储把 undefined 存成 null）
 */
function forwardFacts(value: unknown): ForwardFacts | undefined {
  if (!isRecord(value)) return undefined;
  const count = finite(value.count);
  const { participants, text: chat } = value;
  if (count === undefined || typeof chat !== 'string') return undefined;
  if (!Array.isArray(participants) || !participants.every(name => typeof name === 'string')) return undefined;
  const unlisted = finite(value.unlisted);
  return {
    count,
    participants,
    ...(unlisted === undefined ? {} : { unlisted }),
    text: chat,
    ...(value.cutOff === true ? { cutOff: true } : {}),
  };
}

/**
 * 发言人的话给人看的写法：@ 标记写成「@名字」（{@link readableMentions}）；随消息转发来的聊天记录另成一栏，附件另行显示的（shown：
 * 种类与地址；画成图与卡片，或只报个数），文字里去掉它们的占位（附件占位带不带描述都算），连同占位留下的首尾空白，两样都没有的
 * 不裁空白
 */
export function spokenText(
  spoken: string,
  forwards: readonly { id: string }[] | undefined,
  shown: readonly { kind: MessageAttachment['kind']; ref: string }[],
): string {
  const said = readableMentions(spoken);
  if (!forwards?.length && shown.length === 0) return said;
  let out = forwards?.length
    ? withForwards(
        said,
        forwards.map(({ id }) => ({ id, content: '' })),
      )
    : said;
  for (const { kind, ref } of shown) out = out.replace(buildAttachmentRefMatcher(ATTACHMENT_REF_KINDS[kind], ref), '');
  return out.trim();
}

/** 存档里宿主通知给界面的事实：只认字符串与有限数的项，不是对象或一项都不认时没有 */
function noticeFacts(value: unknown): Record<string, string | number> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(([, fact]) => typeof fact === 'string' || finite(fact) !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as Record<string, string | number>) : undefined;
}

/**
 * 存档消息的条目 id：时间戳（同一会话里经存档写下的各条时间戳各不相同）。实时推送从同一条存档消息算出同一个 id，快照里的历史与之后
 * 的推送重叠时按 id 合并；正文与元数据改写之后 id 不变。成组归并的条目在这一组第一条消息的 id 后面加序号；读回的一段里同一时间戳
 * 有几条的见 {@link itemIdsOf}
 */
function archivedItemId({ timestamp }: Pick<Message, 'timestamp'>): string {
  return String(timestamp ?? 0);
}

/**
 * 读回的一段里各条的条目 id：同一时间戳有几条的，除存储里最后一条外按它之后还有几条同一时间戳的加序号（`<时间戳>~<n>`），其余同
 * {@link archivedItemId}。经存档写下的各条时间戳各不相同，存储里同一时间戳的几条是不经存档直接写进记忆的：读回的是存储里有的，
 * 条目 id 照样各不相同。从新往旧数：历史从最新的读起，读的条数变了，读到的各条序号不变
 */
function itemIdsOf(stored: readonly Message[]): (message: Message) => string {
  const after = new Map<number, number>();
  const nth = new Map<Message, number>();
  for (let i = stored.length - 1; i >= 0; i--) {
    const message = stored[i] as Message;
    const at = message.timestamp ?? 0;
    const n = after.get(at) ?? 0;
    after.set(at, n + 1);
    if (n > 0) nth.set(message, n);
  }
  return message => {
    const n = nth.get(message);
    return n === undefined ? archivedItemId(message) : `${archivedItemId(message)}~${n}`;
  };
}

type ReplyModel = NonNullable<Extract<SessionItem, { kind: 'agent-message' }>['model']>;

/**
 * 一轮的模型与 token，取 agent 记的 modelInfo：实时外发的消息与存档的元数据同一形状，实时与历史一致。
 * 存档是存储读回的（没有的项可能存成了 null），各项按类型取，不合的当没有
 */
export function replyModel(info: NonNullable<OutgoingMessage['modelInfo']>): ReplyModel {
  const { provider, model, promptTokens, cachedPromptTokens, completionTokens } = info;
  return {
    provider: text(provider),
    model: text(model),
    promptTokens: finite(promptTokens),
    cachedPromptTokens: finite(cachedPromptTokens),
    completionTokens: finite(completionTokens),
  };
}

function speakerOf(message: Message, isOwner: IsOwner) {
  const meta = message.metadata ?? {};
  const platform = text(meta[WellKnownMetadataKeys.Platform]) ?? '';
  const userId = text(meta[WellKnownMetadataKeys.UserId]);
  return {
    platform,
    userId,
    nickname: text(meta[WellKnownMetadataKeys.Nickname]),
    source: text(meta[WellKnownMetadataKeys.Source]),
    owner: isOwner(platform, userId),
  };
}

/** 存档消息归进的回合：元数据记下的回合 id（进了一轮的输入、她这一轮的产出与回合里发出的记录都带） */
export const turnOf = (message: Message) => text(message.metadata?.[WellKnownMetadataKeys.TurnId]);

/** 进了一轮的输入怎么进的：存档记的 TurnEntry。没进一轮的（存档没记）没有 */
function entryOf(message: Message) {
  const recorded = message.metadata?.[WellKnownMetadataKeys.TurnEntry];
  const entry = (['opened', 'joined'] as const).find(each => each === recorded);
  return entry ? { entry } : {};
}

/**
 * 回合记录（agent 记在一轮最后落库的那条上，见 schema-message 的 TurnRecord）还原成的回合条目，与实时推送的同一个 itemId；
 * 没记、记得不对或没记回合 id 的没有
 */
export function recordedTurn(message: Message): Item<'turn'> | undefined {
  const turnId = turnOf(message);
  const record = message.metadata?.[WellKnownMetadataKeys.TurnRecord];
  if (!turnId || !isRecord(record)) return undefined;
  const outcome = TurnOutcomeSchema.safeParse(record.outcome);
  if (!outcome.success) return undefined;
  const info = message.metadata?.[WellKnownMetadataKeys.ModelInfo];
  return {
    kind: 'turn',
    itemId: turnId,
    turnId,
    at: message.timestamp ?? 0,
    outcome: outcome.data,
    source: text(record.source),
    // 回复了的标在回复上
    model: outcome.data !== 'replied' && isRecord(info) ? replyModel(info) : undefined,
    unfinishedRequest: record.unfinishedRequest === true || undefined,
  };
}

/**
 * 单独成条的存档消息：提问、通知（含压缩分隔线、指令的回复与平台事件合成的入站）、发出的附件（她发的是只有附件的她的消息，
 * 插件发的是带附件的通知，topic 同事件标记按来源取）。都带归进的回合 id（{@link turnOf}），与实时推送一样并进回合；进了一轮的
 * 提问与通知另带进入方式；随提问转发来的聊天记录另成 forwards（只带给界面的事实），文字里去掉它们的占位；补存档补回的提问带 backfilled。通知记了被撤回那一条的
 * 时间戳的带 target（按 {@link archivedItemId} 换成那一条的 itemId）。她的回复
 * 与工具调用要成组归并，带回合记录的（记录它的事件标记）、聊天窗口里发的审批卡与它的结局（带审批 id：卡已画在工具卡上）、
 * 其余系统消息与组外的工具结果不显示，都回 undefined。itemId 缺省按 {@link archivedItemId}
 */
export function archivedItem(
  message: Message,
  { isOwner, signFile }: Pick<MergeContext, 'isOwner' | 'signFile'>,
  itemId = archivedItemId(message),
): SessionItem | undefined {
  const meta = message.metadata;
  if (recordedTurn(message) || meta?.[WellKnownMetadataKeys.ApprovalId] !== undefined) return undefined;
  const turnId = turnOf(message);
  const at = message.timestamp ?? 0;
  const recorded = meta?.[WellKnownMetadataKeys.Text];
  // 记了给人看的那句的入站是平台事件合成或转成的（如好友申请、戳一戳），不是谁的发言：画成通知，种类取存档记的子类或来源
  if (message.role === 'user' && !isTextRef(recorded)) {
    const spoken = meta?.[WellKnownMetadataKeys.SpokenContent];
    const forwards = archivedForwards(meta?.[WellKnownMetadataKeys.Forwards]);
    const asked = askedEntries(meta?.[WellKnownMetadataKeys.Attachments]);
    return {
      kind: 'user-message',
      itemId,
      turnId,
      ...entryOf(message),
      at,
      text: spokenText(
        typeof spoken === 'string' ? spoken : (message.content ?? ''),
        forwards,
        asked.flatMap(({ kind, ref }) => (ref ? [{ kind, ref }] : [])),
      ),
      attachments: asked.map(({ kind, ref, name, description, reused }) =>
        described(restored(kind, ref, name, signFile), description, reused),
      ),
      ...(forwards.length > 0 ? { forwards: forwards.map(({ facts }) => (facts ? { facts } : {})) } : {}),
      speaker: speakerOf(message, isOwner),
      ...(meta?.[WellKnownMetadataKeys.Backfilled] === true ? { backfilled: true as const } : {}),
    };
  }
  const sent = sentAttachments(message, signFile);
  if (sent) {
    return message.role === 'notice'
      ? {
          kind: 'notice',
          itemId,
          turnId,
          at,
          topic: markerTopic(meta?.[WellKnownMetadataKeys.Source]),
          text: '',
          attachments: sent,
        }
      : { kind: 'agent-message', itemId, turnId, at, text: '', attachments: sent };
  }
  if (
    message.role === 'user' ||
    message.role === 'notice' ||
    (message.role === 'system' && message.kind === WellKnownKinds.EventMarker)
  ) {
    const target = finite(meta?.[WellKnownMetadataKeys.RecallTarget]);
    return {
      kind: 'notice',
      itemId,
      turnId,
      ...entryOf(message),
      at,
      topic:
        text(meta?.[WellKnownMetadataKeys.HostNoticeKind]) ??
        (message.kind === WellKnownKinds.EventMarker
          ? markerTopic(meta?.[WellKnownMetadataKeys.Source])
          : message.kind) ??
        text(meta?.[WellKnownMetadataKeys.Source]) ??
        message.role,
      text: isTextRef(recorded) ? recorded : (message.content ?? ''),
      attachments: [],
      noticeId: text(meta?.[WellKnownMetadataKeys.HostNoticeId]),
      facts: noticeFacts(meta?.[WellKnownMetadataKeys.HostNoticeFacts]),
      ...(target === undefined ? {} : { target: archivedItemId({ timestamp: target }) }),
    };
  }
  return undefined;
}

/** 她的回复（不含发出的附件）与带 toolCallId 的工具结果 */
export const isOutput = (m: Message) =>
  (m.role === 'assistant' && !sentRefs(m)) || (m.role === 'tool' && !!m.toolCallId);

/** 历史还把带时间线的回合记录并入这组（没落库回复的一轮记在它上面） */
const inGroup = (m: Message) => isOutput(m) || (!!m.segments?.length && !!recordedTurn(m));

/** cur 接着 prev 在同一组：都是成组的消息，且属于同一轮（旧数据没记回合的不分） */
function sameGroup(prev: Message, cur: Message): boolean {
  if (!inGroup(prev) || !inGroup(cur)) return false;
  const [a, b] = [turnOf(prev), turnOf(cur)];
  return a === undefined || b === undefined || a === b;
}

type ToolSegment = Extract<ContentSegment, { type: 'tool_call' }>;

/**
 * 一组回复与工具调用归并出的时间线：新格式取最后一条带时间线的回复；旧格式思考前置，正文与工具调用按序，
 * 工具结果按 toolCallId 对回它的调用（找不到调用的结果不显示）。另给出各次调用的工具结果元数据与所在的一批（按 callId：
 * 一批是发出它的那条带工具调用的回复在这一组里的位次；模型给的调用 id 可能在后一步重用，按结果之前最近发出它的那一条认），
 * 这一组是不是以回复收尾（最后一条是不带工具调用的回复），以及最后一条记下的可见正文（落库的是结构化输出的信封时
 * agent 另记的 VisibleContent，没记的没有）
 */
function groupTimeline(group: Message[], turnTimeline: readonly ContentSegment[] | undefined) {
  const segments: ContentSegment[] = [];
  let reasoning: ContentSegment[] | undefined = [];
  const calls = new Map<string, ToolSegment>();
  const results = new Map<string, Record<string, unknown>>();
  /** 模型给的调用 id → 发出它的那条回复的位次 */
  const issuedBy = new Map<string, number>();
  const batches = new Map<string, number>();
  let finalContent = '';
  let lastAt = 0;
  let model: ReplyModel | undefined;
  for (const [k, cur] of group.entries()) {
    if (cur.role === 'tool') {
      const callId = text(cur.metadata?.[WellKnownMetadataKeys.CallId]);
      if (callId && cur.metadata) results.set(callId, cur.metadata);
      const step = issuedBy.get(cur.toolCallId as string);
      if (callId && step !== undefined) batches.set(callId, step);
      const call = calls.get(cur.toolCallId as string);
      if (call) {
        call.result = cur.content ?? undefined;
        call.callId = callId;
        // 旧格式没有 segments：provider 的函数名必须原样归档供回放，工具卡另用执行时记下的真名与内层参数。
        const actual = text(cur.metadata?.[WellKnownMetadataKeys.ActualToolName]);
        const actualArgs = cur.metadata?.[WellKnownMetadataKeys.ActualToolArguments];
        if (actual && isRecord(actualArgs)) {
          call.name = actual;
          call.args = actualArgs;
        }
      }
      continue;
    }
    for (const call of cur.toolCalls ?? []) issuedBy.set(call.id, k);
    const info = cur.metadata?.[WellKnownMetadataKeys.ModelInfo] as OutgoingMessage['modelInfo'];
    if (info) model = replyModel(info);
    lastAt = cur.timestamp ?? lastAt;
    if (cur.segments?.length) {
      segments.length = 0;
      reasoning = undefined;
      calls.clear();
      segments.push(...cur.segments.map(s => ({ ...s })));
      continue;
    }
    if (cur.reasoningContent) reasoning?.push({ type: 'reasoning_text', content: cur.reasoningContent });
    if (cur.toolCalls?.length) {
      if (cur.content) segments.push({ type: 'text', content: cur.content });
      for (const call of cur.toolCalls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments);
        } catch {
          /* 坏参数显示成空参数 */
        }
        const segment: ToolSegment = { type: 'tool_call', name: call.function.name, args };
        segments.push(segment);
        calls.set(call.id, segment);
      }
    } else if (k === group.length - 1) {
      finalContent = cur.content ?? '';
    } else if (cur.content) {
      segments.push({ type: 'text', content: cur.content });
    }
  }
  let steps = segments;
  if (reasoning) {
    const through = turnTimeline ? lastCallIn(turnTimeline, results) : -1;
    steps =
      turnTimeline && through >= 0
        ? turnTimeline.slice(0, through + 1)
        : [...reasoning, ...segments, ...(finalContent ? [{ type: 'text' as const, content: finalContent }] : [])];
  }
  const last = group.at(-1);
  const replied = last?.role === 'assistant' && !last.toolCalls?.length;
  const visible = text(last?.metadata?.[WellKnownMetadataKeys.VisibleContent]);
  return { steps, lastAt, model, results, batches, replied, visible };
}

/** 时间线中最后一次命中这批调用的位置，未命中为 -1 */
function lastCallIn(segments: readonly ContentSegment[], calls: ReadonlySet<string> | ReadonlyMap<string, unknown>) {
  return segments.findLastIndex(s => s.type === 'tool_call' && s.callId !== undefined && calls.has(s.callId));
}

/** 工具结果元数据里记下的审批结算；没有或形状不对的不认 */
function recordedApproval(metadata: Record<string, unknown> | undefined) {
  const recorded = metadata?.approval;
  if (!isRecord(recorded) || typeof recorded.id !== 'string') return undefined;
  const settlement = ApprovalSettlementSchema.safeParse(recorded);
  return settlement.success ? { approvalId: recorded.id, settlement: settlement.data } : undefined;
}

/**
 * 一组归并成条目。工具卡以 callId 为 id（与实时推送相同），旧存档没有 callId 时按这一组第一条消息的 id（base）加序号；
 * 参数不是对象的（旧存档里模型给出的 null、数组等）按空参数显示。带时间线的回复记着整轮（turnTimeline 是这一轮的那一份）：
 * 这一轮被工具执行当中写进存档的条目、并入的输入隔成了几组时，没带时间线的一组按它画出到自己最后一次调用为止的那一段
 * （思考与工具带着用时），前几组已出过的工具卡在 shownCalls 里，从最后一张出过的之后接着出。以回复收尾的一组，最后一次工具
 * 调用之后的最后一条是回复，记下了可见正文的显示它，信封原样放在 raw；房间里 failures 里有这一轮的就标平台
 * 没收下，其余她说的话标未发出：没过定稿校验的那一版写校验的原因（什么也没说的另出一条通知），工具调用之前的写调用工具之前，
 * 以回合记录收尾的一组最后说的写这一轮的结局
 */
function mergeGroup(
  group: Message[],
  context: MergeContext,
  failures: ReadonlyMap<string, TextRef> | undefined,
  turnId: string | undefined,
  shownCalls: ReadonlySet<string> | undefined,
  base: string,
  turnTimeline: readonly ContentSegment[] | undefined,
): SessionItem[] {
  const { steps, lastAt, model, results, batches, replied, visible } = groupTimeline(group, turnTimeline);
  const items: SessionItem[] = [];
  /** 这一版说的话：上一个 rejected 或工具调用之后的 */
  const version: Said[] | undefined = context.room ? [] : undefined;
  /** 上一次工具调用之后说的话：与下一次调用写在同一条回复里，之后没有调用的写在最后一条里 */
  const spoken: Said[] = [];
  const id = () => `${base}/${items.length}`;
  for (const segment of shownCalls ? steps.slice(lastCallIn(steps, shownCalls) + 1) : steps) {
    const last = items.at(-1);
    if (segment.type === 'tool_call') {
      if (version) version.length = 0;
      const { startTime, endTime, callId } = segment;
      const result = segment.result ?? undefined;
      const metadata = callId === undefined ? undefined : results.get(callId);
      const batch = callId === undefined ? undefined : batches.get(callId);
      const issuedAt = batch === undefined ? undefined : group[batch].timestamp;
      for (const said of spoken.splice(0)) said.at = issuedAt ?? lastAt;
      const approval = recordedApproval(metadata);
      const taskId = text(metadata?.backgroundTask);
      const args = isRecord(segment.args) ? segment.args : {};
      // 命令写在定义里的按落库时记下的命令还原：定义改了、撤了之后照样是当时跑的那条
      const command = text(metadata?.command);
      const tool = context.declared(segment.name);
      const display = resolveDisplay(
        command === undefined ? tool?.display : { kind: 'command', command },
        args,
        result,
      );
      // 退出码以落库时记下的为准：结果过长时落库的是截断后的，从中取不到。没记下的（会话服务当时没在跑）从结果里取
      const card = display?.kind === 'command' ? display : undefined;
      const stored = metadata?.exitCode;
      const storedCode = Number.isInteger(stored) ? (stored as number) : undefined;
      if (card && storedCode !== undefined) card.exitCode = storedCode;
      items.push({
        kind: 'tool-call',
        itemId: callId ?? id(),
        turnId,
        at: startTime ?? lastAt,
        name: segment.name,
        args,
        status:
          result === undefined || metadata?.aborted === true
            ? 'aborted'
            : approval && approval.settlement.state !== 'approved'
              ? 'denied'
              : toolFailed(result, storedCode ?? card?.exitCode)
                ? 'failed'
                : 'completed',
        result,
        durationMs: startTime != null && endTime != null ? endTime - startTime : undefined,
        ...(display ? { display } : {}),
        ...(metadata?.sentToRoom === true ? { sentToRoom: true } : {}),
        ...(batch === undefined ? {} : { batch: `${base}#${batch}` }),
        ...(tool?.lookup ? { lookup: true } : {}),
        ...approval,
        ...(taskId === undefined ? {} : { taskId }),
      });
    } else if (segment.type === 'reasoning_text') {
      // 记了时刻的思考段各是一条，同实时推送（每次模型调用推的思考各是一条）；没记的旧数据接在前一段思考后面。时刻与 token
      // 按类型取，不是有限数的当没有
      const start = finite(segment.startTime);
      const end = finite(segment.endTime);
      const tokens = finite(segment.tokens);
      if (last?.kind === 'reasoning' && start === undefined) last.text += segment.content;
      else
        items.push({
          kind: 'reasoning',
          itemId: id(),
          turnId,
          at: start ?? lastAt,
          text: segment.content,
          ...(start !== undefined && end !== undefined ? { durationMs: end - start } : {}),
          ...(tokens === undefined ? {} : { tokens }),
        });
    } else if (segment.type === 'rejected') {
      // 上一个 rejected 或工具调用之后说的话是没过校验的这一版
      if (!version) continue;
      if (version.length === 0) {
        items.push({
          kind: 'notice',
          itemId: id(),
          turnId,
          at: lastAt,
          topic: REJECTED_TOPIC,
          text: rejectedEmpty(segment.reason),
          attachments: [],
        });
      }
      for (const said of version) said.undelivered = { reason: unsentRejected(segment.reason) };
      version.length = 0;
    } else {
      const said: Said = {
        kind: 'agent-message',
        itemId: id(),
        turnId,
        at: lastAt,
        text: segment.content,
        attachments: [],
      };
      items.push(said);
      spoken.push(said);
      if (said.text !== '') version?.push(said);
    }
  }
  // 空的正文与思考不画；空文字的思考记了用时的是服务商不给文字的那种，留下
  const shown = items.filter(
    i => !((i.kind === 'agent-message' || (i.kind === 'reasoning' && i.durationMs === undefined)) && i.text === ''),
  );
  const lastCall = shown.findLastIndex(i => i.kind === 'tool-call');
  const said = shown.flatMap((item, index) => (item.kind === 'agent-message' ? [{ item: item as Said, index }] : []));
  const final = said.at(-1);
  const reply = replied && final && final.index > lastCall ? final.item : undefined;
  if (reply && visible !== undefined) {
    reply.raw = reply.text;
    reply.text = visible;
  }
  if (reply && model) reply.model = model;
  if (context.room) {
    // 没落库回复的一轮：最后说的、没标过的话按这一轮的结局写原因
    const outcome = recordedTurn(group.at(-1) as Message)?.outcome;
    const ended = outcome === undefined || outcome === 'replied' ? undefined : UNSENT[outcome];
    for (const { item, index } of said) {
      if (item === reply || item.undelivered) continue;
      const reason = index < lastCall ? BEFORE_TOOL_UNSENT : ended;
      if (reason) item.undelivered = { reason };
    }
    const failure = turnId === undefined ? undefined : failures?.get(turnId);
    if (reply && failure !== undefined) reply.undelivered = { reason: failure };
  }
  return shown;
}

/**
 * 投递失败记录里，一轮回复没发出的：回合 id → 未发出的原因。没有适配器接手的（网关记，带 Unclaimed）与实时标的同一句；适配器记的
 * 原因是字符串或文字对象（按形状认），逐条发出停在中途的另记已发出的条数，结果未知的另列名单。经工具发出的（带 callId）不算，
 * 那次调用的结果已写明；没记回合的、适配器记的没记原因的旧记录不认
 */
function replyFailures(raw: readonly Message[]): Map<string, TextRef> {
  const failures = new Map<string, TextRef>();
  for (const message of raw) {
    if (message.kind !== WellKnownKinds.OutboundDeliveryFailed) continue;
    if (message.metadata?.[WellKnownMetadataKeys.CallId] !== undefined) continue;
    const turnId = turnOf(message);
    if (!turnId) continue;
    if (message.metadata?.[WellKnownMetadataKeys.Unclaimed] === true) {
      failures.set(turnId, t('noAdapter'));
      continue;
    }
    const recorded = message.metadata?.[WellKnownMetadataKeys.DeliveryError];
    const error = isTextRef(recorded) ? recorded : text(recorded);
    const sentPieces = finite(message.metadata?.[WellKnownMetadataKeys.SentPieces]);
    const unconfirmed = message.metadata?.[WellKnownMetadataKeys.Unconfirmed];
    if (error) {
      failures.set(
        turnId,
        notAccepted(error, { sentPieces, unconfirmed: Array.isArray(unconfirmed) && unconfirmed.length > 0 }),
      );
    }
  }
  return failures;
}

/**
 * 一轮的时间线里排在这一组的第一次调用之前的调用（调用由工具结果记的 callId 对上，见 groupTimeline）；这一组没有对得上的调用时是全部
 */
function callsBefore(timeline: readonly ContentSegment[], group: readonly Message[]): Set<string> {
  const own = new Set(
    group.flatMap(m => (m.role === 'tool' ? [text(m.metadata?.[WellKnownMetadataKeys.CallId])] : [])),
  );
  const before = new Set<string>();
  for (const segment of timeline) {
    if (segment.type !== 'tool_call' || segment.callId === undefined) continue;
    if (own.has(segment.callId)) break;
    before.add(segment.callId);
  }
  return before;
}

/**
 * 一段存档消息（按 groupToolCalls 挪过的次序）归并成条目，顺序同它；记着回合记录的那条之后接这一轮的回合条目。一张工具卡只出
 * 一次（见 mergeGroup）。failures 见 replyFailures；idOf 给各条消息的条目 id。stamps 按条目的先后填进各条目还原自的存档消息的
 * 时间戳：成组归并的取这一组第一条的（时间线在写下它时落定这一步），回合条目取记着回合记录的那条的。
 * cut 是按读到的切的页（见 readHistory）：一轮的开头可能在这一页之前，时间线里排在它在这一页的第一次调用之前的调用由更早的页从
 * 它们的存档画出，这里当作已出过
 */
export function mergeArchive(
  raw: readonly Message[],
  context: MergeContext,
  failures: ReadonlyMap<string, TextRef> | undefined,
  idOf: (message: Message) => string,
  stamps: number[],
  cut: boolean,
): SessionItem[] {
  const items: SessionItem[] = [];
  const push = (item: SessionItem, from: Message) => {
    items.push(item);
    stamps.push(from.timestamp ?? 0);
  };
  const shownCalls = new Map<string, Set<string>>();
  const timelines = new Map<string, readonly ContentSegment[]>();
  for (const m of raw) {
    const turn = turnOf(m);
    if (turn !== undefined && m.segments?.length && inGroup(m)) timelines.set(turn, m.segments);
  }
  for (let i = 0; i < raw.length; ) {
    const message = raw[i] as Message;
    let end = i + 1;
    if (message.role !== 'tool' && inGroup(message)) {
      let turnId = turnOf(message);
      for (; end < raw.length && sameGroup(raw[end - 1], raw[end]); end++) turnId ??= turnOf(raw[end]);
      const group = raw.slice(i, end);
      const timeline = timelines.get(turnId ?? '');
      if (cut && turnId && timeline && !shownCalls.has(turnId)) shownCalls.set(turnId, callsBefore(timeline, group));
      let shown = shownCalls.get(turnId ?? '');
      for (const item of mergeGroup(group, context, failures, turnId, shown, idOf(message), timeline)) {
        if (item.kind === 'tool-call' && turnId) {
          if (!shown) {
            shown = new Set();
            shownCalls.set(turnId, shown);
          }
          shown.add(item.itemId);
        }
        push(item, message);
      }
    } else {
      const item = archivedItem(message, context, idOf(message));
      if (item) push(item, message);
    }
    for (let j = i; j < end; j++) {
      const turn = recordedTurn(raw[j]);
      if (turn) push(turn, raw[j]);
    }
    i = end;
  }
  return items;
}

const absentOr = (value: unknown, valid: (value: unknown) => boolean) => value == null || valid(value);
const isText = (value: unknown) => typeof value === 'string';

/** 时间线的一段：工具调用的参数不在这里核，不是对象的按空参数显示 */
function wellFormedSegment(segment: unknown): boolean {
  if (!isRecord(segment)) return false;
  if (segment.type === 'text' || segment.type === 'reasoning_text') return isText(segment.content);
  if (segment.type === 'rejected') return isText(segment.reason) || isTextRef(segment.reason);
  return (
    segment.type === 'tool_call' &&
    isText(segment.name) &&
    absentOr(segment.result, isText) &&
    absentOr(segment.callId, isText) &&
    absentOr(segment.startTime, Number.isFinite) &&
    absentOr(segment.endTime, Number.isFinite)
  );
}

const wellFormedCall = (call: unknown) =>
  isRecord(call) &&
  isText(call.id) &&
  isRecord(call.function) &&
  isText(call.function.name) &&
  isText(call.function.arguments);

/**
 * 存档读回的消息字段对不对。没有的字段存成 null 的（MongoDB 就是这样）算没有；不对的（旧数据、手改或别的插件写坏的）
 * 整条不进历史，前后的照常归并。元数据里的键按登记的类型逐个取，不在这里核
 */
export function wellFormed(message: Message): boolean {
  const { role, content, kind, timestamp, toolCallId, reasoningContent, toolCalls, segments, metadata } =
    message as unknown as Record<string, unknown>;
  return (
    isText(role) &&
    absentOr(content, isText) &&
    absentOr(kind, isText) &&
    absentOr(timestamp, Number.isFinite) &&
    absentOr(toolCallId, isText) &&
    absentOr(reasoningContent, isText) &&
    absentOr(toolCalls, value => Array.isArray(value) && value.every(wellFormedCall)) &&
    absentOr(segments, value => Array.isArray(value) && value.every(wellFormedSegment)) &&
    absentOr(metadata, isRecord)
  );
}

export type HistoryQuery = {
  before?: string;
  limit: number;
  open: Map<string, { recorded?: number }>;
  skip(m: Message): boolean;
};

/**
 * 把在途条目按位置并进一页要的：各条目还原自的存档消息的时间戳（见 {@link mergeArchive}），页首那条存档消息的时间戳，带 before 的一页
 * 另有 before 那一条的时间戳
 */
export type PageMarks = { stamps: number[]; head?: number; tail?: number };

/**
 * 定界最多读到页尾之前这么多页（每页按 limit + 1 条算），即从 limit + 1 条读起翻三倍：缺省一页 100 条时读到 808 条，取最新一页
 * 几次读的总条数是一页的 15 倍。不设上限时，这一轮之前读不到别轮的记录（会话的第一轮，或很少开口的群里上一轮在几千条群聊之前）
 * 就一直往前读，读的条数随到上一轮的距离增长，最多读完整份存档。代价：一轮从开头到页尾跨过七页以上（缺省一页时七百多条）时，
 * 它的开头在读到的范围之前，这一轮拆在两页里。取 8 是两头的取舍：读取开销是一页的常数倍，一轮要比七页还长才拆开
 */
export const BOUNDING_PAGES = 8;

/**
 * 读一页历史：before 是上一页第一条存档消息的 id，缺省从最新的读起；读回的一段按 groupToolCalls 挪过次序之后取 limit 条归并。
 * marks 收集各条目还原自的存档消息的时间戳，交回 before 时另记下页首的时间戳，带 before 读时记下 before 那一条的。
 * 从 limit + 1 条读起，不能定界就翻倍。页内各轮与快照另给实时条目的在途回合（open）都要从头读，向前扩时跨进来的回合也一样。
 * 同一会话的回合依次执行，上一轮写下回合记录后才有本轮的消息。看到本轮记录之前还有别轮的记录，就能确定本轮的开头在读回的范围内。
 * 还在跑的回合看到别轮的记录就够。等回执的回合要找到自己的记录（在读回的整段里找：带 before 的一页里它可能在 before 之后），
 * 读过记录时刻仍找不到的已被回滚，从快照 open 中去掉。
 * 页尾之前读到 {@link BOUNDING_PAGES} 页仍不能定界的，不再往前读，按读到的切页：页里各轮以读到的最早一条为开头，等回执的回合
 * 还没读过记录时刻的留在 open 里，没读完存档时页首就是读到的最早一条也照样交回 before。读到的最早几条是调用在更早处的工具结果
 * 时页首挪到它们之后：它们留给上一页，与调用归成一组，工具卡在那一页带着结果（读到页尾都是这样的结果时照旧）。
 * skip 挑出不进历史的消息（在途回合落了库的那些），它们照样占位置。字段不对的消息（{@link wellFormed}）
 * 不进历史，也不占位置，读到了就记一条 warn。before 指向的消息已不在存档里（被回滚删掉）时回 not-found。
 */
export async function readHistory(
  memory: MemoryService,
  sessionId: string,
  { before, limit, open, skip }: HistoryQuery,
  context: MergeContext,
  logger: Pick<Logger, 'warn'>,
  marks: PageMarks,
): Promise<{ items: SessionItem[]; before?: string }> {
  read: for (let want = limit + 1; ; want *= 2) {
    const { messages: stored, exhausted } = await readRecent(memory, sessionId, want);
    const idOf = itemIdsOf(stored);
    const kept = stored.filter(wellFormed);
    const units = groupToolCalls(kept);
    const raw = units.flatMap(({ at }) => at.map(i => kept[i] as Message));
    const loose = new Set(units.flatMap(({ at, shape }) => (shape === 'loose' ? at.map(i => kept[i]) : [])));
    const end = before === undefined ? raw.length : raw.findIndex(m => idOf(m) === before);
    if (end < 0) {
      if (exhausted) throw failure('not-found', t('historyCursorExpired', { before: String(before) }));
      continue;
    }
    // 不再往前读：存档读完了，或页尾之前读到了定界的上限
    const last = exhausted || end >= BOUNDING_PAGES * (limit + 1);
    let start = Math.max(0, end - limit);
    const first = new Map<string, number>();
    const records = new Set<string>();
    for (let i = 0; i < end; i++) {
      const turn = turnOf(raw[i]);
      if (turn === undefined) continue;
      if (!first.has(turn)) first.set(turn, i);
      if (recordedTurn(raw[i])) records.add(turn);
    }
    // 最早的记录只能给后面的回合定界。快照里的在途回合可能还没出现在读回的这一段里。
    const [oldest] = records;
    const complete = (turn: string) =>
      last || (oldest !== undefined && turn !== oldest && (records.has(turn) || open.has(turn)));
    for (const [turn, { recorded }] of open) {
      if (recorded !== undefined && !raw.some(m => recordedTurn(m)?.turnId === turn)) {
        if (!exhausted && (stored[0].timestamp ?? Infinity) >= recorded) {
          // 记录还可能在读到的范围之前：往前读；到了上限不当作已回滚，留在快照里
          if (!last) continue read;
        } else {
          open.delete(turn);
          continue;
        }
      }
      if (!complete(turn)) continue read;
      start = Math.min(start, first.get(turn) ?? start);
    }
    for (let i = end - 1; i >= start; i--) {
      const turn = turnOf(raw[i]);
      if (turn !== undefined) {
        if (!complete(turn)) continue read;
        start = Math.min(start, first.get(turn)!);
      } else if (!last && loose.has(raw[i])) continue read; // 无编号的落单结果，调用可能还在更早处
      if (i === start && i > 0 && (loose.has(raw[i]) || sameGroup(raw[i - 1], raw[i]))) start--;
    }
    if (start === 0 && !last) continue;
    // 按读到的切页：页首不落在调用在更早处的工具结果上
    if (start === 0 && !exhausted) {
      const head = raw.slice(0, end).findIndex(m => !loose.has(m));
      if (head > 0) start = head;
    }
    const dropped = stored.length - raw.length;
    if (dropped > 0) logger.warn(`会话 ${sessionId} 的存档里读到 ${dropped} 条字段不对的消息，没进历史`);
    // 回复的投递失败记在回复之后，可能落在更新的一页：从这一页的开头往后全看
    const items = mergeArchive(
      raw.slice(start, end).filter(m => !skip(m)),
      context,
      context.room ? replyFailures(raw.slice(start)) : undefined,
      idOf,
      marks.stamps,
      last && !exhausted,
    );
    if (before !== undefined) marks.tail = raw[end].timestamp ?? 0;
    if (start === 0 && exhausted) return { items };
    marks.head = raw[start].timestamp;
    return { items, before: idOf(raw[start]) };
  }
}
