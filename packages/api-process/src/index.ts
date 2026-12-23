// ============================================================
// @aalis/api-process — 子进程接口
//
// 把所有 child_process / os.tmpdir 用法集中到一个能力插件后面，
// 使其他业务插件无需直接 import node:child_process / node:os / node:fs。
// ============================================================

import type { Duplex, Readable } from 'node:stream';
import type { StorageService } from '@aalis/api-storage';
import { defineService } from '@aalis/core';

export interface SpawnOptions {
  cwd?: string;
  /**
   * 子进程的完整环境，**替换**宿主的 `process.env`，不叠加：给了就只有这些（传白名单即只给白名单），
   * 不给时继承宿主环境。要在宿主环境上加几项，调用方自己展开 `{ ...process.env, ...extra }`。实现方须遵守替换语义。
   */
  env?: Record<string, string | undefined>;
  /**
   * 参数原样用空格接成命令行，不加引号也不转义；只在 Windows 上有意义。`cmd /c` 后面的整条命令要这样交：缺省的转义是给一般程序的，
   * cmd 认不得
   */
  verbatim?: boolean;
  /** 超时（毫秒）；到时杀子进程 */
  timeout?: number;
  /** 标准输入要写入的内容，写完就关；不给时接空设备：读它当即读到头，看标准输入是不是管道来定读哪里的程序也不当成有一路输入 */
  input?: string | Uint8Array;
  /**
   * 将子进程与父进程解耦（使其可独立于父进程生存）。
   * 需要与 stdio:'ignore' 一起使用，且调用方需手动调 handle.unref()。
   */
  detached?: boolean;
  /**
   * stdio 重定向策略；默认 'pipe'（stdout 与 stderr 为 pipe，stdin 给了 input 才是）。
   * 'ignore' 可与 detached 携手实现 fire-and-forget（例如启动浏览器）。
   */
  stdio?: 'pipe' | 'ignore' | 'inherit';
  /** 标准的三路之外另开几条双向管道，子进程里是从 3 起的文件描述符；这一头在句柄的 pipes 里。stdio 不是 'pipe' 时不开 */
  pipes?: number;
  /**
   * wait() 累计缓冲（stdout+stderr 合计）字节上限；超出即停止累积（丢弃后续输出并标 `truncated`），
   * **不杀子进程**——终止交给 timeout / 调用方，后台长跑进程（dev server / `--watch`）不应被误杀。
   * 防失控/恶意输出无上限累积耗尽宿主内存。缺省由实现给安全默认（如 10MB）。
   */
  maxBuffer?: number;
  /**
   * 中止信号。中止时实现须终止整个进程组（POSIX）或整棵进程树（Windows）。POSIX：先 SIGTERM，宽限后 SIGKILL，
   * 宽限由实现定；wait() 照常以 ExecResult 落定（signal 为终止信号），
   * execFile 按非零退出 reject。Windows 没有优雅终止：趁根进程还活着立即强制结束整棵树，
   * wait() 照常落定，但 signal 不保证有值（强制结束通常是退出码 1、signal 为 null）。spawn 时已中止：不创建子进程，同步抛出 `signal.reason`。
   * 子进程创建失败（没有 pid）时不登记监听。POSIX 上中止管到进程组空了为止：直接子进程先退出、组里还有成员（`cmd &` 留下的
   * 后台进程）时照样整组停；组空了之后实现须摘掉监听，之后再中止不得对任何进程发信号（空出来的组号可能被复用）。Windows 上与
   * 以 `detached: true` 起的，子进程退出后摘。
   */
  signal?: AbortSignal;
}

export interface ExecResult {
  /** 退出码；信号杀死时为 null */
  code: number | null;
  /** 终止信号 */
  signal: NodeJS.Signals | null;
  /** 标准输出 */
  stdout: string;
  /** 标准错误 */
  stderr: string;
  /** 输出超过 maxBuffer 被截断（丢弃后续；进程继续运行、不被杀，区别于 timeout 的 SIGKILL） */
  truncated?: boolean;
}

export interface SpawnHandle {
  pid: number | undefined;
  stdout: Readable | null;
  stderr: Readable | null;
  /** {@link SpawnOptions.pipes} 开的各条，按描述符的先后；没开的是空的。调用方自己监听它们的 'error' */
  pipes: readonly Duplex[];
  /**
   * 等待子进程结束，结束了才调的随即落定；没起起来的（如没有这个命令）以原因拒绝，没人等的不出错。要它的输出就起了之后马上调
   * （或自己读 stdout、stderr）：退出时还没人读过的输出已经丢了。兑现时，它写出的都已经送到此前挂在 stdout、stderr 上的监听；
   * 它退出之后管道一直没读完的（孙进程占着、有人暂停了读），等到实现的宽限为止
   */
  wait(): Promise<ExecResult>;
  /** 杀子进程 */
  kill(signal?: NodeJS.Signals): boolean;
  /**
   * detached 模式下调用以允许父进程独立退出（不等待子进程）。非 detached 下为 no-op。
   */
  unref(): void;
}

