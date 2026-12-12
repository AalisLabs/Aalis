/**
 * 往外报的出口 —— 内核不认识日志器：它吞掉的错误与经过叙述都交给宿主给的一个函数（见 `KernelOptions.report`），
 * 记成什么样、去哪里是宿主的事。
 */

/** 往外报的级别 */
export type ReportLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * 内核往外报的出口。scope 是这件事记在谁名下：插件激活名下的是它的实例 id，宿主根名下的与内核自己起停的是空串
 * （与登记位次同一个值），插件管理器的是 `plugins`。message 之后是附带的值，多半是内核吞掉的那个错误。
 * 宿主给的实现不得抛错；它返回什么内核都不看、不等。
 */
export type Report = (level: ReportLevel, scope: string, message: string, ...args: unknown[]) => void;

/**
 * 往一个 scope 名下报的那一面：内核内部各处拿它报，不直接拿出口。四个方法都不交回出口的返回值：报告常被写成箭头
 * 函数的返回值、交回要等的地方。
 * @internal
 */
export class Reporter {
  readonly #report: Report;
  readonly #scope: string;

  constructor(report: Report, scope: string) {
    this.#report = report;
    this.#scope = scope;
  }

  debug(message: string, ...args: unknown[]): void {
    this.#report('debug', this.#scope, message, ...args);
  }

  info(message: string, ...args: unknown[]): void {
    this.#report('info', this.#scope, message, ...args);
  }

  warn(message: string, ...args: unknown[]): void {
    this.#report('warn', this.#scope, message, ...args);
  }

  error(message: string, ...args: unknown[]): void {
    this.#report('error', this.#scope, message, ...args);
  }
}

/**
 * 推迟交付的出口：调用当场返回，报告在下一个微任务交给 inner，彼此的先后不变。插件管理器用它：状态改到一半时的
 * 报告不当场执行宿主的代码，宿主在出口里发起的管理动作或 stop() 看到的是改完之后的状态。插件名下的报告不推迟。
 * @internal
 */
export const deferred =
  (inner: Report): Report =>
  (...report) =>
    queueMicrotask(() => inner(...report));
