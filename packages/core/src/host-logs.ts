import type { LogEntry, Logger } from '@aalis/schema-log';
import type { HostLogs } from './host-logs-contract.js';

/** 宿主交来的日志来源：实时接它的日志中枢，历史由 `readRecent` 给 */
export interface HostLogSource {
  /**
   * 日志中枢的订阅口：每记一条按序调一次 listener，记下的当场分发（记这一条的调用返回之前调完各 listener），回调里再记的
   * 排在当前这一条之后、同一轮里分发完；返回退订。listener 抛错（含交回被拒的 Promise）由中枢接住、只丢掉这一次，不影响
   * 别的订阅者；分发一条的途中退订的，这一条不再调它。host-logs 对插件承诺的这两条，实时这一路靠中枢做到。带历史的订阅靠
   * 当场分发交接：`readRecent` 读得到的记录不是已经分发过、就是正在这一轮里分发，不会过一阵才到
   */
  hub: { onEntry(listener: (entry: LogEntry) => void): () => void };
  /**
   * 本轮启动以来最后 limit 条符合 accept 的日志，按 seq 升序。调用那一刻已经记下的都要读得到：把日志写成文件的宿主先把
   * 还没写的写完再读。不给时没有历史
   */
  readRecent?(limit: number, accept: (entry: LogEntry) => boolean): Promise<LogEntry[]>;
}

/**
 * host-logs 服务的实现：历史取宿主的 `readRecent`，实时接宿主的中枢。
 * 订阅带历史时补发订阅之前的最近几条，这期间到的实时记录排着，补发完按序送（订阅者在回调里同步记的也排在后面），
 * 都送完才直通；补发途中 listener 抛错只丢掉那一条，与中枢同一规则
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
      if (history <= 0) return hub.onEntry(listener);
      const queued: LogEntry[] = [];
      let live = false;
      let closed = false;
      const deliver = (entry: LogEntry) => {
        if (closed) return;
        // 补发历史和排队条目时由这里接住订阅者的同步抛错和被拒的 Promise，实时分发时由中枢接住
        try {
          Promise.resolve(listener(entry)).catch(() => {});
        } catch {}
      };
      const off = hub.onEntry(entry => (live ? listener(entry) : queued.push(entry)));
      // 中枢按序分发，回调里再记的也排在当前条目之后。历史只取排着的第一条之前的：要的是订阅之前的最近几条，
      // 订阅之后的由实时这一路送。队列还空着时不设这道线，读到什么算什么，重的在补发时按 seq 去掉
      void recent(history, { match: entry => entry.seq < (queued[0]?.seq ?? Number.POSITIVE_INFINITY) })
        .catch(err => {
          logger.warn('日志订阅没能补发历史，只送此后的:', err);
          return [];
        })
        .then(tail => {
          for (const entry of tail) deliver(entry);
          // 排着的只送历史里没送过的：宿主的历史里可以有比排着的第一条更晚的（中枢分发一条的途中订阅者再记的那条已经
          // 读得到、还没分发，订阅落在两者之间时它两边都有）。历史按 seq 升序，比它最后一条大的才是没送过的。
          // 数组迭代每一步重读长度：送的途中新排上的（订阅者在回调里同步记的）也在这一轮送到，送完才直通
          const sent = tail.at(-1)?.seq ?? Number.NEGATIVE_INFINITY;
          for (const entry of queued) if (entry.seq > sent) deliver(entry);
          live = true;
          queued.length = 0;
        });
      return () => {
        closed = true;
        off();
      };
    },
  };
}
