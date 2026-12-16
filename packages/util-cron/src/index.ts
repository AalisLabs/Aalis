// ===== Cron 表达式解析与匹配（纯函数） =====
//
// POSIX 5 字段 cron + `@hourly`/`@daily`/... 别名 + `@every Ns` 间隔语法。
// 不 import core、不碰 node:，可在任何 JS 运行时调用；只依赖 @aalis/schema-i18n（校验不通过的原因是文字对象）。
//
// 订阅协议（CronEngine 服务契约）在 @aalis/api-cron-engine，
// 实现在 @aalis/plugin-cron-engine。

import type { TextRef } from '@aalis/schema-i18n';
import { t } from './texts.js';

// 别名表用 Map 而非对象字面量：字面量 + `aliases[s]` 真值查找会命中 Object.prototype
// 成员（'toString' / 'constructor' / '__proto__' …），把函数/对象当表达式返回，
// 破掉 `string | null` 契约 —— 下游 validateCronExpr/matchesCron 随即 TypeError，
// 而 scheduler 的 initJob 路径没有包裹，整个 apply 抛出、插件进 error 态。
const CRON_ALIASES = new Map<string, string>([
  ['@hourly', '0 * * * *'],
  ['@daily', '0 0 * * *'],
  ['@midnight', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'],
  ['@monthly', '0 0 1 * *'],
  ['@yearly', '0 0 1 1 *'],
  ['@annually', '0 0 1 1 *'],
]);

/**
 * 把 cron 表达式标准化：
 * - 5 字段 cron 原样返回
 * - 别名 `@hourly` / `@daily` / `@midnight` / `@weekly` / `@monthly` / `@yearly` / `@annually` 展开
 * - `@every Ns/Nm/Nh` 不在此处理（属于 interval 范畴），原样返回
 * - 其他无法识别返回 null
 */
export function normalizeCronExpr(input: string): string | null {
  const s = input.trim();
  if (s.startsWith('@every')) return s;
  const alias = CRON_ALIASES.get(s);
  if (alias) return alias;
  // 5 字段格式检查
  if (s.split(/\s+/).length === 5) return s;
  return null;
}

/**
 * 解析 cron 字段，返回命中数字集合。支持：`*`、`*\/5`、`1-5`、`1,3,5`、
 * 以及范围+步进 `1-30/5` 与 起点+步进 `0/15`（从起点步进到 max）。
 * 非法字段（如 `abc`、`5-`、超界单值）解析为空集，由 validateCronExpr 在创建期拒绝。
 */
export function parseCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    // 先拆步进：a-b/step、lo/step、*/step、a-b、lo、* 统一在此处理
    const [rangePart, stepPart] = trimmed.split('/');
    const step = stepPart !== undefined ? parseInt(stepPart, 10) : 1;
    if (Number.isNaN(step) || step <= 0) continue; // 非法/缺失步进值 → 跳过该 part
    let lo: number;
    let hi: number;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number);
      if (Number.isNaN(a) || Number.isNaN(b)) continue; // "5-"、"abc-def" 等
      lo = a;
      hi = b;
    } else {
      const n = parseInt(rangePart, 10);
      if (Number.isNaN(n)) continue;
      lo = n;
      hi = stepPart !== undefined ? max : n; // `lo/step` → lo..max 步进；裸单值 → 仅该值
    }
    // 夹到 [min,max]，避免越界（如分钟字段 "1-100" 不放入 60-99 这些非法分钟）
    for (let i = Math.max(min, lo); i <= Math.min(max, hi); i += step) result.add(i);
  }
  return result;
}

/**
 * 星期字段：cron 惯例允许 0-7，其中 0 与 7 均表示周日。以 [0,7] 解析后把 7 归一到 0，
 * 以匹配 Date/Intl 的 0-6（周日=0）语义 —— 否则 `* * * * 7` 会校验通过却永不触发。
 */
function parseWeekdayField(field: string): Set<number> {
  const set = parseCronField(field, 0, 7);
  if (set.has(7)) {
    set.delete(7);
    set.add(0);
  }
  return set;
}

/**
 * 拆分 Date 为 cron 字段需要的本地化数字。
 * - 未传 `timeZone`（或传空串）：使用进程本地时区（与 `Date.prototype.getXxx` 等价）
 * - 传 IANA tz（如 `Asia/Shanghai` / `Europe/London`）：用 Intl.DateTimeFormat 把同一瞬时换算到该时区
 */
export function dateFieldsInTimeZone(date: Date, timeZone?: string) {
  return dateFields(date, timeZone ? formatter(timeZone) : undefined);
}

function formatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function dateFields(date: Date, format?: Intl.DateTimeFormat) {
  if (!format) {
    return {
      minute: date.getMinutes(),
      hour: date.getHours(),
      day: date.getDate(),
      month: date.getMonth() + 1,
      weekday: date.getDay(),
    };
  }
  const parts: Record<string, string> = {};
  for (const p of format.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour),
    day: Number(parts.day),
    month: Number(parts.month),
    weekday: weekdayMap[parts.weekday],
  };
}

