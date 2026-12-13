/** 清理器只需要错误报告能力，不依赖使用方的日志系统。报告器须不抛错（使用方保证）。 */
export interface CleanupReporter {
  warn(message: string, ...args: unknown[]): void;
}

/** 链取走后才登记的清理不进链，原样交给使用方处置：它握着资源，不能忽略 */
type Late = (fn: () => unknown, label?: string) => void;

interface Entry {
  fn: () => unknown;
  /** 可选来源标注，仅用于诊断日志（抛错时点名是哪一项）。 */
  label?: string;
}

/**
 * 外来代码交回的值要不要等：内核内部判断回调返回值要不要等、要不要接住拒绝的唯一写法，不从包根导出。读一次 then，是函数
 * 就交回一个只认这一次读到的 then 的 thenable（调用时以原值为 this），不是的交回 undefined。交回值的类型没有约束的地方
 * （跟随的清理、registrar 的撤回）把交回的这个交给 {@link adopt}：原值上的 then 只被读这一次，之后再读到别的也照这一次的等。
 * 不抛：读 then 就抛错的怪值不是可用的 thenable，按普通返回值处理，免得判定本身抛在调用方没准备接的地方。
 * @internal
 */
export function thenableOf(value: unknown): PromiseLike<unknown> | undefined {
  try {
    const then = (value as PromiseLike<unknown> | undefined)?.then;
    // biome-ignore lint/suspicious/noThenProperty: 要交回的正是一个 thenable
    return typeof then === 'function' ? { then: (...handlers) => Reflect.apply(then, value, handlers) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把外来代码交回的值接成内核自己的 Promise。是 thenable 的：它的 then 当场读取、到微任务里才被调用，读取与调用时抛的错都变成
 * 拒绝，不抛在内核的调用栈上；不是的当场兑现。
 * 不用 Promise.resolve：给它原生 Promise 时它原样交回，之后接后续调到的是这个对象自己的 then（实例上可以另挂一个），抛的错
 * 落在内核的调用栈上。内核在接异常的处理之外要给外来 thenable 接后续时先过这里，不直接调它的 then。
 * @internal
 */
export function adopt(value: unknown): Promise<unknown> {
  return new Promise(resolve => resolve(value));
}

/**
 * 一次性清理器链
 *
 * 用途：需要累积「注册 → 卸载」副作用的使用方，提供：
 * - `push(fn, label?)` 追加清理函数（label 仅进诊断日志）
 * - `remove(fn)` 精确移除单个清理函数（不执行）
 * - `disposeAsync()` 逆序**串行等待**每个清理函数（含异步返回值）
 */
export class DisposableChain {
  #items: Entry[] = [];
  /** 链是否已被取走（见 disposeAsync） */
  #disposed = false;
  readonly #reporter: CleanupReporter;
  readonly #late: Late;

  constructor(reporter: CleanupReporter, late: Late) {
    this.#reporter = reporter;
    this.#late = late;
  }

  /** 追加一个清理函数。链已取走后追加的交给使用方（见 {@link Late}） */
  push(fn: () => unknown, label?: string): void {
    if (this.#disposed) this.#late(fn, label);
    else this.#items.push({ fn, label });
  }

  /** 链序标签名单（未命名项为 undefined 占位）。供测试读的方法，纯读不执行。 */
  labels(): ReadonlyArray<string | undefined> {
    return this.#items.map(e => e.label);
  }

  /** 精确移除单个清理项（不执行）。链取走之后不起作用（见 disposeAsync） */
  remove(fn: () => unknown): void {
    const idx = this.#items.findIndex(e => e.fn === fn);
    if (idx >= 0) this.#items.splice(idx, 1);
  }

  /**
   * 逆序**串行**等待所有清理函数完成。
   *
   * 串行而非并发是刻意的：逆序是本类对外承诺的语义（消费侧清理先于提供侧），
   * 落盘类清理常有顺序依赖。单项抛错/拒绝被隔离，不中断后续清理；一项不落定，后面的就一直排着。
   */
  async disposeAsync(): Promise<void> {
    // 先取走整张表再逐项执行：清理项执行时可能回调 remove（Resources.trackWithdrawal 登记的撤回先摘掉自己，清理回调里
    // 也可能取消别的项），这些 remove 落在空表上，取走时在表里的项照旧逐项执行。
    this.#disposed = true;
    const items = this.#items;
    this.#items = [];
    for (let i = items.length - 1; i >= 0; i--) {
      try {
        // 清理链里是 onDispose 的回调与内核自己的撤回，照声明交回的是原生 Promise：它的 then 只在判定时读这一次，await 不再读
        const ret = items[i].fn();
        if (thenableOf(ret)) await ret;
      } catch (err) {
        // 点名是哪一项：有 label 用 label，否则用链内序号
        this.#reporter.warn(`DisposableChain: dispose 抛出，已忽略 [${items[i].label || `#${i}`}]:`, err);
      }
    }
  }
}
