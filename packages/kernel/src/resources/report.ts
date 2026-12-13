/**
 * 往外报的出口 —— 内核不认识日志器：它吞掉的错误与经过叙述都交给宿主给的一个函数（见 `KernelOptions.report`），
 * 记成什么样、去哪里是宿主的事。
 */

/** 往外报的级别 */
export type ReportLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * 内核往外报的出口。scope 是这条报告说的是谁：一个插件实例的事（登记、启停、卸载、一次激活的经过、内核替它吞掉的错误；
 * 管理动作被拒的，是动作指向的那个 id）是它的实例 id，与登记位次同一个值；宿主根的与不针对某一个 id 的（内核起停、
 * required 互相等的一组、没给实例 id 而定义或登记选项无效被拒的登记）是空串。message 之后是附带的值，多半是内核吞掉的
 * 那个错误。
 * 宿主给的实现不得抛错；它返回什么内核都不看、不等。
 */
export type Report = (level: ReportLevel, scope: string, message: string, ...args: unknown[]) => void;

/**
 * 绑在一个 scope 上往外报的那一面：每次激活（含宿主根）的资源记录各有一个，scope 是这次激活的登记位次，当场交给出口。
 * 四个方法都不交回出口的返回值：报告常被写成箭头函数的返回值、交回要等的地方。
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
 * 报告不当场执行宿主的代码，宿主在出口里发起的管理动作或 stop() 看到的是改完之后的状态。各次激活的资源记录报的不推迟
 * （见 Reporter）。
 * @internal
 */
export const deferred =
  (inner: Report): Report =>
  (...report) =>
    queueMicrotask(() => inner(...report));