/** 编译标准化的五字段表达式。查找下一次触发时，所有候选时刻共用字段集合和时区格式器。 */
export function compileCron(normalized: string, timeZone?: string) {
  const [minute, hour, day, month, weekday] = normalized.split(/\s+/);
  const hours = parseCronField(hour, 0, 23);
  const days = parseCronField(day, 1, 31);
  const months = parseCronField(month, 1, 12);
  const weekdays = parseWeekdayField(weekday);
  const format = timeZone ? formatter(timeZone) : undefined;
  return {
    fields: (date: Date) => dateFields(date, format),
    minutes: parseCronField(minute, 0, 59),
    matchesHour: (f: ReturnType<typeof dateFields>) =>
      hours.has(f.hour) && days.has(f.day) && months.has(f.month) && weekdays.has(f.weekday),
  };
}

/**
 * 判断给定时间是否匹配 cron 表达式（5 字段或别名）。
 * 不处理 @every（应由订阅层用 setInterval）。
 *
 * @param timeZone 可选 IANA 时区名（如 `Asia/Shanghai`）。空串/未传 = 进程本地时区。
 */
export function matchesCron(expr: string, date: Date, timeZone?: string): boolean {
  const normalized = normalizeCronExpr(expr);
  if (!normalized || normalized.startsWith('@every')) return false;
  const cron = compileCron(normalized, timeZone);
  const f = cron.fields(date);
  return cron.minutes.has(f.minute) && cron.matchesHour(f);
}

/**
 * 解析 `@every 30s` / `@every 5m` / `@every 2h` 为秒数；不识别返回 0。
 */
export function parseEverySeconds(input: string): number {
  const m = input
    .trim()
    .toLowerCase()
    .match(/^@every\s+(\d+)\s*(s|m|h)?$/);
  if (!m) return 0;
  const n = parseInt(m[1], 10);
  const unit = m[2] ?? 's';
  if (unit === 'h') return n * 3600;
  if (unit === 'm') return n * 60;
  return n;
}

/**
 * 间隔的上限（秒）：`@every` 与上层的固定间隔都交给 setInterval，延时超过 32 位有符号毫秒（2^31-1，约 24.8 天）时 Node
 * 按 1 毫秒处理，任务变成每毫秒触发一次。取整秒，乘回毫秒不越界
 */
export const MAX_INTERVAL_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

/**
 * 校验间隔秒数（`@every` 与上层的固定间隔同一条）：要是大于 0、不超过 {@link MAX_INTERVAL_SECONDS} 的数。
 * 不通过时给原因：本包字典里的文字对象
 */
export function validateIntervalSeconds(seconds: unknown): TextRef | null {
  return typeof seconds === 'number' && seconds > 0 && seconds <= MAX_INTERVAL_SECONDS
    ? null
    : t('interval', { value: String(seconds), max: MAX_INTERVAL_SECONDS });
}

// ─── 表达式类型 ───

export type CronExprKind = 'cron' | 'interval';

/**
 * 校验结果。不通过时 text 是给人看的原因：字符串或文字对象（@aalis/schema-i18n），本包的实现给本包字典里的文字对象；
 * 交给模型与写日志的取 toSource，抛给人看的字符串用 Error、文字对象用 TextError
 */
export type ValidateResult =
  | { ok: true; kind: CronExprKind; normalized: string; intervalSeconds?: number }
  | { ok: false; text: string | TextRef };

/**
 * 校验表达式：cron（5 字段或别名）或 interval（`@every Ns/Nm/Nh`）。
 */
export function validateCronExpr(input: string): ValidateResult {
  const s = input.trim();
  if (!s) return { ok: false, text: t('empty') };
  if (s.startsWith('@every')) {
    const sec = parseEverySeconds(s);
    if (sec <= 0) return { ok: false, text: t('every', { expr: s }) };
    if (sec > MAX_INTERVAL_SECONDS) return { ok: false, text: t('interval', { value: s, max: MAX_INTERVAL_SECONDS }) };
    return { ok: true, kind: 'interval', normalized: s, intervalSeconds: sec };
  }
  const normalized = normalizeCronExpr(s);
  if (!normalized) return { ok: false, text: t('syntax', { expr: s }) };
  const fields = normalized.split(/\s+/);
  // 逐字段校验：任一字段解析为空集（如 `abc`、`5-`、超界单值）即拒绝，避免静默生成永不触发的死任务。
  const ranges: Array<[number, number]> = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7], // 星期：0-7，0 与 7 均为周日（cron 惯例）
  ];
  for (let i = 0; i < 5; i++) {
    if (parseCronField(fields[i], ranges[i][0], ranges[i][1]).size === 0) {
      return { ok: false, text: t('field', { field: i + 1, value: fields[i] }) };
    }
  }
  return { ok: true, kind: 'cron', normalized };
}
