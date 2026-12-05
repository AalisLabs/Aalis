// ============================================================
// 整份写盘的写链：激活时整份读回、改了整份写回的插件（任务表、禁言表、等级表、运行历史这类）用它落盘。
//
// - 一次一个：没有写在跑时当场开始写；写着时再要的排在它之后，排着、还没开始的那次一并带上之后要的几次，不另排。
// - 快照在开始写时取：write 在开始写的那一刻才调用，写出的是那一刻的状态，并掉的几次因此不丢改动。
// - 写失败（write 抛错或交回的 Promise 拒绝，含取快照时抛错）交给 onError，之后照常写；onError 自己抛错也不让写链停住。
// - 读不懂时拒写：refuse 之后不再开始写，排着的那次也不写，在跑的照常写完。读回失败（不是「不存在」）时调用，
//   免得这次运行的整份快照盖掉读不懂的原文件。
// - 拆卸时等写完：flushed 等到此刻为止要过的写都落定，成败都算，不抛。onDispose 里 await 它。
// ============================================================

export interface WriteChainOptions {
  /** 写一次：开始写时调用，取那一刻的快照写出去；抛错或交回的 Promise 拒绝算这次写失败 */
  write: () => Promise<unknown>;
  /** 一次写失败：写链照常，下一次要写时写的仍是整份 */
  onError: (error: unknown) => void;
}

export interface WriteChain {
  /** 要写一次。没有写在跑时当场开始；有写在跑时排在它之后，已经排着一次时由那一次一并写。拒写之后不写 */
  request(): void;
  /** 拒写：此后不再开始写，排着的那次也不写，在跑的照常写完 */
  refuse(): void;
  /** 调过 refuse */
  readonly refused: boolean;
  /** 等到此刻为止要过的写都落定（成败都算）；不抛，之后才要的写不等 */
  flushed(): Promise<void>;
}

export function createWriteChain({ write, onError }: WriteChainOptions): WriteChain {
  let refused = false;
  /** 在跑的与排着的写 */
  let outstanding = 0;
  /** 排着一次、还没开始：之后要的由它一并写 */
  let queued = false;
  /** 最后排上的那次写落定 */
  let tail: Promise<void> = Promise.resolve();

  const attempt = async (): Promise<void> => {
    if (!refused) {
      try {
        await write();
      } catch (error) {
        try {
          onError(error);
        } catch {
          // 上报自己出错：写链照常，flushed 不抛
        }
      }
    }
    outstanding--;
  };

  return {
    request() {
      if (queued) return;
      if (++outstanding === 1) {
        tail = attempt();
        return;
      }
      queued = true;
      tail = tail.then(() => {
        queued = false;
        return attempt();
      });
    },
    refuse() {
      refused = true;
    },
    get refused() {
      return refused;
    },
    flushed: () => tail,
  };
}
