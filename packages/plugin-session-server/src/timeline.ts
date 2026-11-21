// ════════════════════════════════════════════════════════════
// 会话的时间线：订阅与快照、条目推送、历史。
//
// 在途回合的条目由 agent 的事件实时拼出：回合开始（带这一轮的来源）与结束、流式的思考与正文、工具调用与它的输出、她的回复。
// 工具卡在模型生成参数时就出现（流式的生成进度带着这次调用的 callId），开始执行时转为 running；生成了却没有执行的
// 在回合结束时收尾。回合被停止时还没结束的调用（工具返回时回合的中止信号已触发）落成 aborted，之后工具返回什么都不改。
// 落了库才有的条目（提问、通知、她发出的附件）按存档推送，与历史归并出同一个 itemId；带这个会话的回合 id 的（进了这一轮的提问与
// 通知、回合里发出的附件）在这一轮还没收尾时并进这一轮，快照的历史跳过它、由在途条目给出，别的会话的回合 id 不算。不是她发的外发消息（指令回复、
// 宿主提示、插件发的附件）推成通知：文字一条、每个附件各一条，与送达之后记进存档的几条在历史里还原的相同，带文字对象（text）
// 时给出它而不是 content，由连接按读者渲染；时间线自己的固定句（工具调用上限、没发出的原因）取本插件的字典，平台给的
// 送达原因原样作参数。会话里的一步（session:step，如识别附件、压缩）画成一条通知，文字由报的一方给，带 step（在做、做完）。
// 排着、还没记进聊天记录的输入按 agent:queue 记下每个会话最近的一份，整份推成 queue 条目（列着的这段时间它们不在存档里）。
// 快照 = 已收尾回合的历史，按时间并上还没收尾的回合已产出的条目与在做的步骤 + 会话当前的计划、用量与排着的输入 + 未结的审批。推送带 epoch
// （每次启动换一个）与 seq（这次启动内递增），客户端丢掉 seq 不大于快照的推送。审批本身经连接级推送送达，工具卡上只挂它的 id。
//
// 回合结束之后还在等平台送达结果的，也算没收尾：迟到的结果按实时条目的 itemId 推出，这段时间里订阅的快照
// 照样给出实时条目，两边对得上。存档里另有记录：回复没收下的由适配器记投递失败，经工具发出、收下了的、审批的结算、
// 回合停止时还没结束的、命令的退出码与转到后台的任务 id 在工具结果落库前写进它的元数据（toolMetadata），
// 历史据此标出同样的结局。
//
// 快照的历史要等读存档，读的同时回合照常推进。在途回合落了库的消息带 turnId：取快照那一刻还没收尾的回合、
// 之后才结束或开始的回合，它们落库的消息都不进这份快照的历史，由在途条目与之后的推送给出，两边不重复。
// ════════════════════════════════════════════════════════════

import { AsyncLocalStorage } from 'node:async_hooks';
import type { TokenUsageEvent } from '@aalis/api-agent';
import type { Approval, ApprovalSettlement } from '@aalis/api-approval';
import type { HookContextMap } from '@aalis/api-hooks';
import { compressionLine, type MemoryService } from '@aalis/api-memory';
import type { SessionInfo } from '@aalis/api-session-manager';
import type {
  SessionItem,
  SessionMethodResult,
  SessionNotification,
  SessionNotificationParams,
  SessionSummary,
} from '@aalis/api-session-protocol';
import type { TodoItem, TodoListService } from '@aalis/api-todo-list';
import { type ToolExecuteMessage, type ToolOutputMessage, toolFailed } from '@aalis/api-tools';
import type { Logger, ServiceSelection } from '@aalis/core';
import { type TextRef, textOf } from '@aalis/schema-i18n';
import {
  awaitDelivery,
  type IncomingMessage,
  type Message,
  type OutboundDeliveryResult,
  type OutgoingMessage,
  type SessionStepMessage,
  type StreamChunkMessage,
} from '@aalis/schema-message';
import { type MethodHandlers, type ServerConnection, settlementItem } from './connection.js';
import type { DisplayOf } from './display.js';
import {
  archivedItem,
  BEFORE_TOOL_UNSENT,
  HISTORY_PAGE,
  type IsOwner,
  type MergeContext,
  markerTopic,
  notAccepted,
  outboundAttachmentPart,
  RETRIED,
  readHistory,
  replyModel,
  type SignFile,
  spokenText,
  turnOf,
} from './history.js';
import { t } from './texts.js';

