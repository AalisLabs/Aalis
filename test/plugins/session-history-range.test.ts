import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTimestamp, resolveTimeRange } from '../../packages/plugin-tool-session/src/index.js';

// ════════════════════════════════════════════════════════════
// session_get_history — 时间区间解析（纯函数）
// ════════════════════════════════════════════════════════════

const NOW = Date.parse('2026-06-15T12:00:00Z');

describe('parseTimestamp', () => {
  it('数字按毫秒时间戳原样返回', () => {
    expect(parseTimestamp(1_700_000_000_000)).toBe(1_700_000_000_000);
  });
  it('纯数字字符串当毫秒时间戳', () => {
    expect(parseTimestamp('1700000000000')).toBe(1_700_000_000_000);
  });
  it('ISO 8601 字符串解析为毫秒', () => {
    expect(parseTimestamp('2026-06-15T12:00:00Z')).toBe(NOW);
  });
  it('没写年份的不收（会被读成 2001 年）；写了年份的本地时间照收', () => {
    expect(parseTimestamp('12/22 12:30')).toBeNull();
    expect(parseTimestamp('2025/12/22 12:30')).toBe(new Date(2025, 11, 22, 12, 30).getTime());
  });
  it('写了年份没写到日的不收：说不清是哪一刻', () => {
    expect(parseTimestamp('2026-12')).toBeNull();
    expect(parseTimestamp('2026/12')).toBeNull();
  });
  // Date.parse 把月末之后的那几天推进下个月，2 月 30 日读成 3 月 2 日
  it.each([
    '2026-11-31',
    '2026-02-30T09:00',
    '2027-02-29 09:00',
    '2026/11/31 09:00',
    '2026-11-31T09:00+08:00',
    '2026-13-01',
    '2026-00-10',
  ])('没有这一天的不收：%s', text => {
    expect(parseTimestamp(text)).toBeNull();
    expect(parseTimestamp(text, '23:59:59.999')).toBeNull();
  });
  it.each([
    ['2028-02-29', new Date(2028, 1, 29).getTime()],
    ['2026-1-5 9:00', new Date(2026, 0, 5, 9).getTime()],
    ['2026-12-22T15:00:30.5', new Date(2026, 11, 22, 15, 0, 30, 500).getTime()],
    ['2026-12-22 15:00 +08:00', Date.UTC(2026, 11, 22, 7)],
    ['2026-12-22T15:00-0500', Date.UTC(2026, 11, 22, 20)],
    ['2026-12-22t15:00z', Date.UTC(2026, 11, 22, 15)],
  ])('有这一天的照收：%s', (text, at) => {
    expect(parseTimestamp(text)).toBe(at);
  });
  // CST 在这里多半说的是北京时间，Date.parse 按美国中部时间读
  it.each([
    '2026-12-22 15:00 CST',
    '2026-12-22 15:00 左右',
    '2026-12-22 上午',
  ])('时刻后面跟着别的字的不收：%s', text => {
    expect(parseTimestamp(text)).toBeNull();
  });
  it('太小的数不是毫秒时间戳（不带分隔的日期、按秒的时间戳），不当成 1970 年', () => {
    for (const value of ['20261222', 20261222, '1782000000', 1_782_000_000, 1, -1])
      expect(parseTimestamp(value)).toBeNull();
  });
  it('0 是从头', () => {
    expect([parseTimestamp(0), parseTimestamp('0')]).toEqual([0, 0]);
  });
  it('空 / null / 非法字符串返回 null', () => {
    expect(parseTimestamp('')).toBeNull();
    expect(parseTimestamp(null)).toBeNull();
    expect(parseTimestamp(undefined)).toBeNull();
    expect(parseTimestamp('not-a-date')).toBeNull();
    expect(parseTimestamp('2026-13-01')).toBeNull();
    expect(parseTimestamp(Number.NaN)).toBeNull();
  });
});

