import { performance } from 'node:perf_hooks';
import { vi } from 'vitest';

// 看一段工作让没让出事件循环：不靠墙钟。用完 vi.restoreAllMocks()

/** 每看一次事件循环又忙了 step 毫秒；让出的那一段不真等，转 turnsFor(毫秒数) 圈就回来，缺省一圈 */
export function busyClock(step: number, turnsFor: (ms: number) => number = () => 1): void {
  let active = 0;
  vi.spyOn(performance, 'eventLoopUtilization').mockImplementation(from => {
    active += step;
    return { active: active - (from?.active ?? 0), idle: 0, utilization: 1 };
  });
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => {
    let left = turnsFor(ms);
    const turn = () => (--left > 0 ? setImmediate(turn) : run());
    setImmediate(turn);
  }) as never);
}

/** 跑 work，数期间事件循环转了几圈；每转一圈调一次 onTurn，给它这是第几圈（从 1 数） */
export async function turnsDuring<T>(work: () => Promise<T>, onTurn?: (turn: number) => unknown) {
  let turns = 0;
  let running = true;
  const tick = () => {
    if (!running) return;
    turns++;
    onTurn?.(turns);
    setImmediate(tick);
  };
  setImmediate(tick);
  try {
    return { result: await work(), turns };
  } finally {
    running = false;
  }
}
