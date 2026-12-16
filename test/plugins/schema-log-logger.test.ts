import { constants } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';

describe('LogHub', () => {
  it('Logger 写入 → LogHub.push → 触发 onEntry 监听器', () => {
    const hub = new LogHub();
    const captured: string[] = [];
    hub.onEntry(e => captured.push(`${e.level}:${e.scope}:${e.message}`));
    const log = new DefaultLogger('t', 'debug', hub);
    log.info('hello');
    log.warn('oops');
    expect(captured).toEqual(['info:t:hello', 'warn:t:oops']);
  });

  it('Logger.child 继承同一 hub 与 minLevel', () => {
    const hub = new LogHub();
    const seen: string[] = [];
    hub.onEntry(e => seen.push(`${e.scope} ${e.message}`));
    const root = new DefaultLogger('root', 'warn', hub);
    const child = root.child('sub');
    child.info('低于门槛');
    child.warn('x');
    expect(seen).toEqual(['root:sub x']);
  });

  it('级别低于 minLevel 的日志被丢弃', () => {
    const hub = new LogHub();
    const seen: string[] = [];
    hub.onEntry(e => seen.push(e.level));
    const log = new DefaultLogger('t', 'warn', hub);
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(seen).toEqual(['warn', 'error']);
  });

  it('每个 LogHub 实例独立分配 seq（从 0 起单调递增）', () => {
    const hubA = new LogHub();
    const hubB = new LogHub();
    const a: number[] = [];
    const b: number[] = [];
    hubA.onEntry(e => a.push(e.seq));
    hubB.onEntry(e => b.push(e.seq));
    const logA = new DefaultLogger('a', 'debug', hubA);
    const logB = new DefaultLogger('b', 'debug', hubB);
    logA.info('第一条');
    logB.info('第一条');
    logA.info('第二条');
    logB.info('第二条');
    logA.info('第三条');
    expect(a).toEqual([0, 1, 2]);
    expect(b).toEqual([0, 1]);
  });

  it('allocSeq() 与日志方法共用同一计数器', () => {
    const hub = new LogHub();
    expect(hub.allocSeq()).toBe(0);
    const seen: number[] = [];
    hub.onEntry(e => seen.push(e.seq));
    new DefaultLogger('t', 'debug', hub).info('x');
    expect(seen).toEqual([1]);
    expect(hub.allocSeq()).toBe(2);
  });

  it('监听器抛错（同步或返回被拒的 Promise）不影响其余监听器，也不让日志调用抛出', async () => {
    const escaped: unknown[] = [];
    const onEscape = (reason: unknown) => void escaped.push(reason);
    process.on('unhandledRejection', onEscape);
    try {
      const hub = new LogHub();
      const seen: string[] = [];
      hub.onEntry(() => {
        throw new Error('sink down');
      });
      hub.onEntry(async () => {
        throw new Error('async sink down');
      });
      hub.onEntry(e => seen.push(e.message));
      const log = new DefaultLogger('t', 'debug', hub);
      expect(() => log.warn('hello')).not.toThrow();
      log.info('again');
      expect(seen).toEqual(['hello', 'again']);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(escaped).toEqual([]);
    } finally {
      process.off('unhandledRejection', onEscape);
    }
  });

  it('多 hub 隔离（订阅者互不串台）', () => {
    const hubA = new LogHub();
    const hubB = new LogHub();
    const a: string[] = [];
    const b: string[] = [];
    hubA.onEntry(e => a.push(e.message));
    hubB.onEntry(e => b.push(e.message));
    new DefaultLogger('a', 'debug', hubA).info('only-a');
    expect(a).toEqual(['only-a']);
    expect(b).toEqual([]);
  });

  it('onEntry 返回 dispose 函数解除订阅', () => {
    const hub = new LogHub();
    const seen: string[] = [];
    const off = hub.onEntry(e => seen.push(e.message));
    new DefaultLogger('t', 'debug', hub).info('a');
    off();
    new DefaultLogger('t', 'debug', hub).info('b');
    expect(seen).toEqual(['a']);
  });

  it('timestamp 是带本地时区偏移的 ISO-8601（偏移为 0 时写 Z），解析出的时刻与此刻相差不到 1 秒', () => {
    const hub = new LogHub();
    const captured: string[] = [];
    hub.onEntry(e => captured.push(e.timestamp));
    new DefaultLogger('tz', 'debug', hub).info('x');
    expect(captured).toHaveLength(1);
    const ts = captured[0];
    // 形如 2026-05-27T09:09:16.028+01:00 或 ...Z（偏移为 0 时）
    expect(ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:Z|[+-]\d{2}:\d{2})$/);
    // 解析回 Date 后毫秒级别接近 now（差距 < 1s）
    const parsed = Date.parse(ts);
    expect(Number.isFinite(parsed)).toBe(true);
    expect(Math.abs(parsed - Date.now())).toBeLessThan(1000);
  });
});

