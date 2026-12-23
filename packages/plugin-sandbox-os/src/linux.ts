// ============================================================
// linux.ts — 在 Linux 上经 bubblewrap（bwrap）跑沙箱里的命令
//
// 找好的各处（located.ts）排成挂载（mounts.ts），挂好、核对过才放行（gate.ts）。网络一律隔开：沙箱里只有自己的回环地址。联网时在
// 宿主上开一个 unix socket 转到公网代理的端口，沙箱里跑一个小转发，在同一个端口上听、转进那个 socket。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: bwrap、转发用的 socket 与替身不在存储根里
import { access, constants, lstat, mkdir, realpath, rm, rmdir, statfs } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import type { ProcessService, SpawnHandle, SpawnOptions } from '@aalis/api-process';
import type { Logger } from '@aalis/core';
import { type Boxed, emptied, launch, MAX_ARGS } from './gate.js';
import { type Launch, type Layout, LocatedSandbox, type Ready, type Surroundings } from './located.js';
import { type Item, type Mounted, matching, mountArgs, SHM, viewedBy, within } from './mounts.js';
import { answering, besides, boundSockets, existing, holdersOf, stepsOf, tooMany } from './scan.js';
import { makeStandIns } from './stand-in.js';

const BWRAP = 'bwrap';

/**
 * 从守护进程自己的 PATH 里找出 bwrap 的绝对路径；没找到的交回名字，起的时候报找不到。命令的 PATH 里可以有沙箱写得进的目录（项目的
 * node_modules/.bin、.venv/bin），按它找，起的可以是上一条命令放在那里的
 */
export async function findBwrap(): Promise<string> {
  for (const dir of await answering((process.env.PATH ?? '').split(delimiter).filter(isAbsolute), () => {})) {
    const path = join(dir, BWRAP);
    const runs = await access(path, constants.X_OK).then(
      () => true,
      () => false,
    );
    if (runs) return path;
  }
  return BWRAP;
}

/** 各自独立的用户、进程、网络与进程间通信命名空间，不带任何特权 */
const ISOLATED = ['--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--cap-drop', 'ALL'];

/** 自己的 /dev（只有几个基本设备与一块自己的内存盘）与只看得到沙箱里进程的 /proc；排在挂载之后，盖过它们 */
const SYSTEM_MOUNTS = ['--dev', '/dev', '--tmpfs', SHM, '--proc', '/proc'];

/** 排在 /dev 里要绑的之后：没批过的、还没插上的设备，往它写要报错，不在沙箱里建出一个同名的文件、报写成了 */
const SEAL_DEV = ['--remount-ro', '/dev'];

/**
 * 替身与转发用的 socket 放在哪，每次一个新的，不建。不看 TMPDIR：unix socket 的整条路径至多 107 字节；沙箱里另挂的 /dev 盖得过放在
 * /dev/shm 下的
 */
export const newWorkDir = async () => join(await realpath('/tmp'), `aalis-sandbox-${crypto.randomUUID()}`);

/**
 * 用 bwrap 试跑一条命令，盖住目录 hidden：挂法、核对与真正运行时一样（容器里只放开一部分、挂不了 /proc 的也认得出）；每条命令都要用的
 * 目录建不出来的，在这里抛错
 */
export async function trial(
  proc: Pick<ProcessService, 'spawn'>,
  bwrap: string,
  hidden: string,
  command: readonly string[],
  options: SpawnOptions & { readonly signal: AbortSignal },
): Promise<SpawnHandle | undefined> {
  const workDir = await newWorkDir();
  await mkdir(workDir);
  await rmdir(workDir);
  const items = await existing([hidden], () => ({ view: 'hidden', fixed: false }));
  const { args, mounted } = mountArgs('read', items, '');
  const flags = ['--ro-bind', '/', '/', ...args, ...SYSTEM_MOUNTS, ...SEAL_DEV, ...ISOLATED];
  return launch(proc, bwrap, { flags, command }, mounted, options);
}

/** 读限在根里时也放的系统目录：shell、系统自带的命令与库、证书与时区（openSUSE 的 /etc/ssl/certs 指到 /var/lib/ca-certificates） */
const SYSTEM_READ = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/etc',
  '/nix/store',
  '/var/lib/ca-certificates',
];

/**
 * WSL 里挂着的 Windows 盘的文件系统（9p）。那里的 PATH 缺省带着 Windows 的各项，有整个 C:\\Windows：二十来万项，隔着虚拟机读一遍要几分钟，
 * 不进去找
 */
const V9FS = 0x01021997;

/** 只给命令的环境变量经这一个交给转发：写在参数里的话，同一台机器上别的用户看得到 */
const FOR_COMMAND = 'SANDBOX_COMMAND_ENV';

