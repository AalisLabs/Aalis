// ============================================================
// session-queue.ts — 通道：每个会话同一时刻最多一轮在跑
//
// 真人消息（不带 source）到时由真人消息开的一轮在跑，按这个会话「新消息进来的方式」分三种：插进这一轮（它还收输入时；这一轮
// 在每次调用模型之前取走待插入的）、排到它之后、停下它并排到队首（与停一轮同一条路）。后两种只对这一轮开出之后才到的话
// 起作用，先到而进通道晚的照插进这一轮的走法。其余的、插不进的排队；一轮结束
// 后取队首：队首是真人消息时队里的真人消息一起开下一轮，队首是带来源的注入时只开它。开下一轮的是这一批里入队最早那条的调用，
// 回合跑在它的异步上下文里（注入方据此认出自己那一轮），其余各条等这一轮结束。停一轮可以连同排队与待插入的一起放掉；放掉的
// 在这个会话在跑的一轮落定之后由 agent 按先后归档（要归档的才归档），agent 在一个会话里的写入因此不交错。一轮被停下即不再收
// 输入。关闭（停机）之后入队的以放掉落定（要归档）。按住的会话（清消息历史期间）要交给通道的输入等放开再交。等候的集合（排队
// 与待插入的）变了时报给 onWaiting。
// ============================================================

import { actorOf } from '@aalis/api-authority';
import type { IncomingMessage } from '@aalis/schema-message';

/** 一条已过逐条处理、等着落定的输入 */
interface Entry {
  readonly message: IncomingMessage;
  /** 入队序号：批内与插入都按它排 */
  readonly seq: number;
  /** 轮到它开轮时交出那一轮；它所在的一轮结束、或它被放掉时交出 undefined */
  readonly wake: (turn: Turn | undefined) => void;
}

/** 在跑的一轮 */
export interface Turn {
  readonly sessionId: string;
  readonly turnId: string;
  readonly controller: AbortController;
  /** 由真人消息开：只有这样的一轮收插进来的真人消息 */
  readonly human: boolean;
  /** 由排着的输入开（它们是上一轮进行期间到的） */
  readonly queued: boolean;
  /** 开轮的这一批，按入队先后 */
  readonly batch: readonly IncomingMessage[];
  /** 停下它的原因，只给日志 */
  reason?: string;
  /** 停下它的人：有人停时才有 */
  stoppedBy?: StoppedBy;
}

/** 停下一轮的人，与入站的授权身份同一形状 */
export type StoppedBy = NonNullable<IncomingMessage['actor']>;

/** 通道里一轮的状态 */
interface Running {
  readonly turn: Turn;
  /** 进了这一轮的输入（开轮的与插进来的）：这一轮落定时一起落定 */
  readonly members: Entry[];
  /**
   * 这一轮开出时已经到了的输入里最大的到达序号：开轮的这一批，与那一刻还在逐条处理的（见 {@link SessionQueues.arriving}）。
   * 序号比它大的是这一轮开出之后才到的
   */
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
  /** 排队的，按入队先后（转为排队的待插入与打断了一轮的那一条排在队首） */
  queue: Entry[];
  /** 待插入的：等在跑的一轮下一次调用模型之前取 */
  joining: Entry[];
  /** 放掉、等在跑的一轮落定之后由 agent 处理的 */
  dropped: Array<{ entry: Entry; archive: boolean }>;
}

/** 一条输入交给通道之后去哪：开轮、待插入、排队，或放掉（已关闭时，要归档） */
export type Placement =
  | { route: 'open'; turn: Turn }
  | { route: 'join' | 'queue'; ready: Promise<Turn | undefined> }
  | { route: 'drop' };

const bySeq = (a: Entry, b: Entry) => a.seq - b.seq;

export class SessionQueues {
  readonly #channels = new Map<string, Channel>();
  /** 各会话已经到了、还在逐条处理（没交给通道）的输入的到达序号 */
  readonly #arriving = new Map<string, number[]>();
  /** 按住的范围：sessions 不给即全部会话，放开时 released 落定 */
  readonly #holds = new Set<{ readonly sessions?: ReadonlySet<string>; readonly released: Promise<void> }>();
  #seq = 0;
  #closed = false;

  constructor(private readonly onWaiting: (sessionId: string, waiting: readonly IncomingMessage[]) => void) {}

  /**
   * 按住这些会话（不给即全部会话），直到调用返回的函数：这期间要交给通道的输入在 {@link held} 等着，放开之后再交。清消息历史
   * 用它：停下在跑的一轮到清完之间到的输入不开轮、不被清掉，清完照常处理
   */
  hold(sessionIds?: readonly string[]): () => void {
    let release!: () => void;
    const hold = { sessions: sessionIds && new Set(sessionIds), released: new Promise<void>(r => (release = r)) };
    this.#holds.add(hold);
    return () => {
      this.#holds.delete(hold);
      release();
    };
  }

