import { readlinkSync } from 'node:fs';

/**
 * 系统调用替身收到的路径换回原来的写法：判过的路径经 util-node-nofollow 交，macOS 上带 /.nofollow 前缀，Linux 上是
 * /proc/self/fd/<句柄> 接着名字
 */
export function plainPath(path: unknown): string {
  const [held] = /^\/proc\/self\/fd\/\d+(?=\/|$)/.exec(String(path)) ?? [];
  return held ? readlinkSync(held) + String(path).slice(held.length) : String(path).replace(/^\/\.nofollow/, '');
}
