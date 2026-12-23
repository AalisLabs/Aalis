// ============================================================
// gate.ts — bubblewrap 挂好之后、起命令之前停一下，从外面核对挂上的就是排的
//
// bubblewrap 按路径取来源、找挂载点，两处都跟随符号链接。找好路径到挂上之间，别的命令能把它自己新建的目录换成指到别处的链接，
// 挂载就落到了可写的根外面。它挂完之后先放掉全部特权，再等一个描述符上的动静才起命令：这时经 /proc/<它的 1 号进程>/root 看沙箱
// 里的样子，每一处都对得上才放行。挂载跟着目录项走，核对过之后再改名也不脱开。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 核对的是沙箱里的挂载，不在存储根里
import { constants } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 同上
import { access, open, readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { Readable } from 'node:stream';
import type { ExecResult, ProcessService, SpawnHandle, SpawnOptions } from '@aalis/api-process';
import { TextError, type TextRef } from '@aalis/schema-i18n';
import type { Mounted } from './mounts.js';
import { inPool } from './pool.js';
import { idOf } from './scan.js';
import { REFUSED } from './syscalls.js';
import { t } from './texts.js';

/** 3 上收沙箱 1 号进程的进程号；4 上等放行，收到东西或读到头都算放行；5 上读系统调用的过滤 */
const GATE_ARGS = ['--info-fd', '3', '--block-fd', '4', '--seccomp', '5'];

/** 6 上读选项：绑了哪些、设了哪些环境变量不写在命令行上，同一台机器上别的用户看得到它 */
const FLAGS_ARGS = ['--args', '6'];

/** 交给 {@link launch} 的选项与命令合起来至多这么多个：bubblewrap 自己的上限是 9000，多了就不起 */
export const MAX_ARGS = 9000 - GATE_ARGS.length - FLAGS_ARGS.length;

/** 同时核对的至多这么多处 */
const WIDTH = 8;

/** 停掉之后等沙箱空，至多这么久：比进程服务从 SIGTERM 升到 SIGKILL 的宽限长 */
const EMPTY_MS = 3000;

const nap = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 起来了的命令；init 是沙箱的 1 号进程在这台机器上的进程号 */
export type Boxed = SpawnHandle & { readonly init: number };

/** 等沙箱的 1 号进程没了，里面的进程这时一个不留（含脱离了进程组的）。没人收的僵尸也算没了：Aalis 自己是容器的 1 号进程时会留下 */
export async function emptied({ init }: Boxed): Promise<void> {
  const alive = async () => /^State:\t[^ZX]/m.test(await readFile(`/proc/${init}/status`, 'utf8').catch(() => ''));
  for (const until = Date.now() + EMPTY_MS; (await alive()) && Date.now() < until; ) await nap(10);
}

/** 启动器没把命令跑成的原因：被哪个信号结束，或退出码与它报的第一行 */
export function whyEnded({ code, signal, stderr }: ExecResult): TextRef {
  if (code === null) return t('killed', { signal: String(signal) });
  const said = stderr.trim().split('\n')[0];
  return said ? t('exitCodeSaid', { code, said }) : t('exitCode', { code });
}

/**
 * 起 bubblewrap；挂上的与 mounted 对得上、那一拍 current 也说仍该起的才放行，交回命令的句柄，别的停掉、交回 undefined。它自己
 * 没起来的抛出原因，被中止的抛出中止的原因
 */
export async function launch(
  proc: Pick<ProcessService, 'spawn'>,
  bwrap: string,
  { flags, command }: { readonly flags: readonly string[]; readonly command: readonly string[] },
  mounted: readonly Mounted[],
  options: SpawnOptions & { readonly signal: AbortSignal },
  current: () => boolean = () => true,
): Promise<Boxed | undefined> {
  const handle = proc.spawn(bwrap, [...FLAGS_ARGS, ...command], { ...options, pipes: 4 });
  const [info, gate, filter, told] = handle.pipes;
  for (const pipe of [gate, filter, told]) pipe?.on('error', () => {});
  filter?.end(REFUSED);
  told?.end([...GATE_ARGS, ...flags].join('\0'));
  const result = handle.wait();
  let ended = false;
  const end = () => {
    ended = true;
  };
  result.then(end, end);
  let released = false;
  try {
    const pid = await stopped(info, () => ended);
    if (pid === undefined) {
      handle.kill('SIGKILL');
      const why = whyEnded(await result);
      options.signal.throwIfAborted();
      throw new TextError(why);
    }
    const planned = await asPlanned(pid, mounted);
    // 中止了的不问 current：它说该起，就记成起来了
    options.signal.throwIfAborted();
    if (!planned || !current()) return undefined;
    gate.end('1');
    released = true;
    return Object.assign(Object.create(handle) as SpawnHandle, { wait: () => result, init: pid });
  } finally {
    if (!released) handle.kill('SIGKILL');
  }
}

/** 沙箱停在放行之前时，它的 1 号进程在这台机器上的进程号；没停到就退出了的交回 undefined */
async function stopped(info: Readable | undefined, ended: () => boolean): Promise<number | undefined> {
  let pid: number;
  try {
    let told = '';
    for await (const chunk of info!) told += chunk;
    pid = JSON.parse(told)['child-pid'];
  } catch {
    // 没说完就退出了
    return undefined;
  }
  while (!ended()) {
    const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
    if (/^CapEff:\t0+$/m.test(status)) return pid;
    await nap(2);
  }
  return undefined;
}

/** 只用来认是哪一个的打开方式：O_PATH（Node 没有导出它）不要读权限，也不惊动设备与管道；最后一段是链接时不跟随 */
const IDENTIFY = 0o10000000 | constants.O_NOFOLLOW;

/** 打开 at，连同它是哪一个、在哪个挂载里交给 act */
async function identified<T>(
  at: string,
  act: (it: { fd: number; id: string; mount?: string }) => Promise<T>,
): Promise<T> {
  const file = await open(at, IDENTIFY);
  try {
    const [, mount] = /^mnt_id:\t(\d+)$/m.exec(await readFile(`/proc/self/fdinfo/${file.fd}`, 'utf8')) ?? [];
    return await act({ fd: file.fd, id: idOf(await file.stat({ bigint: true })), mount });
  } finally {
    await file.close();
  }
}

/**
 * 沙箱里的每一处都挂上了：装着它的目录是找的时候的那一个，它自己是一个挂载点，没盖住的挂的是找到的那一个。只看该挂的这些就够：
 * 挂了几次就有几处，各不相同，有一次落到了别处，就有一处没挂上
 */
async function asPlanned(pid: number, mounted: readonly Mounted[]): Promise<boolean> {
  const matches = ({ path, view, id, holder }: Mounted): Promise<boolean> =>
    identified(`/proc/${pid}/root${dirname(path)}`, async upper => {
      if (holder !== undefined && upper.id !== holder) return false;
      return identified(
        `/proc/self/fd/${upper.fd}/${basename(path)}`,
        async own => (path === '/' || own.mount !== upper.mount) && (view === 'hidden' || own.id === id),
      );
    });
  const checked = await inPool(mounted, WIDTH, each =>
    matches(each).catch(async (err: NodeJS.ErrnoException) => {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(err.code ?? '')) return false;
      if (err.code !== 'EACCES') throw err;
      // 别的命令刚改了上面哪一级的权限；沙箱的根就进不去的，是系统不许看它，照抛
      await access(`/proc/${pid}/root/`);
      return false;
    }),
  );
  return checked.every(Boolean);
}
