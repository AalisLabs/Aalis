import { App, services } from '@aalis/core';
import type { LogEntry } from '@aalis/schema-log';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CronEngine, cronEngine } from '../../packages/api-cron-engine/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { dateFieldsInTimeZone, matchesCron } from '../../packages/util-cron/src/index.js';
import { stream } from '../helpers/interleave.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// cron-engine 主循环：整分钟边界重排 + 回补
//
// 旧实现是「对齐一次 setTimeout + setInterval(60_000)」：interval 的误差会累积，
// 累计满一分钟就整分钟丢触发；tick 晚到（事件循环阻塞 / 机器休眠唤醒）时也只求值
// 当前这一分钟，中间的分钟静默消失（"每天 02:00 备份"那一分钟就这么没了）。
//
// 现语义：每轮按下一个整分钟边界重排 setTimeout；tick 时把
// (lastTickMinute, 当前整分钟] 之间每个整分钟各求值一遍；落后超过 5 分钟只回补
// 最近 5 分钟并 warn 一次说明跳过了多少分钟。
//
// 测法：真插件 + 真 setTimeout 队列（vitest 假定时器），墙上时钟单独用 Date.now
// spy 驱动——这样才能造出「定时器比墙上时钟晚到」这种漂移/休眠场景（假定时器的
// setSystemTime 会连带平移定时器，造不出偏差）。
// ════════════════════════════════════════════════════════════

/** 本地 2026-01-01 00:00:00.000，整分钟对齐 */
const T0 = new Date(2026, 0, 1, 0, 0, 0, 0).getTime();
const MIN = 60_000;

interface Harness {
  app: App;
  engine: CronEngine;
  /** 设定「墙上时钟」（tick 里 Date.now() 的返回值） */
  setWall(ms: number): void;
  /** 把墙上时钟设到 ms，然后触发当前排着的那一轮 tick */
  fireTickAt(ms: number): void;
  /** 把墙上时钟设到 ms，然后只推进虚拟定时器 delay 毫秒（用于验证重排的间隔） */
  advanceAt(ms: number, delay: number): void;
  warns: string[];
}

