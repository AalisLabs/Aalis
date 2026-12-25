// ============================================================
// session-queue.ts — 通道：每个会话同一时刻最多一轮在跑
//
// 一个会话里三样东西：在跑的一轮、等候的（按入队先后，各标能不能插进在跑的这一轮）、放掉的。
// 输入一到就交给通道。会话空闲时由它开一轮，逐条处理是这一轮的第一步；别的当场开始处理、进等候的。被丢掉的（中间件丢掉、处理出错）撤出。
// 真人消息（不带 source）到时由真人消息开的一轮在跑，按这个会话「新消息进来的方式」：插进这一轮（每次调用模型之前取走处理完的，按入队
// 先后，前面一条还没处理完时后面的等它）、排到它之后、停下它并排到队首。一轮结束后取队首：是真人消息时等着的真人消息一起开下一轮，是带来源
// 的注入时只开它。开下一轮的是这一批里入队最早那条的调用，回合跑在它的异步上下文里（注入方据此认出自己那一轮）。
// 停一轮可以连同等候的一起放掉；放掉的在这一轮收尾时由 agent 按先后归档，agent 在一个会话里的写入因此不交错。清消息历史与删会话时放掉的
// 作废、不归档。关闭（停机）之后到的由 agent 照到的样子记下。按住的会话（清消息历史期间）到的等放开再交。
// 等候的集合（等候的里处理完的，加上从那里进了在跑的一轮、还没归档的）变了时报给 onWaiting。
// ============================================================

import type { AgentService } from '@aalis/api-agent';
import { peopleOf } from '@aalis/api-authority';
import { type IncomingMessage, onePerson } from '@aalis/schema-message';

/** 一条交给了通道、等着落定的输入 */
interface Entry {
  /** 交给通道时的那一条；逐条处理留下它时换成处理后的 */
  message: IncomingMessage;
  /** 入队序号：批内与插入都按它排 */
  readonly seq: number;
  /** 能插进在跑的这一轮：它不再收输入时为假 */
  joins: boolean;
  /** 从等候的里进了在跑的一轮、还没归档：接着列在等候的集合里 */
  entering?: boolean;
  /** 轮到它开轮时交出那一轮；它所在的一轮结束、或它被放掉、撤出时交出 undefined，agent 停下时放掉的（left）交出 'returned' */
  wake?: (turn: Turn | 'returned' | undefined) => void;
  /** agent 停下时放掉的 */
  left?: boolean;
  /** 开始逐条处理；开始过、作废了的没有 */
  start?: () => void;
  /** 逐条处理的结局：留下为真，被丢掉、出错或作废为假；还没有结局时没有 */
  kept?: boolean;
  /** 有了结局时落定 */
  readonly prepared: Promise<void>;
  /** 落定 prepared */
  readonly conclude: () => void;
}

/** 在跑的一轮 */
export interface Turn {
  readonly sessionId: string;
  readonly turnId: string;
  readonly controller: AbortController;
  /** 由真人消息开：只有这样的一轮收插进来的真人消息 */
  readonly human: boolean;
  /** 由排着的输入开，上一轮也跑了（它们是那一轮进行期间到的） */
  readonly queued: boolean;
  /** 开轮的这一批，按入队先后：各条是开轮那一刻的样子（由排着的输入开时，已经处理完的是处理后的那一条） */
  readonly batch: readonly IncomingMessage[];
  /** 停下它的原因，只给日志 */
  reason?: string;
  /** 停下它的人：有人停时才有 */
  stoppedBy?: StopOptions['by'];
  /** 是 agent 停下时（停机、重载、停用）被停下的：结局记成被打断，不是被停下 */
  interrupted?: boolean;
  /** 开轮这一批作废了（见 {@link SessionQueues.discard}）：还没归档的不归档 */
  discarded?: boolean;
}

export type StopOptions = NonNullable<Parameters<AgentService['abort']>[1]>;

