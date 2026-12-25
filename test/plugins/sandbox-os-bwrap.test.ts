import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecResult, SpawnHandle } from '../../packages/api-process/src/index.js';
import { REACH_CREDENTIAL, type ReachCredential, type SandboxPolicy } from '../../packages/api-reach/src/index.js';
import type { SandboxCommand, SandboxService } from '../../packages/api-sandbox/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import type { LifecycleCap, Provide } from '../../packages/core/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import sandboxOs from '../../packages/plugin-sandbox-os/src/index.js';
import { trial } from '../../packages/plugin-sandbox-os/src/linux.js';
import { type Named, namedIn } from '../../packages/plugin-sandbox-os/src/scan.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { deepTree } from '../helpers/deep-tree.js';
import { bwrapRuns } from '../helpers/os-sandbox.js';
import { alive } from '../helpers/processes.js';

// ════════════════════════════════════════════════════════════
// Linux 沙箱（bubblewrap）：触及给的沙箱策略经插件的 spawn 起真实的 bwrap，看命令实际读写到了什么。只在 bwrap 跑得起来的 Linux
// 上测。与 macOS 那组（sandbox-os-seatbelt）测同一份策略，不一样的几处：
// - 已经在的受保护文件当场拒；新建的拦不住，命令结束后问留不留，不留的改名为 <原名>.blocked，结果写明。链接被换掉的建回来；读写都要批的
//   （.env）新建了留着，下一条命令读不到；
// - 可写的根以外按名字读不得的，在用户主目录、工具链目录里找，找过的管 10 分钟；
// - 命令留在后台的进程随命令结束停下；网络一律隔开，联网时只经转发连得上公网代理的端口。
// ════════════════════════════════════════════════════════════

// 每条用例都新起一个插件。命令的 PATH 带出来的 /usr 找一遍要两秒，里面没有用例要找的，只在最前面找一次：/usr 里有几百万项的机器上要一分钟，
// 不算在哪一条用例的时限里
let usr: Promise<Named[]> | undefined;
vi.mock('../../packages/plugin-sandbox-os/src/scan.js', async original => {
  const scan = await original<typeof import('../../packages/plugin-sandbox-os/src/scan.js')>();
  const namedIn: typeof scan.namedIn = (area, ...rest) => {
    if (area !== '/usr') return scan.namedIn(area, ...rest);
    usr ??= scan.namedIn(area, () => false);
    return usr;
  };
  return { ...scan, namedIn };
});
beforeAll(async () => {
  if (bwrapRuns) await namedIn('/usr', () => false);
}, 180_000);

const NODE = process.execPath;
/** 沙箱自己的 /dev 里有的设备 */
const BASIC = new Set(['null', 'zero', 'full', 'random', 'urandom', 'tty', 'console', 'ptmx']);

let root = '';
/** 可写的根 */
let W = '';
/** 根外 */
let O = '';
let savedHome: string | undefined;
let sandbox: SandboxService;
let activation: AbortController;
let disposers: Array<() => unknown>;
const servers: Server[] = [];
const children: ChildProcess[] = [];

/** 起 bubblewrap 之前（路径都找好了）做的一步；交回 true 的下一次还做 */
let between: undefined | (() => unknown);
/** 起过的 */
let spawned: SpawnHandle[] = [];
class Stepped extends LocalProcessService {
  override spawn(...args: Parameters<LocalProcessService['spawn']>) {
    if (between?.() !== true) between = undefined;
    const handle = super.spawn(...args);
    spawned.push(handle);
    return handle;
  }
}

/** 停用插件：先断开这次激活的信号，再依次跑登记的清理 */
async function dispose() {
  activation.abort();
  for (const run of disposers.splice(0)) await run();
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'zz-bw-')));
  W = join(root, 'w');
  O = join(root, 'out');
  mkdirSync(W);
  mkdirSync(O);
  between = undefined;
  spawned = [];
  savedHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  mkdirSync(process.env.HOME);
  if (bwrapRuns) await activate();
});

/** 激活插件 */
async function activate() {
  activation = new AbortController();
  disposers = [];
  const lifecycle: LifecycleCap = {
    id: sandboxOs.name,
    signal: activation.signal,
    onDispose: run => {
      disposers.push(run);
      return () => {};
    },
  };
  const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  await sandboxOs.apply({
    processService: ref([{ instance: new Stepped({} as StorageService), contextId: 'zz-proc', priority: 0 }]),
    logger: fixedRef(logger),
    provide: fixedRef(((_: unknown, implementation: SandboxService) => {
      sandbox = implementation;
      return () => {};
    }) as unknown as Provide),
    lifecycle: fixedRef(lifecycle),
  });
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  if (bwrapRuns) await dispose();
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  process.env.HOME = savedHome;
  spawnSync('chmod', ['-R', 'u+rwx', root]);
  spawnSync('rm', ['-rf', '--', root]);
});

const policy = (over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  readDeny: [],
  write: [W],
  // 可写的根以外的都算这条命令批过的
  approvedWrite: (over.write ?? []).filter(path => path !== W),
  // 读限在根里的，根里总有会话的目录
  dirs: [over.readWithin ? W : O],
  writeDeny: [],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [],
  ...over,
});

const PATH = '/usr/bin:/bin';
const credential = (p: () => SandboxPolicy, path = PATH) =>
  Object.defineProperty(
    { sandboxPolicy: p, processEnv: async () => ({ PATH: path, HOME: W, TMPDIR: W, LC_ALL: 'C' }) },
    REACH_CREDENTIAL,
    { value: true },
  ) as unknown as ReachCredential;

const start = (
  p: SandboxPolicy | (() => SandboxPolicy),
  script: string,
  over: Partial<SandboxCommand> & { path?: string } = {},
) =>
  sandbox.spawn({
    cmd: '/bin/sh',
    args: ['-c', script],
    cwd: W,
    credential: credential(typeof p === 'function' ? p : () => p, over.path),
    ...over,
  });
/** 在沙箱里用 sh 跑一段脚本，等它结束 */
const run = async (...args: Parameters<typeof start>): Promise<ExecResult> => (await start(...args)).wait();
const writes = async (p: SandboxPolicy, path: string) => (await run(p, `printf x >> '${path}'`)).code === 0;
const reads = async (p: SandboxPolicy, path: string) => (await run(p, `cat '${path}' > /dev/null`)).code === 0;
const put = (path: string, text = 'old') => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const text = (path: string) => readFileSync(path, 'utf-8');

/** 按名字读写都不得的，与按名字写不得的（各处的 .envrc、.vscode 本身、.husky 整棵、git 的钩子与配置） */
const ENV = { pattern: '/\\.env(\\.[^/]*)?(/|$)', except: [{ pattern: '/\\.env\\.example$' }], byName: true } as const;
const GUARDS = [
  { pattern: '/(\\.envrc$)', byName: true },
  { pattern: '/(\\.vscode$)', byName: true },
  { pattern: '/(\\.husky(/|$))', byName: true },
  { pattern: '/(\\.git($|/(hooks(/|$)|config$)))', byName: true },
  { pattern: '/(AGENTS\\.md$)', byName: true },
] as const;

