import { EventEmitter } from 'node:events';
import {
  type FSWatcher,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  type WatchEventType,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

type Listener = (event: WatchEventType, name: string) => void;

/**
 * 照 Linux 的样子做的 fs.watch，只有一个目录一个挂的那种（没有 recursive）：认的是挂上那一刻的那个文件或目录（按 inode），不认路径。
 * 目录报它里面各项的增、删、换名（rename）与改内容（change）；挂着的那一个自己改了、被删掉、被挪走，也以自己的名字报。用例经返回的几个
 * 方法改真的磁盘，事件在改完之后才送到：挨着做的两步，送到时都已经做完。
 *
 * 只会比真的少报：真的在新建并写内容时另有一次 change，文件被改名换上时挂在旧文件自己身上的收得到一次，删目录与原地改写时各多报一次
 */
export function inotify() {
  const watches = new Set<{ inode: number | undefined; listener: Listener }>();
  const inodeOf = (path: string) => lstatSync(path).ino;
  /** 挂在这个 inode 上的，此刻起会收到这个事件 */
  const raise = (inode: number, event: WatchEventType, name: string) => {
    for (const watch of watches)
      if (watch.inode === inode) setImmediate(() => watches.has(watch) && watch.listener(event, name));
  };
  const raiseIn = (path: string, event: WatchEventType) => raise(inodeOf(dirname(path)), event, basename(path));

  const disk = {
    /** 新建或原地改写一个文件 */
    write(path: string, content: string) {
      const existed = statSync(path, { throwIfNoEntry: false });
      writeFileSync(path, content);
      raiseIn(path, existed ? 'change' : 'rename');
      if (existed) raise(existed.ino, 'change', basename(path));
    },
    mkdir(path: string) {
      mkdirSync(path);
      raiseIn(path, 'rename');
    },
    /** 删一个文件或目录：目录从里往外逐项删 */
    remove(path: string) {
      const inode = inodeOf(path);
      if (lstatSync(path).isDirectory()) {
        for (const name of readdirSync(path)) disk.remove(join(path, name));
        rmdirSync(path);
      } else rmSync(path);
      raise(inode, 'rename', basename(path));
      // 编号会给后来新建的用，挂着的不跟过去
      for (const watch of watches) if (watch.inode === inode) watch.inode = undefined;
      raiseIn(path, 'rename');
    },
    /** 改名，目标是文件的换掉它 */
    move(from: string, to: string) {
      const inode = inodeOf(from);
      renameSync(from, to);
      raiseIn(from, 'rename');
      raiseIn(to, 'rename');
      raise(inode, 'rename', basename(from));
    },
  };

  /** 换给被测代码的 fs.watch */
  const watch = (path: string, listener: Listener): FSWatcher => {
    const entry = { inode: statSync(path).ino, listener };
    watches.add(entry);
    return Object.assign(new EventEmitter(), { close: () => void watches.delete(entry) }) as unknown as FSWatcher;
  };

  return { ...disk, watch, /** 挂着的个数 */ count: () => watches.size };
}
