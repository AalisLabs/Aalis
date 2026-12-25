import { vi } from 'vitest';

/** 让假时钟推得动 AbortSignal.timeout：原生的计时不经 setTimeout，换成经它的，同原生一样只收非负整数。vi.restoreAllMocks 还原 */
export function fakeAbortTimeouts(): void {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    if (!Number.isInteger(ms) || ms < 0) throw new RangeError(`AbortSignal.timeout 不收 ${ms}`);
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      ms,
    );
    return controller.signal;
  });
}