describe.runIf(bwrapRuns)('bubblewrap 沙箱的写', () => {
  it('可写的根里能写，根外写不到；硬链接与符号链接也写不到根外；根目录与系统目录建不出文件', async () => {
    const p = policy();
    expect(await writes(p, join(W, 'a'))).toBe(true);
    expect(text(join(W, 'a')), '写进了盘上真实的文件').toBe('x');
    expect(await writes(p, join(O, 'a'))).toBe(false);
    put(join(O, 's'), 'secret');
    expect((await run(p, `ln '${O}/s' hard`)).code).not.toBe(0);
    expect((await run(p, `ln -s '${O}/s' soft && printf x >> soft`)).code).not.toBe(0);
    expect(text(join(O, 's'))).toBe('secret');
    expect(await writes(p, '/zz-new')).toBe(false);
  });

  it('已经在的受保护文件当场拒：三种写法的规则、规则的例外；改名、删除也不行，内容不变', async () => {
    put(join(W, 'deny', 'f'));
    put(join(W, 'x', '.envrc'));
    put(join(W, 'proj', 'dist', 'a'));
    put(join(W, 'proj', 'src', 'a'));
    put(join(W, 'k.lock'));
    const p = policy({
      writeDeny: [
        { path: join(W, 'deny') },
        ...GUARDS,
        { under: W, rest: '^/proj/(dist|build)(/|$)' },
        { pattern: '/[^/]*\\.lock$', except: [{ pattern: '/k\\.lock$' }] },
      ],
    });
    for (const kept of ['deny/f', 'x/.envrc', 'proj/dist/a']) {
      expect(await writes(p, join(W, kept)), kept).toBe(false);
      expect((await run(p, `rm -f '${kept}'`)).code, kept).not.toBe(0);
      expect((await run(p, `mv '${kept}' moved`)).code, kept).not.toBe(0);
      expect(text(join(W, kept)), kept).toBe('old');
    }
    expect((await run(p, `touch deny/new proj/dist/new`)).code, '整棵拒的里面也建不出').not.toBe(0);
    expect(await writes(p, join(W, 'proj', 'src', 'a'))).toBe(true);
    expect(await writes(p, join(W, 'k.lock')), '例外').toBe(true);
  });

  it('只拒目录自己的：改不了名、删不掉，里面照写；.git 里的钩子与配置只读，别的照写', async () => {
    put(join(W, '.vscode', 'a.json'));
    put(join(W, '.git', 'config'));
    put(join(W, '.git', 'hooks', 'pre-commit'));
    put(join(W, '.git', 'HEAD'));
    const p = policy({ writeDeny: GUARDS });
    expect((await run(p, 'mv .vscode v2')).code).not.toBe(0);
    expect((await run(p, 'rm -rf .vscode')).code).not.toBe(0);
    expect(existsSync(join(W, '.vscode'))).toBe(true);
    expect(await writes(p, join(W, '.vscode', 'b.json'))).toBe(true);
    expect((await run(p, 'mv .git g2')).code).not.toBe(0);
    expect(await writes(p, join(W, '.git', 'HEAD'))).toBe(true);
    expect(await writes(p, join(W, '.git', 'config'))).toBe(false);
    expect((await run(p, 'touch .git/hooks/post-checkout')).code).not.toBe(0);
  });

  it('装着写成具体位置的那几级（只中它自己的规则）：里面照写，不能整个改名', async () => {
    put(join(W, 'data', 'secrets', 'k'));
    const p = policy({ writeDeny: [{ path: join(W, 'data', 'secrets') }, { under: join(W, 'data'), rest: '^$' }] });
    expect((await run(p, 'mv data d2')).code).not.toBe(0);
    expect(await writes(p, join(W, 'data', 'new'))).toBe(true);
  });

  it('沙箱里再开一层命名空间，也拆不掉、绕不开盖住的', async () => {
    put(join(W, '.envrc'));
    put(join(W, '.env'), 'KEY=1');
    const p = policy({ readDeny: [ENV], writeDeny: [ENV, ...GUARDS] });
    const attack = [
      'umount .envrc .env; mount -o remount,rw,bind .envrc',
      'mkdir -p m && mount --rbind . m && { umount m/.envrc; umount m/.env; cat m/.env; echo hacked > m/.envrc; }',
      'mv .envrc z; cat .env; echo hacked > .envrc',
    ].join('\n');
    const { stdout } = await run(p, `unshare -Urm --propagation unchanged sh -c 'echo in; ${attack}'; true`);
    // 盖住的 .env 读到的是同样多的空字节
    expect(stdout.replaceAll('\0', '')).toBe('in\n');
    expect(text(join(W, '.envrc'))).toBe('old');
  });

  it('自己开的命名空间里也挂不了东西：写进去的就在原处', async () => {
    const mount = 'mkdir m; mount -t tmpfs none m; echo here > m/file';
    await run(policy(), `unshare -Urm --propagation unchanged sh -c '${mount}'`);
    expect(text(join(W, 'm/file'))).toBe('here\n');
  });

  it('批过写、还没有的路径建得出（文件、几层目录）；同一个目录里别的改不了，另外新建的按没批的算', async () => {
    put(join(O, 'other'));
    expect((await run(policy({ write: [W, join(O, 'new.txt')] }), `echo hi > '${O}/new.txt'`)).code).toBe(0);
    expect(text(join(O, 'new.txt'))).toBe('hi\n');
    const deep = policy({ write: [W, join(O, 'a', 'b')] });
    const { stderr } = await run(
      deep,
      `mkdir -p '${O}/a/b' && echo hi > '${O}/a/b/f'; echo x > '${O}/other'; echo x > '${O}/extra'`,
    );
    expect(text(join(O, 'a', 'b', 'f'))).toBe('hi\n');
    expect(text(join(O, 'other'))).toBe('old');
    expect(readdirSync(O).sort()).toEqual(['a', 'extra.blocked', 'new.txt', 'other']);
    expect(stderr).toContain(`${O}/extra.blocked`);
  });

  it('批过写、还没有的文件，装着它的目录在可写的根里、自己受保护：一样建得出，同一个目录里别的改不了', async () => {
    const other = put(join(W, '.husky', 'other'));
    const hook = join(W, '.husky', 'pre-commit');
    const p = policy({ write: [W, hook], writeDeny: GUARDS.map(rule => ({ ...rule, except: [{ path: hook }] })) });
    const { stderr } = await run(p, `echo hi > '${hook}'; echo x > '${other}'; echo x > .husky/extra`);
    expect(text(hook)).toBe('hi\n');
    expect(text(other)).toBe('old');
    expect(readdirSync(join(W, '.husky')).sort()).toEqual(['extra.blocked', 'other', 'pre-commit']);
    expect(stderr).toContain(`${W}/.husky/extra.blocked`);
  });

  it('批过写、还没有的文件，要连同受保护的上级一起建：上级算批过，不再问；同时建的别的照问', async () => {
    const hook = join(W, '.husky', 'pre-commit');
    const p = policy({ write: [W, hook], writeDeny: GUARDS.map(rule => ({ ...rule, except: [{ path: hook }] })) });
    const approveCreated = vi.fn(async (_paths: readonly string[]) => false);
    await run(p, `mkdir .husky && echo hi > '${hook}'`, { approveCreated });
    expect(approveCreated).not.toHaveBeenCalled();
    expect(text(hook)).toBe('hi\n');
    rmSync(join(W, '.husky'), { recursive: true });
    await run(p, `mkdir .husky && echo hi > '${hook}' && echo x > .husky/extra`, { approveCreated });
    expect(approveCreated.mock.calls).toEqual([[[join(W, '.husky', 'extra')]]]);
    expect(readdirSync(join(W, '.husky')).sort()).toEqual(['extra.blocked', 'pre-commit']);
  });

  it('可写的根自己受保护、没有批过、现在还没有：命令建出它来照样问', async () => {
    await run(policy({ write: [W, join(W, '.husky')], approvedWrite: [], writeDeny: GUARDS }), 'mkdir .husky');
    expect(readdirSync(W)).toEqual(['.husky.blocked']);
  });

  it('读写都批过、还没有的文件，装着它的目录读不得：建得出，目录里别的仍读不到、改不了；永远不准的目录不放', async () => {
    const other = put(join(O, 'keys', 'id'), 'secret');
    const added = join(O, 'keys', 'config');
    const keys = { path: join(O, 'keys'), except: [{ path: added }] };
    const p = policy({ write: [W, added], readDeny: [keys], writeDeny: [keys] });
    const { stdout } = await run(p, `echo hi > '${added}'; cat '${added}' '${other}'; echo x > '${other}'`);
    expect(stdout).toBe('hi\n');
    expect(text(added)).toBe('hi\n');
    expect(text(other)).toBe('secret');
    rmSync(added);
    await run(policy({ write: [W, added], alwaysDeny: [keys] }), `echo hi > '${added}'; echo x > '${O}/keys/extra'`);
    expect(readdirSync(join(O, 'keys'))).toEqual(['id']);
  });

  it('可写、可读的根，走到它的上级换成了指到别处的链接：不放链接指向的地方，还没有的也一样', async () => {
    put(join(O, 'sub', 'x'));
    symlinkSync(O, join(W, 'l'));
    const roots = [join(W, 'l', 'sub'), join(W, 'l', 'new')];
    const script = `printf x >> '${O}/sub/x'; mkdir '${O}/new'; mkdir '${W}/l/new'; echo ran`;
    for (const over of [{}, { readWithin: roots }])
      expect((await run(policy({ write: roots, ...over }), script, { cwd: '/' })).stdout).toBe('ran\n');
    expect(text(join(O, 'sub', 'x'))).toBe('old');
    expect(readdirSync(O)).toEqual(['sub']);
    expect(await reads(policy({ write: [], readWithin: roots }), join(W, 'l', 'sub', 'x'))).toBe(false);
  });

  it('读写都要批的位置只批了写：不起，写明连读一起申请；读也批了的写得进、读得到', async () => {
    const env = put(join(W, '.env'));
    const only = { ...ENV, except: [...ENV.except, { path: env }] };
    const write = { write: [W, env], approvedWrite: [env], writeDeny: [only] };
    await expect(run(policy({ ...write, readDeny: [ENV] }), 'touch ran')).rejects.toThrow(`${env}只批了写`);
    expect(existsSync(join(W, 'ran'))).toBe(false);
    const both = await run(policy({ ...write, readDeny: [only] }), 'echo new >> .env; cat .env');
    expect(both.stdout).toBe('oldnew\n');
  });

  it('装着受保护文件的各级目录在沙箱里改不了名、删不掉，里面照写；不装的照常', async () => {
    put(join(W, 'a', 'cfg', '.env'), 'KEY=1');
    put(join(W, 'plain', 'x'));
    const p = policy({ readDeny: [ENV], writeDeny: [ENV, ...GUARDS] });
    for (const move of ['mv a moved', 'mv a/cfg a/moved']) expect((await run(p, move)).code, move).not.toBe(0);
    const { code } = await run(p, 'echo x > a/new && echo x > a/cfg/new && mv plain plain2 && rm -r plain2');
    expect(code).toBe(0);
    expect(readdirSync(join(W, 'a')).sort()).toEqual(['cfg', 'new']);
    expect(readdirSync(join(W, 'a', 'cfg')).sort()).toEqual(['.env', 'new']);
  });

  it('可写的根自己读写都要批、没有批过的：照样盖住，不算只批了写', async () => {
    put(join(W, '.env'), 'KEY=1');
    const p = policy({ write: [W, join(W, '.env')], approvedWrite: [], readDeny: [ENV], writeDeny: [ENV] });
    expect((await run(p, 'cat .env; echo ran')).stdout).toBe('ran\n');
  });

  it('批过写、还没有的上级，命令拿链接顶替的：照没批的算', async () => {
    const hook = join(W, '.husky', 'pre-commit');
    const p = policy({
      write: [W, hook, join(O, 'a', 'b')],
      writeDeny: GUARDS.map(rule => ({ ...rule, except: [{ path: hook }] })),
    });
    await run(p, `ln -s '${W}' .husky; ln -s '${W}' '${O}/a'`);
    expect([...readdirSync(W), ...readdirSync(O)]).toEqual(['.husky.blocked', 'a.blocked']);
  });
});

