import type { LogEntry, Logger } from '@aalis/schema-log';
import type { HostLogs } from './host-logs-contract.js';

/** 宿主交来的日志来源：实时接它的日志中枢，历史由 `readRecent` 给 */
export interface HostLogSource {
  /**
   * 日志中枢的订阅口：每记一条调一次 listener，按 seq 递增，都在最外层的那次记日志返回之前（listener 里又记的也是）；
   * 返回退订。带历史的订阅靠这一点交接：`readRecent` 读得到的记录都已分发过，不会过一阵才到
   */
  hub: { onEntry(listener: (entry: LogEntry) => void): () => void };
  /**
   * 本轮启动以来最后 limit 条符合 accept 的日志，按 seq 升序。调用那一刻已经记下的都要读得到：把日志写成文件的宿主先把
   * 还没写的写完再读。不给时没有历史
   */
  readRecent?(limit: number, accept: (entry: LogEntry) => boolean): Promise<LogEntry[]>;
}

/**
 * host-logs 服务的实现：历史取宿主的 `readRecent`，实时接宿主的中枢。中枢分发时只把条目排进这个订阅的队列，listener 在之后的
 * 微任务里按序调：它是插件的代码，在记日志的调用栈上调的话，它做的事（保存配置、请求停机）会插进宿主与内核正做到一半的
 * 同步段。带历史的先补发订阅之前的最近几条，这期间到的排着；listener 在回调里记的也排在后面、同一轮里送完。
 * listener 抛错或返回被拒的 Promise 只丢掉那一条
 */
export function createHostLogs(source: HostLogSource, logger: Logger): HostLogs {
  const { hub } = source;
  const recent: HostLogs['recent'] = async (limit, options = {}) => {
    if (!source.readRecent || limit < 1) return [];
    const { before } = options;
    return source.readRecent(
      limit,
      entry => (before === undefined || entry.seq < before) && (options.match?.(entry) ?? true),
    );
  };
  return {
    recent,
    subscribe(listener, options = {}) {
      const history = options.history ?? 0;
      const queued: LogEntry[] = [];
      let loading = history > 0;
      let closed = false;
      const deliver = (entries: readonly LogEntry[]): void => {
        // 数组迭代每一步重读长度：送的途中新排上的也在这一轮送到
        for (const entry of entries) {
          if (closed) return;
          try {
            Promise.resolve(listener(entry)).catch(() => {});
          } catch {}
        }
      };
      const drain = (): void => {
        deliver(queued);
        queued.length = 0;
      };
      const off = hub.onEntry(entry => {
        // 队列空着才排微任务：不空的已经排好了，或等历史补发完一起送。排上了才入队：离栈上限很近时排微任务自己会抛出，
        // 先入队的话队列从此不空，再没有哪一条去排
        if (queued.length === 0 && !loading) queueMicrotask(drain);
        queued.push(entry);
      });
      if (history > 0)
        // 历史只取排着的第一条之前的：要的是订阅之前的最近几条，订阅之后的由实时这一路送
        void recent(history, { match: entry => entry.seq < (queued[0]?.seq ?? Number.POSITIVE_INFINITY) })
          .catch(err => {
            logger.warn('日志订阅没能补发历史，只送此后的:', err);
            return [];
          })
          .then(tail => {
            deliver(tail);
            loading = false;
            drain();
          });
      return () => {
        closed = true;
        off();
      };
    },
  };
}
