// 碰人配置的目录（项目、附加目录、当前目录）之前，先看它在的盘回不回话。断开的网络盘上一次系统调用不回来、也叫停不了，一直占着
// 线程池的一个线程；线程池缺省一共四个，整个进程读写文件都靠它，占满了全停

// biome-ignore lint/style/noRestrictedImports: 要看的是人配置的目录，不在存储根里
import { lstat, readlink, statfs } from 'node:fs/promises';
import { join, parse, sep } from 'node:path';

/** 这么多毫秒没回来的当没有回话。睡着的机械盘与网络存储唤醒要好几秒 */
const SILENT_MS = 5000;
/** 回了话的一级，这么多毫秒之内不再看：文件搜索一次看很多路径，上级都是共有的。这期间断开的盘拦不住，所以不能长 */
const FRESH_MS = 100;
/** 至多跟这么多个链接：Linux 的上限，macOS 跟得更少 */
const MAX_LINKS = 40;

/** 正在做的各次。记的是还没回来的系统调用，插件重载之后它们照样占着线程，所以放在模块上 */
const running = new Map<string, Promise<unknown>>();

/**
 * 做 what（写进报错的话），同一件同一时刻至多做一次，后来的共用这一次。SILENT_MS 没回来的抛错，真的回来之前后来的随即得到同一个错，不
 * 再另做。回来之后 freshMs 毫秒之内来的也共用
 */
export function onceAtATime<T>(what: string, work: () => Promise<T>, freshMs = 0): Promise<T> {
  const current = running.get(what) as Promise<T> | undefined;
  if (current) return current;
  const answer = new Promise<T>((done, fail) => {
    const reason = `${what} 没有回话：可能是网络盘断开了、盘还在唤醒，或文件还没下载到本机，过一会再试`;
    const timer = setTimeout(() => fail(new Error(reason)), SILENT_MS);
    const over = () => {
      clearTimeout(timer);
      if (freshMs > 0) setTimeout(() => running.delete(what), freshMs).unref();
      else running.delete(what);
    };
    work().finally(over).then(done, fail);
  });
  running.set(what, answer);
  return answer;
}

/**
 * 看一级，是链接的交回它指向哪里；不存在、没有权限的也算回了话。目录另问一次这块盘的用量：盘刚断开的一段时间，系统拿缓存答得出文件的
 * 属性，用量要去问服务器
 */
async function linkAt(level: string): Promise<string | undefined> {
  const entry = await lstat(level).catch(() => undefined);
  if (entry?.isSymbolicLink()) return readlink(level).catch(() => undefined);
  if (entry?.isDirectory()) await statfs(level).catch(() => undefined);
  return undefined;
}

/**
 * 从根起一级一级看过去，跟着链接走，绝对路径 path 途经的盘都回话了才兑现，有一级没回话的抛错、消息写明是哪一级。同一块断开的盘，各路径
 * 都停在它的挂载点上，整个进程只占一个线程。回话之后盘才断开的挡不住
 */
export async function diskAnswers(path: string): Promise<void> {
  let at = parse(path).root;
  const rest = path.slice(at.length).split(sep);
  for (let links = 0; rest.length > 0 && links <= MAX_LINKS; ) {
    const level = join(at, rest.shift() as string);
    const link = await onceAtATime(level, () => linkAt(level), FRESH_MS);
    if (link === undefined) at = level;
    else {
      links++;
      const { root } = parse(link);
      at = root || at;
      rest.unshift(...link.slice(root.length).split(sep));
    }
  }
}
