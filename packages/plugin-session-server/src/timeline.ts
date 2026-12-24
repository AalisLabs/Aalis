// ════════════════════════════════════════════════════════════
// 会话的时间线：订阅与快照、条目推送、历史。
//
// 在途回合的条目由 agent 的事件实时拼出：回合开始（带这一轮的来源）与结束、流式的思考与正文、工具调用与它的输出、她的回复。
// 工具卡在模型生成参数时就出现（流式的生成进度带着这次调用的 callId），排在同一步里前面几次后面的转为 queued，轮到了转为
// running；生成了却没有执行的在回合结束时收尾。回合被停止时还没结束的调用（工具返回时回合的中止信号已触发）落成 aborted，之后工具返回什么都不改。
// 写进聊天记录的条目（提问、通知、她发出的附件、不是她回复的外发）按存档的写入通知（message-archive:written）推送，与历史归并出同一个
// itemId（时间戳）；带这个会话的回合 id 的（进了这一轮的提问与通知、回合里的外发）在这一轮还没收尾时并进这一轮，快照的历史跳过它、
// 由在途条目给出，别的会话的回合 id 不算。落了库的消息被改写（写回图片描述），或一到就记下的那一条补成最终的样子（补上识别结果）时按同一个
// itemId 重推，只换掉客户端已有的。
// 房间里她的话流式期间是原文，定了（成了回复或收起）之后其中的 @ 与引用标记换成给界面看的写法，与历史同一份（见 marks.ts）。
// 不是她发的外发（指令回复、宿主提示、插件发的附件）送达记进存档时才出现：文字一条、每个附件各一条，派发与送达之间别人说的话排在它
// 之前，与历史同序。带文字对象（text）的给出它而不是 content，由连接按读者渲染；时间线自己的固定句（工具调用上限、没发出的原因）取本
// 插件的字典，平台给的送达原因原样作参数。会话里的一步（session:step，如识别附件、压缩）画成一条通知，文字由报的一方给，带 step
// （在做、做完）。排着的输入（列到归档为止：群里一到就记的同时已在存档里，补完才移走）按 agent:queue 记下每个会话最近的一份，整份推成
// queue 条目；这个会话能回滚的回合按 checkpoint:changed 现取检查点的一份，整份推成 rewind 条目。快照 = 已收尾回合的历史，按位置并上
// 还没收尾的回合的条目与在做的步骤 + 会话当前的计划、用量、排着的输入与能回滚的回合 + 未结的审批。
// 推送带 epoch（每次启动换一个）与 seq（这次启动内递增），客户端丢掉 seq 不大于快照的推送。审批本身经连接级推送送达，工具卡上只挂它的 id。
//
// 先后只按存档的时钟定。存档同一会话的各条按时间戳的先后写、先后通知，按收到写入通知的先后推出的条目就是历史的次序；唯一的例外是
// 一到就记下的那一条被删掉之后在它到的位置另记的一条，它早于已推出的条目，这时订着的连接重新取快照。她一轮里一步的
// 输出（思考、正文、工具卡、工具调用上限的通知）推出时还没写进聊天记录：排在最下面、按出现先后，这期间新出现的别的条目推送时带
// insertBefore 排到这一步之前；存档写下她这一轮的产出（这一步带调用的那条回复、回复或回合记录）时这一步以那一条的时间戳落定，之后的接在
// 它后面。agent 在发出调用时就写下带调用的那条回复，工具执行当中写进存档的条目因此排在这一步之后；这之后才出的工具卡（没报生成
// 进度的调用开始执行时）落在那一条处，结果到了在卡上原地补上。回合条目排在这一轮的回合记录处，与历史从回合记录还原它的位置相同：
// 写下回合记录之前它在这一轮的最下面，她的输出推出时带 insertBefore 排在它之前，她没有还没落定的输出时新出现的别的条目同样排在
// 它之前；写下回合记录时它以那一条的时间戳落定。在做的步骤不进聊天记录，排在出现时这个会话里写下的最后一条之后。快照里各条按这些位置并进历史，与实时、收尾之后的历史同序。
//
// 回合结束后还在等平台送达结果的也算没收尾。快照剔除已回滚的回合，留在快照里的回合按实时条目的 itemId
// 推出迟到的送达结果。存档里另有记录：回复没收下的由适配器记投递失败，经工具发出、收下了的、审批的结算、
// 回合停止时还没结束的、命令的退出码与转到后台的任务 id 在工具结果落库前写进它的元数据（toolMetadata），
// 历史据此标出同样的结局。
//
// 快照的历史要等读存档，读的同时回合照常推进。在途回合落了库的消息带 turnId：取快照那一刻还没收尾的回合、
// 之后才结束或开始的回合，它们落库的消息都不进这份快照的历史，由在途条目与之后的推送给出，两边不重复。页首落在在途的一轮中间时，
// 快照只给这一轮位置在页首及之后的条目，之前的由带 before 的历史页按位置同样从在途条目给出；落定了的条目再推时只换掉客户端已有的。
// ════════════════════════════════════════════════════════════