type Outcome = HookContextMap['agent:turn:after']['outcome'];
type Item<K extends SessionItem['kind']> = Extract<SessionItem, { kind: K }>;
type Streamed = Item<'agent-message'> | Item<'reasoning'>;

/**
 * 历史与还没收尾的回合的条目按时间并成一段，两边各自的先后不变，同一时刻历史在前：这一轮的输入由在途条目给出，这一轮进行期间
 * 别人说的话在历史里，并起来与实时看到的同序。收尾之后的历史按落库的时刻排，与这里不全同序：她某一步的输出（思考、正文、
 * 工具卡，最后的回复也算）出现之后、这一步落库之前别人说的话，这里排在这一步之后，收尾之后排在它之前（工具调用组等工具执行完毕、
 * 回复等写完才落库）。在做的步骤同样按开始的时刻并进来
 */
function byTime(history: readonly SessionItem[], ongoing: readonly SessionItem[]): SessionItem[] {
  const merged: SessionItem[] = [];
  let next = 0;
  for (const item of history) {
    while (next < ongoing.length && ongoing[next].at < item.at) merged.push(ongoing[next++]);
    merged.push(item);
  }
  return [...merged, ...ongoing.slice(next)];
}

/** 房间里她没回复就收尾的一轮，说过的话按怎么收的尾写原因 */
const UNSENT: Record<Exclude<Outcome, 'replied'>, TextRef> = {
  silent: t('unsentSilent'),
  aborted: t('unsentAborted'),
  error: t('unsentError'),
};

interface Turn {
  turnId: string;
  sessionId: string;
  /** 房间里的回合：她没发出去的话要标出来，经工具发进房间的消息要等平台收下 */
  room: boolean;
  /** 回合结束时的 seq，快照据此判断这一轮落库的消息算不算进历史 */
  end?: number;
  /** 还在等的送达结果数：不为 0 时这一轮结束了也不算收尾 */
  receipts: number;
  /** 回合条目：开始时带这一轮的来源，收尾时带结局 */
  item: Item<'turn'>;
  /** 这一轮已推出的条目（回合条目在最前），按出现的顺序 */
  items: Map<string, SessionItem>;
  next: number;
  /** 正在流式输出的思考或正文 */
  streaming?: Streamed;
  /** 最近一次工具调用之后她说的话：最后一版是回复，之前的是重试丢掉的 */
  candidates: Item<'agent-message'>[];
  outcome?: Outcome;
  /** 房间里她的回复，回合结束时看平台收没收下 */
  replies: Array<{ message: OutgoingMessage; item: Item<'agent-message'> }>;
  /** 工具调用发出的消息：callId → 消息 */
  sent: Map<string, OutgoingMessage>;
}