// 一次分发只送达它开始时已订阅的：分发途中新订阅的不收这一条，分发途中退订的不再收到。
// 每次订阅一条，同一函数订阅两次各算各的、各自退订。

const CAP = 1000; // 违例时会无限送达；数到上限停手，免得阻塞测试进程

describe('日志分发', () => {
  it('前一个订阅者在回调里同步记日志，后一个按序收到两条，随后加入的只收到排队的那条', () => {
    const hub = new LogHub();
    const logger = new DefaultLogger('t', 'info', hub);
    const seen: number[] = [];
    const joined: number[] = [];
    let got = 0;
    const off = hub.onEntry(() => {
      if (++got > 1) return;
      off();
      logger.info('回调里记的');
      hub.onEntry(next => void joined.push(next.seq));
    });
    hub.onEntry(entry => void seen.push(entry.seq));
    logger.info('第一条');
    expect(got).toBe(1);
    expect(seen).toEqual([0, 1]);
    expect(joined).toEqual([1]);
  });

  it('订阅者处理一条时退订再重订：同一条日志只送达一次', () => {
    const hub = new LogHub();
    const logger = new DefaultLogger('t', 'info', hub);
    let got = 0;
    hub.onEntry(() => {});
    const subscribe = () => {
      const off = hub.onEntry(() => {
        off();
        if (++got < CAP) subscribe();
      });
    };
    subscribe();
    logger.info('one');
    expect(got).toBe(1);
  });

  it('处理一条时退订了后一个订阅者：后一个这一条不再收到', () => {
    const hub = new LogHub();
    const logger = new DefaultLogger('t', 'info', hub);
    const got: string[] = [];
    let offLater = () => {};
    hub.onEntry(() => {
      got.push('first');
      offLater();
    });
    offLater = hub.onEntry(() => void got.push('later'));
    logger.info('one');
    expect(got).toEqual(['first']);
  });

  it('条目交给订阅者之前已冻结：前一个订阅者改不了它，后一个收到的是原样的', () => {
    const hub = new LogHub();
    const seen: unknown[] = [];
    hub.onEntry(e => {
      (e as { seq: number }).seq += 100;
    });
    hub.onEntry(e => seen.push([e.seq, e.message, Object.isFrozen(e)]));
    new DefaultLogger('t', 'info', hub).info('x');
    expect(seen).toEqual([[0, 'x', true]]);
  });

  it('同一函数订阅两次各收一份，各自退订', () => {
    const hub = new LogHub();
    const logger = new DefaultLogger('t', 'info', hub);
    const got: string[] = [];
    const listener = (entry: { message: string }) => void got.push(entry.message);
    const offFirst = hub.onEntry(listener);
    hub.onEntry(listener);
    logger.info('a');
    offFirst();
    logger.info('b');
    expect(got).toEqual(['a', 'a', 'b']);
  });
});

