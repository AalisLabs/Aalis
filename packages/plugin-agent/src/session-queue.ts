// ============================================================
// session-queue.ts — 通道：每个会话同一时刻最多一轮在跑
//
// 输入一到就交给通道，它的逐条处理在交给通道之后开始，结果挂在这条输入上：处理后的那一条，或被丢掉（中间件丢掉、处理出错）。
// 会话空闲时由这条开一轮，它的处理是这一轮的第一步；待插入与排队的当场开始处理。被丢掉的从所在的一轮、待插入或排队里撤出。
// 真人消息（不带 source）到时由真人消息开的一轮在跑，按这个会话「新消息进来的方式」分三种：插进这一轮（它还收输入时；这一轮
// 在每次调用模型之前取走处理完的待插入，按入队先后，前面一条还没处理完、或取的一方还不收它时后面的等它）、排到它之后、停下它并排到队首（与停一轮
// 同一条路）。后两种只对这一轮开出之后才到 agent 的话起作用，开出之前就到了、进通道晚的照插进这一轮的走法。其余的、插不进的
// 排队；一轮结束后取队首：队首是真人消息时队里的真人消息一起开下一轮，队首是带来源的注入时只开它，那一轮同样先等这一批处理完。开下一轮的是
// 这一批里入队最早那条的调用，回合跑在它的异步上下文里（注入方据此认出自己那一轮），其余各条等这一轮结束。停一轮可以连同排队与
// 待插入的一起放掉；放掉的在这个会话在跑的一轮收尾时由 agent 按先后归档（各自等处理完才归档），agent 在一个会话里的写入因此
// 不交错。清消息历史与删会话时不等逐条处理：开轮这一批与放掉的里还没开始归档的当场作废，归不归档由调用方在清完之后定。一轮被停下
// 即不再收输入。关闭（停机）时放掉的与之后到的不归档：由 agent 照到的样子记下、交回给网关，等 agent 回来再交。按住的会话（清消息
// 历史期间）到的输入等放开再交。
// 等候的集合（排队与待插入的里处理完的，加上从这两处进了在跑的一轮、还没归档的）变了时报给 onWaiting：列进去的一直列到它归档
// （一到就记下的是补完那一条）、被放掉或被丢掉。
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
  /** 交给通道时的那一条：agent 停下时交回给网关的是它（见 returned） */
  readonly incoming: IncomingMessage;
  /** 轮到它开轮时交出那一轮；交回给网关的交出 returned；它所在的一轮结束、或它被放掉、撤出时交出 undefined */
  wake?: (outcome: Turn | 'returned' | undefined) => void;
  /** agent 停下时放掉的、清消息历史与删会话时作废的宿主注入：不当作放掉归档，交回给网关 */
  returned?: boolean;
  /** 它的逐条处理，只做一次：交出处理后的那一条，被丢掉时没有 */
  readonly process: () => Promise<IncomingMessage | undefined>;
  /** 逐条处理的结局：留下为真，被丢掉、出错或作废为假；还没有结局时没有 */
  kept?: boolean;
  /** 放掉之后 agent 开始归档它了：不再作废 */
  archiving?: boolean;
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
  /** agent 开始归档开轮这一批了：不再作废 */
  archiving?: boolean;
  /** 开轮这一批还没开始归档就作废了（见 {@link SessionQueues.discard}）：不归档 */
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
  /** 排队的，按入队先后（打断这一轮的输入优先） */
  queue: Entry[];
  /** 待插入的，按入队先后：等在跑的一轮下一次调用模型之前取 */
  joining: Entry[];
  /** 放掉、由 agent 在这一轮收尾时处理的，按先后；agent 处理完一条才撤出它 */
  dropped: Entry[];
  /** 从排队或待插入进了在跑的一轮、进来时已经处理完（列在等候的集合里）的：归档、这一轮落定或作废时移出 */
  entering: Entry[];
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
   * 交一条刚到的输入，prepare 是它的逐条处理：交出处理后的那一条，被丢掉时没有，抛错同被丢掉。已关闭时放掉（由
   * 调用方记下、交回）；会话空闲时由这次调用开轮，它的处理是这一轮的第一步（见 {@link opened}）；别的当场开始处理。在跑的一轮由真人消息开、
   * 这条也是真人消息时按 whileBusy：join 在这一轮还收输入时待插入；queue 排队；interrupt 把这条排到队首、由它开下一轮（先排着的
   * 注入在它之后；不然先开的是注入那一轮，而它不被打断），这一轮还停得下的先停下它（同 {@link stop}，停下它的人按这条输入的人算：
   * 恰好一个人时是他，几个人或没有人时不记）。queue 与 interrupt 只对这一轮开出之后才到的话起作用：这一轮开出之前就到了
   * agent（{@link arrived}）、交进通道晚的（在触发判定里、排在同一个会话前一条后面等过的），不是这一轮开出之后才说的话，照 join 走；
   * 没经这里的 arrived 的，已经记进聊天记录的是交给过上一个实例的，早于这里开的每一轮，别的当作刚到。其余排队。待插入与排队的
   * ready 在它所在的一轮结束、或被放掉、撤出时交出 undefined，轮到它开轮时交出那一轮，agent 停下时交回给网关的交出 returned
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
    let processing: Promise<IncomingMessage | undefined> | undefined;
    const process = () => (processing ??= prepare());
    const entry: Entry = { message, incoming: message, seq: ++this.#seq, process, prepared, conclude };
    const { running } = channel;
    if (!running) return { route: 'open', turn: this.#open(channel, [entry], false) };
    const ready = new Promise<Turn | 'returned' | undefined>(resolve => (entry.wake = resolve));
    this.#start(entry);
    const human = running.turn.human && !message.source;
    const arrival = (message as IncomingMessage & Record<symbol, number | undefined>)[this.#arrival];
    const late = arrival === undefined ? message.recordedAt === undefined : arrival > running.horizon;
    const interrupts = human && whileBusy === 'interrupt' && late;
    const route = human && running.accepting && (whileBusy === 'join' || !late) ? 'join' : 'queue';
    if (interrupts) {
      this.stop(message.sessionId, { reason: '新消息打断', by: onePerson(peopleOf(message)) });
      channel.queue.unshift(entry);
    } else (route === 'join' ? channel.joining : channel.queue).push(entry);
    return { route, ready };
  }

  /**
   * 这一轮的第一步：开轮这一批的逐条处理都有了结局时落定（会话空闲时开的一轮，开轮那一条的处理这时才开始），按批内先后交出
   * 处理后的各条，被丢掉、出错或作废的那几项没有
   */
  async opened(turn: Turn): Promise<Array<IncomingMessage | undefined>> {
    const running = this.#channels.get(turn.sessionId)?.running;
    if (running?.turn !== turn) return [];
    for (const entry of running.batch) this.#start(entry);
    await Promise.all(running.batch.map(entry => entry.prepared));
    return running.batch.map(entry => (entry.kept ? entry.message : undefined));
  }

  /**
   * 取这一轮待插入、处理完、ready 认了的输入（按入队先后，取到第一条还没处理完或 ready 不认的为止：后面的也等它），它们随之进了
   * 这一轮；不收输入时为空
   */
  take(turn: Turn, ready: (message: IncomingMessage) => boolean): IncomingMessage[] {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn || !running.accepting) return [];
    const pending = channel.joining.findIndex(entry => entry.kept === undefined || !ready(entry.message));
    const taken = channel.joining.splice(0, pending < 0 ? channel.joining.length : pending);
    if (taken.length === 0) return [];
    running.members.push(...taken);
    channel.entering.push(...taken);
    return taken.map(entry => entry.message);
  }

  /**
   * 进了一轮的这一条归档了：它列在等候的集合里时移出。按对象认：agent 归档的就是 {@link opened} 与 {@link take} 交出的那一条
   */
  archived(message: IncomingMessage): void {
    const channel = this.#channels.get(message.sessionId);
    const at = channel ? channel.entering.findIndex(entry => entry.message === message) : -1;
    if (!channel || at < 0) return;
    channel.entering.splice(at, 1);
    this.#report(message.sessionId, channel);
  }

  /** 这一轮待插入、还没取走的输入（按入队先后）；不收输入时为空 */
  joining(turn: Turn): IncomingMessage[] {
    const channel = this.#channels.get(turn.sessionId);
    return channel?.running?.turn === turn && channel.running.accepting
      ? channel.joining.map(entry => entry.message)
      : [];
  }

  /** 这一轮不再收输入：还没插进去的按入队先后并入队列 */
  close(turn: Turn): void {
    this.#close(turn, false);
  }

  #close(turn: Turn, finish: boolean): Channel | undefined {
    const channel = this.#channels.get(turn.sessionId);
    const running = channel?.running;
    if (!channel || running?.turn !== turn) return;
    if (running.accepting) {
      running.accepting = false;
      // 打断者在 stop 关闭插入之后才排到队首。
      if (channel.joining.length) {
        channel.queue.push(...channel.joining.splice(0));
        channel.queue.sort(bySeq);
      }
    }
    if (finish) running.ended = true;
    return channel;
  }

  /**
   * 停下这个会话在跑的一轮（turnId 给了而对不上时什么也不停）：它不再收输入，待插入的转为排队、之后到的排队，开下一轮；queued
   * 为真时连同排队与待插入的一起放掉。by 是停下它的人；interrupted 为真时（agent 停下时）这一轮记成被打断，这一次放掉的改为交回给
   * 网关。返回是否停下了在跑的一轮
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
    const drop = queued && channel && channel.queue.length + channel.joining.length > 0;
    if (drop) {
      const dropped = [...channel.queue.splice(0), ...channel.joining.splice(0)].sort(bySeq);
      if (interrupted) for (const entry of dropped) entry.returned = true;
      channel.dropped.push(...dropped);
    }
    if (running) this.close(running.turn);
    if (drop) this.#report(sessionId, channel);
    return running !== undefined;
  }

  /**
   * 清消息历史、删会话时用：停下这些会话在跑的一轮，开轮这一批、排着与待插入的、之前放掉的里还没开始归档的当场作废，不等它们的逐条
   * 处理；各会话在跑的一轮都落定时返回。这一次作废的宿主注入交回给网关，其余各条交给调用方，都到清完之后才定还要不要。agent 已经开始
   * 归档的不收回，照样归档完
   */
  async discard(sessionIds: readonly string[], reason: string): Promise<Array<Pick<Entry, 'incoming' | 'process'>>> {
    const left = sessionIds.flatMap(sessionId => {
      this.stop(sessionId, { reason });
      const channel = this.#channels.get(sessionId);
      return channel ? this.#discard(sessionId, channel) : [];
    });
    await Promise.all(sessionIds.map(sessionId => this.settled(sessionId)));
    return left;
  }

  /** 停下之后待插入的都转成了排队的 */
  #discard(sessionId: string, channel: Channel): Entry[] {
    const { running } = channel;
    const fresh = channel.queue.splice(0);
    if (running && !running.turn.archiving) {
      running.turn.discarded = true;
      fresh.push(...running.members.splice(0));
      channel.entering.length = 0;
    }
    for (const entry of fresh) entry.returned = entry.incoming.source !== undefined;
    const discarded = [...channel.dropped.splice(0).filter(entry => !entry.archiving), ...fresh].sort(bySeq);
    for (const entry of discarded) {
      entry.kept = false;
      entry.conclude();
      // 开轮的那一条没有在等：它的调用跑着这一轮，按 discarded 交回
      entry.wake?.(entry.returned ? 'returned' : undefined);
    }
    if (discarded.length > 0) this.#report(sessionId, channel);
    return discarded.filter(entry => !entry.returned);
  }

  /** 这个会话在跑、还停得下的那一轮里的输入（开轮的与插进来的，按进入先后；排队与待插入的不算）；没有这样的一轮时没有 */
  inputs(sessionId: string): IncomingMessage[] | undefined {
    return this.#stoppable(this.#channels.get(sessionId))?.members.map(entry => entry.message);
  }

  /** 终态开始提交，不再接受停止。通道仍等写入、外发与收尾结束才放行。 */
  finish(turn: Turn): void {
    this.#close(turn, true);
  }

  /**
   * 这一轮收尾：不再收输入、不再停得下。返回这期间放掉的（按先后），各带 prepared：agent 轮到这一条时调它，它的逐条处理有了结局时
   * 交出处理后的那一条（被丢掉、出错或作废的交出 undefined，不归档），交出了就算开始归档。agent 归档完调它的 settle。要交回给网关的
   * returned 是交进通道时的那一条，由 agent 照到的样子记下。处理期间又放掉的下一次再取，取空了再 {@link release}
   */
  drain(turn: Turn): Array<{
    message: IncomingMessage;
    returned?: IncomingMessage;
    prepared: () => Promise<IncomingMessage | undefined>;
    settle: () => void;
  }> {
    const channel = this.#close(turn, true);
    if (!channel) return [];
    return channel.dropped.map(entry => ({
      message: entry.message,
      returned: entry.returned ? entry.incoming : undefined,
      prepared: () =>
        entry.prepared.then(() => {
          entry.archiving = entry.kept;
          return entry.kept ? entry.message : undefined;
        }),
      settle: () => {
        channel.dropped = channel.dropped.filter(other => other !== entry);
        entry.wake!(entry.returned ? 'returned' : undefined);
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
    const left = channel.entering.length > 0;
    channel.entering.length = 0;
    channel.running = undefined;
    running.resolve();
    const [head] = channel.queue;
    if (!head) {
      this.#channels.delete(turn.sessionId);
      if (left) this.#report(turn.sessionId, channel);
      return;
    }
    const batch: Entry[] = [];
    if (head.message.source) {
      channel.queue.shift();
      batch.push(head);
    } else {
      const pending = channel.queue;
      channel.queue = [];
      for (const entry of pending) (entry.message.source ? channel.queue : batch).push(entry);
      batch.sort(bySeq);
    }
    const next = this.#open(channel, batch, ran);
    // 这一批里已经处理完的本来就列着，接着列到归档
    channel.entering.push(...batch.filter(entry => entry.kept));
    if (left) this.#report(turn.sessionId, channel);
    batch[0].wake!(next);
    batch[0].wake = undefined;
  }

  /** 这个会话此刻在跑的那一轮的结束信号；空闲时没有 */
  settled(sessionId: string): Promise<void> | undefined {
    return this.#channels.get(sessionId)?.running?.done;
  }

  /**
   * 关闭（停机）：之后到的一律放掉；停下全部在跑的一轮（记成被打断）、放掉全部排队项（交回给网关），等它们与还按着的清理都落定
   */
  async shutdown(): Promise<void> {
    this.#closed = true;
    const sessions = this.sessions();
    for (const sessionId of sessions) this.stop(sessionId, { queued: true, reason: '停机', interrupted: true });
    await Promise.all(sessions.map(sessionId => this.settled(sessionId)));
    // 重载后接手的实例不知道这里还在清，先开的一轮会被一起清掉。放开之前换成的按住（没清成的归档完才放开）也等到
    for (const { released } of this.#holds) await released;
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
      channel = { queue: [], joining: [], dropped: [], entering: [] };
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

  /** 开始一条的逐条处理：作废了的不做，已经在做的接着等 */
  #start(entry: Entry): void {
    if (entry.kept !== undefined) return;
    entry.process().then(
      processed => this.#prepared(entry, processed),
      () => this.#prepared(entry, undefined),
    );
  }

  /**
   * 一条的逐条处理做完：留下的换成处理后的那一条（它在排队或待插入时列进等候的集合；开轮这一批里的不列）；被丢掉、出错的从所在的
   * 一轮、待插入或排队里撤出，它的调用随即返回（由它跑这一轮的那一条除外：它的调用到这一轮落定才返回）。已经作废的（见
   * {@link discard}）不改
   */
  #prepared(entry: Entry, processed: IncomingMessage | undefined): void {
    if (entry.kept !== undefined) return;
    const { sessionId } = entry.message;
    const channel = this.#channels.get(sessionId);
    entry.kept = processed !== undefined;
    entry.conclude();
    if (processed) {
      entry.message = processed;
      if (channel && (channel.queue.includes(entry) || channel.joining.includes(entry)))
        this.#report(sessionId, channel);
      return;
    }
    if (channel) {
      for (const list of [channel.queue, channel.joining, channel.running?.members ?? []]) {
        const at = list.indexOf(entry);
        if (at >= 0) list.splice(at, 1);
      }
    }
    entry.wake?.(undefined);
  }

  /** 报这个会话等候的集合：排队与待插入的里处理完的，加上从这两处进了在跑的一轮、还没归档的，按入队先后 */
  #report(sessionId: string, channel: Channel): void {
    this.onWaiting(
      sessionId,
      [...channel.queue, ...channel.joining]
        .filter(entry => entry.kept)
        .concat(channel.entering)
        .sort(bySeq)
        .map(entry => entry.message),
    );
  }
}