  /** 这个会话被按住时等到放开（几处同时按住的等到都放开）；没按住的立即落定 */
  async held(sessionId: string): Promise<void> {
    const covering = () => [...this.#holds].find(({ sessions }) => !sessions || sessions.has(sessionId));
    for (let hold = covering(); hold; hold = covering()) await hold.released;
  }

  /**
   * 一条输入到了、开始逐条处理（等附件落盘或识别、被按住）：这期间开出的一轮把它算作已经到了的。返回的函数在它交给通道
   * 之前、或不交了的时候调，调几次都行（只有第一次算：同一个会话里序号相同的另一条不被它带走，网关重载后序号从头计，
   * 会有相同的）。没有到达序号的不记
   */
  arriving(sessionId: string, arrival: number | undefined): () => void {
    if (arrival === undefined) return () => {};
    const pending = this.#arriving.get(sessionId) ?? [];
    this.#arriving.set(sessionId, pending);
    pending.push(arrival);
    let listed = true;
    return () => {
      if (!listed) return;
      listed = false;
      pending.splice(pending.indexOf(arrival), 1);
      if (pending.length === 0 && this.#arriving.get(sessionId) === pending) this.#arriving.delete(sessionId);
    };
  }

  /**
   * 交一条已过逐条处理的输入。已关闭时放掉（要归档）；会话空闲时由这次调用开轮；在跑的一轮由真人消息开、这条也是真人消息时
   * 按 whileBusy：join 在这一轮还收输入时待插入；queue 排队；interrupt 把这条排到队首、由它开下一轮（先排着的注入在它之后；
   * 不然先开的是注入那一轮，而它不被打断），这一轮还停得下的先停下它（同 {@link stop}，停下它的人是这条输入的授权身份）。
   * queue 与 interrupt 只对这一轮开出之后才到的话起作用：到达序号不比这一轮开出时已经到了的大的（先到、逐条处理慢或等过
   * 触发判定的，如带附件的），是先说的话晚进了通道，照 join 走；没有到达序号的当作刚到。其余排队。待插入与排队的 ready 在它
   * 所在的一轮结束、或被放掉时交出 undefined，轮到它开轮时交出那一轮
   */
  place(message: IncomingMessage, whileBusy: 'join' | 'queue' | 'interrupt'): Placement {
    if (this.#closed) return { route: 'drop' };
    const channel = this.#channelOf(message.sessionId);
    let wake!: Entry['wake'];
    const ready = new Promise<Turn | undefined>(resolve => (wake = resolve));
    const entry: Entry = { message, seq: ++this.#seq, wake };
    const { running } = channel;
    if (!running) return { route: 'open', turn: this.#open(channel, [entry], false) };
    const human = running.turn.human && !message.source;
    const { arrival } = message;
    // 这条是在这一轮开出之后才到的；没有序号的当作刚到
    const late = arrival === undefined || arrival > running.horizon;
    const interrupts = human && whileBusy === 'interrupt' && late;
    const route = human && running.accepting && (whileBusy === 'join' || !late) ? 'join' : 'queue';
    if (interrupts) {
      this.stop(message.sessionId, { reason: '新消息打断', by: actorOf(message), archive: true });
      channel.queue.unshift(entry);
    } else (route === 'join' ? channel.joining : channel.queue).push(entry);
    this.#report(message.sessionId, channel);
    return { route, ready };
  }

  /** 取这一轮待插入的输入（按入队先后），它们随之进了这一轮；不收输入时为空 */
  take(turn: Turn): IncomingMessage[] {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn || !running.accepting || channel.joining.length === 0) return [];
    const taken = channel.joining.splice(0).sort(bySeq);
    running.members.push(...taken);
    this.#report(turn.sessionId, channel);
    return taken.map(entry => entry.message);
  }

  /** 这一轮不再收输入：还没插进去的转为排队，排在队首 */
  close(turn: Turn): void {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn || !running.accepting) return;
    running.accepting = false;
    channel.queue.unshift(...channel.joining.splice(0).sort(bySeq));
  }

  /**
   * 停下这个会话在跑的一轮（turnId 给了而对不上时什么也不停）：它不再收输入，待插入的转为排队、之后到的排队，开下一轮；queued
   * 为真时连同排队与待插入的一起放掉，archive 定放掉的要不要归档；by 是停下它的人。返回是否停下了在跑的一轮
   */
  stop(
    sessionId: string,
    {
      turnId,
      queued,
      reason,
      by,
      archive,
    }: { turnId?: string; queued?: boolean; reason?: string; by?: StoppedBy; archive: boolean },
  ): boolean {
    const channel = this.#channels.get(sessionId);
    if (turnId !== undefined && channel?.running?.turn.turnId !== turnId) return false;
    const running = this.#stoppable(sessionId);
    if (running) {
      running.turn.reason = reason;
      running.turn.stoppedBy = by;
      running.turn.controller.abort();
      this.close(running.turn);
    }
    if (queued && channel && channel.queue.length + channel.joining.length > 0) {
      const waiting = [...channel.queue.splice(0), ...channel.joining.splice(0)].sort(bySeq);
      channel.dropped.push(...waiting.map(entry => ({ entry, archive })));
      this.#report(sessionId, channel);
    }
    return running !== undefined;
  }

  /** 这个会话在跑、还停得下的那一轮里的输入（开轮的与插进来的，按进入先后；排队与待插入的不算）；没有这样的一轮时没有 */
  inputs(sessionId: string): IncomingMessage[] | undefined {
    return this.#stoppable(sessionId)?.members.map(entry => entry.message);
  }

  /**
   * 这一轮收尾：不再收输入、不再停得下。返回这期间放掉的（按先后），agent 处理完一条（要归档的先归档）调它的 settle，处理
   * 期间又放掉的下一次再取，取空了再 {@link release}
   */
  drain(turn: Turn): Array<{ message: IncomingMessage; archive: boolean; settle: () => void }> {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn) return [];
    this.close(turn);
    running.ended = true;
    return channel.dropped
      .splice(0)
      .map(({ entry, archive }) => ({ message: entry.message, archive, settle: () => entry.wake(undefined) }));
  }

  /** 这一轮落定：进了这一轮的输入随之落定，取下一批开下一轮（交给这一批里入队最早那条的调用） */
  release(turn: Turn): void {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn) return;
    for (const entry of running.members) entry.wake(undefined);
    channel.running = undefined;
    running.resolve();
    const [head] = channel.queue;
    if (!head) {
      this.#channels.delete(turn.sessionId);
      return;
    }
    const batch = head.message.source ? [head] : channel.queue.filter(entry => !entry.message.source).sort(bySeq);
    channel.queue = channel.queue.filter(entry => !batch.includes(entry));
    const next = this.#open(channel, batch, true);
    this.#report(turn.sessionId, channel);
    batch[0].wake(next);
  }

  /** 这个会话此刻在跑的那一轮落定时落定；没有在跑的立即落定 */
  settled(sessionId: string): Promise<void> {
    return this.#channels.get(sessionId)?.running?.done ?? Promise.resolve();
  }

  /** 停下这些会话在跑的一轮、放掉排队与待插入的，返回它们都落定的 Promise */
  stopAll(sessionIds: readonly string[], options: { archive: boolean; reason: string }): Promise<void> {
    for (const sessionId of sessionIds) this.stop(sessionId, { ...options, queued: true });
    return Promise.all(sessionIds.map(sessionId => this.settled(sessionId))).then(() => undefined);
  }

  /** 关闭（停机）：之后入队的一律放掉；停下全部在跑的一轮、放掉全部排队项（都归档），返回它们都落定的 Promise */
  shutdown(): Promise<void> {
    this.#closed = true;
    return this.stopAll(this.sessions(), { archive: true, reason: '停机' });
  }

  /** 有在跑的一轮的会话（排着输入的会话一定有在跑的一轮：一轮落定时当场交出下一批） */
  sessions(): string[] {
    return [...this.#channels.keys()];
  }

  /** 这个会话在跑、还没收尾也没被停下的那一轮 */
  #stoppable(sessionId: string): Running | undefined {
    const running = this.#channels.get(sessionId)?.running;
    return running && !running.ended && !running.turn.controller.signal.aborted ? running : undefined;
  }

  #channelOf(sessionId: string): Channel {
    let channel = this.#channels.get(sessionId);
    if (!channel) {
      channel = { queue: [], joining: [], dropped: [] };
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
    // 到达序号从 1 起：没有序号的不抬高它
    const horizon = Math.max(
      0,
      ...batch.map(entry => entry.message.arrival ?? 0),
      ...(this.#arriving.get(turn.sessionId) ?? []),
    );
    channel.running = { turn, members: [...batch], horizon, accepting: true, ended: false, done, resolve };
    return turn;
  }

  /** 报这个会话等候的集合：排队与待插入的，按入队先后 */
  #report(sessionId: string, channel: Channel): void {
    this.onWaiting(
      sessionId,
      [...channel.queue, ...channel.joining].sort(bySeq).map(entry => entry.message),
    );
  }
}
