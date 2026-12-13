import { describe, expect, it } from 'vitest';
import { Resources } from '../../packages/kernel/src/resources/resources.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { reporterTo } from '../helpers/report-to.js';

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => {
    open = resolve;
  });
  return { promise, open };
}

/** 让手头排着的微任务都跑完：之后还没发生的，是在等别的事落定 */
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function stubLogger(): Logger {
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  return logger;
}

describe('Resources 的关闭过程', () => {
  // 两者谁后落定都一样：先落定的那一个不够，撤回与清理等另一个
  it.each([
    {
      last: '初始化',
      settled: ['handed-over', 'initialized'],
      // 等初始化期间先登记的 during，初始化里才登记 late：逆序清理 late 在前
      cleanup: ['late', 'during', 'first'],
    },
    {
      last: '交接',
      settled: ['initialized', 'handed-over'],
      cleanup: ['during', 'late', 'first'],
    },
  ])('断开信号、切断对外登记不等初始化与交接；两者都落定之后才撤回、逆序清理、收尾（$last 后落定）', async ({
    last,
    settled,
    cleanup,
  }) => {
    const initialization = gate();
    const handover = gate();
    const trace: string[] = [];
    const life = new Resources('t', reporterTo(stubLogger()), {
      cut: cuts => {
        cuts();
        trace.push('handover');
        return handover.promise.then(() => void trace.push('handed-over'));
      },
      afterCleanup: () => void trace.push('finished'),
    });
    life.signal.addEventListener('abort', () => void trace.push('abort'));
    life.onCut(() => void trace.push('cut'));
    life.trackWithdrawal(() => trace.push('withdraw'), 'withdraw');
    life.disposables.push(() => trace.push('first'));
    life.trackInitialization(
      initialization.promise.then(() => {
        trace.push('initialized');
        // 初始化途中才拿到的资源：清理链还没取走，照常进链
        life.disposables.push(() => trace.push('late'));
      }),
    );

    let finished = false;
    life.markClosing();
    const closing = life.close().then(() => {
      finished = true;
    });
    expect(trace).toEqual(['abort', 'cut', 'handover']);
    expect(life.disposed).toBe(true);

    const [earlier, later] = last === '初始化' ? [handover, initialization] : [initialization, handover];
    earlier.open();
    await tick();
    expect(finished).toBe(false);
    expect(trace).not.toContain('withdraw');
    life.disposables.push(() => trace.push('during'));
    later.open();
    await closing;
    expect(trace).toEqual(['abort', 'cut', 'handover', ...settled, 'withdraw', ...cleanup, 'finished']);
  });

  it('close 的同步段里断开信号、执行切断项；清理不在调用方的栈上执行，关完等异步清理落定', async () => {
    const started = gate();
    const released = gate();
    const trace: string[] = [];
    const life = new Resources('t', reporterTo(stubLogger()), {
      cut: cuts => void cuts(),
      afterCleanup: () => void trace.push('finished'),
    });
    life.signal.addEventListener('abort', () => void trace.push('abort'));
    life.onCut(() => void trace.push('cut'));
    life.disposables.push(async () => {
      trace.push('start');
      started.open();
      await released.promise;
      trace.push('end');
    });
    const closing = life.close();
    expect(trace).toEqual(['abort', 'cut']);
    await started.promise;
    await tick();
    expect(trace).toEqual(['abort', 'cut', 'start']);
    released.open();
    await closing;
    expect(trace).toEqual(['abort', 'cut', 'start', 'end', 'finished']);
  });
});