/** 通道里一轮的状态 */
interface Running {
  readonly turn: Turn;
  /** 开轮的这一批：这一轮的第一步等它们的逐条处理（见 {@link SessionQueues.opened}） */
  readonly batch: readonly Entry[];
  /** 进了这一轮的输入（开轮的与插进来的，被丢掉的撤出）：这一轮落定时一起落定 */
  readonly members: Entry[];
  /** 这一轮开出时到了 agent 的输入的先后号已经数到几（见 {@link SessionQueues.arrived}）：比它大的是这一轮开出之后才到的 */
  readonly horizon: number;
  /** 还收输入：最后一次模型调用返回最后的回复之后、被停下之后、或这一轮收尾时为假 */
  accepting: boolean;
  /** 这一轮已经收尾（不再停得下） */
  ended: boolean;
  /** 这一轮落定（release）时落定 */
  readonly done: Promise<void>;
  readonly resolve: () => void;
}

/** 一个会话的通道 */
interface Channel {
  running?: Running;
  /** 等候的，按入队先后（打断这一轮的那一条在最前） */
  queue: Entry[];
  /** 放掉、由 agent 在这一轮收尾时处理的，按先后：只往末尾添，agent 处理完一条从头上撤一条 */
  readonly dropped: Entry[];
}

/** 一条输入交给通道之后去哪：开轮、待插入、排队，或放掉（已关闭时，要归档） */
type Placement =
  | { route: 'open'; turn: Turn }
  | { route: 'join' | 'queue'; ready: Promise<Turn | 'returned' | undefined> }
  | { route: 'drop' };

const bySeq = (a: Entry, b: Entry) => a.seq - b.seq;

export class SessionQueues {
  readonly #channels = new Map<string, Channel>();
  /** 按住的范围：sessions 不给即全部会话，放开时 released 落定 */
  readonly #holds = new Set<{ readonly sessions?: ReadonlySet<string>; readonly released: Promise<void> }>();
  #seq = 0;
  /** 实例独有的键，展开拷贝带着到达序号，换了通道实例不沿用。 */
  readonly #arrival = Symbol('aalis.agent.arrival');
  #arrived = 0;
  #closed = false;

  constructor(private readonly onWaiting: (sessionId: string, waiting: readonly IncomingMessage[]) => void) {}

