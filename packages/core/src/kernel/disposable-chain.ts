/** 清理器只需要错误报告能力，不依赖使用方的日志系统。 */
export interface CleanupReporter {
  warn(message: string, ...args: unknown[]): void;
}

/** 链取走后才登记、就地执行的异步清理交给使用方记着：它之后还有哪一段要结束，就在那一段结束前等（交出的 Promise 不会拒绝，拒绝链已上报） */
type Hold = (work: Promise<void>) => void;

interface Entry {
  fn: () => unknown;
  /** 可选来源标注，仅用于诊断日志（抛错时点名是哪一项）。 */
  label?: string;
}

/** 诊断用的条目标识：有 label 用 label，否则退到链内序号；两者都没有则不加缀。 */
function describe(label?: string, index?: number): string {
  if (label) return ` [${label}]`;
  return index === undefined ? '' : ` [#${index}]`;
}

/**
 * 是否 thenable：core 内部判断回调返回值要不要等、要不要接住拒绝的唯一写法，不从包根导出。不抛：读 then 就抛错的怪值
 * 不是可用的 thenable，按普通返回值处理，免得判定本身抛在调用方没准备接的地方。
 * @internal
 */
export function isThenable(value: unknown): value is PromiseLike<unknown> {
  try {
    return typeof (value as PromiseLike<unknown> | undefined)?.then === 'function';
  } catch {
    return false;
  }
}

/**
 * 把外来的 thenable 接成内核自己的 Promise：它的 then 当场读取、到微任务里才被调用，读取与调用时抛的错都变成拒绝，不抛在内核的调用栈上。
 * 不用 Promise.resolve：给它原生 Promise 时它原样交回，之后接后续调到的是这个对象自己的 then（实例上可以另挂一个），抛的错
 * 落在内核的调用栈上。core 在接异常的处理之外要给外来 thenable 接后续时先过这里，不直接调它的 then。
 * @internal
 */
export function adopt(value: PromiseLike<unknown>): Promise<unknown> {
  return new Promise(resolve => resolve(value));
}

/**
 * 一次性清理器链
 *
 * 用途：需要累积「注册 → 卸载」副作用的使用方，提供：
 * - `push(fn, label?)` 追加清理函数（label 仅进诊断日志）
 * - `remove(fn)` 精确移除单个清理函数（不执行）
 * - `disposeAsync()` 逆序**串行等待**每个清理函数（含异步返回值）
 *
 * 相比散落的 `this._disposables: (() => void)[]`，集中管理能避免
 * 「忘记 push / 忘记清空 / 错误处理不一致」等低级 bug。
 */
export class DisposableChain {
  #items: Entry[] = [];
  /** 链是否已被取走（见 disposeAsync）；对外读的是 `disposed`。 */
  #disposed = false;
  readonly #logger: CleanupReporter;
  readonly #hold: Hold;

  constructor(logger: CleanupReporter, hold: Hold) {
    this.#logger = logger;
    this.#hold = hold;
  }

  /** 报告清理问题；reporter 自身失败不得中断剩余清理，见 {@link reportQuietly}。 */
  #report(message: string, ...args: unknown[]): void {
    reportQuietly(() => this.#logger.warn(message, ...args));
  }

  /**
   * 追加一个清理函数。链已取走后追加会立刻执行并记一条 warn（迟到的登记多半是登记方的时序问题，但握着资源，不能忽略）；
   * 抛错与拒绝记 warn，异步返回值交给使用方（见 {@link Hold}）。
   * 登记方拿不到这个返回值：拒绝必须在这里接住，否则成了进程的 unhandledRejection。
   */
  push(fn: () => unknown, label?: string): void {
    if (!this.#disposed) {
      this.#items.push({ fn, label });
      return;
    }
    const who = describe(label);
    this.#report(`DisposableChain: 已过了这一段，迟到登记的清理${who} 就地执行`);
    try {
      const ret = fn();
      if (isThenable(ret)) {
        const work = Promise.resolve(ret).then(
          () => undefined,
          err => this.#report(`DisposableChain: 异步清理拒绝，已忽略${who}:`, err),
        );
        this.#hold(work);
      }
    } catch (err) {
      this.#report(`DisposableChain: 迟到登记的清理${who} 执行失败:`, err);
    }
  }

  /** 链序标签名单（未命名项为 undefined 占位）。供测试读的方法，纯读不执行。 */
  labels(): ReadonlyArray<string | undefined> {
    return this.#items.map(e => e.label);
  }

  /** 精确移除单个清理项（不执行）。链取走之后不起作用（见 disposeAsync） */
  remove(fn: () => unknown): boolean {
    const idx = this.#items.findIndex(e => e.fn === fn);
    if (idx < 0) return false;
    this.#items.splice(idx, 1);
    return true;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * 逆序**串行**等待所有清理函数完成。
   *
   * 串行而非并发是刻意的：逆序是本类对外承诺的语义（消费侧清理先于提供侧），
   * 落盘类清理常有顺序依赖。单项抛错/拒绝被隔离，不中断后续清理；一项不落定，后面的就一直排着。
   */
  async disposeAsync(): Promise<void> {
    if (this.#disposed) return;
    // 先取走整张表再逐项执行：清理项执行时可能回调 remove（Resources.trackWithdrawal 登记的撤回先摘掉自己，清理回调里
    // 也可能取消别的项），这些 remove 落在空表上，取走时在表里的项照旧逐项执行。
    this.#disposed = true;
    const items = this.#items;
    this.#items = [];
    for (let i = items.length - 1; i >= 0; i--) {
      try {
        const ret = items[i].fn();
        if (isThenable(ret)) await ret;
      } catch (err) {
        this.#report(`DisposableChain: dispose 抛出，已忽略${describe(items[i].label, i)}:`, err);
      }
    }
  }
}

/**
 * 执行一次诊断上报：同步抛错吞掉，返回值经 Promise.resolve 归一后挂空 catch。上报器由使用方给
 * （logger 的 sink 可能是 stdout / 文件 / WebUI），它自身失败不得中断清理或拆卸，也不得逃逸成
 * unhandledRejection——这里是防泄漏的最后一道防线，连报告都失败时只能静默。
 *
 * 供 core 内部（清理链、日志中枢、不抛的 Logger）复用，不从包根导出。
 * @internal
 */
export function reportQuietly(call: () => unknown): void {
  try {
    Promise.resolve(call()).catch(() => {});
  } catch {
    /* 上报器自身失败不再向外传播 */
  }
}
