import { type FSWatcher, watch as fsWatch, lstatSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

type Changed = (path: string) => void;
type Failed = (error: unknown) => void;

/** 挂上、撤掉监听之后多久补报：重建好系统的事件流要几毫秒到几十毫秒 */
const REPORT_AGAIN_MS = 1000;

/** macOS 上正挂着的各处，各是把自己报一次的函数 */
const watched = new Set<() => void>();
let reportAgain: NodeJS.Timeout | undefined;

/**
 * macOS 上本进程监听的目录共用系统的一条事件流，挂上、撤掉哪一个它都重建，重建好之前的变化与还没送到的变化都丢掉，别处的也一样。
 * 重建好了没有通知，所以过一会儿给此刻挂着的每一处各补报一次
 */
function streamRebuilt(): void {
  clearTimeout(reportAgain);
  reportAgain = setTimeout(() => {
    for (const report of watched) report();
  }, REPORT_AGAIN_MS).unref();
}

/**
 * 监听存储根 root 里的 path：是目录就看整棵树，是文件就看它自己。变了的那一处（绝对路径）交给 changed；有监听不了的，原因交给
 * failed，别处照常监听。path 此刻不存在时抛 ENOENT。返回的函数把监听关掉。
 */
export function watchPath(root: string, path: string, changed: Changed, failed: Failed): () => void {
  const isFile = statSync(path).isFile();
  // 从存储根的上一级看起：存储根自己换掉也报得出
  const from = dirname(root);
  if (process.platform === 'linux') return watchEachDirectory(from, path, changed, failed);

  const watchers: FSWatcher[] = [];
  const hang = (dir: string, recursive: boolean, heard: (name: string | null) => void) =>
    watchers.push(fsWatch(dir, { recursive }, (_event, name) => heard(name)).on('error', failed));
  if (!isFile) hang(path, true, name => changed(join(path, name ?? '')));
  // 它自己与路上各级换了，由所在的那一级报来：macOS 按路径报，上一级被改名换上时挂在里面的收不到。文件只由所在的目录报：挂在文件上的
  // 认的是当时那一个，被改名换上的盖掉之后再无事件
  const attempt = attempting(failed);
  for (let at = path; at !== from; at = dirname(at))
    attempt(() => {
      hang(dirname(at), false, name => {
        if (name === null || name === basename(at)) changed(path);
      });
    });
  const report = () => changed(path);
  if (process.platform === 'darwin') {
    watched.add(report);
    streamRebuilt();
  }
  return () => {
    for (const watcher of watchers) watcher.close();
    if (watched.delete(report)) streamRebuilt();
  };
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
