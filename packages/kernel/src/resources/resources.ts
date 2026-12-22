import { type KernelSignal, type Report, wordsFor } from '../types/codes.js';

import { adopt, DisposableChain, thenableOf } from './disposable-chain.js';

type Registration = Pick<Extract<KernelSignal, { code: 'registration-refused' }>, 'kind' | 'service' | 'key'>;
type Withdrawn = Pick<Extract<KernelSignal, { code: 'withdraw-threw' }>, 'service' | 'key' | 'label'>;

/**
 * cut：开始关的那一刻调一次。cuts 把切断项按登记序逐个执行完，由实现方调它一次（途中引出的通知什么时候送由实现方安排）；
 * 交回切断之后、撤回链之前要等的下游对已切断资源的交接（待等的 Promise，没有则 undefined）。
 * afterCleanup：清理链之后收尾（同步）。
 */
interface ResourceHooks {
  cut: (cuts: () => void) => Promise<unknown> | undefined;
  afterCleanup: () => void;
}

/**
 * 一次激活的资源记录与关闭过程；不了解服务或插件调度。
 * 关闭分两步，由编排者各调一次：先设关闭标记（{@link markClosing}，此后新的登记被拒收），轮到它时再关（{@link close}）。
 * disposed 表示已设关闭标记；清理链在 close 里轮到它时才被取走。两者之间仍允许登记清理，以接住初始化期间迟到的资源。
 */
export class Resources {
  /** 撤回段：交到别人手里的登记（follow 的清理、watch 的退订），整体先于清理段 */
  readonly withdrawals: DisposableChain;
  /** 清理段：onDispose，释放自有资源 */
  readonly disposables: DisposableChain;
  /** 本激活发起、尚未落定的异步工作（落定自删）：每段结束前等它们落定 */
  readonly #inflight = new Set<Promise<void>>();
  #closing = false;
  /** 关闭标记设上之后已经拒收过登记：只报一条，之后的不再报 */
  #refused = false;
  #initialization?: Promise<void>;
  readonly #cuts = new Set<() => void>();
  readonly #controller = new AbortController();
  /** 取消信号：开始关时 abort；初始化还没成功返回就被定下要关的，编排者在定下时提前 abort（见 {@link abort}） */
  readonly signal: AbortSignal = this.#controller.signal;
  #onAbort!: () => void;
  /**
   * {@link abort} 被调用时落定。还在初始化的激活被定下要关，编排者靠它得知，不靠 signal 上的监听：插件拿着同一个 signal，
   * 先挂的监听能掐断后挂的（stopImmediatePropagation），也能自己派发 abort 事件
   */
  readonly whenAborted = new Promise<void>(resolve => {
    this.#onAbort = resolve;
  });
  /** 登记位次：报这次激活的事时说的是谁 */
  readonly #seat: string;
  /** 往外报的出口：当场交给宿主 */
  readonly report: Report;
  readonly #hooks: ResourceHooks;

  constructor(seat: string, report: Report, hooks: ResourceHooks) {
    this.#seat = seat;
    this.report = report;
    this.#hooks = hooks;
    // 链取走之后才登记的：报一条（多半是登记方的时序问题）并当场执行，与撤回走同一条路。登记方拿不到它的返回值，
    // 拒绝在那里接住，异步的部分在这一段结束前等
    const late = (fn: () => unknown, label?: string): void => {
      report({ code: 'cleanup-late', instance: seat, label });
      this.withdraw(fn, { label });
    };
    const failed = (index: number, label: string | undefined, error: unknown): void =>
      report({ code: 'cleanup-failed', instance: seat, label, index, error });
    this.withdrawals = new DisposableChain(failed, late);
    this.disposables = new DisposableChain(failed, late);
  }

  /** 关闭标记已设 */
  get disposed(): boolean {
    return this.#closing;
  }