/**
 * 沙箱里的转发（node -e 的脚本，参数是端口、socket、命令与它的参数）：端口听上了才起命令，命令退出时随它的退出码退出。中止时整组收到的
 * SIGTERM 不理，命令收尾时照样有网；命令退出后跟着退
 */
const FORWARD = `
const { spawn } = require('node:child_process');
const { connect, createServer } = require('node:net');
const [port, path, cmd, ...args] = process.argv.slice(1);
const { ${FOR_COMMAND}: extra, ...rest } = process.env;
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => {});
const join = (from, to) => {
  from.pipe(to);
  from.on('error', () => to.destroy());
  from.once('close', () => from.readableEnded || to.destroy());
};
createServer({ allowHalfOpen: true }, near => {
  const far = connect({ path, allowHalfOpen: true });
  join(near, far);
  join(far, near);
}).listen(Number(port), '127.0.0.1', () => {
  const child = spawn(cmd, args, { stdio: 'inherit', env: { ...rest, ...JSON.parse(extra) } });
  child.on('error', err => {
    process.stderr.write(err.message + '\\n');
    process.exit(err.code === 'ENOENT' ? 127 : 126);
  });
  child.on('exit', (code, signal) => process.exit(code ?? 128 + require('node:os').constants.signals[signal]));
});
`;

/** 一头正常结束时另一头把收下的写完再结束；出错或被强行断开时立即断开另一头 */
function pipeInto(from: Socket, to: Socket): void {
  from.pipe(to);
  from.on('error', () => to.destroy());
  from.once('close', () => from.readableEnded || to.destroy());
}

export class Bubblewrap extends LocatedSandbox {
  /** 宿主上转到公网代理的 socket，与它转到的端口 */
  #relay?: { readonly port: number; readonly opened: Promise<{ readonly server: Server; readonly path: string }> };

  constructor(
    proc: Pick<ProcessService, 'spawn'>,
    logger: Pick<Logger, 'warn'>,
    activation: AbortSignal,
    /** bwrap 的绝对路径（{@link findBwrap}） */
    private readonly bwrap: string,
    /** 转到公网代理的 socket 与盖住的文件的替身放在哪：每条命令都盖住它，联网的只看得到自己连的那一个 socket */
    private readonly workDir: string,
  ) {
    super(proc, logger, activation);
  }

  protected async surround({ policy, PATH, toolchain }: Launch): Promise<Surroundings> {
    // 每次都建一遍：系统清理临时目录时它可能被删掉，不在的盖不住
    await mkdir(this.workDir, { recursive: true, mode: 0o700 });
    const socket = policy.network === 'off' ? undefined : await this.#relayTo(policy.network.proxyPort);
    // /run 整个盖住：系统与桌面的 socket、容器的密钥放在那里；移动磁盘挂在它下面的 media。别处的 socket 逐个盖，只读地绑挡不住连。
    // PATH 可以由项目里的设置改：只认叫 bin、sbin 的，别的目录写进去也看不到
    const named = (PATH ?? '').split(delimiter).filter(dir => isAbsolute(dir) && /^s?bin$/.test(basename(dir)));
    const live = await answering(named, () => {});
    const commands = await Promise.all(live.map(dir => stepsOf(dir, [...policy.write, ...policy.dirs])));
    const shown = [
      '/run/media',
      ...commands.flat().filter(path => path !== '/run' && within(['/run'], path)),
      ...policy.write,
      ...(policy.readWithin ?? []),
      // 只读档里不在上面两样里
      ...policy.dirs,
      ...(socket ? [socket] : []),
    ];
    const run = { path: '/run', except: shown.map(path => ({ path })) };
    const covered = matching([run]);
    const types = await Promise.all(toolchain.map(dir => statfs(dir).catch(() => undefined)));
    return {
      readable: [...SYSTEM_READ, ...toolchain, ...(socket ? [process.execPath, socket] : [])],
      areas: [...toolchain.filter((_, i) => types[i]?.type !== V9FS), '/etc'],
      // 批过写的新文件可以在盖住的目录里（/run 下的），只有转发用的目录与永远不准的打不开
      never: [{ path: this.workDir, except: socket ? [{ path: socket }] : [] }],
      hidden: [run],
      listening: async () =>
        (await boundSockets()).filter(path => !covered(path) && !within([...policy.unixSockets, this.workDir], path)),
    };
  }