import { AsyncLocalStorage } from 'node:async_hooks';
import type { TokenUsageEvent } from '@aalis/api-agent';
import type { Approval, ApprovalSettlement } from '@aalis/api-approval';
import type { CheckpointService, CheckpointTurn } from '@aalis/api-checkpoint';
import type { HookContextMap } from '@aalis/api-hooks';
import { compressionLine, type MemoryService } from '@aalis/api-memory';
import type {} from '@aalis/api-message-archive'; // message-archive:written 事件的类型（EventMap 增强），本插件按它推条目
import type { ReachService } from '@aalis/api-reach';
import type { SessionInfo } from '@aalis/api-session-manager';
import type {
  SessionItem,
  SessionMethodResult,
  SessionNotification,
  SessionNotificationParams,
  SessionSummary,
} from '@aalis/api-session-protocol';
import { isWebUrl, storageRootOf } from '@aalis/api-storage';
import type { TodoItem, TodoListService } from '@aalis/api-todo-list';
import type { ToolExecuteMessage, ToolOutputMessage, ToolService } from '@aalis/api-tools';
import type { Logger, ServiceSelection } from '@aalis/core';
import { type TextRef, textOf } from '@aalis/schema-i18n';
import {
  awaitDelivery,
  type IncomingMessage,
  type Message,
  type MessageAttachment,
  type OutboundDeliveryResult,
  type OutgoingMessage,
  type SessionStepMessage,
  type StreamChunkMessage,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { type MethodHandlers, type ServerConnection, settlementItem } from './connection.js';
import { endedStatus, resolveDisplay } from './display.js';
import {
  archivedItem,
  BEFORE_TOOL_UNSENT,
  HISTORY_PAGE,
  type HistoryQuery,
  type IsOwner,
  isOutput,
  type MergeContext,
  notAccepted,
  type PageMarks,
  REJECTED_TOPIC,
  readHistory,
  recordedTurn,
  rejectedEmpty,
  replyModel,
  type Said,
  spokenText,
  turnOf,
  UNSENT,
  unsentRejected,
} from './history.js';
import { drawSaid, hasQuotes } from './marks.js';
import { t } from './texts.js';

type Outcome = HookContextMap['agent:turn:after']['outcome'];
type Item<K extends SessionItem['kind']> = Extract<SessionItem, { kind: K }>;
type Streamed = Said | Item<'reasoning'>;

/**
 * 条目在时间线上的位置，先比时间戳、再比 side：写进了聊天记录的是 [记下的时间戳, 0]；她还没写进的输出是 [Infinity, 0]；回合条目是
 * [写下回合记录的时间戳, 1]，还没写下时是 [Infinity, 1]（这一轮的最下面）；在做的步骤出现时这个会话里写下的最后一条是 last 的为
 * [last, 1]，还一条都没写下的为 [之后写下的第一条, -1]
 */
type Place = readonly [at: number, side: -1 | 0 | 1];
/** Infinity 与 Infinity 相减得 NaN，按相等算，再比 side */
const compare = (a: Place, b: Place) => a[0] - b[0] || a[1] - b[1];

/**
 * 历史（各条按读回的次序，stamps 是它们还原自的存档消息的时间戳）与不在历史里的条目（在途回合的、在做的步骤）按位置并成一段：
 * 后者按位置排好，插在第一条位置在它之后的历史之前，位置相同的历史在前、它们之间按原来的先后
 */
function merge(
  history: readonly SessionItem[],
  stamps: readonly number[],
  others: readonly SessionItem[],
  placeOf: (item: SessionItem) => Place,
): SessionItem[] {
  const sorted = others.map(item => ({ item, place: placeOf(item) })).sort((a, b) => compare(a.place, b.place));
  const merged: SessionItem[] = [];
  let next = 0;
  history.forEach((item, i) => {
    while (next < sorted.length && compare(sorted[next].place, [stamps[i], 0]) < 0) merged.push(sorted[next++].item);
    merged.push(item);
  });
  return [...merged, ...sorted.slice(next).map(({ item }) => item)];
}

interface Turn {
  turnId: string;
  sessionId: string;
  /** 房间里的回合：她没发出去的话要标出来，经工具发进房间的消息要等平台收下 */
  room?: {
    replies: Array<{ message: OutgoingMessage; item: Said }>;
    sent: Map<string, OutgoingMessage>;
  };
  /** 这一轮的回复经结构化输出：她流式说的话是信封原样，在成为回复或被收起之前带 pending */
  structured: boolean;
  /** 回合结束时的 seq，快照据此判断这一轮落库的消息算不算进历史 */
  end?: number;
  /** 清空或删除会话时撤掉本轮的回执等待 */
  receiptWait?: AbortController;
  /** 还在等的送达结果数：不为 0 时这一轮结束了也不算收尾 */
  receipts: number;
  /** 回合条目：开始时带这一轮的来源，收尾时带结局；没有回复的一轮的模型与 token 在写下回合记录时取 */
  item: Item<'turn'>;
  /** 写下这一轮的回合记录（schema-message 的 TurnRecord）的时间戳：回合条目落定在这里；还没写下时它在这一轮的最下面（见 Place） */
  recorded?: number;
  /** 这一轮已推出的条目，按出现先后；快照按位置排 */
  items: Map<string, SessionItem>;
  /** 她这一步还没写进聊天记录的输出的 itemId，按出现的先后 */
  unlanded: string[];
  /** 她已写进聊天记录的各步输出落定时的时间戳：快照按它与历史并 */
  landed: Map<string, number>;
  /** 这一步带调用的那条回复写下的时间戳，到下一条产出写下为止：这时才出的工具卡落定在这里 */
  issued?: number;
  next: number;
  /** 这一轮模型回过几次（agent:llm:after）：之后交给工具服务的调用是这次回复发出的一批 */
  replied: number;
  /** 正在流式输出的思考或正文 */
  streaming?: Streamed;
  /** 它最近一个增量到的时刻：给文字的思考收尾时用时算到这里 */
  lastDelta: number;
  /** 最近的一段思考：这次模型调用里思考用的 token 后到，记在它上面 */
  thought?: Item<'reasoning'>;
  /** 最近一次工具调用或没过定稿校验的那一版之后她说的话：最后一条是回复 */
  candidates: Said[];
  outcome?: Outcome;
}

interface TimelineDeps {
  memory: ServiceSelection<MemoryService>;
  todoList: ServiceSelection<TodoListService>;
  /** 这个会话能回滚的回合取它的；不在时没有 rewind 条目 */
  checkpoint: ServiceSelection<CheckpointService>;
  /** 订阅带来的客户端环境交给它；不在时没有本机执行，不交 */
  reach: ServiceSelection<ReachService>;
  isOwner: IsOwner;
  /** 给某个会话里她发出的文件签发下载句柄 */
  signFile(sessionId: string, uri: string, name: string): string | undefined;
  /** 这个会话里按 alias 或露出名找到的工具登记 */
  declared(sessionId: string, tool: string): ReturnType<ToolService['getAll']>[number] | undefined;
  requireSession(id: string, expected?: SessionInfo): SessionInfo;
  summarize(info: SessionInfo): SessionSummary;
  /** 她的话发进房间的会话：房间本身。房间的子会话没有窗口，她在里面说的话不交给平台 */
  isRoom(sessionId: string): boolean;
  /** 推一条通知给订阅了这个会话的连接 */
  notify<N extends SessionNotification>(sessionId: string, method: N, params: SessionNotificationParams<N>): void;
  /** 请 agent 重发某会话的用量 */
  requestUsage(sessionId: string, platform: string): void;
  /** 这个会话的自动压缩线，platform 取用量事件上的；没有压缩服务或不按用量压缩时没有 */
  compressAt(sessionId: string, platform: string): number | undefined;
  /** 这个会话已推出、还没结的审批 */
  approvalsOf(sessionId: string): Approval[];
  /** 插件停用时中止：不再等平台的送达结果 */
  signal: AbortSignal;
  logger: Pick<Logger, 'warn'>;
}

/** 能当地址的写法（同存档记附件清单）：网址，以及根是存储根之一的存储地址 */
const isAddress = (value: string | undefined): value is string =>
  value !== undefined && (isWebUrl(value) || storageRootOf(value) !== undefined);

/**
 * 排着的提问带的附件的地址，取法同存档记附件清单：data 是地址时取它，不是（内联数据）时取预处理写在 ref 上的落盘地址。列表另报
 * 附件个数，正文里去掉它们的占位
 */
function counted(message: IncomingMessage): Array<{ kind: MessageAttachment['kind']; ref: string }> {
  return (message.attachments ?? []).flatMap(({ kind, data, ref }) => {
    const address = [data, ref].find(isAddress);
    return address ? [{ kind, ref: address }] : [];
  });
}

export function createTimeline(deps: TimelineDeps) {
  const epoch = crypto.randomUUID();
  let seq = 0;
  /** 在途的回合；已结束的留到不再有快照需要据它判断为止 */
  const turns = new Map<string, Turn>();
  /** 正在读历史的快照各自的 seq */
  const pending: number[] = [];
  /** 每个会话最近一次的用量与它的平台，不含压缩线：压缩线在推送与取快照时现取 */
  const usages = new Map<string, { item: Item<'usage'>; platform: string }>();
  /** 进行中的步骤（session:step），按会话、再按 stepId；after 同 Turn 的 */
  const steps = new Map<string, Map<string, { item: Item<'notice'>; after: number | null }>>();
  /** 各会话第一条实时写入的时间戳，以及实时写入与订阅快照里最晚的时间戳 */
  const writtenAt = new Map<string, { first?: number; last: number }>();
  /** 每个会话排着的输入（agent:queue 最近一次报的），空了就不留 */
  const queues = new Map<string, Item<'queue'>>();
  /** 各会话最近一次开始取的能回滚的回合的序号：先开始的后取完时不推，免得旧的一份盖掉新的 */
  const rewindReads = new Map<string, number>();
  let rewindRead = 0;
  /** 回合的异步上下文：她的回复与定稿校验经它认出属于哪一轮 */
  const scope = new AsyncLocalStorage<Turn>();

  /** 推一条条目；placement 是推送带的放置方式（新的排在哪一条之前、只换已有的） */
  const emit = (
    sessionId: string,
    method: 'item/started' | 'item/completed',
    item: SessionItem,
    placement: Pick<SessionNotificationParams<'item/completed'>, 'insertBefore' | 'replace'> = {},
  ) => deps.notify(sessionId, method, { sessionId, epoch, seq: ++seq, item, ...placement });
  /**
   * 这个会话里新出现的别的条目要排在它之前的那一条：她这一步还没写进聊天记录的输出的第一条；没有时是在跑、还没写下回合记录的一轮的
   * 回合条目。agent 在收尾之前写下回合记录，收尾时还没写下的是被下游拦下、不写记录的一轮（历史里没有它），之后的不再排在它之前，
   * 免得下一轮的条目排进它前面
   */
  const anchorOf = (sessionId: string) => {
    for (const turn of turns.values()) {
      if (turn.sessionId !== sessionId) continue;
      const anchor =
        turn.unlanded[0] ?? (turn.recorded === undefined && turn.end === undefined ? turn.turnId : undefined);
      if (anchor !== undefined) return anchor;
    }
    return undefined;
  };
  /** 推出新的条目（不是她这一轮的输出）：排在 anchorOf 那一条之前 */
  const emitNew = (sessionId: string, method: 'item/started' | 'item/completed', item: SessionItem) => {
    const before = anchorOf(sessionId);
    emit(sessionId, method, item, before === undefined ? {} : { insertBefore: before });
  };
  /** 步骤出现时写下的最后一条换成位置 */
  const placeAfter = (sessionId: string, after: number | null): Place =>
    after !== null ? [after, 1] : [writtenAt.get(sessionId)?.first ?? Infinity, -1];
  const emitDelta = (sessionId: string, itemId: string, text: string) =>
    deps.notify(sessionId, 'item/delta', { sessionId, epoch, seq: ++seq, itemId, text });
  /**
   * 推这一轮的条目：写下回合记录之前，新的排在回合条目之前（它在这一轮的最下面）；已有的原地覆盖。她落定了的输出与回合条目都已推出
   * 过，再推时只换掉客户端已有的：快照从这一轮中间切开时，页首之前的不在那个客户端手里，由往前翻的一页给出（见 subscribe）
   */
  const push = (turn: Turn, method: 'item/started' | 'item/completed', item: SessionItem) =>
    emit(
      turn.sessionId,
      method,
      item,
      turn.landed.has(item.itemId) || item.itemId === turn.turnId
        ? { replace: true }
        : turn.recorded === undefined
          ? { insertBefore: turn.turnId }
          : {},
    );
  const complete = (turn: Turn, item: SessionItem) => push(turn, 'item/completed', item);
  const itemContext = (sessionId: string): Parameters<typeof archivedItem>[1] => ({
    isOwner: deps.isOwner,
    signFile: (uri, name) => deps.signFile(sessionId, uri, name),
  });
  async function readPage(sessionId: string, page: HistoryQuery, marks: PageMarks) {
    const context: MergeContext = {
      ...itemContext(sessionId),
      room: deps.isRoom(sessionId),
      declared: tool => deps.declared(sessionId, tool),
    };
    const history = await readHistory(deps.memory.use, sessionId, page, context, deps.logger, marks);
    if (context.room) {
      // 条目的时刻就是这句话写进存档的时刻，与实时换的时候取的（drawText）相同
      const said = history.items.flatMap(item =>
        item.kind === 'agent-message' ? [{ item: item as Said, at: item.at }] : [],
      );
      await drawSaid(deps.memory, sessionId, said);
    }
    return history;
  }

  const live = (turnId: string) => {
    const turn = turns.get(turnId);
    return turn?.end === undefined ? turn : undefined;
  };
  const current = () => {
    const turn = scope.getStore();
    return turn?.end === undefined ? turn : undefined;
  };

  function speaker(message: IncomingMessage) {
    const { platform, userId, nickname, source } = message;
    return { platform, userId, nickname, source, owner: deps.isOwner(platform, userId) };
  }

  /** 她这一步的输出：同一 itemId 原地覆盖，新的接在最后、记进还没写进聊天记录的这一步 */
  function produce<T extends SessionItem>(turn: Turn, item: T): T {
    if (!turn.items.has(item.itemId)) turn.unlanded.push(item.itemId);
    turn.items.set(item.itemId, item);
    return item;
  }

  /** 存档写下了她这一轮的产出（时间戳 at）：这一步落定在 at，之后新出现的条目接在它后面 */
  function land(turn: Turn, at: number): void {
    for (const itemId of turn.unlanded) turn.landed.set(itemId, at);
    turn.unlanded = [];
  }

  /**
   * 流式中的那条收尾：思考带上用时，给文字的从第一个到最后一个增量；不给文字的（空文字）从开始到收尾这一刻，平常是它结束的那一片
   * 到时，回合在它想完之前停下的是停下时
   */
  function closeStream(turn: Turn): void {
    const open = turn.streaming;
    if (!open) return;
    turn.streaming = undefined;
    if (open.kind === 'reasoning') open.durationMs = (open.text ? turn.lastDelta : Date.now()) - open.at;
    complete(turn, open);
  }

  /**
   * 她在房间里说的一句话定了（成了回复或收起）：其中的 @ 与引用标记换成给界面看的写法（见 marks.ts），不是房间的会话不换。只有 @ 的
   * 当场换好，随后推出的就是；有引用的要读存档，先照原文推出，读到之后按同一个 itemId 再推一次，只换掉客户端已有的。at 是这句话写进
   * 存档的时刻；还没写进的不给，存档里的都在它之前（不拿此刻的时间比：存档的时钟可能走在系统时钟前面）
   */
  function drawText(sessionId: string, item: Said, at = Infinity): void {
    if (!deps.isRoom(sessionId)) return;
    const quoting = hasQuotes(item.text);
    const drawn = drawSaid(deps.memory, sessionId, [{ item, at }]);
    if (!quoting) return;
    drawn.then(
      () => emit(sessionId, 'item/completed', item, { replace: true }),
      err => deps.logger.warn(`会话 ${sessionId} 里她引用的消息没读出来，那句话照原文显示:`, err),
    );
  }

  /**
   * 没成为回复的几条：给了 reason（房间里没发出去）时标出原因；带 pending 的去掉它，正文留原样，房间里的换掉标记（同历史）。交回
   * 有变化、要再推的
   */
  function unsent(turn: Turn, said: Said[], reason?: TextRef): Said[] {
    const changed = said.filter(item => {
      const { text } = item;
      drawText(turn.sessionId, item, turn.landed.get(item.itemId));
      return reason || item.pending || item.text !== text;
    });
    for (const item of changed) {
      if (reason) item.undelivered = { reason };
      delete item.pending;
    }
    return changed;
  }

  /** 收起最近一次工具调用之后说的话：流式中的那条收尾，其余有变化的再推（见 unsent） */
  function dropCandidates(turn: Turn, reason?: TextRef): void {
    const open = turn.streaming;
    const changed = unsent(turn, turn.candidates, reason);
    closeStream(turn);
    for (const said of changed) if (said !== open) complete(turn, said);
    turn.candidates = [];
  }

  function append(turn: Turn, kind: Streamed['kind'], delta: string): void {
    const open = turn.streaming;
    if (open?.kind === kind) {
      open.text += delta;
      turn.lastDelta = Date.now();
      emitDelta(turn.sessionId, open.itemId, delta);
      return;
    }
    closeStream(turn);
    turn.lastDelta = Date.now();
    const base = { itemId: `${turn.turnId}/${++turn.next}`, turnId: turn.turnId, at: turn.lastDelta, text: delta };
    const item: Streamed =
      kind === 'reasoning'
        ? { kind, ...base }
        : {
            kind,
            ...base,
            attachments: [] as Item<'agent-message'>['attachments'],
            ...(turn.structured ? { pending: true as const } : {}),
          };
    produce(turn, item);
    turn.streaming = item;
    if (item.kind === 'agent-message') turn.candidates.push(item);
    else turn.thought = item;
    push(turn, 'item/started', item);
  }

  function message(turn: Turn, text: string): Said {
    return produce(turn, {
      kind: 'agent-message',
      itemId: `${turn.turnId}/${++turn.next}`,
      turnId: turn.turnId,
      at: Date.now(),
      text,
      attachments: [],
    });
  }

  /**
   * 同一版正文可能被思考分开。各段合起来就是发出的正文时保留分段，否则把最后一段换成发出的正文（如解开结构化输出的信封）。
   * 各段都去掉 pending，最后一段带模型与送达结果。没有流式正文时用写下回复时新增的那条，没写下的在这里新增
   */
  function reply(turn: Turn, out: OutgoingMessage): void {
    const open = turn.streaming;
    turn.streaming = undefined;
    const candidates = turn.candidates;
    turn.candidates = [];
    const item = candidates.at(-1) ?? message(turn, out.content);
    if (candidates.map(part => part.text).join('') !== out.content) item.text = out.content;
    drawText(turn.sessionId, item, turn.landed.get(item.itemId));
    delete item.pending;
    if (out.modelInfo) item.model = replyModel(out.modelInfo);
    if (open && open !== item) complete(turn, open);
    for (const discarded of unsent(turn, candidates.slice(0, -1))) complete(turn, discarded);
    complete(turn, item);
    turn.room?.replies.push({ message: out, item });
  }

  /** 平台的送达结果：收下了为 true，没收下（或没有适配器接手、发送出错）回原因。等待被中止或超时为 undefined */
  async function receipt(turn: Turn, { delivery }: OutgoingMessage): Promise<true | TextRef | undefined> {
    if (!delivery) return t('noAdapter');
    turn.receiptWait ??= new AbortController();
    const signal = AbortSignal.any([deps.signal, turn.receiptWait.signal]);
    let result: OutboundDeliveryResult | undefined;
    try {
      result = await awaitDelivery(delivery, signal);
    } catch (err) {
      // 契约要求送达结果一律以 resolve 给出；不守约的适配器以拒绝结算时按没发出处理
      return t('sendFailed', { error: textOf(err) });
    }
    if (!result) return undefined;
    return result.ok || notAccepted(result.error, result);
  }

  /** 等这条消息的送达结果，交给 settle。等着的时候这一轮不算收尾 */
  function awaitReceipt(turn: Turn, out: OutgoingMessage, settle: (result: true | TextRef | undefined) => void): void {
    turn.receipts++;
    void receipt(turn, out).then(result => {
      if (turns.get(turn.turnId) !== turn) return;
      turn.receipts--;
      settle(result);
      prune();
    });
  }

  /** 已收尾、且没有在读历史的快照还要据它判断的回合，不再留着 */
  function prune(): void {
    const floor = Math.min(...pending);
    for (const [turnId, turn] of turns) {
      if (turn.end !== undefined && turn.receipts === 0 && turn.end <= floor) turns.delete(turnId);
    }
  }

  /**
   * 这个会话不进历史的存档消息：属于 open 里的回合（取快照时还没收尾，由在途条目给出），或这个会话里取快照（seq 为 at）
   * 之后才结束、才开始的回合（由推送给出）。别的会话的回合不算：带它的 id 的条目不并进它（见 written）
   */
  function inFlight(sessionId: string, at: number, open: HistoryQuery['open']) {
    return {
      open,
      skip(stored: Message) {
        const turnId = turnOf(stored);
        if (turnId === undefined) return false;
        const turn = turns.get(turnId);
        return open.has(turnId) || (turn?.sessionId === sessionId && (turn.end === undefined || turn.end > at));
      },
    };
  }

  const recordedAt = (turn: Turn) => (turn.end === undefined ? undefined : turn.recorded);

  /** 这个会话还没收尾的回合：在跑，或已结束、还在等平台的送达结果 */
  const unsettledOf = (sessionId: string) =>
    [...turns.values()].filter(turn => turn.sessionId === sessionId && (turn.end === undefined || turn.receipts > 0));

  /** 这几轮的回合条目与她的输出的位置（见 Place）；并进这几轮的别的条目（提问、通知等）不在这里，取条目的时刻 */
  const turnPlaces = (open: readonly Turn[]) =>
    open.flatMap(turn => [
      [turn.turnId, [turn.recorded ?? Infinity, 1]] as const,
      ...[...turn.landed].map(([itemId, stamp]) => [itemId, [stamp, 0]] as const),
      ...turn.unlanded.map(itemId => [itemId, [Infinity, 0]] as const),
    ]);

  /**
   * 压缩线：压缩实际发生在用量占窗口的这个比例，由会话的自动压缩线与裁剪预算算出（见 api-memory 的 compressionLine）；
   * 不知道窗口（为 0）时算不出，给自动压缩线本身
   */
  const withCompressAt = (sessionId: string, { item, platform }: { item: Item<'usage'>; platform: string }) => {
    const compressAt = deps.compressAt(sessionId, platform);
    return compressAt === undefined
      ? item
      : {
          ...item,
          compressAt: item.contextWindow > 0 ? compressionLine(item, compressAt) / item.contextWindow : compressAt,
        };
  };

  const rewindItem = (turns: CheckpointTurn[]): Item<'rewind'> => ({
    kind: 'rewind',
    itemId: 'rewind',
    at: Date.now(),
    turns,
  });

  const planItem = (entries: TodoItem[]): Item<'plan'> => ({
    kind: 'plan',
    itemId: 'plan',
    turnId: current()?.turnId,
    at: Date.now(),
    entries,
  });

  // ───────── 回合 ─────────

  /**
   * agent:turn:before：回合开始，推出回合条目，带这一轮的来源（开轮那条输入的 source，真人消息开的没有）；structured 是这一轮的回复
   * 经不经结构化输出。回的 run 在这一轮的异步上下文里跑回合（其中的回复与定稿校验归到这一轮），end 收尾
   */
  function begin(turnId: string, sessionId: string, source: string | undefined, structured: boolean) {
    const item: Item<'turn'> = { kind: 'turn', itemId: turnId, turnId, at: Date.now(), source };
    const turn: Turn = {
      turnId,
      sessionId,
      room: deps.isRoom(sessionId) ? { replies: [], sent: new Map() } : undefined,
      structured,
      receipts: 0,
      item,
      items: new Map([[turnId, item]]),
      unlanded: [],
      landed: new Map(),
      next: 0,
      replied: 0,
      lastDelta: 0,
      candidates: [],
    };
    turns.set(turnId, turn);
    emitNew(sessionId, 'item/started', item);
    return {
      run: <T>(fn: () => Promise<T>) => scope.run(turn, fn),
      end: () => end(turn),
    };
  }

  /**
   * 回合结束：房间里没回复就收尾的，说过的话标出原因；生成了却没有执行的调用收尾（回合被停下、被打断的落成 aborted，其余失败）；
   * 推回合的结局；房间里的回复等平台的送达结果
   */
  function end(turn: Turn): void {
    // 被下游拦下的一轮没有结局：她没开口
    const outcome = turn.outcome ?? 'silent';
    dropCandidates(turn, turn.room && outcome !== 'replied' ? UNSENT[outcome] : undefined);
    for (const item of turn.items.values()) {
      if (item.kind !== 'tool-call' || item.status !== 'generating') continue;
      item.status = outcome === 'aborted' || outcome === 'interrupted' ? 'aborted' : 'failed';
      item.notExecuted = true;
      complete(turn, item);
    }
    turn.item.outcome = outcome;
    complete(turn, turn.item);
    turn.end = seq;
    turn.room?.replies.forEach(({ message: out, item: replyItem }) => {
      awaitReceipt(turn, out, result => {
        if (result === true || result === undefined) return;
        replyItem.undelivered = { reason: result };
        complete(turn, replyItem);
      });
    });
    prune();
  }

  // ───────── 事件 ─────────

  function stream(chunk: StreamChunkMessage): void {
    const turn = live(chunk.turnId);
    if (!turn) return;
    if (chunk.reasoningDelta) append(turn, 'reasoning', chunk.reasoningDelta);
    // 不给文字的思考：开始时开一条空文字的思考，结束时收尾
    if (chunk.hiddenReasoning === 'start') append(turn, 'reasoning', '');
    if (chunk.hiddenReasoning === 'end') closeStream(turn);
    if (chunk.contentDelta) append(turn, 'agent-message', chunk.contentDelta);
    if (chunk.toolCallProgress) generating(turn, chunk.toolCallProgress);
    if (chunk.rejected !== undefined) rejected(turn, chunk.rejected);
    // 这次模型调用里思考用的 token：只在这次调用只推过一段思考时推，记在最近的一段思考上（就是那一段），已收尾的再推一次
    const { thought } = turn;
    if (chunk.reasoningTokens !== undefined && thought) {
      thought.tokens = chunk.reasoningTokens;
      if (thought !== turn.streaming) complete(turn, thought);
    }
    if (!chunk.done) return;
    closeStream(turn);
    // 达到工具调用上限：这一轮输出的最后一条，与她这一步一起落定
    if (chunk.toolLimitReached) notice(turn, { topic: 'tool-limit', text: t('toolLimit'), canContinue: true });
  }

  function notice(turn: Turn, fields: Pick<Item<'notice'>, 'topic' | 'text' | 'canContinue'>) {
    const item = produce(turn, {
      kind: 'notice',
      itemId: `${turn.turnId}/${++turn.next}`,
      turnId: turn.turnId,
      at: Date.now(),
      attachments: [],
      ...fields,
    });
    complete(turn, item);
  }

  /**
   * 这一版没过定稿校验（见 ContentSegment 的 rejected）：房间里说了话的标「没有发出」与原因，什么也没说的另出一条通知；之后说的
   * 是新的一版
   */
  function rejected(turn: Turn, reason: string | TextRef): void {
    if (turn.room && turn.candidates.length === 0) {
      notice(turn, { topic: REJECTED_TOPIC, text: rejectedEmpty(reason) });
    }
    dropCandidates(turn, turn.room ? unsentRejected(reason) : undefined);
  }

  /**
   * 模型正在生成一个工具调用的参数：有了工具名就出卡，之后的进度不再推。之前说的话仍是候选的回复（这次调用可能不执行，
   * 如达到工具调用上限），交给工具服务时才收起
   */
  function generating(turn: Turn, { callId, name }: NonNullable<StreamChunkMessage['toolCallProgress']>): void {
    if (!name || turn.items.has(callId)) return;
    const item = produce(turn, {
      kind: 'tool-call',
      itemId: callId,
      turnId: turn.turnId,
      at: Date.now(),
      name,
      args: {},
      status: 'generating',
      ...(deps.declared(turn.sessionId, name)?.lookup ? { lookup: true } : {}),
    });
    push(turn, 'item/started', item);
  }

  function tool(info: ToolExecuteMessage): void {
    const turn = live(info.turnId);
    if (!turn) return;
    if (info.phase !== 'end') {
      // 工具调用之前说的话不是回复：agent 只把最后的回复交给平台，房间里它们没有发进群。
      // 生成参数时、排着时出过的卡由这一条换掉，位置不变
      dropCandidates(turn, turn.room ? BEFORE_TOOL_UNSENT : undefined);
      const tool = deps.declared(turn.sessionId, info.toolName);
      const display = resolveDisplay(tool?.display, info.args);
      const queued = info.phase === 'queued';
      const item = produce(turn, {
        kind: 'tool-call',
        itemId: info.callId,
        turnId: turn.turnId,
        at: Date.now(),
        name: info.toolName,
        args: info.args,
        status: queued ? 'queued' : 'running',
        ...(display ? { display } : {}),
        batch: `${turn.turnId}/${turn.replied}`,
        ...(tool?.lookup ? { lookup: true } : {}),
        ...(tool?.background && !queued ? { canBackground: true } : {}),
      });
      push(turn, 'item/started', item);
      // 调用写下之后才出的卡（没报生成进度的调用）推出后落在调用那一条处，执行当中写进存档的条目排在它之后
      if (turn.issued !== undefined) land(turn, turn.issued);
      return;
    }
    const item = turn.items.get(info.callId);
    if (item?.kind !== 'tool-call') return;
    // 回合停止时还没结束的保持原状；退出码已由 toolMetadata 取好
    if (item.status !== 'aborted') {
      const exitCode = item.display?.kind === 'command' ? item.display.exitCode : undefined;
      item.status = endedStatus(info.result ?? '', exitCode, item.settlement);
    }
    item.result = info.result;
    item.durationMs = Date.now() - item.at;
    delete item.canBackground;
    complete(turn, item);
    const sent = turn.room?.sent.get(info.callId);
    if (!sent) return;
    awaitReceipt(turn, sent, result => {
      if (result !== true) return;
      item.sentToRoom = true;
      complete(turn, item);
    });
  }

  function toolOutput(chunk: ToolOutputMessage): void {
    const turn = live(chunk.turnId);
    const item = turn?.items.get(chunk.callId);
    if (!turn || item?.kind !== 'tool-call' || item.status !== 'running') return;
    item.output = (item.output ?? '') + chunk.text;
    emitDelta(turn.sessionId, item.itemId, chunk.text);
  }

  /** 这次调用的工具卡所在的一批（batch）；在跑的回合里没有它的工具卡时没有 */
  function batchOf({ turnId, callId }: Pick<Approval, 'turnId' | 'callId'>): string | undefined {
    const item = turnId === undefined || callId === undefined ? undefined : live(turnId)?.items.get(callId);
    return item?.kind === 'tool-call' ? item.batch : undefined;
  }

  /**
   * 审批推出或结算，工具卡跟着再推一次：推出时挂上它的 id，结算时带上怎样结算的（发起时就结算、没推出的同样）；
   * 没批准就结算的，状态是 denied，工具返回时再按结果定一次（见 endedStatus）；已经返回的（转到后台之后才问的）照原样。结算随工具
   * 结果落库（见 toolMetadata）
   */
  function approval(card: Pick<Approval, 'id' | 'turnId' | 'callId'>, settlement?: ApprovalSettlement): void {
    const turn = card.turnId === undefined ? undefined : live(card.turnId);
    const item = card.callId === undefined ? undefined : turn?.items.get(card.callId);
    if (!turn || item?.kind !== 'tool-call') return;
    item.approvalId = card.id;
    if (settlement) {
      item.settlement = settlementItem(settlement, deps.isOwner);
      if (settlement.state !== 'approved' && item.status === 'running') {
        item.status = 'denied';
        delete item.canBackground;
      }
    } else {
      // 同一调用可能先请求读取文件，再请求对外发布。新卡只显示自己的处理结果。
      delete item.settlement;
    }
    push(turn, 'item/started', item);
  }

  /**
   * agent:tool:after：这次工具结果落库时要带的元数据，历史据此还原工具卡：审批的结算（approval），房间里经它发出、
   * 平台已收下的消息（sentToRoom），回合停止时这次调用还没结束（aborted，stopped 为工具返回时回合的中止信号已触发，
   * 工具卡同时落成 aborted），命令的退出码（exitCode），命令写在定义里的工具当时的命令（command：定义改了、撤了之后历史
   * 照样是当时跑的那条；取自参数的命令随参数落库，不另记），这次调用转到了后台时的任务 id（backgroundTask，工具卡同时带上
   * taskId）。工具卡的展示换成带结果解析的（命令的退出码、改文件的起始行）。退出码在这里取：agent 等这个钩子执行完毕才把
   * 过长的结果截断，截断后的结果不再是 JSON。改文件的起始行不进元数据：带起始行的结果是很短的 JSON（路径、说明与行号），
   * 到不了截断的长度，历史从落库的结果取得出同一行；真被截断的，历史里那张卡只是没有行号。送达结果只取已经到了的：发消息的
   * 工具都等过确认，没等到的不再等
   */
  async function toolMetadata(
    turnId: string,
    callId: string,
    stopped: boolean,
    result: string,
    taskId: string | undefined,
  ): Promise<Record<string, unknown>> {
    const turn = live(turnId);
    const item = turn?.items.get(callId);
    if (!turn || item?.kind !== 'tool-call') return {};
    const metadata: Record<string, unknown> = {};
    if (stopped) {
      item.status = 'aborted';
      metadata.aborted = true;
    }
    if (taskId !== undefined) {
      item.taskId = taskId;
      metadata.backgroundTask = taskId;
    }
    const spec = deps.declared(turn.sessionId, item.name)?.display;
    const display = resolveDisplay(spec, item.args, result);
    if (display) item.display = display;
    if (display?.kind === 'command' && display.exitCode !== undefined) metadata.exitCode = display.exitCode;
    if (spec?.kind === 'command' && 'command' in spec) metadata.command = spec.command;
    if (item.approvalId && item.settlement) metadata.approval = { id: item.approvalId, ...item.settlement };
    const delivery = turn.room?.sent.get(callId)?.delivery;
    if (delivery && (await awaitDelivery(delivery, undefined, 0).catch(() => undefined))?.ok) {
      metadata.sentToRoom = true;
    }
    return metadata;
  }

  /** agent:llm:after：模型回了一次，之后交给工具服务的调用是它发出的一批 */
  function modelReplied(): void {
    const turn = current();
    if (turn) turn.replied++;
  }

  /** agent:reply:before：一版回复定稿校验。之后若重试，新的一版另起一条 */
  function replyCheck(): void {
    const turn = current();
    if (turn) closeStream(turn);
  }

  /** 她的外发：回复与它的送达结果；不是她发的外发送达记进存档时才出现（见 written） */
  function outbound(out: OutgoingMessage): void {
    const running = current();
    const turn = running?.sessionId === out.sessionId ? running : undefined;
    if (out.callId) turn?.room?.sent.set(out.callId, out);
    // 她发的只有附件的消息落库后按存档推送
    if (out.source !== 'agent' || !out.content.trim()) return;
    if (turn) reply(turn, out);
    else {
      const item: Said = {
        kind: 'agent-message',
        itemId: `out/${crypto.randomUUID()}`,
        at: Date.now(),
        text: out.content,
        attachments: [],
      };
      drawText(out.sessionId, item);
      emitNew(out.sessionId, 'item/completed', item);
    }
  }

  /**
   * 存档写下了一条（message-archive:written）。她这一轮的产出（这一步带调用的回复与各次的结果、回复与回合记录，schema-message 的 TurnRecord）：
   * 这一轮还没写进聊天记录的输出落定在它的时间戳；提问、通知、她与插件发出的附件、不是她回复的外发推成条目，带这个会话的回合 id、
   * 这一轮还没收尾的并进这一轮
   */
  function written(sessionId: string, stored: Message): void {
    const at = stored.timestamp ?? 0;
    const seen = writtenAt.get(sessionId);
    // 早于这个会话已写下的（一到就记下的那一条被删掉之后在它到的位置另记的）：按收到的先后排不出历史的次序，重新取快照
    if (seen && at < seen.last) {
      resync(sessionId);
      return;
    }
    writtenAt.set(sessionId, { first: seen?.first ?? at, last: at });
    const turnId = turnOf(stored);
    const turn = turnId === undefined ? undefined : turns.get(turnId);
    const ours = turn?.sessionId === sessionId;
    if (ours) {
      const record = recordedTurn(stored);
      if (record || isOutput(stored)) {
        if (stored.role === 'assistant' && !stored.toolCalls?.length) {
          const visible = stored.metadata?.[WellKnownMetadataKeys.VisibleContent];
          // 无流式正文时在写下回复时就占好位置，避免发出前的其他消息排到它前面。结构化回复还保留原始信封。
          if (turn.candidates.length === 0) {
            const said = message(turn, typeof visible === 'string' ? visible : (stored.content ?? ''));
            turn.candidates.push(said);
            push(turn, 'item/started', said);
          }
          const last = turn.candidates.at(-1);
          if (last && typeof visible === 'string') last.raw = stored.content ?? '';
        }
        land(turn, at);
        turn.issued = stored.role === 'assistant' && stored.toolCalls?.length ? at : undefined;
        if (record) {
          turn.recorded = at;
          turn.item.model = record.model;
          turn.item.unfinishedRequest = record.unfinishedRequest;
        }
        return;
      }
    }
    const item = archivedItem(stored, itemContext(sessionId));
    if (!item) return;
    if (ours && (turn.end === undefined || turn.receipts > 0)) turn.items.set(item.itemId, item);
    emitNew(sessionId, 'item/completed', item);
  }

  /**
   * 落了库的消息换成了新的样子（memory:messages-rewritten 的图片描述写回，入站记成最终的样子时的 inbound:message:archived）：
   * 按同一个 itemId 重推，标明只换掉客户端已有的；这一轮还没收尾、已并进它的一并换掉
   */
  function rewritten(sessionId: string, messages: readonly Message[]): void {
    const context = itemContext(sessionId);
    for (const stored of messages) {
      const item = archivedItem(stored, context);
      if (!item) continue;
      const turn = item.turnId === undefined ? undefined : turns.get(item.turnId);
      if (turn?.sessionId === sessionId && turn.items.has(item.itemId)) turn.items.set(item.itemId, item);
      emit(sessionId, 'item/completed', item, { replace: true });
    }
  }

  function plan(sessionId: string, entries: TodoItem[]): void {
    emit(sessionId, 'item/completed', planItem(entries));
  }

  /** 检查点变化或订阅接替在途读取时，取这个会话能回滚的回合，只推最后发起的一份 */
  async function rewind(sessionId: string): Promise<CheckpointTurn[]> {
    if (!deps.checkpoint.present) {
      rewindReads.delete(sessionId);
      return [];
    }
    const read = ++rewindRead;
    rewindReads.set(sessionId, read);
    let turns: CheckpointTurn[] | undefined;
    try {
      turns = await deps.checkpoint.use.turns(sessionId);
      return turns;
    } finally {
      if (rewindReads.get(sessionId) === read) {
        rewindReads.delete(sessionId);
        if (turns) emit(sessionId, 'item/completed', rewindItem(turns));
      }
    }
  }

  /**
   * agent:queue 报的这个会话等着的输入（见 api-agent），整份替换。各条写说话人、给人看的那句（宿主通知与平台事件合成的入站取
   * 它们的文字对象，同时间线上的通知；提问取发言人的话，去掉随它转发来的聊天记录与它带的附件的占位）与附件个数
   */
  function queue(sessionId: string, waiting: readonly IncomingMessage[]): void {
    const entries = waiting.map(message => ({
      speaker: speaker(message),
      text: message.hostNotice?.text ?? message.text ?? spokenText(message.content, message.forwards, counted(message)),
      attachments: message.attachments?.length ?? 0,
    }));
    const item: Item<'queue'> = { kind: 'queue', itemId: 'queue', at: Date.now(), entries };
    if (entries.length > 0) queues.set(sessionId, item);
    else queues.delete(sessionId);
    emit(sessionId, 'item/completed', item);
  }

  function usage(event: TokenUsageEvent): void {
    const item: Item<'usage'> = {
      kind: 'usage',
      itemId: 'usage',
      turnId: event.turnId,
      at: Date.now(),
      contextWindow: event.contextWindow,
      maxTokens: event.maxTokens,
      tokenBudget: event.tokenBudget,
      used: event.used,
      usageRatio: event.usageRatio,
      parts: event.parts,
    };
    const latest = { item, platform: event.platform };
    usages.set(event.sessionId, latest);
    emit(event.sessionId, 'item/completed', withCompressAt(event.sessionId, latest));
  }

  /**
   * session:step：会话里的一步画成一条通知，从开始推到结束，结束时换成结果那一句。在某一轮里、这一轮报出结局之前开始的（如开这一轮
   * 的输入的识别）算这一轮的条目，与它的思考、工具调用排在一起；报出结局之后才开始的（回合结束时起头的后台工作，如压缩）与不在
   * 回合里开始的不挂回合。本插件在 agent:turn:after 调 next 之前记下结局：里层的中间件、外层的中间件在 next 返回之后开始的，
   * 都在这之后
   */
  function step({ sessionId, stepId, kind, status, text }: SessionStepMessage): void {
    if (status === 'start') {
      const running = current();
      const turn = running?.sessionId === sessionId && running.outcome === undefined ? running : undefined;
      const item: Item<'notice'> = {
        kind: 'notice',
        itemId: `step/${stepId}`,
        ...(turn ? { turnId: turn.turnId } : {}),
        at: Date.now(),
        topic: kind,
        text,
        attachments: [],
        step: 'running',
      };
      const step = { item, after: writtenAt.get(sessionId)?.last ?? null };
      const open = steps.get(sessionId);
      if (open) open.set(stepId, step);
      else steps.set(sessionId, new Map([[stepId, step]]));
      emitNew(sessionId, 'item/started', item);
      return;
    }
    const open = steps.get(sessionId);
    const item = open?.get(stepId)?.item;
    if (!open || !item) return;
    open.delete(stepId);
    if (open.size === 0) steps.delete(sessionId);
    item.text = text;
    item.step = 'ended';
    emit(sessionId, 'item/completed', item);
  }

  /** 历史改写后，有人订阅的会话按上次用量的平台请 agent 重报。无人订阅时丢弃用量，等订阅后再请求 */
  function staleUsage(sessionId: string, subscribed: boolean): void {
    if (!subscribed) return void usages.delete(sessionId);
    const latest = usages.get(sessionId);
    if (latest) deps.requestUsage(sessionId, latest.platform);
  }

  function resync(sessionId: string): void {
    deps.notify(sessionId, 'session/resync', { sessionId, epoch, seq: ++seq });
  }

  /** 回滚、清空历史或删会话后，丢弃这轮条目和迟到的回执。 */
  function discard(turn: Turn): void {
    turns.delete(turn.turnId);
    turn.receiptWait?.abort();
  }

  function clearHistory(sessionId: string | undefined): void {
    for (const turn of turns.values()) {
      if (turn.end === undefined || (sessionId !== undefined && turn.sessionId !== sessionId)) continue;
      discard(turn);
    }
  }

  function forget(sessionId: string): void {
    clearHistory(sessionId);
    usages.delete(sessionId);
    rewindReads.delete(sessionId);
    queues.delete(sessionId);
    steps.delete(sessionId);
    writtenAt.delete(sessionId);
  }

  const isRunning = (sessionId: string) =>
    [...turns.values()].some(turn => turn.sessionId === sessionId && turn.end === undefined);

  /** 这几条存档消息里 owner 发的提问的文字（同提问条目的文字），空行连起来；没有时没有 */
  function ownerPrompt(sessionId: string, messages: readonly Message[]): string | undefined {
    const context = itemContext(sessionId);
    const asked = messages.flatMap(message => {
      const item = archivedItem(message, context);
      return item?.kind === 'user-message' && item.speaker.owner && item.text ? [item.text] : [];
    });
    return asked.join('\n\n') || undefined;
  }

  // ───────── 方法 ─────────

  async function subscribe(
    sessionId: string,
    env: Readonly<Record<string, string>> | undefined,
    conn: ServerConnection,
    afterReply: (action: () => void) => void,
  ): Promise<SessionMethodResult<'session/subscribe'>> {
    const info = deps.requireSession(sessionId);
    // 环境只收 owner 的连接报的：它代替的是 owner 的登录环境，别人能报就能改 owner 那一轮命令的 PATH
    const { platform, userId } = conn.peer.identity;
    if (env && deps.reach.present && deps.isOwner(platform, userId)) deps.reach.use.reportEnv(sessionId, env);
    // 同一拍取定 seq、抄下还没收尾的回合的条目、登记订阅：之后的推送都排在快照后面
    const at = seq;
    const usage = usages.get(sessionId);
    const open = unsettledOf(sessionId);
    const streaming = open.flatMap(turn => (turn.streaming ? [turn.streaming.itemId] : []));
    const running = [...(steps.get(sessionId)?.values() ?? [])];
    const inProgress = structuredClone(running.map(({ item }) => item));
    const extras = structuredClone(
      [usage && withCompressAt(sessionId, usage), queues.get(sessionId)].filter(item => item !== undefined),
    );
    const approvals = structuredClone(deps.approvalsOf(sessionId));
    // 读历史期间这些回合可能收尾、被清掉，按此刻抄下的回合排除它们的存档
    const shown = new Map<string, { recorded?: number; items: SessionItem[] }>();
    for (const turn of open) {
      shown.set(turn.turnId, { recorded: recordedAt(turn), items: structuredClone([...turn.items.values()]) });
    }
    const { release, cancel } = conn.subscribe(sessionId);
    pending.push(at);
    try {
      const marks: PageMarks = { stamps: [] };
      // 接替在途的推送读取，快照与已经订阅的连接共用这一份。
      const [refreshed, history] = await Promise.all([
        rewindReads.has(sessionId) ? rewind(sessionId) : undefined,
        readPage(sessionId, { limit: HISTORY_PAGE, ...inFlight(sessionId, at, shown) }, marks),
      ]);
      for (const turn of open) if (!shown.has(turn.turnId)) discard(turn);
      const entries = (await (deps.todoList.present ? deps.todoList.use.get(sessionId) : undefined)) ?? [];
      const rewindable = refreshed ?? (deps.checkpoint.present ? await deps.checkpoint.use.turns(sessionId) : []);
      // 同一 id 删后建回的记录也不接收这次快照。
      deps.requireSession(sessionId, info);
      // 读快照期间也可能收到更新的写入，不能把已交出的位置往前移。
      const seen = writtenAt.get(sessionId);
      let last = -Infinity;
      for (const stamp of marks.stamps) last = Math.max(last, stamp);
      if (last > (seen?.last ?? -Infinity)) writtenAt.set(sessionId, { first: seen?.first, last });
      afterReply(() => {
        release();
        if (!usage) deps.requestUsage(sessionId, conn.peer.identity.platform);
      });
      // 她各步输出与回合条目落没落定取到读完历史为止：读的期间写下的在历史里，按这期间落没落定排。写进了聊天记录的取条目的时刻
      // （记下的时间戳），在做的步骤按出现时写下的最后一条（见 Place）
      const places = new Map<string, Place>([
        ...turnPlaces(open),
        ...running.map(({ item, after }) => [item.itemId, placeAfter(sessionId, after)] as const),
      ]);
      const placeOf = (item: SessionItem): Place => places.get(item.itemId) ?? [item.at, 0];
      // 页首落在一轮中间（这一轮长过定界的上限）时这一轮拆在两页里：位置在页首之前的条目不给，留给往前翻的一页按同样的位置给出
      // （见 session/history）。按位置切：她一步的几条落定在写下这一步的那一条，与存档里同在那一条
      const head: Place = [marks.head ?? -Infinity, 0];
      const ongoing = [...shown.values()].flatMap(turn => turn.items).filter(item => compare(placeOf(item), head) >= 0);
      return {
        epoch,
        seq: at,
        session: deps.summarize(info),
        items: [
          ...merge(history.items, marks.stamps, [...ongoing, ...inProgress], placeOf),
          ...extras,
          ...(entries.length > 0 ? [planItem(entries)] : []),
          ...(rewindable.length > 0 ? [rewindItem(rewindable)] : []),
        ],
        approvals,
        streaming: streaming.filter(itemId => ongoing.some(item => item.itemId === itemId)),
        before: history.before,
      };
    } catch (err) {
      cancel();
      deps.requireSession(sessionId, info);
      throw err;
    } finally {
      pending.splice(pending.indexOf(at), 1);
      prune();
    }
  }

  const handlers: Pick<MethodHandlers, 'session/subscribe' | 'session/unsubscribe' | 'session/history'> = {
    'session/subscribe': ({ sessionId, env }, conn, request) => subscribe(sessionId, env, conn, request.afterReply),
    'session/unsubscribe': ({ sessionId }, conn) => {
      conn.unsubscribe(sessionId);
      return {};
    },
    'session/history': async ({ sessionId, before, limit }) => {
      const info = deps.requireSession(sessionId);
      const open = unsettledOf(sessionId);
      const shown = new Map(open.map(turn => [turn.turnId, { recorded: recordedAt(turn) }]));
      try {
        const marks: PageMarks = { stamps: [] };
        const page = await readPage(
          sessionId,
          { before, limit: limit ?? HISTORY_PAGE, ...inFlight(sessionId, seq, shown) },
          marks,
        );
        if (marks.tail === undefined) return page;
        // 带 before 的一页在快照的页首之前：在途回合位置在这一页的页首与 before 那一条之间的条目同快照取自实时记录（见 subscribe），
        // 与之后再推的同一个 itemId。交回时才序列化，交回之前推来、客户端还没有它而丢掉的变化都在这一页里
        const places = new Map<string, Place>(turnPlaces(open));
        const placeOf = (item: SessionItem): Place => places.get(item.itemId) ?? [item.at, 0];
        const head: Place = [marks.head ?? -Infinity, 0];
        const tail: Place = [marks.tail, 0];
        const ongoing = open
          .filter(turn => shown.has(turn.turnId))
          .flatMap(turn => [...turn.items.values()])
          .filter(item => compare(placeOf(item), head) >= 0 && compare(placeOf(item), tail) < 0);
        return { ...page, items: merge(page.items, marks.stamps, ongoing, placeOf) };
      } finally {
        deps.requireSession(sessionId, info);
      }
    },
  };

  return {
    handlers,
    isRunning,
    ownerPrompt,
    begin,
    /** agent:turn:after：记下这一轮的结局，收尾时用 */
    outcome: (turnId: string, outcome: Outcome) => {
      const turn = live(turnId);
      if (!turn) return false;
      turn.outcome = outcome;
      return true;
    },
    stream,
    tool,
    toolOutput,
    batchOf,
    approval,
    toolMetadata,
    modelReplied,
    replyCheck,
    outbound,
    written,
    rewritten,
    plan,
    rewind,
    queue,
    usage,
    usageSessions: () => usages.keys(),
    staleUsage,
    step,
    resync,
    clearHistory,
    forget,
  };
}
