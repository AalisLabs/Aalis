import { adopt, DisposableChain, isThenable } from '../kernel/disposable-chain.js';

import type { Logger } from './logger.js';

/**
 * afterCut：切断之后、撤回链之前等下游对已切断资源的交接落定（返回待等的 Promise，没有则 undefined）；
 * afterCleanup：清理链之后收尾（同步）。
 */
interface ResourceHooks {
  afterCut?: () => Promise<unknown> | undefined;
  afterCleanup?: () => void;
}

/**
 * 一次激活的资源记录与关闭过程；不了解服务或插件调度。
 * 关闭分两步，由编排者各调一次：先设关闭标记（{@link markClosing}，此后新的登记被拒收），轮到它时再关（{@link close}）。
 * disposed 表示已设关闭标记；disposables.disposed 表示清理链已被取走。两者之间仍允许登记清理，以接住初始化期间迟到的资源。
 */
export class Resources {
  /** 撤回段：交到别人手里的登记（follow 的清理、track），整体先于清理段 */
  readonly withdrawals: DisposableChain;
  /** 清理段：onDispose，释放自有资源 */
  readonly disposables: DisposableChain;
  /** 本激活发起、尚未落定的异步工作（落定自删）：每段结束前等它们落定 */
  readonly #inflight = new Set<Promise<void>>();
  #closing = false;
  /** 关闭标记设上之后已经拒收过登记：只记一条，之后的不再记 */
  #refused = false;
  #completion?: Promise<void>;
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
  readonly #id: string;
  readonly #logger: Logger;
  readonly #hooks: ResourceHooks;

  constructor(id: string, logger: Logger, hooks: ResourceHooks = {}) {
    this.#id = id;
    this.#logger = logger;
    this.#hooks = hooks;
    const hold = (work: Promise<void>): void => this.#holdInflight(work);
    this.withdrawals = new DisposableChain(logger, hold);
    this.disposables = new DisposableChain(logger, hold);
  }

  /** 关闭标记已设 */
  get disposed(): boolean {
    return this.#closing;
  }

  /**
   * 关闭标记设上之后拒收登记的统一出口：回 true，调用方据此不收这次登记。头一次告警并点出被拒的是什么，之后的不再记：
   * 初始化途中被定下要关的激活，余下的登记会一条条撞上来
   */
  refuses(what: string): boolean {
    if (this.#closing && !this.#refused) {
      this.#refused = true;
      this.#logger.warn(`激活 "${this.#id}" 正在关，不再收新的登记（头一条被拒的是 ${what}）`);
    }
    return this.#closing;
  }

  /**
   * 订阅「可能变了，请重读」：source 把 poke 接到变更来源上、交回摘除。每次 poke 在下一个微任务里调一次 fn，期间的多次
   * 合并成一次；已退订、已被定下要关的不调，抛错与拒绝记 warn。订阅随撤回段摘除；返回退订。what 是被看的东西，诊断用。
   */
  watch(what: string, source: (poke: () => void) => () => unknown, fn: () => unknown): () => void {
    if (this.refuses(`${what} 的 watch`)) return () => {};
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
        .catch(error => this.#logger.warn(`Resources "${this.#id}": ${what} 的 watch 回调抛错，已忽略:`, error));
    });
    const off = this.trackWithdrawal(() => {
      live = false;
      unhook();
    }, `watch:${what}`);
    return () => void off();
  }

  /**
   * 断开取消信号（幂等）。reason 为 `AbortError` 的 DOMException。监听器同步执行，是拿到 signal 的外来代码，
   * 调用方不得在需要保持不变量的遍历途中调用。
   */
  abort(): void {
    this.#onAbort();
    this.#controller.abort(new DOMException(`激活 "${this.#id}" 正在关`, 'AbortError'));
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
   * 关闭并等它关完（幂等：重复调用拿到同一个 Promise）。次序：断开取消信号 → 切断对外登记 → 等初始化落定、等下游对已切断
   * 资源的交接落定 → 撤回链 → 清理链。切断不等初始化落定：还在初始化的激活已发布的条目同样当场撤回。
   * 断开取消信号与切断在调用的同步段里做，会执行外来代码（abort 监听、撤回登记的回调、跟随者的交接）：编排者不在发起
   * 关闭的一方的栈上调它（见 ClosingOrder）。
   */
  close(): Promise<void> {
    this.#completion ??= this.#teardown();
    return this.#completion;
  }

  async #teardown(): Promise<void> {
    this.abort();
    for (const cut of this.#cuts) cut();
    const handover = this.#hooks.afterCut?.();
    if (this.#initialization) await this.#initialization;
    if (handover) await handover;
    // 撤回段整体先于清理段：清理链逆序逐项等；撤回链各项的异步部分不逐项等，记进「进行中的工作」，在这一段结束前一并等。
    // 每段结束前等本激活还没落定的工作（不分哪一段发起）
    for (const chain of [this.withdrawals, this.disposables]) {
      await chain.disposeAsync();
      await this.#settle();
    }
    this.#hooks.afterCleanup?.();
  }

  /** 记一项进行中的工作（交来的 Promise 不拒绝）。关闭的各段不在调用方的栈上结束：同步段途中发起了关闭，拿到的句柄也来得及补登 */
  #holdInflight(work: Promise<void>): void {
    const settled: Promise<void> = work.then(() => void this.#inflight.delete(settled));
    this.#inflight.add(settled);
  }

  /** 每段结束前：等进行中的工作落定，期间新记的一并等 */
  async #settle(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.all(this.#inflight);
  }

  /** 一次性撤回；异步部分与 follow / registrar 一样只记进进行中的工作，在这一段结束前等一次（手动开始的也纳入这次激活的关闭） */
  track(off: () => unknown, label: string): () => void {
    let started = false;
    return this.trackWithdrawal(() => {
      if (started) return;
      started = true;
      this.withdraw(off, label);
    }, label);
  }

  /** 清理异常就地隔离；异步的部分交回它的落定（不拒绝，拒绝已记下），并在这一段结束前等待。 */
  withdraw(off: () => unknown, label: string): Promise<void> | undefined {
    let result: unknown;
    try {
      result = off();
    } catch (error) {
      this.#logger.warn(`${label} 撤回抛错（已忽略）:`, error);
      return undefined;
    }
    if (!isThenable(result)) return undefined;
    const settled = adopt(result).then(
      () => undefined,
      error => this.#logger.warn(`${label} 撤回拒绝（已忽略）:`, error),
    );
    this.#holdInflight(settled);
    return settled;
  }

  /** 绑定撤回排在用户清理之前（撤回段）；返回值原样交给撤回链等待。 */
  trackWithdrawal(off: () => unknown, label?: string): () => unknown {
    const dispose = (): unknown => {
      this.withdrawals.remove(dispose);
      return off();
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