describe('DefaultLogger 时钟注入（确定性时间戳）', () => {
  it('注入固定时钟 → 时间戳确定、不取墙上时间', () => {
    const hub = new LogHub();
    const seen: string[] = [];
    hub.onEntry(e => seen.push(e.timestamp));
    const fixed = new Date('2020-06-15T08:30:00.000Z');
    const log = new DefaultLogger('t', 'debug', hub, () => fixed);
    log.info('a');
    log.info('b');
    // 两条都用注入时钟 → 时间戳相同（墙上时钟会各不相同），且解析回等于注入瞬间
    expect(seen[0]).toBe(seen[1]);
    expect(new Date(seen[0]).getTime()).toBe(fixed.getTime());
  });

  it('child 继承注入的时钟', () => {
    const hub = new LogHub();
    let ts = '';
    hub.onEntry(e => {
      ts = e.timestamp;
    });
    const fixed = new Date('2021-01-01T00:00:00.000Z');
    new DefaultLogger('root', 'info', hub, () => fixed).child('sub').info('x');
    expect(new Date(ts).getTime()).toBe(fixed.getTime());
  });
});

describe('附加参数渲染（core 记错误一律把错误对象作附加参数，靠这里带出 stack）', () => {
  it('Error 渲染成 stack（含 message 与调用帧），带字符串 stack 的普通对象同样打 stack', () => {
    const hub = new LogHub();
    const messages: string[] = [];
    hub.onEntry(e => messages.push(e.message));
    const log = new DefaultLogger('t', 'debug', hub);
    log.error('加载失败:', new Error('boom'));
    log.warn('普通对象:', { stack: 'FakeError: far\n    at somewhere' });
    expect(messages[0]).toContain('加载失败:');
    expect(messages[0]).toContain('Error: boom');
    expect(messages[0], '内插 message 会丢掉调用帧，附加参数不会').toMatch(/\n\s+at /);
    // 鸭子分支把 stack 原样打出；退化到 JSON.stringify 会变成 {"stack":"…\\n…"}，换行成字面量
    expect(messages[1]).toMatch(/普通对象: FakeError: far\n\s+at somewhere$/);
  });

  it('JSON.stringify 失败后 String(v) 也抛的对象（null 原型带循环引用 / BigInt）不让日志调用抛出', () => {
    const hub = new LogHub();
    const messages: string[] = [];
    hub.onEntry(e => messages.push(e.message));
    const log = new DefaultLogger('t', 'debug', hub);
    const cyclic: Record<string, unknown> = Object.create(null);
    cyclic.self = cyclic;
    const withBigInt: Record<string, unknown> = Object.create(null);
    withBigInt.n = 1n;
    expect(() => log.warn('循环:', cyclic)).not.toThrow();
    expect(() => log.warn('大整数:', withBigInt)).not.toThrow();
    expect(messages).toEqual(['循环: [object Object]', '大整数: [object Object]']);
  });

  it('渲染本身会抛的参数（已撤销的 Proxy、stack getter 抛错、getPrototypeOf 陷阱抛错）输出固定占位串，日志调用不抛', () => {
    const hub = new LogHub();
    const messages: string[] = [];
    hub.onEntry(e => messages.push(e.message));
    const log = new DefaultLogger('t', 'debug', hub);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const badStack = {
      get stack(): string {
        throw new Error('stack getter');
      },
    };
    const badProto = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('getPrototypeOf trap');
        },
      },
    );
    expect(() => log.error('撤销:', revocable.proxy)).not.toThrow();
    expect(() => log.error('stack:', badStack)).not.toThrow();
    expect(() => log.error('原型:', badProto, '其余参数照常')).not.toThrow();
    expect(messages).toEqual([
      '撤销: [无法渲染的参数]',
      'stack: [无法渲染的参数]',
      '原型: [无法渲染的参数] 其余参数照常',
    ]);
  });

  it('渲染结果不是字符串（stack 被赋成非字符串、toJSON 返回 undefined）时在兜底内规整，日志调用不抛', () => {
    const hub = new LogHub();
    const messages: string[] = [];
    hub.onEntry(e => messages.push(e.message));
    const log = new DefaultLogger('t', 'debug', hub);
    const symbolStack = new Error('x');
    (symbolStack as { stack?: unknown }).stack = Symbol('s');
    const nullProtoStack = new Error('x');
    (nullProtoStack as { stack?: unknown }).stack = Object.create(null);
    // 鸭子分支：类型检查时读到字符串，取值时第二次读到 null 原型对象
    let reads = 0;
    const flipStack = {
      get stack(): unknown {
        reads += 1;
        return reads === 1 ? 'at x' : Object.create(null);
      },
    };
    expect(() => log.error('Symbol:', symbolStack)).not.toThrow();
    expect(() => log.error('null 原型:', nullProtoStack)).not.toThrow();
    expect(() => log.error('二次读取:', flipStack)).not.toThrow();
    log.error('toJSON:', { toJSON: () => undefined });
    expect(messages).toEqual([
      'Symbol: Symbol(s)',
      'null 原型: [无法渲染的参数]',
      '二次读取: [无法渲染的参数]',
      'toJSON: undefined',
    ]);
  });
});

