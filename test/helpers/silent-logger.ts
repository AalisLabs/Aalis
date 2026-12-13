import type { Logger } from '../../packages/core/src/index.js';

/** 什么都不写的 logger：不看日志的用例建 App、建被测对象时用。`child` 交回另一个，换掉它身上的方法不连带子 logger */
export function silentLogger(): Logger {
  return { debug() {}, info() {}, warn() {}, error() {}, child: () => silentLogger() };
}

export function recordingLogger() {
  const logger = Object.assign(silentLogger(), { errors: [] as unknown[][] });
  logger.child = () => logger;
  logger.error = (...args) => void logger.errors.push(args);
  return logger;
}
