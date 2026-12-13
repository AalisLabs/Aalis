import { LOG_LEVELS, type LogFilter } from '@aalis/api-webui';
import type { LogLevel } from '@aalis/schema-log';

export { logMatcher } from '@aalis/api-webui';

/** 读出筛选：三项都只收字符串，级别要是四种之一，空字符串当没给；写法不对回 undefined */
export function parseLogFilter(value: unknown): LogFilter | undefined {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null) return undefined;
  const { level, plugin, text } = value as Record<string, unknown>;
  const fields = { level, plugin, text };
  if (Object.values(fields).some(field => field !== undefined && typeof field !== 'string')) return undefined;
  if (level && !LOG_LEVELS.includes(level as LogLevel)) return undefined;
  return Object.fromEntries(Object.entries(fields).filter(([, field]) => field)) as LogFilter;
}
