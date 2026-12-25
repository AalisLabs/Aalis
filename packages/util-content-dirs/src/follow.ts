// 跟着一个目录的变动重读：监听让变动一静下来就读；监听不一定靠得住，调用方在合适的时机再比对一次快照

import { identityOf, snapshot, watchDir } from './files.js';

export interface DirFollower {
  /** 跟上之后的第一遍读完 */
  readonly ready: Promise<void>;
  /** 读一遍：同一时刻只读一遍，读着时再来只排一次尾随（期间的几次并成这一次）；交回这一遍读完 */
  reread(): Promise<void>;
  /** 比对一次快照，变了就读，没变的等读着与排着的那遍读完；监听没挂上、挂着的已经不是这个目录的，重新挂 */
  settle(): Promise<void>;
  /** 关掉监听；之后读完的不再交出 */
  close(): void;
}

/**
 * 跟着目录 dir：read 读一遍，读成的交给 apply；read 抛错时保留上一版、交给 onError。监听挂不上、出错的，靠 settle 比对：dir 是不是还是
 * 那一个目录，各真实子目录名与其下 file 的修改时间、大小和按需计入的附属文件名，变了就读。并发的读会让先开始、后读完的那遍用读得早的
 * 结果盖掉新的，所以读串行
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
  let watching: { which: string; close: () => void } | undefined;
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

  /** 监听挂在此刻的那个目录上，交回它是哪一个 */
  async function rewatch(): Promise<string> {
    const which = await identityOf(dir);
    if (closed || watching?.which === which) return which;
    watching?.close();
    watching = undefined;
    if (which === '') return which;
    try {
      const close = watchDir(
        dir,
        () => void compare(true),
        err => {
          watching = undefined;
          opts.onError('watch', err);
        },
      );
      watching = { which, close };
    } catch {
      /* 下一次比对时再试 */
    }
    return which;
  }

  async function compare(changed = false): Promise<void> {
    let now: string;
    try {
      // 先挂监听再看：看过之后的变动有事件
      const which = await rewatch();
      now = `${which}\n${await snapshot(dir, opts.file, opts.includeFiles)}`;
    } catch (err) {
      now = `error:${String(err)}`;
    }
    if (!changed && now === seen) return queued ?? scanning;
    seen = now;
    return reread();
  }

  return {
    ready: compare(),
    reread,
    settle: () => compare(),
    close() {
      closed = true;
      watching?.close();
    },
  };
}