async function withEngine(startWall: number, fn: (h: Harness) => Promise<void> | void): Promise<void> {
  const hub = new LogHub();
  const warns: string[] = [];
  const off = hub.onEntry((e: LogEntry) => {
    if (e.level === 'warn') warns.push(e.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  await app.plugins.register(cronEnginePlugin, {});
  if (app.plugins.getPlugin(cronEnginePlugin.name)?.state !== 'active')
    throw new Error('cron-engine 未激活，后面的 tick 断言会变成空转');
  const host = app.bind({ services });
  let wall = startWall;
  // 只假定时器 API：Date 留给下面的 spy 单独控制（setInterval 也假，@every 通道才数得出定时器）
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.spyOn(Date, 'now').mockImplementation(() => wall);
  const setWall = (ms: number) => {
    wall = ms;
  };
  try {
    await fn({
      app,
      engine: host.services.use.get(cronEngine) as CronEngine,
      setWall,
      fireTickAt(ms) {
        setWall(ms);
        vi.runOnlyPendingTimers();
      },
      advanceAt(ms, delay) {
        setWall(ms);
        vi.advanceTimersByTime(delay);
      },
      warns,
    });
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await app.stop().catch(() => {});
    off();
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('cron-engine 整分钟 tick', () => {
  it('tick 晚到不丢分钟：(上次, 当前] 每个整分钟各求值一遍', async () => {
    await withEngine(T0 + 5_000, async h => {
      let everyMinute = 0;
      let minute02 = 0;
      h.engine.subscribe('* * * * *', () => {
        everyMinute++;
      });
      h.engine.subscribe('2 * * * *', () => {
        minute02++;
      });
      // 第一轮按点到：只求值当前这一分钟（不回补启动之前）
      h.fireTickAt(T0 + MIN + 5);
      expect(everyMinute).toBe(1);
      expect(minute02).toBe(0);

      // 第二轮晚到：本该 00:02 醒，实际 00:03:00.700 才醒
      h.fireTickAt(T0 + 3 * MIN + 700);
      expect(minute02, '晚到的 tick 把 00:02 这一分钟整个跳过了').toBe(1);
      expect(everyMinute, '应补跑 00:02 与 00:03 两分钟').toBe(3);

      // 下一轮按「下一个整分钟边界」重排（此刻离 00:04 只剩 59.3s），不是固定 60s
      h.advanceAt(T0 + 4 * MIN + 20, MIN - 700 + 20);
      expect(everyMinute, '重排用了固定 60s，边界 00:04 被推迟').toBe(4);
    });
  });

  it('休眠 3 分钟：醒来回补 3 次，不报警', async () => {
    await withEngine(T0 + 1_000, async h => {
      let fired = 0;
      h.engine.subscribe('* * * * *', () => {
        fired++;
      });
      h.fireTickAt(T0 + MIN + 10);
      expect(fired).toBe(1);
      h.fireTickAt(T0 + 4 * MIN + 400);
      expect(fired, '休眠 3 分钟应回补 00:02/00:03/00:04 三次').toBe(4);
      expect(h.warns, '5 分钟以内的回补不该报警').toEqual([]);
    });
  });

  it('休眠 10 分钟：只回补最近 5 分钟，并 warn 一次说明跳过了几分钟', async () => {
    await withEngine(T0 + 1_000, async h => {
      let fired = 0;
      h.engine.subscribe('* * * * *', () => {
        fired++;
      });
      h.fireTickAt(T0 + MIN + 10);
      expect(fired).toBe(1);
      h.fireTickAt(T0 + 11 * MIN + 10);
      expect(fired, '落后 10 分钟应只回补 5 分钟').toBe(6);
      expect(h.warns).toHaveLength(1);
      expect(h.warns[0]).toMatch(/落后 10 分钟/);
      expect(h.warns[0], 'warn 得说清跳过了多少分钟').toMatch(/跳过 5 分钟/);
    });
  });

  it('墙钟回拨：按当前时刻重锚，回拨跨过的分钟不补跑，之后照常按分钟推进', async () => {
    await withEngine(T0 + 1_000, async h => {
      let fired = 0;
      h.engine.subscribe('* * * * *', () => {
        fired++;
      });
      // 正常运行到 00:05（首轮只求值当前分钟，第二轮回补 00:02~00:05）
      h.fireTickAt(T0 + MIN + 10);
      h.fireTickAt(T0 + 5 * MIN + 10);
      expect(fired).toBe(5);

      // 墙钟被拨回到 00:02（NTP 校正）：锚点停在未来 00:05，不重锚就会静默停摆
      h.fireTickAt(T0 + 2 * MIN + 10);
      expect(fired, '回拨这一轮只求值当前分钟 00:02，不补跑 00:03~00:05').toBe(6);
      expect(h.warns).toHaveLength(1);
      expect(h.warns[0]).toMatch(/墙钟回拨/);
      expect(h.warns[0], 'warn 得说清回拨跨过的分钟不补跑').toMatch(/不补跑/);

      // 重锚后照常一分钟一跳（锚点若仍停在 00:05，这一轮会静默不触发）
      h.fireTickAt(T0 + 3 * MIN + 10);
      expect(fired, '重锚后 00:03 应正常触发').toBe(7);
    });
  });

  it('dispose 后 subscribe 不复活主循环：陈旧服务引用不会留下越过卸载的定时器', async () => {
    await withEngine(T0 + 1_000, async h => {
      await h.app.stop();
      // 卸载后仍被握着的陈旧服务引用再 subscribe：不得把主循环重新启动
      h.engine.subscribe('* * * * *', () => {});
      expect(vi.getTimerCount(), 'dispose 后 subscribe 把 tick 循环重新启动了，定时器越过卸载活着').toBe(0);
    });
  });

  it('开始关之后到点的 tick 不再排下一轮：lifecycle.signal 已断', async () => {
    const app = new App({ logger: silentLogger() });
    try {
      await app.plugins.register(cronEnginePlugin, {});
      // 根跟随 cronEngine：cron-engine 开始关的那一刻断开信号、撤回服务，跟随的清理当场被调，这时它自己的清理还没跑
      const host = app.bind({ cronEngine });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      host.cronEngine.use.subscribe('* * * * *', () => {});
      expect(vi.getTimerCount(), '订阅启动了主循环').toBe(1);
      let before = -1;
      let pending = -1;
      host.cronEngine.follow(() => () => {
        before = vi.getTimerCount();
        vi.runOnlyPendingTimers();
        pending = vi.getTimerCount();
      });
      await app.stop();
      expect(before, '跟随的清理跑时 cron-engine 的清理还没清掉主循环').toBe(1);
      expect(pending, '已开始关还排出了下一轮 tick').toBe(0);
    } finally {
      vi.useRealTimers();
      await app.stop();
    }
  });

  it('dispose 后 subscribe 的 @every 同样不建定时器：interval 没人再清它，会越过卸载一直活着', async () => {
    await withEngine(T0 + 1_000, async h => {
      await h.app.stop();
      // interval 通道不经 scheduleNextTick，闸只设在那里时这里照建 setInterval，
      // 而 onDispose 早已执行完毕，intervalSubs 里这个新 timer 永远不会被 clearInterval
      const off = h.engine.subscribe('@every 1s', () => {});
      expect(vi.getTimerCount(), 'dispose 后 @every subscribe 建出了永不被清的 setInterval').toBe(0);
      expect(() => off(), '退订句柄应是可安全调用的空操作').not.toThrow();
    });
  });
});

function byMinute(expr: string, from: Date, count: number, timeZone?: string) {
  const start = new Date(from);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  for (let i = 0; i < count; i++) {
    const date = new Date(start.getTime() + i * MIN);
    if (matchesCron(expr, date, timeZone)) return date.getTime();
  }
  return null;
}

it('按小时查找与逐分钟匹配在随机时区、表达式、起点和查找范围下逐个一致', async () => {
  await withEngine(T0, ({ engine }) => {
    const random = stream(20261217).int;
    const zones = [
      undefined,
      'UTC',
      'America/New_York',
      'Australia/Lord_Howe',
      'Asia/Kolkata',
      'Asia/Kathmandu',
      'Pacific/Chatham',
    ];
    for (let i = 0; i < 120; i++) {
      const timeZone = zones[random(zones.length)];
      const from = new Date(T0 + random(366 * 24 * 60 * MIN));
      const count = random(180) + 1;
      const f = dateFieldsInTimeZone(new Date(from.getTime() + random(count) * MIN), timeZone);
      const minute = [String(random(60)), '*/7', '0,15,59', '5-55/10'][random(4)];
      const hour = [String(f.hour), '*', '1-19/3', String(random(24))][random(4)];
      const expr = [
        minute,
        hour,
        random(2) ? f.day : '*',
        random(2) ? f.month : '*',
        random(2) ? f.weekday || 7 : '*',
      ].join(' ');
      expect(
        engine.nextFireTime(expr, from, count, { timeZone }),
        `${expr} ${timeZone} ${from.toISOString()} ${count}`,
      ).toBe(byMinute(expr, from, count, timeZone));
    }
  });
});

it.each([
  ['Pacific/Chatham', '2025-09-27T13:30Z', '45 3 * * 7', '2025-09-27T14:00Z'],
  ['Pacific/Chatham', '2025-04-05T13:30Z', '45 2 * * 0', '2025-04-05T14:00Z'],
  ['America/New_York', '2025-11-02T05:55Z', '0 1 * * *', '2025-11-02T06:00Z'],
  ['Australia/Lord_Howe', '2025-10-04T15:15Z', '30 2 * * *', '2025-10-04T15:30Z'],
  ['Asia/Kathmandu', '2025-06-30T18:09Z', '0 0 1 7 2', '2025-06-30T18:15Z'],
])('%s 从 %s 查到夏令时或日期边界，最后一分钟仍在查找范围内', async (timeZone, start, expr, hit) => {
  await withEngine(T0, ({ engine }) => {
    const from = new Date(start);
    const count = (Date.parse(hit) - from.getTime()) / MIN;
    expect(byMinute(expr, from, count, timeZone)).toBe(Date.parse(hit));
    expect(engine.nextFireTime(expr, from, count - 1, { timeZone })).toBeNull();
    expect(engine.nextFireTime(expr, from, count, { timeZone })).toBe(Date.parse(hit));
  });
});

it('45 分钟偏移的时区按当地零点触发', async () => {
  await withEngine(T0, ({ engine }) => {
    const from = new Date('2025-06-30T17:15Z');
    const next = engine.nextFireTime('0 0 * * *', from, 120, { timeZone: 'Asia/Kathmandu' });
    expect(next).toBe(Date.parse('2025-06-30T18:15Z'));
  });
});

it('查找范围只有最后一个有效分钟时，不读取范围外的时间', async () => {
  await withEngine(T0, ({ engine }) => {
    const from = new Date(8_640_000_000_000_000 - MIN);
    expect(engine.nextFireTime('0 1 * * *', from, 1, { timeZone: 'UTC' })).toBeNull();
  });
});

it.each(['0 0 2 * *', '0 0 * 2 *', '0 0 * * 5'])('当地零点的日期、月份或星期不满足 %s 时不触发', async expr => {
  await withEngine(T0, ({ engine }) => {
    expect(engine.nextFireTime(expr, new Date('2025-12-31T15:55Z'), 10, { timeZone: 'Asia/Shanghai' })).toBeNull();
  });
});

it('带时区的年度任务找下一年元旦时，共用一个时区格式器、每小时只换算头尾两次', async () => {
  await withEngine(T0, ({ engine }) => {
    const converted = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const from = new Date('2025-12-31T16:00:00Z');
    expect(engine.nextFireTime('@yearly', from, undefined, { timeZone: 'Asia/Shanghai' })).toBe(
      Date.parse('2026-12-31T16:00:00Z'),
    );
    expect(new Set(converted.mock.contexts).size).toBe(1);
    // 逐分钟找要换算 525,600 次。from 所在的那一小时（元旦零点）日期与小时都对，逐分钟看
    expect(converted.mock.calls.length).toBeLessThanOrEqual(365 * 24 * 2 + 60);
  });
});
