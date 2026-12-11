import type { Report } from '../../packages/kernel/src/index.js';
import { Reporter } from '../../packages/kernel/src/infrastructure/report.js';
import type { Logger } from '../../packages/schema-log/src/index.js';

/**
 * 把内核往外报的出口接到一个日志器上：记在空串名下的交给它自己，其余的交给它按 scope 派生的子日志器。
 * 内核用例要用日志器看内核报了什么、或只是要一个什么都不记的出口时用。
 */
export const reportTo =
  (logger: Logger): Report =>
  (level, scope, message, ...args) =>
    (scope === '' ? logger : logger.child(scope))[level](message, ...args);

/** 白盒用例直接建内核内部对象（资源记录、关闭先后）时用：往这个日志器报、记在空串名下的那一面 */
export const reporterTo = (logger: Logger): Reporter => new Reporter(reportTo(logger), '');