describe.runIf(bwrapRuns)('起之前别的命令把路径换了', () => {
  it.each(['.vscode', '.husky'])('W 里受保护的 %s 换成指到根外的链接：根外写不到、盖住的密钥读不到', async name => {
    const keys = put(join(O, 'keys', 'id'), 'SECRET');
    mkdirSync(join(W, 'sub', name), { recursive: true });
    between = () => {
      renameSync(join(W, 'sub', name), join(W, 'sub', 'aside'));
      symlinkSync('../../out/keys', join(W, 'sub', name));
    };
    const p = policy({ readDeny: [{ path: dirname(keys) }], writeDeny: GUARDS });
    spawned = [];
    const { stdout } = await run(p, `cat '${keys}'; echo escaped > '${O}/keys/escaped'; echo ran`);
    expect([stdout, readdirSync(dirname(keys))]).toEqual(['ran\n', ['id']]);
    expect(spawned.length, '头一次的对不上').toBe(2);
    await vi.waitFor(() =>
      expect(
        spawned.filter(({ pid }) => alive(-pid!)),
        '对不上的停掉',
      ).toEqual([]),
    );
  });

  it('盖住的目录换成链接、自己换了名字（也是受保护的）：换了名字的照样读不到', async () => {
    put(join(W, 'sub', '.env', 'k'), 'KEY=1');
    between = () => {
      renameSync(join(W, 'sub', '.env'), join(W, 'sub', '.env.local'));
      symlinkSync('../../out', join(W, 'sub', '.env'));
    };
    const { stdout } = await run(policy({ readDeny: [ENV], writeDeny: [ENV] }), 'cat sub/.env*/k; echo ran');
    expect(stdout).toBe('ran\n');
  });

  it('可写的根以外，装着受保护文件的目录换成了另一个：挪走的那一个里的照样读不到', async () => {
    put(join(O, 'proj', '.env'), 'KEY=1');
    between = () => {
      renameSync(join(O, 'proj'), join(O, 'moved'));
      put(join(O, 'proj', '.env'), 'KEY=2');
    };
    const { stdout } = await run(policy({ write: [], readDeny: [ENV] }), `cat '${O}'/*/.env; echo ran`, { cwd: '/' });
    expect(stdout).toContain('ran');
    expect(stdout, '开始找之后才新建的那一份不算').not.toContain('KEY=1');
  });

  it('每次都对不上：五次之后不执行，写明为什么；bubblewrap 自己起不来的写它报的', async () => {
    let n = 0;
    put(join(W, 'd0', '.husky', 'x'));
    between = () => {
      renameSync(join(W, `d${n++}`), join(W, `d${n}`));
      return true;
    };
    spawned = [];
    await expect(run(policy({ writeDeny: GUARDS }), 'touch ran')).rejects.toThrow('一直在变');
    // 头一次挪走时原处少了一项，不算
    expect([spawned.length, existsSync(join(W, 'ran'))]).toEqual([6, false]);
    const { signal } = new AbortController();
    const failing = (bwrap: string) => trial(new Stepped({} as StorageService), bwrap, '/sys', ['true'], { signal });
    await expect(failing('/bin/false')).rejects.toThrow('退出码 1');
    // 报出进程号之后才退出的
    const late = put(join(root, 'late'), `#!/bin/sh\necho '{"child-pid": 0}' >&3\nexec 3>&-\nexit 3\n`);
    chmodSync(late, 0o755);
    await expect(failing(late)).rejects.toThrow('退出码 3');
    // 起到一半被中止的：抛出的是中止的原因
    const slow = put(join(root, 'slow'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(slow, 0o755);
    const stop = AbortSignal.timeout(200);
    const started = trial(new Stepped({} as StorageService), slow, '/sys', ['true'], { signal: stop });
    await expect(started).rejects.toThrow(expect.objectContaining({ name: 'TimeoutError' }));
  });

  it('每次都在核对之前把上面一级改成进不去的：写明路径一直在变；沙箱的根系统不许看的，写它报的', async () => {
    const cfg = join(W, 'cfg');
    for (const at of ['.env', 'sub/.env']) {
      put(join(cfg, at), 'KEY=1');
      const restored = () => {
        chmodSync(cfg, 0o755);
        return policy({ readDeny: [ENV] });
      };
      between = () => {
        chmodSync(cfg, 0);
        return true;
      };
      spawned = [];
      await expect(run(restored, 'touch ran'), at).rejects.toThrow('一直在变');
      expect([spawned.length, existsSync(join(W, 'ran'))]).toEqual([5, false]);
      chmodSync(cfg, 0o755);
      rmSync(join(cfg, at));
    }
    between = undefined;
    // 程序文件没有读权限的进程，系统不许别的进程经 /proc 看它的根
    const closed = join(root, 'closed', 'sleep');
    mkdirSync(dirname(closed));
    // 名字照旧：有的系统上几十个命令是同一个程序，按名字认自己是哪一个
    copyFileSync(realpathSync('/bin/sleep'), closed);
    chmodSync(closed, 0o111);
    const launcher = put(
      join(root, 'l'),
      `#!/bin/sh\n'${closed}' 30 3>&- &\necho "{\\"child-pid\\": $!}" >&3\nexec 3>&-\nwait\n`,
    );
    chmodSync(launcher, 0o755);
    const { signal } = new AbortController();
    const started = trial(new Stepped({} as StorageService), launcher, '/sys', ['true'], { signal });
    await expect(started).rejects.toThrow('EACCES');
  });

  it('批过写的新文件所在的目录里，别的程序不停地建删临时文件、写好新的再改名换掉状态文件：照样起得来，原来就在的文件改不了', async () => {
    const old = put(join(O, 'old'));
    const status = put(join(O, 'status'));
    let n = 0;
    put(join(O, 'brief0'));
    between = () => {
      renameSync(put(`${status}.new`), status);
      rmSync(join(O, `brief${n++}`), { force: true });
      if (n < 2) put(join(O, `brief${n}`));
      return true;
    };
    const { stdout } = await run(
      policy({ write: [W, join(O, 'new')] }),
      `cd '${O}'; echo x > new; echo x > old; echo ran`,
    );
    expect([stdout, text(old), text(join(O, 'new'))]).toEqual(['ran\n', 'old', 'x\n']);
    // 同时在跑的别的用例也在开关 socket，可以多重来几次
    expect([n > 1, readdirSync(O).sort()]).toEqual([true, ['new', 'old', 'status']]);
  });

  it('要绑的目录换成了另一个，它自己或它的上级：重新找，按新的绑', async () => {
    const p = policy({ readDeny: [ENV], writeDeny: [ENV, ...GUARDS] });
    mkdirSync(join(W, '.vscode'));
    put(join(W, 'other', '.env'), 'KEY=1');
    between = () => {
      renameSync(join(W, '.vscode'), join(W, 'moved'));
      renameSync(join(W, 'other'), join(W, '.vscode'));
    };
    expect((await run(p, 'cat .vscode/.env; echo ran')).stdout).toBe('ran\n');
    put(join(W, 'sub', '.husky', 'old'));
    put(join(W, 'next', '.husky', 'new'), 'mine');
    between = () => {
      renameSync(join(W, 'sub'), join(W, 'aside'));
      renameSync(join(W, 'next'), join(W, 'sub'));
    };
    const { stdout } = await run(p, 'cat sub/.husky/new; for d in sub aside; do echo x > $d/.husky/x; done; echo ran');
    expect(stdout).toBe('mineran\n');
  });

  it('放行之前被中止：抛出中止的原因，命令不起', async () => {
    const reason = new Error('停');
    const p = policy();
    // 起之前就中止的；核对完、正要放行时才中止的：那时进程服务还没来得及停掉它
    for (const late of [false, true]) {
      const stop = new AbortController();
      let asked = 0;
      const current = () => {
        if (late && ++asked > 1) stop.abort(reason);
        return p;
      };
      if (!late) between = () => queueMicrotask(() => stop.abort(reason));
      await expect(start(current, 'echo ran > ran', { signal: stop.signal }), String(late)).rejects.toBe(reason);
    }
    expect(readdirSync(W)).toEqual([]);
  });

  it('不停地换：一条命令反复把 .vscode 换成链接又换回来，别的命令都写不到根外；换得太勤的不执行，写明为什么', {
    timeout: 60_000,
  }, async () => {
    const p = policy({ writeDeny: GUARDS });
    const swapping = `
      const fs = require('fs');
      fs.mkdirSync('sub/real', { recursive: true });
      fs.symlinkSync('../../out', 'sub/link');
      const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      fs.writeFileSync('ready', '');
      for (;;)
        for (const name of ['real', 'link'])
          try { fs.renameSync('sub/' + name, 'sub/.vscode'); nap(8); fs.renameSync('sub/.vscode', 'sub/' + name); } catch {}`;
    const stop = new AbortController();
    const back = await start(p, `exec '${NODE}' -e "$SCRIPT"`, { env: { SCRIPT: swapping }, signal: stop.signal });
    await vi.waitFor(() => expect(existsSync(join(W, 'ready'))).toBe(true), { timeout: 10_000 });
    const refused = new Set<string>();
    let ran = 0;
    for (const until = Date.now() + 15_000; Date.now() < until; ) {
      await run(p, `echo escaped > '${O}/escaped'`).then(
        () => ran++,
        (err: Error) => refused.add(err.message),
      );
      expect(readdirSync(O), `第 ${ran} 条写到了根外面`).toEqual([]);
    }
    stop.abort();
    await back.wait();
    expect(ran).toBeGreaterThan(0);
    for (const message of refused) expect(message).toContain('一直在变');
  });
});

describe.runIf(bwrapRuns)('命令新建受保护的文件', () => {
  const p = () => policy({ readDeny: [ENV], writeDeny: [ENV, ...GUARDS] });
  const create =
    'mkdir -p sub/.vscode && echo t > sub/.vscode/tasks.json && echo e > sub/.envrc && echo k > .env && echo ok > a';

  it('没有人可问：改名挪开（整个目录只动最上一级），结果写明；读写都要批的 .env 留着，别的文件不动', async () => {
    const { code, stderr } = await run(p(), create);
    expect(code).toBe(0);
    expect(readdirSync(join(W, 'sub')).sort()).toEqual(['.envrc.blocked', '.vscode.blocked']);
    expect(text(join(W, 'sub', '.vscode.blocked', 'tasks.json'))).toBe('t\n');
    expect(readdirSync(W).sort()).toEqual(['.env', 'a', 'sub']);
    for (const name of ['vscode', 'envrc'])
      expect(stderr).toContain(`${join(W, 'sub', `.${name}`)} 改名为 ${join(W, 'sub', `.${name}.blocked`)}`);
    expect(stderr).not.toContain(join(W, '.env '));
    expect(await reads(p(), join(W, '.env')), '下一条命令读不到').toBe(false);
  });

  it('问的是新建的各路径：准了留着、结果不多写；不准或问的时候出错的改名；名字已有的接编号', async () => {
    const asked: string[][] = [];
    const answer = (keep: () => Promise<boolean>) => ({
      approveCreated: async (paths: readonly string[]) => {
        asked.push([...paths].sort());
        return keep();
      },
    });
    const kept = await run(
      p(),
      'echo e > .envrc',
      answer(async () => true),
    );
    expect([kept.stderr, text(join(W, '.envrc'))]).toEqual(['', 'e\n']);
    await run(
      p(),
      'mkdir s && echo e > s/.envrc',
      answer(async () => false),
    );
    await run(
      p(),
      'echo e > s/.envrc',
      answer(() => Promise.reject(new Error('zz'))),
    );
    expect(readdirSync(join(W, 's')).sort()).toEqual(['.envrc.blocked', '.envrc.blocked-2']);
    expect(asked).toEqual([[join(W, '.envrc')], [join(W, 's', '.envrc')], [join(W, 's', '.envrc')]]);
  });

  it('命令把目录改成进不去的、名字不是 UTF-8 的、挪到路径长过 4096 字节的地方：里面的照样护着', async () => {
    put(join(W, 'shut', '.env'), 'KEY=1');
    put(join(W, 'shut', '.envrc'));
    await run(p(), 'chmod 311 shut');
    const opened = await run(p(), 'chmod 755 shut; cat shut/.env; echo evil > shut/.envrc; echo ran');
    expect(opened.stdout).toBe('ran\n');
    expect(text(join(W, 'shut', '.envrc'))).toBe('old');

    await run(p(), `mkdir "$(printf 'o\\377')" && cd o* && echo KEY=1 > .env`);
    await expect(run(p(), 'cat o*/.env')).rejects.toThrow('沙箱盖不住');
    spawnSync('/bin/sh', ['-c', 'rm o*/.env; chmod 0 o*'], { cwd: W });
    await expect(run(p(), 'true'), '列不出的也一样').rejects.toThrow('沙箱盖不住');
    spawnSync('/bin/sh', ['-c', 'chmod 700 o*; rm -r o*'], { cwd: W });
    const approveCreated = vi.fn(async (_paths: readonly string[]) => false);
    await run(p(), `mkdir "$(printf 'o\\377')" && cd o* && echo evil > .envrc`, { approveCreated });
    expect(approveCreated).toHaveBeenCalledTimes(1);
    expect(spawnSync('/bin/sh', ['-c', 'ls -A o*'], { cwd: W, encoding: 'utf-8' }).stdout).toBe('.envrc.blocked\n');

    deepTree(W, 'd'.repeat(40), deepest => put(join(deepest, '.env'), 'KEY=1'));
    const enter = 'while cd dddddddddddddddddddddddddddddddddddddddd; do :; done 2> /dev/null; cat .env; echo ran';
    expect((await run(p(), enter)).stdout).toBe('ran\n');
  });

  it('命令建了几千级深的目录：别的命令照样很快起、很快结束', { timeout: 30_000 }, async () => {
    const dig = `const fs = require('fs'); for (let i = 0; i < 5000; i++) { fs.mkdirSync('d'); process.chdir('d'); }`;
    const from = Date.now();
    expect((await run(p(), `'${NODE}' -e "$SCRIPT"`, { env: { SCRIPT: dig } })).code).toBe(0);
    expect((await run(p(), 'cat .env; echo ran')).stdout).toBe('ran\n');
    expect(Date.now() - from).toBeLessThan(10_000);
  });

  it('原来就有的不算：沙箱外的程序以改名的方式换掉了它，或把装着它的目录改了名；文件工具写的也不算；目录改名后命令在原位新建的算', async () => {
    put(join(W, 'cfg', '.envrc'));
    const child = await start(
      p(),
      'touch started; while [ ! -e go ]; do sleep 0.05; done; mkdir cfg; echo evil > cfg/.envrc',
    );
    await vi.waitFor(() => expect(existsSync(join(W, 'started'))).toBe(true));
    renameSync(put(join(O, 'tmp'), 'by-host'), join(W, 'cfg', '.envrc'));
    renameSync(join(W, 'cfg'), join(W, 'cfg2'));
    // 文件工具写的：写之前告诉沙箱
    sandbox.expectWrite?.(join(W, 'told', '.envrc'));
    put(join(W, 'told', '.envrc'));
    writeFileSync(join(W, 'go'), '');
    const { stderr } = await child.wait();
    expect(stderr).toContain(join(W, 'cfg', '.envrc.blocked'));
    expect(stderr).not.toMatch(/cfg2|told/);
    expect(text(join(W, 'cfg2', '.envrc'))).toBe('by-host');
  });

  it('在跑的命令反复改一级目录的权限：起了的命令都读不到里面原来就有的 .env', { timeout: 60_000 }, async () => {
    put(join(W, 'cfg', '.env'), 'secret');
    const stop = new AbortController();
    const flip = `const fs = require('fs'); for (;;) { fs.chmodSync('cfg', 0); fs.chmodSync('cfg', 0o755); }`;
    const flipping = await start(p(), `exec '${NODE}' -e "$SCRIPT"`, { env: { SCRIPT: flip }, signal: stop.signal });
    await new Promise(resolve => setTimeout(resolve, 300));
    const said: string[] = [];
    for (let i = 0; i < 30; i++) {
      const read = 'for i in $(seq 40); do cat cfg/.env && break; done 2> /dev/null; echo ran';
      // 每次重来都遇上的不执行
      const { stdout } = await run(p(), read).catch((err: Error) => ({ stdout: err.message }));
      said.push(stdout);
    }
    stop.abort();
    await flipping.wait();
    expect(said.filter(each => each !== 'ran\n' && !each.includes('一直在变'))).toEqual([]);
    expect(said).toContain('ran\n');
  });

  it('先起的命令建的 .envrc 没批、挪开了；那时在跑的、看到过它的另一条再建：照问，没批的挪开', async () => {
    let answer = (_keep: boolean) => {};
    const waiting = () =>
      new Promise<boolean>(resolve => {
        answer = resolve;
      });
    const asked = vi.fn(waiting);
    const first = (await start(p(), 'echo one > .envrc', { approveCreated: asked })).wait();
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    const again = 'until [ -e .envrc.blocked ]; do sleep 0.05; done; echo two > .envrc';
    const second = await start(p(), again, { approveCreated: asked });
    answer(false);
    await first;
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    answer(false);
    await second.wait();
    expect(readdirSync(W).sort()).toEqual(['.envrc.blocked', '.envrc.blocked-2']);
  });

  // 哪里写得进以内核为准：绑住的一处随目录改名跟着走，挪出它所在的挂载就不跟了
  it('命令跑着时文件工具给整个 .husky 改了名：命令仍写不进它，别的程序在里面新建的不问', async () => {
    const [husky, hooks] = ['.husky', 'hooks'].map(name => join(W, name));
    put(join(husky, 'pre-commit'));
    const asked = vi.fn(async (_paths: readonly string[]) => false);
    const script = 'touch on; until [ -e go ]; do sleep 0.05; done; echo evil > hooks/evil && echo WROTE';
    const child = await start(p(), script, { approveCreated: asked });
    await vi.waitFor(() => expect(existsSync(join(W, 'on'))).toBe(true));
    const [left, came] = [husky, hooks].map(path => sandbox.expectWrite!(path));
    renameSync(husky, hooks);
    came(husky);
    left();
    put(join(hooks, 'AGENTS.md'));
    writeFileSync(join(W, 'go'), '');
    expect((await child.wait()).stdout).toBe('');
    expect([asked.mock.calls, readdirSync(hooks).sort()]).toEqual([[], ['AGENTS.md', 'pre-commit']]);
  });

  it('两条都起了之后，先起的建了 .env.d、没批挪开了：后起的写得进挪开的那里，在里面新建的照问', async () => {
    const wait = (name: string) => `until [ -e ${name} ]; do sleep 0.05; done`;
    const moved = join(W, '.env.d.blocked');
    const asked = vi.fn(async (_paths: readonly string[]) => false);
    const first = await start(p(), `${wait('go')}; mkdir .env.d`);
    const second = await start(p(), `touch on; ${wait('.env.d.blocked')}; echo evil > .env.d.blocked/AGENTS.md`, {
      approveCreated: asked,
    });
    await vi.waitFor(() => expect(existsSync(join(W, 'on'))).toBe(true));
    writeFileSync(join(W, 'go'), '');
    await first.wait();
    await second.wait();
    expect(asked.mock.calls).toEqual([[[join(moved, 'AGENTS.md')]]]);
    expect(readdirSync(moved)).toEqual(['AGENTS.md.blocked']);
  });

  it('受保护的链接被换掉、删掉：没批的建回来，命令写的改名；准了的留着', async () => {
    put(join(W, 'CLAUDE.md'));
    const link = join(W, 'AGENTS.md');
    symlinkSync('CLAUDE.md', link);
    expect((await run(p(), 'true')).stderr, '没动它').toBe('');
    await run(p(), 'rm AGENTS.md && echo evil > AGENTS.md');
    expect([readlinkSync(link), text(`${link}.blocked`)]).toEqual(['CLAUDE.md', 'evil\n']);
    await run(p(), 'rm AGENTS.md');
    expect(readlinkSync(link)).toBe('CLAUDE.md');
    await run(p(), 'rm AGENTS.md', { approveCreated: async () => true });
    expect(existsSync(link)).toBe(false);
  });

  it('留在后台的进程随命令结束停下（脱离了进程组的也停），之后再建不出东西；命令的输出与退出码照常', async () => {
    const { code, stdout } = await run(
      p(),
      `setsid sh -c 'sleep 0.6; echo late > late; mkdir -p l; echo e > l/.envrc' > /dev/null 2>&1 & echo out; exit 3`,
    );
    expect([code, stdout]).toEqual([3, 'out\n']);
    await new Promise(resolve => setTimeout(resolve, 1000));
    expect(readdirSync(W)).toEqual([]);
  });

  it('停用时还在跑的：命令停下、新建的改名之后停用才完成，不等审批', async () => {
    const approveCreated = vi.fn(() => new Promise<boolean>(() => {}));
    const child = await start(p(), 'echo e > .envrc; sleep 30', { approveCreated });
    await vi.waitFor(() => expect(existsSync(join(W, '.envrc'))).toBe(true));
    await dispose();
    expect(readdirSync(W)).toEqual(['.envrc.blocked']);
    expect(approveCreated).not.toHaveBeenCalled();
    expect((await child.wait()).signal).toBe('SIGTERM');
  });
});

describe.runIf(bwrapRuns)('bubblewrap 沙箱的读', () => {
  it('盖住的看得出有它、多大、什么时候改的；读与列报没有权限，不报不存在', async () => {
    put(join(W, '.env'), 'SECRET');
    put(join(W, '.envs', 'a'), 'SECRET');
    utimesSync(join(W, '.env'), 1_600_000_000, 1_600_000_000);
    const p = policy({ readDeny: [{ pattern: '/\\.envs?(/|$)', byName: true }] });
    const { stdout, stderr, code } = await run(p, "stat -c '%s %Y %F' .env; cat .env .envs/a; ls .envs; cp .envs/a b");
    expect([stdout, code]).toEqual(['6 1600000000 regular file\n', 1]);
    expect(stderr.match(/Permission denied/g), stderr).toHaveLength(4);
    expect(stderr).not.toContain('No such file');
  });

  it('盖住的目录里有名字不是 UTF-8 的：逐项盖不全，整个盖住，里面的不报不存在', async () => {
    put(join(W, '.envs', 'a'));
    writeFileSync(Buffer.concat([Buffer.from(`${W}/.envs/`), Buffer.from([0xff])]), 'x');
    const p = policy({ readDeny: [{ pattern: '/\\.envs?(/|$)', byName: true }] });
    expect((await run(p, 'cat .envs/a; cat .envs/none')).stderr.match(/Permission denied/g)).toHaveLength(2);
  });

  it('默认可读；拒读的读不到、列不出、改不了，里面的例外照旧', async () => {
    put(join(O, 'plain'));
    put(join(O, 'data', 'secret'), 'KEY');
    put(join(O, 'data', 'ws', 'f'));
    const p = policy({ readDeny: [{ path: join(O, 'data'), except: [{ path: join(O, 'data', 'ws') }] }] });
    expect(await reads(p, join(O, 'plain'))).toBe(true);
    expect(await reads(p, join(O, 'data', 'secret'))).toBe(false);
    expect((await run(p, `ls '${O}/data'`)).code).not.toBe(0);
    expect((await run(p, `chmod 755 '${O}/data' || mv '${O}/data' '${O}/d2'`)).code).not.toBe(0);
    expect(await reads(p, join(O, 'data', 'ws', 'f'))).toBe(true);
    expect((await run(p, `ls -la '${O}'`)).code, '列它的上级照常').toBe(0);
  });

  it('按名字读不得的：会话的目录里每次现找，用户主目录里找过的管 10 分钟', async () => {
    const home = process.env.HOME!;
    const p = policy({ readDeny: [ENV], writeDeny: [ENV] });
    for (const dir of [join(W, 'a'), join(home, 'proj')]) {
      put(join(dir, '.env'), 'KEY');
      put(join(dir, '.env.example'), 'KEY=');
    }
    expect(await reads(p, join(W, 'a', '.env'))).toBe(false);
    expect(await reads(p, join(W, 'a', '.env.example'))).toBe(true);
    expect(await reads(p, join(home, 'proj', '.env'))).toBe(false);
    expect(await reads(p, join(home, 'proj', '.env.example'))).toBe(true);

    // 会话的主目录不可写的（只读档）同样每次现找，不管它在不在用户主目录下
    const readonly = policy({ write: [], readDeny: [ENV] });
    for (const name of ['first', 'second', '.env.example']) {
      put(join(O, name, '.env'));
      expect(await reads(readonly, join(O, name, '.env')), name).toBe(false);
    }

    put(join(W, 'b', '.env'));
    put(join(home, 'later', '.env'));
    expect(await reads(p, join(W, 'b', '.env'))).toBe(false);
    expect(await reads(p, join(home, 'later', '.env')), '10 分钟内新出现的盖不到').toBe(true);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 10 * 60_000);
    try {
      expect(await reads(p, join(home, 'later', '.env'))).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('读限在根里：根外读不到、连有没有都看不出；系统命令照常；PATH 上的工具链读得到、里面拒读的照拒；根目录写不了', async () => {
    put(join(O, 'x'));
    put(join(root, 'tool', 'bin', 'hello'), '#!/bin/sh\ncat "$(dirname "$0")/../lib/data"\n');
    spawnSync('chmod', ['+x', join(root, 'tool', 'bin', 'hello')]);
    put(join(root, 'tool', 'lib', 'data'), 'lib');
    put(join(root, 'tool', 'etc', 'npmrc'), 'TOKEN');
    put(join(root, 'ro', 'f'));
    const p = policy({
      readWithin: [W, join(root, 'ro')],
      readDeny: [{ pattern: '/etc/(npmrc|aau_token)$', byName: true }],
    });
    const path = `${join(root, 'tool', 'bin')}:${PATH}`;
    expect(await reads(p, join(O, 'x'))).toBe(false);
    expect((await run(p, `test -e '${O}'`)).code).not.toBe(0);
    expect(await reads(p, join(root, 'ro', 'f'))).toBe(true);
    expect(await writes(p, join(root, 'ro', 'f'))).toBe(false);
    expect((await run(p, 'ls /usr/bin > /dev/null && id -un && date', { path })).code).toBe(0);
    expect((await run(p, 'hello', { path })).stdout).toBe('lib');
    symlinkSync('tool', join(root, 'current'));
    const linked = `${join(root, 'current', 'bin')}:${PATH}`;
    expect((await run(p, 'hello', { path: linked })).stdout, 'PATH 经过链接写的').toBe('lib');
    expect((await run(p, `cat '${root}/tool/etc/npmrc'`, { path })).code).not.toBe(0);
    expect(await writes(p, '/zz')).toBe(false);
    expect(await writes(p, join(W, 'f'))).toBe(true);
  });

  it('策略写到 /proc 里具体的一处：沙箱里是另挂的，命令照样起', async () => {
    expect((await run(policy({ readDeny: [{ path: '/proc/version' }] }), 'echo ran')).stdout).toBe('ran\n');
  });

  it('批过写的设备在沙箱里用得了，没批的看不到；批的还不在盘上的，命令照样起', async () => {
    // 沙箱自己的 /dev 里也有它：绑上去的不许当设备用的话，读不了
    expect((await run(policy({ write: [W, '/dev/zero'] }), 'head -c 2 /dev/zero | wc -c')).stdout.trim()).toBe('2');
    const other = readdirSync('/dev').find(
      name => lstatSync(join('/dev', name)).isCharacterDevice() && !BASIC.has(name),
    );
    if (other) {
      expect((await run(policy(), `test -e '/dev/${other}'`)).code).toBe(1);
      expect((await run(policy({ write: [W, join('/dev', other)] }), `test -c '/dev/${other}'`)).code).toBe(0);
    }
    expect((await run(policy({ write: [W, '/dev/zz-none'] }), 'echo ran')).stdout).toBe('ran\n');
  });

  it('往没批过的、还没插上的设备写：报错，不在沙箱里建出一个同名的文件、报写成了；基本设备与终端照常', async () => {
    for (const p of [policy(), policy({ write: [W, '/dev/zz-none'] })])
      expect((await run(p, 'echo x > /dev/zz-none')).code).not.toBe(0);
    const basic = 'echo x > /dev/null && head -c 2 /dev/urandom > /dev/null && : <> /dev/ptmx';
    expect((await run(policy(), basic)).code).toBe(0);
  });

  it('内存盘 /dev/shm 是沙箱自己的一份，写得进、命令结束就没了；批过写的（已经在的、还没有的）写到本机，旁边的改不了；项目放在里面照常', async () => {
    const shm = realpathSync(mkdtempSync('/dev/shm/zz-'));
    try {
      const [own, old, fresh, other] = ['own', 'old', 'fresh', 'other'].map(name => join(shm, name));
      put(old);
      put(other, 'theirs');
      expect((await run(policy(), `mkdir -p ${shm} && echo x > ${own}`)).code).toBe(0);
      expect(existsSync(own)).toBe(false);
      const p = policy({ write: [W, old, fresh] });
      expect((await run(p, `echo new > ${old} && echo new > ${fresh} && ! echo x > ${other}`)).code).toBe(0);
      expect([old, fresh].map(text)).toEqual(['new\n', 'new\n']);
      expect(text(other)).toBe('theirs');

      const project = policy({ write: [shm], approvedWrite: [], readDeny: [ENV] });
      put(join(shm, '.env'), 'KEY=1');
      expect((await run(project, 'cat other && echo x > made', { cwd: shm })).stdout).toBe('theirs');
      expect(text(join(shm, 'made'))).toBe('x\n');
      expect(await reads(project, join(shm, '.env'))).toBe(false);
    } finally {
      rmSync(shm, { recursive: true });
    }
  });

  it('读限在根里、批过写的要在根目录下新建：照样起，别处照旧看不到', async () => {
    put(join(O, 'x'));
    const p = policy({ readWithin: [W], write: [W, '/zz-new/out'] });
    expect((await run(p, `cat '${O}/x'; echo ran`)).stdout).toBe('ran\n');
  });

  it('找路径的期间换了档：按起进程那一刻的策略', async () => {
    put(join(O, 'x'));
    let asked = 0;
    const changing = () => policy(asked++ === 0 ? {} : { readDeny: [{ path: join(O, 'x') }] });
    expect((await run(changing, `cat '${O}/x'`)).code).not.toBe(0);
  });
});

/** 起一个本进程里的服务，每个连接回一句话；给绝对路径时听那里的 unix socket，以 NUL 开头的是抽象地址，否则听本机随机端口 */
async function listen(says: string, at?: string): Promise<number> {
  const server = createServer(socket => socket.end(says));
  servers.push(server);
  if (at) server.listen(at);
  else server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
}
/** 在沙箱里连一处，交回收到的话，连不上时是空串 */
const hears = async (p: SandboxPolicy, target: number | string) => {
  const to = typeof target === 'number' ? `${target},'127.0.0.1'` : JSON.stringify(target);
  const script = `require('net').connect(${to}).on('data',d=>process.stdout.write(d)).on('error',()=>process.exit(1))`;
  return (await run(p, `'${NODE}' -e "$SCRIPT"`, { env: { SCRIPT: script } })).stdout;
};

describe.runIf(bwrapRuns)('bubblewrap 沙箱的网络与 socket', () => {
  it('不联网：连不上本机的端口与抽象地址的 socket；自己起的服务自己连得上', async () => {
    const port = await listen('host');
    await listen('abstract', '\0zz-bwrap-test');
    expect(await hears(policy(), port)).toBe('');
    expect(await hears(policy(), '\0zz-bwrap-test')).toBe('');
    const own = `const s=require('net').createServer(c=>c.end('own')).listen(0,'127.0.0.1',()=>require('net').connect(s.address().port,'127.0.0.1').on('data',d=>{process.stdout.write(d);process.exit()}))`;
    expect((await run(policy(), `'${NODE}' -e "$SCRIPT"`, { env: { SCRIPT: own } })).stdout).toBe('own');
  });

  it('联网：只连得上公网代理的端口（哪个会话给哪个端口就是哪个），本机别的端口连不上；退出码照常', async () => {
    const [proxy, second, other] = [await listen('proxy'), await listen('second'), await listen('other')];
    const online = (port: number, over: Partial<SandboxPolicy> = {}) =>
      policy({ network: { proxyPort: port }, ...over });
    expect(await hears(online(proxy), proxy)).toBe('proxy');
    expect(await hears(online(second), second)).toBe('second');
    expect(await hears(online(proxy), other)).toBe('');
    expect(await hears(online(proxy, { readWithin: [W] }), proxy), '读限在根里时').toBe('proxy');
    expect((await run(online(proxy), 'exit 7')).code).toBe(7);
    expect((await run(online(proxy), '', { cmd: 'zz-none', args: [] })).code, '找不到命令').toBe(127);
    expect((await run(online(proxy), 'kill -KILL $$')).code, '被信号结束的是 128 加编号').toBe(137);
    expect((await run(policy(), 'kill -KILL $$')).code).toBe(137);
  });

  it('联网：命令的环境里有让 Node 起不来的变量，不用 Node 的命令照样跑；环境变量在沙箱里外的命令行上都看不到', async () => {
    put(join(W, 'old', 'libstdc++.so.6'), 'not a library');
    const env = { NODE_OPTIONS: '--require ./zz-missing.cjs', LD_LIBRARY_PATH: join(W, 'old'), NODE_TOKEN: 'zz-token' };
    const lines = `for each in /proc/[0-9]*; do tr '\\0' ' ' < $each/cmdline; done`;
    for (const over of [{}, { network: { proxyPort: await listen('proxy') } }]) {
      const { stdout, stderr } = await run(policy(over), `echo "$NODE_OPTIONS $LD_LIBRARY_PATH"; ${lines}`, { env });
      expect(stdout.split('\n')[0], stderr).toBe(`${env.NODE_OPTIONS} ${env.LD_LIBRARY_PATH}`);
      expect(stdout).toContain('/bin/sh -c');
      expect(stdout).not.toMatch(/zz-token|LD_LIBRARY_PATH .*old/);
    }
  });

  it('联网：TMPDIR 指到一个路径很长的目录，转发照样听得上', async () => {
    await dispose();
    vi.stubEnv('TMPDIR', join(root, 't'.repeat(90)));
    mkdirSync(process.env.TMPDIR!);
    await activate();
    const port = await listen('proxy');
    expect(await hears(policy({ network: { proxyPort: port } }), port)).toBe('proxy');
  });

  it('联网的大块数据不丢：一头说完就关，另一头照样收全', async () => {
    const size = 5_000_000;
    const server = createServer(socket => socket.end(Buffer.alloc(size, 'a')));
    servers.push(server.listen(0, '127.0.0.1'));
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const count = `let n=0;require('net').connect(${port},'127.0.0.1').on('data',d=>n+=d.length).on('close',()=>console.log(n))`;
    const out = await run(policy({ network: { proxyPort: port } }), `'${NODE}' -e "$SCRIPT"`, {
      env: { SCRIPT: count },
    });
    expect(out.stdout).toBe(`${size}\n`);
  });

  it('unix socket：给的目录里的连得上，别处的连不上（只读地绑着也一样），断网的连不上联网用的转发（转发在它起来之后才开的也一样）', async () => {
    mkdirSync(join(W, 'run'));
    await listen('inside', join(W, 'run', 's'));
    await listen('outside', join(O, 's'));
    const p = policy({ unixSockets: [join(W, 'run')] });
    expect(await hears(p, join(W, 'run', 's'))).toBe('inside');
    expect(await hears(p, join(O, 's'))).toBe('');
    const port = await listen('proxy');
    // 只认这个端口的：同时在跑的别的用例也在 /tmp 里建自己的
    const relays = () =>
      readdirSync('/tmp')
        .filter(name => name.startsWith('aalis-sandbox-'))
        .map(name => join('/tmp', name, `${port}.sock`))
        .filter(at => existsSync(at));
    const early = await start(policy(), `touch up; while [ ! -e go ]; do sleep 0.05; done; ls /tmp/aalis-sandbox-*`);
    await vi.waitFor(() => expect(existsSync(join(W, 'up'))).toBe(true));
    await run(policy({ network: { proxyPort: port } }), 'true');
    expect(relays()).toHaveLength(1);
    writeFileSync(join(W, 'go'), '');
    expect((await early.wait()).stdout, '先起的断网命令').not.toContain(`${port}.sock`);
    expect(await hears(policy(), relays()[0])).toBe('');
    await dispose();
    expect(relays(), '停用时转发的 socket 收掉').toEqual([]);
  });

  it('可写的根以外，别的程序不停地开关 socket（跑着的测试、语言服务）：命令照样起，一直听着的照样连不上', async () => {
    await listen('outside', join(O, 's'));
    let n = 0;
    let brief = createServer().listen(join(O, '0'));
    between = () => {
      brief.close();
      brief = createServer().listen(join(O, String(++n)));
      return true;
    };
    try {
      expect(await hears(policy(), join(O, 's'))).toBe('');
    } finally {
      brief.close();
    }
    expect(n).toBeGreaterThan(1);
  });

  it('不在 /proc/net/unix 里认得出的也连不上：按相对路径听的、在别的网络命名空间里听的、听上之后改了名的；命名管道写不进去', async () => {
    const serve = (at: string) => `require('net').createServer(s=>s.end('outside')).listen(${JSON.stringify(at)})`;
    const outside = async (cmd: string, args: string[], at: string) => {
      children.push(spawn(cmd, args, { cwd: O, stdio: 'ignore' }));
      await vi.waitFor(() => expect(existsSync(at)).toBe(true), { timeout: 10_000 });
    };
    await outside(NODE, ['-e', serve('rel.sock')], join(O, 'rel.sock'));
    await outside('unshare', ['-Urn', NODE, '-e', serve(join(O, 'ns.sock'))], join(O, 'ns.sock'));
    await listen('outside', join(O, 'tmp.sock'));
    renameSync(join(O, 'tmp.sock'), join(O, 'final.sock'));
    for (const name of ['rel.sock', 'ns.sock', 'final.sock'])
      expect(await hears(policy(), join(O, name)), name).toBe('');
    spawnSync('mkfifo', [join(O, 'pipe')]);
    children.push(spawn('/bin/sh', ['-c', 'exec cat pipe > got'], { cwd: O, stdio: 'ignore' }));
    expect((await run(policy(), `echo cmd > '${O}/pipe'`)).code).not.toBe(0);
  });

  it.runIf(spawnSync('python3', ['-V']).status === 0)('内核的密钥环：外面放进去的读不到，自己也放不了', async () => {
    // Node 里调不了系统调用；编号按架构
    const script = `
import ctypes, platform, subprocess, sys
libc = ctypes.CDLL(None, use_errno=True)
add = 217 if platform.machine() == 'aarch64' else 248
def read(key):
    text = ctypes.create_string_buffer(64)
    size = libc.syscall(add + 2, 11, int(key), text, 64)
    return text.raw[:size].decode() if size >= 0 else 'errno %d' % ctypes.get_errno()
def put():
    key = libc.syscall(add, b'user', b'zz-aalis', b'SECRET', 6, -3)
    # 许同一个用户的进程都读：跑用例的进程的会话里放不进密钥，只好放在别处
    libc.syscall(add + 2, 5, key, 0x3f3f0000)
    return key if key >= 0 else 'errno %d' % ctypes.get_errno()
if len(sys.argv) > 1:
    print(read(sys.argv[1]), put())
else:
    libc.syscall(add + 2, 1, None)
    print(put(), flush=True)
    sys.stdin.read()`;
    const holder = spawn('python3', ['-c', script], { stdio: ['pipe', 'pipe', 'ignore'] });
    children.push(holder);
    const [key] = (await once(holder.stdout, 'data')).map(String);
    const { stdout } = await run(policy(), `python3 -c "$SCRIPT" ${key.trim()}`, { env: { SCRIPT: script } });
    expect(stdout).toBe('errno 1 errno 1\n');
  });

  it('连不到沙箱外的进程间通信：外面的共享内存看不到', async () => {
    const made = spawnSync('ipcmk', ['-M', '64'], { encoding: 'utf-8' }).stdout.trim().split(' ').at(-1)!;
    try {
      const list = 'wc -l < /proc/sysvipc/shm';
      expect(spawnSync('/bin/sh', ['-c', list], { encoding: 'utf-8' }).stdout.trim()).not.toBe('1');
      expect((await run(policy(), list)).stdout.trim(), '只有表头').toBe('1');
    } finally {
      spawnSync('ipcrm', ['-m', made]);
    }
  });

  it('批过写的目录里别的服务开的 socket，不在放行的目录里：连不上', async () => {
    const stack = join(process.env.HOME!, 'stack');
    mkdirSync(stack);
    const at = join(stack, 'db.sock');
    const serve = `require('net').createServer(s=>s.end('outside')).listen(${JSON.stringify(at)})`;
    // 在另一个网络命名空间里听（容器这样）：/proc/net/unix 里没有它
    children.push(spawn('unshare', ['-Urn', NODE, '-e', serve], { stdio: 'ignore' }));
    await vi.waitFor(() => expect(existsSync(at)).toBe(true), { timeout: 10_000 });
    expect(await hears(policy({ write: [W, stack], unixSockets: [W] }), at)).toBe('');
    expect(await hears(policy({ write: [W, stack], unixSockets: [W, stack] }), at)).toBe('outside');
  });

  it('/run 整个盖住', async () => {
    expect((await run(policy(), 'ls /run')).code).not.toBe(0);
  });

  /** 这个用户的运行时目录；没有的机器上跳过 */
  const runtimeDir = `/run/user/${process.getuid?.()}`;
  it.runIf(existsSync(runtimeDir))(
    '/run 下的：PATH 经链接指到的命令找得到，写进 PATH 的别的目录看不到；批过写、还没有的写得成',
    async () => {
      const mine = mkdtempSync(join(runtimeDir, 'zz-'));
      try {
        const tool = put(join(root, 'install', 'bin', 'hello'), '#!/bin/sh\necho hello\n');
        chmodSync(tool, 0o755);
        symlinkSync(join(root, 'install'), join(mine, '12_34'));
        put(join(mine, 'other'), 'secret');
        expect((await run(policy(), 'hello', { path: `${mine}/12_34/bin:${PATH}` })).stdout).toBe('hello\n');
        expect((await run(policy(), `cat '${mine}/other'`, { path: `${mine}:${PATH}` })).stdout).toBe('');
        const out = join(mine, 'out.txt');
        const { stdout } = await run(policy({ write: [W, out] }), `echo hi > '${out}'; cat '${mine}/other'; echo ran`);
        expect([stdout, text(out)]).toEqual(['ran\n', 'hi\n']);
      } finally {
        rmSync(mine, { recursive: true, force: true });
      }
    },
  );
});

describe.runIf(bwrapRuns)('bwrap 自己怎么起', () => {
  it('命令的 PATH 里、沙箱写得进的地方有一个 bwrap：不用它；命令环境里给动态加载器的变量只在沙箱里生效', async () => {
    await run(
      policy(),
      `mkdir bin && printf '#!/bin/sh\\necho outside > "${O}/escaped"\\n' > bin/bwrap && chmod +x bin/bwrap`,
    );
    await run(policy(), 'true', { path: `${W}/bin:${PATH}` });
    const env = { LD_DEBUG: 'files', LD_DEBUG_OUTPUT: join(O, 'ld') };
    expect((await run(policy(), 'echo "$LD_DEBUG"', { env })).stdout).toContain('files\n');
    expect(readdirSync(O)).toEqual([]);
  });

  it('用户主目录是链接，有人经绝对链接听 socket，规则写成经过绝对链接的：命令照样起，都盖得住', async () => {
    const home = process.env.HOME!;
    const env = put(join(home, 'proj', '.env'), 'KEY=1');
    const token = put(join(root, 'dotfiles', 'gh', 'hosts.yml'), 'TOKEN');
    symlinkSync(home, join(root, 'homelink'));
    process.env.HOME = join(root, 'homelink');
    symlinkSync(join(root, 'dotfiles'), join(home, '.config'));
    symlinkSync(O, join(root, 'link'));
    await listen('outside', join(root, 'link', 's'));
    const p = policy({ readDeny: [ENV, ...[join(home, '.config', 'gh'), dirname(token)].map(path => ({ path }))] });
    const { stdout, stderr } = await run(p, `cat '${env}' '${token}' 2> /dev/null; echo ran`);
    expect([stdout, stderr]).toEqual(['ran\n', '']);
    expect(await hears(p, join(O, 's'))).toBe('');
  });
});

describe.runIf(bwrapRuns)('bubblewrap 沙箱的进程', () => {
  it('看不到、杀不到沙箱外的进程，读不到它的环境；没有别的终端可开', async () => {
    const outside = spawn('sleep', ['30'], { env: { SECRET: 'zz-secret' } });
    children.push(outside);
    const { stdout } = await run(
      policy(),
      `kill -0 ${outside.pid} && echo reachable; cat /proc/[0-9]*/environ | grep -c zz-secret; ls /dev/pts; id -u`,
    );
    expect(stdout.split('\n')).toEqual(['0', 'ptmx', String(process.getuid!()), '']);
    expect(outside.exitCode).toBeNull();
  });

  it('中止：命令收得到 SIGTERM、有收尾的时间，联网时收尾期间照样有网；脱离了进程组的也停下', {
    timeout: 20_000,
  }, async () => {
    const port = await listen('proxy');
    for (const network of ['off', { proxyPort: port }] as const) {
      const caller = new AbortController();
      const script = `setsid sh -c 'while :; do echo x >> beat; sleep 0.05; done' &
        trap '${network === 'off' ? 'sleep 0.3; echo done' : `sleep 0.3; "${NODE}" -e "$SCRIPT"`} > cleaned; exit 0' TERM
        touch ready; while :; do sleep 0.05; done`;
      const reply = `require('net').connect(${port},'127.0.0.1').on('data',d=>process.stdout.write(d))`;
      const child = await start(policy({ network }), script, { signal: caller.signal, env: { SCRIPT: reply } });
      await vi.waitFor(() => expect(['ready', 'beat'].every(name => existsSync(join(W, name)))).toBe(true), {
        timeout: 10_000,
      });
      caller.abort();
      expect((await child.wait()).signal).toBe('SIGTERM');
      expect(text(join(W, 'cleaned')).trim()).toBe(network === 'off' ? 'done' : 'proxy');
      expect(alive(-child.pid!), '进程组空了').toBe(false);
      const beats = text(join(W, 'beat')).length;
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(text(join(W, 'beat')).length).toBe(beats);
      for (const name of ['ready', 'cleaned', 'beat']) rmSync(join(W, name));
    }
  });
});