/** 一次性获得的本地临时目录句柄；调用 cleanup() 释放 */
export interface TempDirHandle {
  /** 本地绝对路径，可直接传给子进程 */
  path: string;
  /** 对应 storage URI（tmp:/...） */
  uri: string;
  /** 清理：递归删除目录 */
  cleanup(): Promise<void>;
}

export interface ProcessService {
  /**
   * 同 child_process.spawn 但只接 (cmd, args, opts)，不接 shell 字符串。
   */
  spawn(cmd: string, args: readonly string[], opts?: SpawnOptions): SpawnHandle;
  /**
   * 同 child_process.execFile 但只接 (cmd, args, opts)，返回 stdout/stderr/code。
   * 非零退出会 reject（携带 ExecResult）。
   */
  execFile(cmd: string, args: readonly string[], opts?: SpawnOptions): Promise<ExecResult>;
  /**
   * 创建本地临时目录（前缀 `aalis-<prefix>-`），位于 storage 的 tmp:/ 根下。
   * 调用方拿到本地绝对路径，子进程读写后调 cleanup() 删除。
   */
  makeTempDir(prefix: string): Promise<TempDirHandle>;
  /**
   * 读取 OS 任意本地路径的文件（绕过 storage root 沙箱）。
   *
   * 仅限于手上拿到「外部推来的本地路径」场景（如 OneBot daemon 推送的附件路径、
   * 用户选择的外部文件拖拽等），不是 storage 的替代品。
   * storage 负责「在声明的 root 内读写」（受沙箱约束），
   * 本接口负责「OS 直通读外部路径」（调用方自行保证安全性）。
   * path 可以是本地绝对路径或 file:// URI。
   */
  readExternalFile(path: string, maxBytes?: number): Promise<Uint8Array>;
}

/** 代理变量一族（小写）：名字不分大小写 */
const PROXY_VARIABLES = new Set([
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'ftp_proxy',
  'no_proxy',
  'npm_config_proxy',
  'npm_config_https_proxy',
  'npm_config_noproxy',
]);

/**
 * 去掉代理变量一族：名字不分大小写为 http_proxy、https_proxy、all_proxy、ftp_proxy、no_proxy、npm_config_proxy、
 * npm_config_https_proxy、npm_config_noproxy 的变量。交回新对象，不改入参
 */
export function withoutProxyVariables(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !PROXY_VARIABLES.has(name.toLowerCase())));
}

/**
 * 让子进程经 url 这个 HTTP 代理出网的代理变量：大小写两种的 HTTP_PROXY、HTTPS_PROXY 与 npm 的 npm_config_proxy、
 * npm_config_https_proxy 都是 url，NODE_USE_ENV_PROXY 为 1（Node 自带的 fetch 与 http 才认代理变量）。不含 NO_PROXY：要的调用方
 * 自己写
 */
export function proxyVariables(url: string): Record<string, string> {
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    npm_config_proxy: url,
    npm_config_https_proxy: url,
    NODE_USE_ENV_PROXY: '1',
  };
}

// 给本地实现使用的辅助：基于 storage 的 makeTempDir 默认骨架
export async function makeTempDirViaStorage(storage: StorageService, prefix: string): Promise<TempDirHandle> {
  if (!storage.resolveLocalPath) {
    throw new Error('当前 storage 不支持 resolveLocalPath，无法创建本地临时目录');
  }
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'tmp';
  const rand = Math.random().toString(36).slice(2, 10);
  const rel = `${safePrefix}-${Date.now()}-${rand}`;
  const uri = `tmp:/${rel}`;
  // 通过写一个占位文件保证目录存在（storage.writeFile 自动 mkdir）
  await storage.writeFile(`${uri}/.keep`, '');
  await storage.delete(`${uri}/.keep`).catch(() => {});
  const path = await storage.resolveLocalPath(uri, 'write');
  return {
    path,
    uri,
    cleanup: async () => {
      await storage.delete(uri).catch(() => {});
    },
  };
}

/** `process` 是普通调用型服务：业务层就是提供者的形状，每次调用打到选中的那一家。 */
export const processService = defineService<ProcessService>('process');