  protected async prepare(
    { command: { cmd, args, cwd }, env, signal, policy }: Launch,
    { look, openings, located, before }: Layout,
  ): Promise<Ready> {
    // 只看不写的命令里，会话的目录不在可写的根里
    const beside = await besides([...located, ...before], [...policy.write, ...policy.dirs], look);
    const all = [...located, ...beside, ...holdersOf(before, look), ...before];
    const items = new Map(all.map(item => [item.path, item]));
    // 沙箱里的这两处是 bubblewrap 自己另挂的；内存盘里的与批过写的设备排在它们之后再绑
    const shm: Item[] = [];
    const devices: Mounted[] = [];
    for (const [at, item] of items) {
      if (!within(['/dev', '/proc'], at)) continue;
      items.delete(at);
      const { path, id, born, view } = item;
      if (within([SHM], at)) shm.push(item);
      else if (view === 'write' && policy.approvedWrite.includes(at) && within(['/dev'], at))
        devices.push({ path, id, born, view });
    }
    const limited = policy.readWithin !== undefined;
    const base = limited ? 'hidden' : 'read';
    const plan = mountArgs(base, [...items.values()], this.workDir);
    const inShm = mountArgs('hidden', shm, this.workDir);
    const mounted = [...plan.mounted, ...inShm.mounted, ...devices];
    await makeStandIns(this.workDir, [...plan.standIns, ...inShm.standIns]);
    const port = policy.network === 'off' ? undefined : policy.network.proxyPort;
    // 动态加载器认的变量不给 bwrap 自己：它在沙箱外，照着加载沙箱写得进的库就出去了。Node 与它的加密库认的不给转发：NODE_OPTIONS 指到
    // 不在的文件时，转发起不来，不用 Node 的命令也就起不来
    const apart = Object.entries(env).filter(([name]) =>
      (port === undefined ? /^LD_/ : /^(LD|NODE|OPENSSL)_/).test(name),
    );
    const forward =
      port === undefined ? [] : [process.execPath, '-e', FORWARD, String(port), await this.#relayTo(port)];
    const flags = [
      ...(limited ? [] : ['--ro-bind', '/', '/']),
      ...plan.args,
      ...SYSTEM_MOUNTS,
      ...inShm.args,
      ...devices.flatMap(({ path }) => ['--dev-bind-try', path, path]),
      ...SEAL_DEV,
      // 根目录下有批过写、还没有的
      ...(limited && !openings.includes('/') ? ['--remount-ro', '/'] : []),
      ...ISOLATED,
      ...(port === undefined ? apart : []).flatMap(([name, value]) =>
        value === undefined ? [] : ['--setenv', name, value],
      ),
      ...['--chdir', cwd],
    ];
    const command = [...forward, cmd, ...args];
    if (flags.length + command.length > MAX_ARGS) throw tooMany(mounted, policy);
    const own = {
      ...env,
      ...Object.fromEntries(apart.map(([name]) => [name, undefined])),
      ...(port !== undefined && { [FOR_COMMAND]: JSON.stringify(Object.fromEntries(apart)) }),
    };
    return {
      start: current => launch(this.proc, this.bwrap, { flags, command }, mounted, { cwd, env: own, signal }, current),
      viewIn: viewedBy(base, mounted),
    };
  }

  protected override emptied(handle: Boxed): Promise<void> {
    return emptied(handle);
  }

  override async close(): Promise<void> {
    await super.close();
    (await this.#relay?.opened.catch(() => undefined))?.server.close();
    await rm(this.workDir, { recursive: true, force: true });
  }

  /** 转到公网代理的 socket；端口换了（网络服务重载过）的，系统清理临时目录时被删掉了的，重开 */
  async #relayTo(port: number): Promise<string> {
    const known = this.#relay;
    if (known) {
      const { server, path } = await known.opened;
      if (known.port === port && (await lstat(path).catch(() => undefined))) return path;
      // 等的期间别的命令可能已经重开了
      if (this.#relay === known) {
        this.#relay = undefined;
        server.close();
      }
      return this.#relayTo(port);
    }
    const opened = openRelay(port, join(this.workDir, `${port}.sock`));
    this.#relay = { port, opened };
    opened.catch(() => {
      this.#relay = undefined;
    });
    return (await opened).path;
  }
}

/** 在宿主上开一个 socket，连进来的转到本机的这个端口 */
async function openRelay(port: number, path: string): Promise<{ server: Server; path: string }> {
  const server = createServer({ allowHalfOpen: true }, near => {
    const far = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    pipeInto(near, far);
    pipeInto(far, near);
  });
  await new Promise<void>((resolve, reject) => {
    // 听上之后也留着：接连接出错（描述符用完）时没有人接的 error 会让守护进程退出
    server.on('error', reject);
    server.listen(path, resolve);
  });
  server.unref();
  return { server, path };
}
