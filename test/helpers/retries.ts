import { vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import type { App } from '../../packages/core/src/index.js';

/**
 * 经 app 里登记的模型调用时，瞬时失败的重试不真等：开假时钟（只接管 setTimeout 与 clearTimeout，照真实时间往前走，按停顿计的
 * 请求时限照常按真实时间到），每报一步重试的开始（api-llm 的 retrying 报的 session:step），就把假时钟推过这一步要等的秒数。
 * 请求要带会话 id，retrying 才报这一步。交回的函数退订并还原时钟，
 * 还没推的不再推：下一个用例的假时钟不替这一个往前走
 */
export function skipRetryWaits(app: App): () => void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  let active = true;
  const off = app.bind({ events }).events.use.on('session:step', ({ kind, status, text }) => {
    if (kind !== 'llm-retry' || status !== 'start' || typeof text === 'string') return;
    const seconds = Number(text.params?.seconds);
    // 报这一步之后才定下等的定时器：下一拍再推
    setImmediate(() => active && vi.advanceTimersByTime(seconds * 1000));
  });
  return () => {
    active = false;
    off();
    vi.useRealTimers();
  };
}
