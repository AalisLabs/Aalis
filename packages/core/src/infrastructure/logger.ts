/**
 * 日志接口 —— core 各子系统与插件持有的最小日志面。
 *
 * core 不带实现：宿主经 `AppOptions.logger` 注入，日志去哪里、带不带时间都是那个实现的事。
 * 注入的实现须保证：四个日志方法与 `child` 不抛错，日志方法不返回 thenable（日志调用常被写成箭头函数的返回值，
 * 交回要等的地方）；`child` 交回的也是满足这些要求的 Logger。
 */
export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  /**
   * 派生带子作用域的 Logger。内核调用它的时机：建 App 时一次（插件管理器的 `plugins` 作用域）；登记插件时，每条通过定义与
   * 配置校验的登记一次（之后才被拒的登记也已调过），这条登记的各次激活共用派生出的那一个
   */
  child(scope: string): Logger;
}

/**
 * 只写日志、不派生子作用域的那一面：core 内部只往里写的地方（插件管理器与编排层）收这个。
 * @internal
 */
export type LogWriter = Omit<Logger, 'child'>;

/**
 * 推迟交付的 Logger：调用当场返回，日志在下一个微任务交给 inner，彼此的先后不变。inner 须不抛（Logger 的实现方
 * 保证）。插件管理器用它：状态改到一半时记的日志不当场执行宿主的日志代码，宿主日志回调里发起的
 * 管理动作或 stop() 看到的是改完之后的状态。插件自己的日志不推迟。
 * @internal
 */
export function deferredLogger(inner: Logger): LogWriter {
  const forward =
    (level: keyof LogWriter): Logger[keyof LogWriter] =>
    (...args) =>
      queueMicrotask(() => inner[level](...args));
  return {
    debug: forward('debug'),
    info: forward('info'),
    warn: forward('warn'),
    error: forward('error'),
  };
}
