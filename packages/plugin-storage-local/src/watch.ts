import { type FSWatcher, watch as fsWatch, lstatSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

type Changed = (path: string) => void;
type Failed = (error: unknown) => void;

/**
 * 监听存储根 root 里的 path：是目录就看整棵树，是文件就看它自己。变了的那一处（绝对路径）交给 changed；有监听不了的，原因交给
 * failed，别处照常监听。path 此刻不存在时抛 ENOENT。返回的函数把监听关掉。
 */
export function watchPath(root: string, path: string, changed: Changed, failed: Failed): () => void {
  const isFile = statSync(path).isFile();
  // Linux 上 recursive 给每个文件、目录各挂一个，认的是当时那一个：里面的文件被改名换上过一次，之后就再也收不到。从存储根的上一级
  // 看起：存储根自己换掉也报得出
  if (process.platform === 'linux') return watchEachDirectory(dirname(root), path, changed, failed);
  // 文件由它所在的目录报，挂在文件上的同样认当时那一个
  const watcher = fsWatch(isFile ? dirname(path) : path, { recursive: !isFile }, (_event, name) => {
    if (!isFile) changed(join(path, name ?? ''));
    else if (name === null || name === basename(path)) changed(path);
  }).on('error', failed);
  return () => watcher.close();
}

/**
 * 做一步会碰磁盘的事，做不成的原因交给 failed。监听的个数有上限，用完之后每个目录都挂不上：同一种错只交一次。刚好被删掉的
 * 不算错：再放上时由上一级报来
 */
function attempting(failed: Failed): (step: () => void) => void {
  const failures = new Set<string | undefined>();
  return step => {
    try {
      step();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT' || failures.has(code)) return;
      failures.add(code);
      failed(error);
    }
  };
}

/**
 * Linux 上的监听认挂上那一刻的那个目录，不认路径：目录被删掉或挪走，原处再放一个，挂着的那个收不到新的里面的事。所以从 from 到
 * target 的各级、target 里的每个目录各挂一个；哪一处增、删、换了名字，它所在的那一级报来，就把那一处连同里面挂着的都关掉，照那里
 * 此刻的样子重挂。关掉的那些里还没送到的事件随之作废，不会因此漏掉改动：每次重挂都跟着报一次，作废的事件说的改动都做在这一次之前。
 */
function watchEachDirectory(from: string, target: string, changed: Changed, failed: Failed): () => void {
  const attempt = attempting(failed);
  // 挂好之前在那里的不算变动
  let ready = false;
  const report = (path: string): void => {
    if (ready) changed(path);
  };

  /** 挂上 path 与它里面的，返回把它们都关掉的函数。way 是从它到 target 还要走的各级，在 target 里面的没有 */
  const mount = (path: string, way?: string[]): (() => void) | undefined => {
    // 通往 target 的各级可以是链接；target 里面的链接不往下走（会绕成圈），指到的那一个自己变了时报这个链接
    const stat = (way ? statSync : lstatSync)(path, { throwIfNoEntry: false });
    const isLink = stat?.isSymbolicLink();
    if (!isLink && !stat?.isDirectory()) return;

    const [next, ...rest] = way ?? [];
    const inner = new Map<string, () => void>();
    const mountInner = (name: string): void => {
      inner.get(name)?.();
      inner.delete(name);
      attempt(() => {
        const close = mount(join(path, name), next === undefined ? undefined : rest);
        if (close) inner.set(name, close);
      });
    };

    let watcher: FSWatcher | undefined;
    // 先挂再看里面有什么：之前放进来的看得到，之后放进来的有事件
    attempt(() => {
      watcher = fsWatch(path, (event, name) => {
        if (isLink) return report(path);
        if (name === null || (next !== undefined && name !== next)) return;
        if (event === 'rename') mountInner(name);
        report(next ? target : join(path, name));
      }).on('error', failed);
    });
    if (next) mountInner(next);
    else if (!isLink)
      attempt(() => {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
          report(join(path, entry.name));
          if (!entry.isFile()) mountInner(entry.name);
        }
      });
    return () => {
      watcher?.close();
      for (const close of inner.values()) close();
    };
  };

  let close: (() => void) | undefined;
  attempt(() => {
    close = mount(from, relative(from, target).split(sep).filter(Boolean));
  });
  ready = true;
  return () => close?.();
}