describe('resolveTimeRange', () => {
  it('无任何时间入参 → null（退回条数检索）', () => {
    expect(resolveTimeRange({}, NOW)).toBeNull();
  });

  it('within_minutes → [now - N 分钟, now]', () => {
    const r = resolveTimeRange({ within_minutes: 30 }, NOW);
    expect(r).toEqual({ fromTs: NOW - 30 * 60_000, toTs: NOW });
  });

  it('within_minutes 非正数 → 错误', () => {
    expect(resolveTimeRange({ within_minutes: 0 }, NOW)).toEqual({ error: expect.stringContaining('正数') });
    expect(resolveTimeRange({ within_minutes: -5 }, NOW)).toEqual({ error: expect.stringContaining('正数') });
    expect(resolveTimeRange({ within_minutes: 'abc' }, NOW)).toEqual({ error: expect.stringContaining('正数') });
  });

  it('since 给定、until 省略 → until 默认取 now', () => {
    const r = resolveTimeRange({ since: '2026-06-15T11:00:00Z' }, NOW);
    expect(r).toEqual({ fromTs: Date.parse('2026-06-15T11:00:00Z'), toTs: NOW });
  });

  it('since + until 绝对区间', () => {
    const r = resolveTimeRange({ since: '2026-06-15T08:00:00Z', until: '2026-06-15T10:00:00Z' }, NOW);
    expect(r).toEqual({
      fromTs: Date.parse('2026-06-15T08:00:00Z'),
      toTs: Date.parse('2026-06-15T10:00:00Z'),
    });
  });

  it('until 给定、since 省略 → from 取 0（开区间到上界）', () => {
    const r = resolveTimeRange({ until: '2026-06-15T10:00:00Z' }, NOW);
    expect(r).toEqual({ fromTs: 0, toTs: Date.parse('2026-06-15T10:00:00Z') });
  });

  it('since 晚于 until → 错误', () => {
    const r = resolveTimeRange({ since: '2026-06-15T10:00:00Z', until: '2026-06-15T08:00:00Z' }, NOW);
    expect(r).toEqual({ error: expect.stringContaining('不能晚于') });
  });

  it('since、until 读不成 → 错误，写明该怎么写：没有那一天、带 T 的有一项只写一位或用斜杠的，年月日都写全了，不叫人去补', () => {
    const hint =
      '（写成 2026-12-24、2026-12-24T08:00 这样：年月日写全、有这一天，带 T 的月、日、时、分各两位、用连字符；也可以给毫秒时间戳）';
    for (const text of ['yesterday', '2026-02-30', '2026-06-15T8:00', '2026-6-5T08:00', '2026/06/15T08:00']) {
      expect(resolveTimeRange({ since: text }, NOW)).toEqual({ error: `无法解析 since 时间：${text}${hint}` });
      expect(resolveTimeRange({ until: text }, NOW)).toEqual({ error: `无法解析 until 时间：${text}${hint}` });
    }
  });

  it('since/until 优先于 within_minutes（绝对区间覆盖相对）', () => {
    const r = resolveTimeRange({ within_minutes: 30, since: '2026-06-15T11:00:00Z' }, NOW);
    expect(r).toEqual({ fromTs: Date.parse('2026-06-15T11:00:00Z'), toTs: NOW });
  });

  it('毫秒时间戳字符串也能作 since/until', () => {
    const from = NOW - 60 * 60_000;
    const r = resolveTimeRange({ since: String(from), until: String(NOW) }, NOW);
    expect(r).toEqual({ fromTs: from, toTs: NOW });
  });
});

describe('只写日期', () => {
  afterEach(() => vi.unstubAllEnvs());

  // 与历史里每句话前的时间标注、易变块里的当前时间同一个时区
  it.each([
    'Asia/Shanghai',
    'America/New_York',
  ])('按进程的时区算：since 从那天零点起，until 到那天的最后一刻，两头写同一天就是那一整天；TZ 为 %s', tz => {
    vi.stubEnv('TZ', tz);
    const day = { fromTs: new Date(2026, 11, 24).getTime(), toTs: new Date(2026, 11, 25).getTime() - 1 };
    const now = new Date(2026, 11, 26, 10, 0).getTime();
    expect(resolveTimeRange({ since: '2026-12-24' }, now)).toEqual({ fromTs: day.fromTs, toTs: now });
    expect(resolveTimeRange({ since: '2026-12-24', until: '2026-12-24' }, now)).toEqual(day);
    expect(resolveTimeRange({ since: ' 2026/12/24 ', until: '2026/12/24' }, now)).toEqual(day);
  });

  it('写到时分的不受影响：until 就是那一刻', () => {
    expect(resolveTimeRange({ until: '2026-12-24T18:00' }, NOW)).toEqual({
      fromTs: 0,
      toTs: new Date(2026, 11, 24, 18, 0).getTime(),
    });
  });
});