  /**
   * 关闭标记设上之后拒收登记的统一出口：回 true，调用方据此不收这次登记。头一次报一条、点出被拒的是什么，之后的不再报：
   * 初始化途中被定下要关的激活，余下的登记会一条条撞上来
   */
  refuses(registration: Registration): boolean {
    if (this.#closing && !this.#refused) {
      this.#refused = true;
      this.report({ code: 'registration-refused', instance: this.#seat, ...registration });
    }
    return this.#closing;
  }

  /**
   * 订阅「可能变了，请重读」：source 把 poke 接到变更来源上、交回摘除。每次 poke 在下一个微任务里调一次 fn，期间的多次
   * 合并成一次；已退订、已被定下要关的不调，抛错与拒绝往外报。订阅随撤回段摘除；返回退订。service 是被看的服务，只用于报告。
   */
  watch(service: string, source: (poke: () => void) => () => unknown, fn: () => unknown): () => void {
    if (this.refuses({ kind: 'watch', service })) return () => {};
    let queued = false;
    let live = true;
    const unhook = source(() => {
      if (queued) return;
      queued = true;
      void Promise.resolve()
        .then(() => {
          queued = false;
          return live && !this.#closing ? fn() : undefined;
        })
        .catch(error => this.report({ code: 'watch-failed', instance: this.#seat, service, error }));
    });
    return this.trackWithdrawal(() => {
      live = false;
      unhook();
    }, `watch:${service}`);
  }

  /**
   * 断开取消信号（幂等）。reason 为 `AbortError` 的 DOMException。监听器同步执行，是拿到 signal 的外来代码，
   * 调用方不得在需要保持不变量的遍历途中调用。
   */
  abort(): void {
    this.#onAbort();
    if (this.signal.aborted) return;
    // 代号不挂：DOMException 的 code 是标准里的数值，只读
    const { message, ...extra } = wordsFor({ code: 'activation-closing', instance: this.#seat });
    this.#controller.abort(Object.assign(new DOMException(message, 'AbortError'), extra, { instance: this.#seat }));
  }

  /** 跟踪调用方的一次初始化。失败由调用方处理，关闭只等它落定。至多 track 一次，调用方保证。 */
  trackInitialization(initializing: Promise<unknown>): void {
    const settled = (): void => {};
    this.#initialization = initializing.then(settled, settled);
  }

  /**
   * 登记一个切断项：开始关的那一刻按登记序同步执行，用于撤掉本激活登记到别处、对外可见的条目。
   * 异步部分由执行方自行记录，这一步不等。返回摘除（登记方先作废时用）。
   */
  onCut(cut: () => void): () => void {
    this.#cuts.add(cut);
    return () => this.#cuts.delete(cut);
  }

  /** 只设关闭标记：此后经 {@link refuses} 把关的登记拒收，清理类登记照收；断开取消信号、切断与清理由 {@link close} 执行。 */
  markClosing(): void {
    this.#closing = true;
  }

  /**
   * 关闭并等它关完，交回的 Promise 不拒绝。次序：断开取消信号 → 切断对外登记 → 等初始化落定、等下游对已切断资源的
   * 交接落定 → 撤回链 → 清理链。切断不等初始化落定：还在初始化的激活已发布的条目同样当场撤回。
   * 断开取消信号与切断在调用的同步段里做，会执行外来代码（abort 监听、撤回登记的回调、跟随者的交接）：编排者不在发起
   * 关闭的一方的栈上调它（见 ClosingOrder）。
   */
  async close(): Promise<void> {
    this.abort();
    const handover = this.#hooks.cut(() => {
      for (const cut of this.#cuts) cut();
    });
    if (this.#initialization) await this.#initialization;
    if (handover) await handover;
    // 撤回段整体先于清理段：清理链逆序逐项等；撤回链各项的异步部分不逐项等，记进「进行中的工作」，在这一段结束前一并等。
    // 每段结束前等本激活还没落定的工作（不分哪一段发起），期间新记的一并等。查到没有了当场往下走，中间不隔微任务：
    // 关完之前交来的工作（清理链取走之后才登记的清理）不会落在「查过了、还没宣布关完」的空当里
    for (const chain of [this.withdrawals, this.disposables]) {
      await chain.disposeAsync();
      while (this.#inflight.size > 0) await Promise.all(this.#inflight);
    }
    this.#hooks.afterCleanup();
  }

  /** 当场执行一项撤回或迟到登记的清理：异常就地隔离；异步的部分交回它的落定（不拒绝，拒绝已报出），并在这一段结束前等待。 */
  withdraw(off: () => unknown, what: Withdrawn): Promise<void> | undefined {
    let result: unknown;
    try {
      result = off();
    } catch (error) {
      this.report({ code: 'withdraw-threw', instance: this.#seat, ...what, error });
      return undefined;
    }
    const pending = thenableOf(result);
    if (!pending) return undefined;
    const settled = adopt(pending).then(
      () => undefined,
      error => this.report({ code: 'withdraw-rejected', instance: this.#seat, ...what, error }),
    );
    // 记进进行中的工作，落定自删。关闭的各段不在调用方的栈上结束：同步段途中发起了关闭，拿到的句柄也来得及补登
    const held: Promise<void> = settled.then(() => void this.#inflight.delete(held));
    this.#inflight.add(held);
    return settled;
  }

  /** 绑定撤回排在用户清理之前（撤回段） */
  trackWithdrawal(off: () => void, label: string): () => void {
    const dispose = (): void => {
      this.withdrawals.remove(dispose);
      off();
    };
    this.withdrawals.push(dispose, label);
    return dispose;
  }

  onDispose(fn: () => void | Promise<void>, label?: string): () => void {
    // 每次登记一个独立包装：同一个回调登记两次也能各自取消
    const entry = () => fn();
    this.disposables.push(entry, label);
    return () => this.disposables.remove(entry);
  }
}