interface TimelineDeps {
  memory: ServiceSelection<MemoryService>;
  todoList: ServiceSelection<TodoListService>;
  isOwner: IsOwner;
  /** 给某个会话里她发出的文件签发下载句柄 */
  signFile(sessionId: string, uri: string, name: string): string | undefined;
  /** 工具卡的展示 */
  displayOf: DisplayOf;
  requireSession(id: string): SessionInfo;
  summarize(info: SessionInfo): SessionSummary;
  /** 她的话发进房间的会话：房间本身。房间的子会话没有窗口，她在里面说的话不交给平台 */
  isRoom(sessionId: string): boolean;
  /** 会话所在的聊天窗口是多方的（根会话记下的 originChat.multiParty）：输入里的插话按它标出 */
  multiParty(sessionId: string): boolean;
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

export function createTimeline(deps: TimelineDeps) {
  const epoch = crypto.randomUUID();
  let seq = 0;
  /** 在途的回合；已结束的留到不再有快照需要据它判断为止 */
  const turns = new Map<string, Turn>();
  /** 正在读历史的快照各自的 seq */
  const pending: number[] = [];
  /** 每个会话最近一次的用量与它的平台，不含压缩线：压缩线在推送与取快照时现取 */
  const usages = new Map<string, { item: Item<'usage'>; platform: string }>();
  /** 进行中的步骤（session:step），按会话、再按 stepId */
  const steps = new Map<string, Map<string, Item<'notice'>>>();
  /** 每个会话排着的输入（agent:queue 最近一次报的），空了就不留 */
  const queues = new Map<string, Item<'queue'>>();
  /** 回合的异步上下文：她的回复与定稿校验经它认出属于哪一轮 */
  const scope = new AsyncLocalStorage<Turn>();

  const emit = (sessionId: string, method: 'item/started' | 'item/completed', item: SessionItem) =>
    deps.notify(sessionId, method, { sessionId, epoch, seq: ++seq, item });
  const emitDelta = (sessionId: string, itemId: string, text: string) =>
    deps.notify(sessionId, 'item/delta', { sessionId, epoch, seq: ++seq, itemId, text });
  const complete = (turn: Turn, item: SessionItem) => emit(turn.sessionId, 'item/completed', item);
  const signerOf =
    (sessionId: string): SignFile =>
    (uri, name) =>
      deps.signFile(sessionId, uri, name);
  const mergeContext = (sessionId: string): MergeContext => ({
    isOwner: deps.isOwner,
    room: deps.isRoom(sessionId),
    multiParty: deps.multiParty(sessionId),
    signFile: signerOf(sessionId),
    display: deps.displayOf,
  });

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

  function add<T extends SessionItem>(turn: Turn, item: T): T {
    turn.items.set(item.itemId, item);
    return item;
  }

  function closeStream(turn: Turn): void {
    const open = turn.streaming;
    if (!open) return;
    turn.streaming = undefined;
    complete(turn, open);
  }

  /** 收起最近一次工具调用之后说的话：流式中的那条收尾；给了 reason（房间里没发出去）时每条标出原因再推 */
  function dropCandidates(turn: Turn, reason?: TextRef): void {
    const open = turn.streaming;
    if (reason) for (const said of turn.candidates) said.undelivered = { reason };
    closeStream(turn);
    if (reason) for (const said of turn.candidates) if (said !== open) complete(turn, said);
    turn.candidates = [];
  }

  function append(turn: Turn, kind: Streamed['kind'], delta: string): void {
    const open = turn.streaming;
    if (open?.kind === kind) {
      open.text += delta;
      emitDelta(turn.sessionId, open.itemId, delta);
      return;
    }
    closeStream(turn);
    const base = { itemId: `${turn.turnId}/${++turn.next}`, turnId: turn.turnId, at: Date.now(), text: delta };
    const item: Streamed =
      kind === 'reasoning'
        ? { kind, ...base }
        : { kind, ...base, attachments: [] as Item<'agent-message'>['attachments'] };
    add(turn, item);
    turn.streaming = item;
    if (item.kind === 'agent-message') turn.candidates.push(item);
    emit(turn.sessionId, 'item/started', item);
  }

  function message(turn: Turn, text: string): Item<'agent-message'> {
    return add(turn, {
      kind: 'agent-message',
      itemId: `${turn.turnId}/${++turn.next}`,
      turnId: turn.turnId,
      at: Date.now(),
      text,
      attachments: [],
    });
  }

  /** 她这一轮的回复：最后一版流式正文就是它（没有流式输出时新增一条），之前的几版在房间里是重试丢掉的 */
  function reply(turn: Turn, out: OutgoingMessage): void {
    const open = turn.streaming;
    turn.streaming = undefined;
    const candidates = turn.candidates;
    turn.candidates = [];
    const item = candidates.at(-1) ?? message(turn, out.content);
    if (out.modelInfo) item.model = replyModel(out.modelInfo);
    if (open && open !== item) complete(turn, open);
    if (turn.room) {
      for (const discarded of candidates.slice(0, -1)) {
        discarded.undelivered = { reason: RETRIED };
        complete(turn, discarded);
      }
    }
    complete(turn, item);
    if (turn.room) turn.replies.push({ message: out, item });
  }

  /** 平台的送达结果：收下了为 true，没收下（或没有适配器接手、发送出错）回原因；停用前或等满时限还没结果为 undefined */
  async function receipt(out: OutgoingMessage): Promise<true | TextRef | undefined> {
    if (!out.delivery) return t('noAdapter');
    let result: OutboundDeliveryResult | undefined;
    try {
      result = await awaitDelivery(out.delivery, deps.signal);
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
    void receipt(out).then(result => {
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
   * 这个会话不进历史的存档消息：属于 shown 里的回合（取快照时还没收尾，由在途条目给出），或这个会话里取快照（seq 为 at）
   * 之后才结束、才开始的回合（由推送给出）。别的会话的回合不算：带它的 id 的条目不并进它（见 archived）
   */
  const skipFor = (sessionId: string, at: number, shown: ReadonlySet<string>) => (stored: Message) => {
    const turnId = turnOf(stored);
    if (turnId === undefined) return false;
    const turn = turns.get(turnId);
    return shown.has(turnId) || (turn?.sessionId === sessionId && (turn.end === undefined || turn.end > at));
  };

  /** 这个会话还没收尾的回合：在跑，或已结束、还在等平台的送达结果 */
  const unsettledOf = (sessionId: string) =>
    [...turns.values()].filter(turn => turn.sessionId === sessionId && (turn.end === undefined || turn.receipts > 0));

  /**
   * 压缩线：会话的自动压缩线与裁剪预算占窗口的比例中较小的那个，压缩实际在这里发生（见 api-memory 的 compressionLine）；
   * 不知道窗口（为 0）时这个比例算不出，给压缩线本身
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

  const planItem = (entries: TodoItem[]): Item<'plan'> => ({
    kind: 'plan',
    itemId: 'plan',
    turnId: current()?.turnId,
    at: Date.now(),
    entries,
  });

  // ───────── 回合 ─────────

  /**
   * agent:turn:before：回合开始，推出回合条目，带这一轮的来源（开轮那条输入的 source，真人消息开的没有）。回的 run 在这一轮的
   * 异步上下文里跑回合（其中的回复与定稿校验归到这一轮），end 收尾
   */
  function begin(turnId: string, sessionId: string, source: string | undefined) {
    const item: Item<'turn'> = { kind: 'turn', itemId: turnId, turnId, at: Date.now(), source };
    const turn: Turn = {
      turnId,
      sessionId,
      room: deps.isRoom(sessionId),
      receipts: 0,
      item,
      items: new Map([[turnId, item]]),
      next: 0,
      candidates: [],
      replies: [],
      sent: new Map(),
    };
    turns.set(turnId, turn);
    emit(sessionId, 'item/started', item);
    return {
      run: <T>(fn: () => Promise<T>) => scope.run(turn, fn),
      end: () => end(turn),
    };
  }

  /**
   * 回合结束：房间里没回复就收尾的，说过的话标出原因；生成了却没有执行的调用收尾（回合被停止的落成 aborted，其余失败）；
   * 推回合的结局；房间里的回复等平台的送达结果
   */
  function end(turn: Turn): void {
    // 被下游拦下的一轮没有结局：她没开口
    const outcome = turn.outcome ?? 'silent';
    dropCandidates(turn, turn.room && outcome !== 'replied' ? UNSENT[outcome] : undefined);
    for (const item of turn.items.values()) {
      if (item.kind !== 'tool-call' || item.status !== 'generating') continue;
      item.status = outcome === 'aborted' ? 'aborted' : 'failed';
      item.notExecuted = true;
      complete(turn, item);
    }
    turn.item.outcome = outcome;
    complete(turn, turn.item);
    turn.end = seq;
    for (const { message: out, item: replyItem } of turn.replies) {
      awaitReceipt(turn, out, result => {
        if (result === true || result === undefined) return;
        replyItem.undelivered = { reason: result };
        complete(turn, replyItem);
      });
    }
    prune();
  }

  // ───────── 事件 ─────────

  function stream(chunk: StreamChunkMessage): void {
    const turn = live(chunk.turnId);
    if (!turn) return;
    if (chunk.reasoningDelta) append(turn, 'reasoning', chunk.reasoningDelta);
    if (chunk.contentDelta) append(turn, 'agent-message', chunk.contentDelta);
    if (chunk.toolCallProgress) generating(turn, chunk.toolCallProgress);
    if (!chunk.done) return;
    closeStream(turn);
    if (chunk.toolLimitReached) {
      const notice = add(turn, {
        kind: 'notice',
        itemId: `${turn.turnId}/${++turn.next}`,
        turnId: turn.turnId,
        at: Date.now(),
        topic: 'tool-limit',
        text: t('toolLimit'),
        attachments: [],
        canContinue: true,
      });
      complete(turn, notice);
    }
  }

  /**
   * 模型正在生成一个工具调用的参数：有了工具名就出卡，之后的进度不再推。之前说的话仍是候选的回复（这次调用可能不执行，
   * 如达到工具调用上限），开始执行时才收起
   */
  function generating(turn: Turn, { callId, name }: NonNullable<StreamChunkMessage['toolCallProgress']>): void {
    if (!name || turn.items.has(callId)) return;
    const item = add(turn, {
      kind: 'tool-call',
      itemId: callId,
      turnId: turn.turnId,
      at: Date.now(),
      name,
      args: {},
      status: 'generating',
    });
    emit(turn.sessionId, 'item/started', item);
  }

  function tool(info: ToolExecuteMessage): void {
    const turn = live(info.turnId);
    if (!turn) return;
    if (info.phase === 'start') {
      // 工具调用之前说的话不是回复：agent 只把最后的回复交给平台，房间里它们没有发进群。
      // 生成参数时出过的卡由这一条换掉，位置不变
      dropCandidates(turn, turn.room ? BEFORE_TOOL_UNSENT : undefined);
      const display = deps.displayOf(info.toolName, info.args);
      const item = add(turn, {
        kind: 'tool-call',
        itemId: info.callId,
        turnId: turn.turnId,
        at: Date.now(),
        name: info.toolName,
        args: info.args,
        status: 'running',
        ...(display ? { display } : {}),
      });
      emit(turn.sessionId, 'item/started', item);
      return;
    }
    const item = turn.items.get(info.callId);
    if (item?.kind !== 'tool-call') return;
    // 没批准的、回合停止时还没结束的保持原状；退出码已由 toolMetadata 取好
    if (item.status === 'running') {
      const exitCode = item.display?.kind === 'command' ? item.display.exitCode : undefined;
      item.status = toolFailed(info.result ?? '', exitCode) ? 'failed' : 'completed';
    }
    item.result = info.result;
    item.durationMs = Date.now() - item.at;
    complete(turn, item);
    const sent = turn.room ? turn.sent.get(info.callId) : undefined;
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

  /**
   * 审批推出或结算，工具卡跟着再推一次：推出时挂上它的 id，结算时带上怎样结算的（发起时就结算、没推出的同样）；
   * 没批准就结算的，状态是 denied。结算随工具结果落库（见 toolMetadata）
   */
  function approval(card: Pick<Approval, 'id' | 'turnId' | 'callId'>, settlement?: ApprovalSettlement): void {
    const turn = card.turnId === undefined ? undefined : live(card.turnId);
    const item = card.callId === undefined ? undefined : turn?.items.get(card.callId);
    if (!turn || item?.kind !== 'tool-call') return;
    item.approvalId = card.id;
    if (settlement) {
      item.settlement = settlementItem(settlement, deps.isOwner);
      if (settlement.state !== 'approved') item.status = 'denied';
    }
    emit(turn.sessionId, 'item/started', item);
  }

  /**
   * agent:tool:after：这次工具结果落库时要带的元数据，历史据此还原工具卡：审批的结算（approval），房间里经它发出、
   * 平台已收下的消息（sentToRoom），回合停止时这次调用还没结束（aborted，stopped 为工具返回时回合的中止信号已触发，
   * 工具卡同时落成 aborted），命令的退出码（exitCode，工具卡的展示同时带上），这次调用转到了后台时的任务 id
   * （backgroundTask，工具卡同时带上 taskId）。退出码在这里取：agent 等这个钩子执行完毕才把过长的结果截断，截断后的结果
   * 不再是 JSON。送达结果只取已经到了的：发消息的工具都等过确认，没等到的不再等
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
    const display = deps.displayOf(item.name, item.args, result);
    if (display?.kind === 'command' && display.exitCode !== undefined) {
      item.display = display;
      metadata.exitCode = display.exitCode;
    }
    if (item.approvalId && item.settlement) metadata.approval = { id: item.approvalId, ...item.settlement };
    const delivery = turn.room ? turn.sent.get(callId)?.delivery : undefined;
    if (delivery && (await awaitDelivery(delivery, undefined, 0).catch(() => undefined))?.ok) {
      metadata.sentToRoom = true;
    }
    return metadata;
  }

  /** agent:reply:before：一版回复定稿校验。之后若重试，新的一版另起一条 */
  function replyCheck(): void {
    const turn = current();
    if (turn) closeStream(turn);
  }

  function outbound(out: OutgoingMessage): void {
    const running = current();
    const turn = running?.sessionId === out.sessionId ? running : undefined;
    if (turn && out.callId) turn.sent.set(out.callId, out);
    if (out.source === 'agent') {
      // 她发的只有附件的消息落库后按存档推送
      if (!out.content.trim()) return;
      if (turn) reply(turn, out);
      else {
        const itemId = `out/${crypto.randomUUID()}`;
        emit(out.sessionId, 'item/completed', {
          kind: 'agent-message',
          itemId,
          at: Date.now(),
          text: out.content,
          attachments: [],
        });
      }
      return;
    }
    // 不是她发的：文字一条、每个附件各一条通知，字段同 history 的 archivedItem 由存档的几条还原的
    const sign = signerOf(out.sessionId);
    const parts = [
      ...(out.content.trim() ? [{ text: out.text ?? out.content, attachments: [] }] : []),
      ...(out.attachments ?? []).map(att => outboundAttachmentPart(att, sign)),
    ];
    for (const part of parts) {
      const notice: Item<'notice'> = {
        kind: 'notice',
        itemId: turn ? `${turn.turnId}/${++turn.next}` : `out/${crypto.randomUUID()}`,
        turnId: turn?.turnId,
        at: Date.now(),
        topic: markerTopic(out.source),
        ...part,
      };
      if (turn) complete(turn, add(turn, notice));
      else emit(out.sessionId, 'item/completed', notice);
    }
  }

  /** 落了库的提问、通知与她发出的附件；带这个会话的回合 id、这一轮还没收尾的并进这一轮 */
  function archived(sessionId: string, stored: Message): void {
    const item = archivedItem(stored, mergeContext(sessionId));
    if (!item) return;
    const turn = item.turnId === undefined ? undefined : turns.get(item.turnId);
    if (turn?.sessionId === sessionId && (turn.end === undefined || turn.receipts > 0)) add(turn, item);
    emit(sessionId, 'item/completed', item);
  }

  function plan(sessionId: string, entries: TodoItem[]): void {
    emit(sessionId, 'item/completed', planItem(entries));
  }

  /**
   * agent:queue 报的这个会话等着的输入（见 api-agent），整份替换。各条写说话人、给人看的那句（宿主通知与平台事件合成的入站取
   * 它们的文字对象，同时间线上的通知；提问取发言人的话，去掉随它转发来的聊天记录的占位）与附件个数
   */
  function queue(sessionId: string, waiting: readonly IncomingMessage[]): void {
    const entries = waiting.map(message => ({
      speaker: speaker(message),
      text: message.hostNotice?.text ?? message.text ?? spokenText(message.content, message.forwards),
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
      const open = steps.get(sessionId);
      if (open) open.set(stepId, item);
      else steps.set(sessionId, new Map([[stepId, item]]));
      emit(sessionId, 'item/started', item);
      return;
    }
    const open = steps.get(sessionId);
    const item = open?.get(stepId);
    if (!open || !item) return;
    open.delete(stepId);
    if (open.size === 0) steps.delete(sessionId);
    item.text = text;
    item.step = 'ended';
    emit(sessionId, 'item/completed', item);
  }

  function resync(sessionId: string): void {
    deps.notify(sessionId, 'session/resync', { sessionId, epoch, seq: ++seq });
  }

  function forget(sessionId: string): void {
    usages.delete(sessionId);
    queues.delete(sessionId);
    steps.delete(sessionId);
  }

  const isRunning = (sessionId: string) =>
    [...turns.values()].some(turn => turn.sessionId === sessionId && turn.end === undefined);

  // ───────── 方法 ─────────

  async function subscribe(
    sessionId: string,
    conn: ServerConnection,
    afterReply: (action: () => void) => void,
  ): Promise<SessionMethodResult<'session/subscribe'>> {
    const info = deps.requireSession(sessionId);
    // 同一拍取定 seq、抄下还没收尾的回合的条目、登记订阅：之后的推送都排在快照后面
    const at = seq;
    const usage = usages.get(sessionId);
    const open = unsettledOf(sessionId);
    const ongoing = structuredClone(open.flatMap(turn => [...turn.items.values()]));
    const inProgress = structuredClone([...(steps.get(sessionId)?.values() ?? [])]);
    const extras = structuredClone(
      [usage && withCompressAt(sessionId, usage), queues.get(sessionId)].filter(item => item !== undefined),
    );
    const approvals = structuredClone(deps.approvalsOf(sessionId));
    // 读历史期间这些回合可能收尾、被清掉，按此刻抄下的回合排除它们的存档
    const shown = new Set(open.map(turn => turn.turnId));
    const { release, cancel } = conn.subscribe(sessionId);
    pending.push(at);
    try {
      const history = await readHistory(
        deps.memory.use,
        sessionId,
        { limit: HISTORY_PAGE, skip: skipFor(sessionId, at, shown) },
        mergeContext(sessionId),
        deps.logger,
      );
      const entries = (await (deps.todoList.present ? deps.todoList.use.get(sessionId) : undefined)) ?? [];
      afterReply(() => {
        release();
        if (!usage) deps.requestUsage(sessionId, conn.peer.identity.platform);
      });
      return {
        epoch,
        seq: at,
        session: deps.summarize(info),
        items: [
          ...byTime(byTime(history.items, ongoing), inProgress),
          ...extras,
          ...(entries.length > 0 ? [planItem(entries)] : []),
        ],
        approvals,
        before: history.before,
      };
    } catch (err) {
      cancel();
      throw err;
    } finally {
      pending.splice(pending.indexOf(at), 1);
      prune();
    }
  }

  const handlers: Pick<MethodHandlers, 'session/subscribe' | 'session/unsubscribe' | 'session/history'> = {
    'session/subscribe': ({ sessionId }, conn, request) => subscribe(sessionId, conn, request.afterReply),
    'session/unsubscribe': ({ sessionId }, conn) => {
      conn.unsubscribe(sessionId);
      return {};
    },
    'session/history': ({ sessionId, before, limit }) => {
      deps.requireSession(sessionId);
      const shown = new Set(unsettledOf(sessionId).map(turn => turn.turnId));
      return readHistory(
        deps.memory.use,
        sessionId,
        { before, limit: limit ?? HISTORY_PAGE, skip: skipFor(sessionId, seq, shown) },
        mergeContext(sessionId),
        deps.logger,
      );
    },
  };

  return {
    handlers,
    isRunning,
    begin,
    /** agent:turn:after：记下这一轮的结局，收尾时用 */
    outcome: (turnId: string, outcome: Outcome) => {
      const turn = live(turnId);
      if (turn) turn.outcome = outcome;
    },
    stream,
    tool,
    toolOutput,
    approval,
    toolMetadata,
    replyCheck,
    outbound,
    archived,
    plan,
    queue,
    usage,
    step,
    resync,
    forget,
  };
}
