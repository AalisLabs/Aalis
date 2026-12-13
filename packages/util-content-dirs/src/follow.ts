// 跟着一个目录的变动重读：先挂监听再读，变动静下来读一遍；挂不上监听的由调用方在合适的时机比对快照

import { snapshot, watchDir } from './files.js';

export interface DirFollower {
  /** 跟上之后的第一遍读完 */
  readonly ready: Promise<void>;
  /** 读一遍：同一时刻只读一遍，读着时再来只排一次尾随（期间的几次并成这一次）；交回这一遍读完 */
  reread(): Promise<void>;
  /** 挂着监听的等读着与排着的那遍读完；没挂上的比对一次快照，变了就读，同时再试一次挂监听 */
  settle(): Promise<void>;
  /** 关掉监听；之后读完的不再交出 */
  close(): void;
}

/**
 * 跟着目录 dir：read 读一遍，读成的交给 apply；read 抛错时保留上一版、交给 onError。监听挂不上（目录不存在、系统不支持、
 * 句柄用完）或出错时留在比对状态：settle 比对各真实子目录名与其下 file 的修改时间、大小和按需计入的附属文件名，变了就读。并发的读会让先开始、
 * 后读完的那遍用读得早的结果盖掉新的，所以读串行
 */
export function followDir<T>(
  dir: string,
  opts: {
    file: string;
    includeFiles?: boolean;
    read: () => Promise<T>;
    apply: (value: T) => void;
    onError: (kind: 'read' | 'watch', err: unknown) => void;
  },
): DirFollower {
  let unwatch: (() => void) | undefined;
  let seen: string | undefined;
  let scanning: Promise<void> | undefined;
  let queued: Promise<void> | undefined;
  let closed = false;

  async function scan(): Promise<void> {
    try {
      const value = await opts.read();
      if (!closed) opts.apply(value);
    } catch (err) {
      opts.onError('read', err);
    }
  }

  function reread(): Promise<void> {
    if (queued) return queued;
    if (scanning) {
      const next = (): Promise<void> => {
        queued = undefined;
        return reread();
      };
      queued = scanning.then(next, next);
      return queued;
    }
    scanning = scan().finally(() => {
      scanning = undefined;
    });
    return scanning;
  }

  /** 挂监听；挂不上留在比对状态。已挂上的、关掉了的不挂：两次比对一起等快照时只挂一个，等快照期间关掉的等完不挂 */
  function tryWatch(): void {
    if (closed || unwatch) return;
    try {
      unwatch = watchDir(
        dir,
        () => void reread(),
        err => {
          unwatch = undefined;
          opts.onError('watch', err);
        },
      );
    } catch {
      /* 留在比对状态 */
    }
  }

  async function compare(): Promise<void> {
    const now = await snapshot(dir, opts.file, opts.includeFiles).catch((err: unknown) => `error:${String(err)}`);
    tryWatch();
    if (now === seen) return queued ?? scanning;
    seen = now;
    return reread();
  }

  tryWatch();
  return {
    ready: unwatch ? reread() : compare(),
    reread,
    settle: async () => (unwatch ? (queued ?? scanning) : compare()),
    close() {
      closed = true;
      unwatch?.();
    },
  };
}