describe('DefaultLogger 附加参数与时间戳渲染', () => {
  function collect(now?: () => Date) {
    const hub = new LogHub();
    const entries: { message: string; timestamp: string }[] = [];
    hub.onEntry(e => void entries.push({ message: e.message, timestamp: e.timestamp }));
    return { log: new DefaultLogger('t', 'debug', hub, now), entries };
  }

  it('普通对象与数组按 JSON 渲染，循环引用退化为 String 而不抛', () => {
    const { log, entries } = collect();
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    log.info('ctx', { a: 1, b: [2, 'x'] }, [1, 'y']);
    log.info('loop', circular);
    expect(entries.map(e => e.message)).toEqual(['ctx {"a":1,"b":[2,"x"]} [1,"y"]', 'loop [object Object]']);
  });

  it('字符串原样、null/undefined 与数字、布尔、bigint、symbol 走 String', () => {
    const { log, entries } = collect();
    log.info('vals', 'plain', null, undefined, 42, true, 10n, Symbol('s'));
    expect(entries[0].message).toBe('vals plain null undefined 42 true 10 Symbol(s)');
  });

  it('附加参数多到八万个：传得进日志方法的就记得下，不抛错', () => {
    const hub = new LogHub();
    const lengths: number[] = [];
    hub.onEntry(e => lengths.push(e.message.length));
    const values = Array<string>(80000).fill('x');
    expect(() => new DefaultLogger('t', 'info', hub).info('items', ...values)).not.toThrow();
    expect(lengths).toEqual([160005]);
  });

  it('附加参数拼起来超过字符串上限时不抛错，中枢只收到一条正文', () => {
    const { log, entries } = collect();
    const piece = 'x'.repeat(1024 * 1024);
    expect(() => log.info('正文', ...Array<string>(513).fill(piece))).not.toThrow();
    expect(entries.map(entry => entry.message)).toEqual(['正文']);
  });

  it('子日志器的作用域拼起来超过字符串上限时 child 不抛错，交回的日志器记在本级的作用域下', () => {
    const hub = new LogHub();
    const scopes: string[] = [];
    hub.onEntry(entry => void scopes.push(entry.scope));
    new DefaultLogger('t', 'info', hub).child('x'.repeat(constants.MAX_STRING_LENGTH)).info('正文');
    expect(scopes).toEqual(['t']);
  });

  it('没有 stack 的 Error 退化为 name: message', () => {
    const { log, entries } = collect();
    const err = new Error('no stack here');
    err.name = 'CustomError';
    err.stack = undefined;
    log.error('failed:', err);
    expect(entries[0].message).toBe('failed: CustomError: no stack here');
  });

  it('时间戳偏移：UTC 输出 Z，西区为负号，东区为正号且保留非整点分钟', () => {
    const at = (timezoneOffset: number) => {
      // 本地字段固定为 2026-01-02 03:04:05.006，只替换偏移，结果与运行机器的时区无关
      const d = new Date(2026, 0, 2, 3, 4, 5, 6);
      d.getTimezoneOffset = () => timezoneOffset;
      return d;
    };
    const stamps = [0, 210, -345].map(offset => {
      const { log, entries } = collect(() => at(offset));
      log.info('x');
      return entries[0].timestamp;
    });
    expect(stamps).toEqual([
      '2026-01-02T03:04:05.006Z',
      '2026-01-02T03:04:05.006-03:30',
      '2026-01-02T03:04:05.006+05:45',
    ]);
  });
});
