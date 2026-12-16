// ════════════════════════════════════════════════════════════
// 终端客户端自己处理的三条指令：/new 另起会话，/resume 列出「我的」区的会话或接回其中一个，/continue 请当前会话接着做被打断的
// 那一轮。一行以这三个词开头才由客户端处理，其余斜杠指令照原样发给实例；实例以后登记同名的指令会被这里挡住
// ════════════════════════════════════════════════════════════

import type { SessionSummary } from '@aalis/api-session-protocol';
import type { Localized } from '@aalis/schema-i18n';
import cliTruncate from 'cli-truncate';
import stringWidth from 'string-width';
import { sanitizeInline } from './fold.js';
import { t } from './texts.js';
import type { Localize } from './tui.js';

/** /new 与 /continue；/resume 不带参数是列出，带一个是接回（编号或会话 id）；参数不对的写用法 */
export type LocalCommand =
  | { name: 'new' }
  | { name: 'continue' }
  | { name: 'resume'; target?: string }
  | { name: 'usage' };

/** 这一行是客户端自己的指令时交回它 */
export function parseLocal(line: string): LocalCommand | undefined {
  const [word, ...args] = line.match(/\S+/g) ?? [];
  if (word === '/new') return args.length === 0 ? { name: 'new' } : { name: 'usage' };
  if (word === '/continue') return args.length === 0 ? { name: 'continue' } : { name: 'usage' };
  if (word === '/resume') return args.length <= 1 ? { name: 'resume', target: args[0] } : { name: 'usage' };
  return undefined;
}

/** /resume 列出的一行：编号、标题、最后活动，再写状态（当前的、运行中、出错、被打断、有新回复） */
export function sessionRow(
  session: Localized<SessionSummary>,
  index: number,
  current: boolean,
): (width: number, localize: Localize) => string {
  const title = sanitizeInline(session.title);
  const at = session.updatedAt;
  const marks = [
    current && t('sessionCurrent'),
    session.running && t('sessionRunning'),
    session.error && t('sessionError'),
    session.interrupted && t('sessionInterrupted'),
    session.unread && t('sessionUnread'),
  ].filter(mark => mark !== false);
  return (width, localize) => {
    const row = (title: string) => localize(t('resumeRow', { index, title, at }));
    const separator = localize(t('partsSeparator'));
    const status = localize(marks).join(separator);
    const suffix = status ? separator + status : '';
    const reserved = stringWidth(row('') + suffix);
    if (reserved > width) return localize(t('resumeShort', { index, status }));
    return row(cliTruncate(title, width - reserved)) + suffix;
  };
}