  /**
   * 按住这些会话（不给即全部会话），直到调用返回的函数：这期间到的输入等 {@link held} 落定，放开之后再交给通道。清消息历史
   * 用它：停下在跑的一轮到清完之间到的输入不开轮、不被清掉，清完照常处理
   */
  hold(sessionIds?: readonly string[]): () => void {
    let release!: () => void;
    const hold = { sessions: sessionIds && new Set(sessionIds), released: new Promise<void>(r => (release = r)) };
    this.#holds.add(hold);
    // 等待者恢复前才撤下入口，交接期间新到的输入也排在同一条 Promise 上。
    void hold.released.then(() => this.#holds.delete(hold));
    return () => {
      // 先让 clearing 的调用方完成这次交接，紧接着发起的清理也能在入口复查前按住会话。
      queueMicrotask(release);
    };
  }

  /** 交出一次放开的 Promise，调用方恢复执行时同步复查是否仍被按住。 */
  held(sessionId: string): Promise<void> | undefined {
    for (const { sessions, released } of this.#holds) if (!sessions || sessions.has(sessionId)) return released;
  }

  /**
   * 一条输入到了 agent：入站在判定要不要回之前交来，之后才交给通道（还在判定里、排在同一个会话前一条后面时晚交）。给它记一个先后号，
   * {@link place} 据此认它是不是在跑的一轮开出之后才到的
   */
  arrived(message: IncomingMessage): void {
    Object.assign(message, { [this.#arrival]: ++this.#arrived });
  }

  /**
   * 交一条刚到的输入，prepare 是它的逐条处理：交出处理后的那一条，被丢掉时没有，抛错同被丢掉。已关闭时放掉（由调用方记下）；会话空闲时
   * 由这次调用开轮（见 {@link opened}）。在跑的一轮由真人消息开、这条也是真人消息时按 whileBusy：join 在这一轮还收输入时插入；interrupt
   * 排到队首、由它开下一轮，这一轮还停得下的先停下它（停下它的人按这条输入算：恰好一个人时是他）；其余排队。queue 与 interrupt 只对这一轮
   * 开出之后才到 agent 的话起作用，开出之前就到了（{@link arrived}）、交进通道晚的照 join 走。排着的 ready 在它所在的一轮结束、或被放掉、
   * 撤出时交出 undefined（agent 停下时放掉的交出 'returned'），轮到它开轮时交出那一轮
   */
  place(
    message: IncomingMessage,
    whileBusy: 'join' | 'queue' | 'interrupt',
    prepare: () => Promise<IncomingMessage | undefined>,
  ): Placement {
    if (this.#closed) return { route: 'drop' };
    const channel = this.#channelOf(message.sessionId);
    let conclude!: () => void;
    const prepared = new Promise<void>(resolve => (conclude = resolve));
    const entry: Entry = { message, seq: ++this.#seq, joins: false, prepared, conclude };
    entry.start = () => {
      entry.start = undefined;
      prepare().then(
        processed => this.#prepared(entry, processed),
        () => this.#prepared(entry, undefined),
      );
    };
    const { running } = channel;
    if (!running) return { route: 'open', turn: this.#open(channel, [entry], false) };
    const ready = new Promise<Turn | 'returned' | undefined>(resolve => (entry.wake = resolve));
    entry.start();
    const human = running.turn.human && !message.source;
    const arrival = (message as IncomingMessage & Record<symbol, number | undefined>)[this.#arrival];
    const late = arrival === undefined || arrival > running.horizon;
    const interrupts = human && whileBusy === 'interrupt' && late;
    entry.joins = human && running.accepting && (whileBusy === 'join' || !late);
    if (interrupts) {
      this.stop(message.sessionId, { reason: '新消息打断', by: onePerson(peopleOf(message)) });
      channel.queue.unshift(entry);
    } else channel.queue.push(entry);
    return { route: entry.joins ? 'join' : 'queue', ready };
  }

  /**
   * 这一轮的第一步：开轮这一批的逐条处理都有了结局时落定（会话空闲时开的一轮，开轮那一条的处理这时才开始），按批内先后交出
   * 处理后的各条，被丢掉、出错或作废的那几项没有
   */
  async opened(turn: Turn): Promise<Array<IncomingMessage | undefined>> {
    const running = this.#channels.get(turn.sessionId)?.running;
    if (running?.turn !== turn) return [];
    for (const entry of running.batch) entry.start?.();
    await Promise.all(running.batch.map(entry => entry.prepared));
    return running.batch.map(entry => (entry.kept ? entry.message : undefined));
  }

  /** 取能插进这一轮、处理完、ready 认了的输入（按入队先后，取到第一条还没处理完或 ready 不认的为止），它们随之进了这一轮 */
  take(turn: Turn, ready: (message: IncomingMessage) => boolean): IncomingMessage[] {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn) return [];
    const joining = channel.queue.filter(entry => entry.joins);
    const pending = joining.findIndex(entry => entry.kept === undefined || !ready(entry.message));
    const taken = pending < 0 ? joining : joining.slice(0, pending);
    for (const entry of taken) entry.entering = true;
    channel.queue = channel.queue.filter(entry => !entry.entering);
    running.members.push(...taken);
    return taken.map(entry => entry.message);
  }

  /** 进了这一轮的这一条归档了：不再列在等候的集合里。按对象认，agent 归档的就是 {@link opened} 与 {@link take} 交出的那一条 */
  archived(message: IncomingMessage): void {
    const channel = this.#channels.get(message.sessionId);
    const entry = channel?.running?.members.find(each => each.entering && each.message === message);
    if (!channel || !entry) return;
    entry.entering = false;
    this.#report(message.sessionId, channel);
  }

  /** 能插进这一轮、还没取走的输入（按入队先后） */
  joining(turn: Turn): IncomingMessage[] {
    const channel = this.#channels.get(turn.sessionId);
    if (channel?.running?.turn !== turn) return [];
    return channel.queue.filter(entry => entry.joins).map(entry => entry.message);
  }

  /** 这一轮不再收输入：还没插进去的接着排队 */
  close(turn: Turn): void {
    this.#close(turn, false);
  }

  #close(turn: Turn, finish: boolean): Channel | undefined {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn) return;
    running.accepting = false;
    for (const entry of channel.queue) entry.joins = false;
    if (finish) running.ended = true;
    return channel;
  }

  /**
   * 停下这个会话在跑的一轮（turnId 给了而对不上时什么也不停）：它不再收输入，等候的与之后到的开下一轮；queued 为真时连同等候的一起放掉。
   * by 是停下它的人；interrupted 为真时（agent 停下时）这一轮记成被打断。返回是否停下了在跑的一轮
   */
  stop(
    sessionId: string,
    { turnId, queued, reason, by, interrupted }: StopOptions & { interrupted?: boolean } = {},
  ): boolean {
    const channel = this.#channels.get(sessionId);
    if (turnId !== undefined && channel?.running?.turn.turnId !== turnId) return false;
    const running = this.#stoppable(channel);
    if (running) {
      running.turn.reason = reason;
      running.turn.stoppedBy = by;
      running.turn.interrupted = interrupted;
      running.turn.controller.abort();
    }
    const drop = queued && channel && channel.queue.length > 0;
    if (drop) {
      for (const entry of channel.queue) entry.left = interrupted;
      channel.dropped.push(...channel.queue.splice(0).sort(bySeq));
    }
    if (running) this.close(running.turn);
    if (drop) this.#report(sessionId, channel);
    return running !== undefined;
  }

  /**
   * 清消息历史、删会话时用：停下这些会话在跑的一轮，它的输入与等候的、放掉的里还没归档的都作废，不归档、不等它们的逐条处理；各会话在跑的
   * 一轮都落定时返回
   */
  async discard(sessionIds: readonly string[], reason: string): Promise<void> {
    for (const sessionId of sessionIds) {
      this.stop(sessionId, { queued: true, reason });
      const channel = this.#channels.get(sessionId);
      if (!channel?.running) continue;
      const { turn, members } = channel.running;
      turn.discarded = true;
      const listed = members.some(entry => entry.entering);
      for (const entry of [...members, ...channel.dropped]) {
        entry.start = undefined;
        entry.kept = false;
        entry.entering = false;
        entry.conclude();
      }
      if (listed) this.#report(sessionId, channel);
    }
    await Promise.all(sessionIds.map(sessionId => this.settled(sessionId)));
  }

  /** 这个会话在跑、还停得下的那一轮里的输入（开轮的与插进来的，按进入先后；等候的不算）；没有这样的一轮时没有 */
  inputs(sessionId: string): IncomingMessage[] | undefined {
    return this.#stoppable(this.#channels.get(sessionId))?.members.map(entry => entry.message);
  }

  /** 终态开始提交，不再接受停止。通道仍等写入、外发与收尾结束才放行。 */
  finish(turn: Turn): void {
    this.#close(turn, true);
  }

  /**
   * 这一轮收尾：不再收输入、不再停得下。返回这期间放掉的（按先后），agent 照这个先后逐条等 prepared（交出处理后的那一条；被丢掉、出错或
   * 作废的交出 undefined，不归档）、归档、调 settle。left 是 agent 停下时放掉的。处理期间又放掉的下一次再取，取空了再 {@link release}
   */
  drain(turn: Turn): Array<{
    message: IncomingMessage;
    left?: boolean;
    prepared: () => Promise<IncomingMessage | undefined>;
    settle: () => void;
  }> {
    const channel = this.#close(turn, true);
    if (!channel) return [];
    return channel.dropped.map(entry => ({
      message: entry.message,
      left: entry.left,
      prepared: () => entry.prepared.then(() => (entry.kept ? entry.message : undefined)),
      settle: () => {
        channel.dropped.shift();
        entry.wake!(entry.left ? 'returned' : undefined);
      },
    }));
  }

  /**
   * 这一轮落定：进了这一轮的输入随之落定，取下一批开下一轮（交给这一批里入队最早那条的调用）。ran 是这一轮跑了没有：被拦下、
   * 开轮的一批全被丢掉或作废的没跑，什么也没留下，下一批不算它进行期间到的
   */
  release(turn: Turn, ran: boolean): void {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn) return;
    for (const entry of running.members) entry.wake?.(undefined);
    // 这一轮里还没归档的（被拦下的一轮里的）随这一轮落定移出等候的集合
    const left = running.members.some(entry => entry.entering);
    channel.running = undefined;
    running.resolve();
    const { queue } = channel;
    if (queue.length === 0) {
      this.#channels.delete(turn.sessionId);
      if (left) this.#report(turn.sessionId, channel);
      return;
    }
    const [head] = queue;
    const opens = (entry: Entry) => (head.message.source ? entry === head : !entry.message.source);
    const batch = queue.filter(opens).sort(bySeq);
    channel.queue = queue.filter(entry => !opens(entry));
    const next = this.#open(channel, batch, ran);
    // 这一批里已经处理完的本来就列着，接着列到归档
    for (const entry of batch) entry.entering = entry.kept;
    if (left) this.#report(turn.sessionId, channel);
    batch[0].wake!(next);
    batch[0].wake = undefined;
  }

  /** 这个会话此刻在跑的那一轮的结束信号；空闲时没有 */
  settled(sessionId: string): Promise<void> | undefined {
    return this.#channels.get(sessionId)?.running?.done;
  }

  /** 关闭（停机）：之后到的一律放掉；停下全部在跑的一轮（记成被打断）、放掉全部排队项，等它们与还按着的清理都落定 */
  async shutdown(): Promise<void> {
    this.#closed = true;
    const sessions = this.sessions();
    for (const sessionId of sessions) this.stop(sessionId, { queued: true, reason: '停机', interrupted: true });
    // 重载后接手的实例不知道这里还在清，先开的一轮会被一起清掉
    await Promise.all([
      ...sessions.map(sessionId => this.settled(sessionId)),
      ...Array.from(this.#holds, ({ released }) => released),
    ]);
  }

  /** 有在跑的一轮的会话（排着输入的会话一定有在跑的一轮：一轮落定时当场交出下一批） */
  sessions(): string[] {
    return [...this.#channels.keys()];
  }

  /** 这个会话在跑、还没收尾也没被停下的那一轮 */
  #stoppable(channel: Channel | undefined): Running | undefined {
    const running = channel?.running;
    return running && !running.ended && !running.turn.controller.signal.aborted ? running : undefined;
  }

  #channelOf(sessionId: string): Channel {
    let channel = this.#channels.get(sessionId);
    if (!channel) {
      channel = { queue: [], dropped: [] };
      this.#channels.set(sessionId, channel);
    }
    return channel;
  }

  #open(channel: Channel, batch: Entry[], queued: boolean): Turn {
    const [first] = batch;
    const turn: Turn = {
      sessionId: first.message.sessionId,
      turnId: crypto.randomUUID(),
      controller: new AbortController(),
      human: !first.message.source,
      queued,
      batch: batch.map(entry => entry.message),
    };
    let resolve!: () => void;
    const done = new Promise<void>(r => (resolve = r));
    channel.running = {
      turn,
      batch,
      members: [...batch],
      horizon: this.#arrived,
      accepting: true,
      ended: false,
      done,
      resolve,
    };
    return turn;
  }

  /**
   * 一条的逐条处理做完：留下的换成处理后的那一条（还在等候的，这时列进等候的集合）；被丢掉、出错的从等候的或所在的一轮里撤出，它的调用
   * 随即返回（由它跑这一轮的那一条除外）。已经作废的不改
   */
  #prepared(entry: Entry, processed: IncomingMessage | undefined): void {
    if (entry.kept !== undefined) return;
    const { sessionId } = entry.message;
    const channel = this.#channels.get(sessionId);
    entry.kept = processed !== undefined;
    entry.conclude();
    if (processed) {
      entry.message = processed;
      if (channel?.queue.includes(entry)) this.#report(sessionId, channel);
      return;
    }
    for (const list of [channel?.queue, channel?.running?.members]) {
      const at = list?.indexOf(entry) ?? -1;
      if (at >= 0) list?.splice(at, 1);
    }
    entry.wake?.(undefined);
  }

  /** 报这个会话等候的集合，按入队先后 */
  #report(sessionId: string, { queue, running }: Channel): void {
    const entering = running?.members.filter(entry => entry.entering) ?? [];
    const waiting = [...queue.filter(entry => entry.kept), ...entering].sort(bySeq);
    this.onWaiting(
      sessionId,
      waiting.map(entry => entry.message),
    );
  }
}
