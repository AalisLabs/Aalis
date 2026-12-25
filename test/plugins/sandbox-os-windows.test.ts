import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecResult } from '../../packages/api-process/src/index.js';
import { REACH_CREDENTIAL, type ReachCredential, type SandboxPolicy } from '../../packages/api-reach/src/index.js';
import { type SandboxCommand, type SandboxService, shellCommand } from '../../packages/api-sandbox/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import type { LifecycleCap, Provide } from '../../packages/core/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { guardRules } from '../../packages/plugin-reach/src/guards.js';
import sandboxOs from '../../packages/plugin-sandbox-os/src/index.js';
import { contextOf, reachPaths } from '../fixtures/reach.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';

// ════════════════════════════════════════════════════════════
// Windows 沙箱（微软的 MXC 组件）：触及给的沙箱策略经插件的 spawn 起真实的组件，看命令实际读写到了什么。只在 Windows 上测，要
// 在登录着的桌面会话里跑。与 Linux 那组（sandbox-os-bwrap）测同一份策略，不一样的几处：
// - 盖住的看得到有它，读写报没有权限；换大小写、短文件名、数据流这些写法一样拒；
// - 装着受保护的项的目录改不了名，靠命令跑着时把里面的一处开着；命令一结束就放开；
// - 联网由组件自己只放行公网代理的端口，不经转发。
// ════════════════════════════════════════════════════════════

const NODE = process.execPath;
const windows = process.platform === 'win32';
/** 跑用例的用户的主目录，用例里另换成假的 */
const HOME = homedir();

let root = '';
/** 可写的根 */
let W = '';
/** 根外 */
let O = '';
let sandbox: SandboxService;
let activation: AbortController;
let disposers: Array<() => unknown>;
let scripts = 0;
const servers: Server[] = [];

/** 起组件之前（路径都找好了、该开着的都开着）做的一步 */
let between: undefined | (() => unknown);
class Stepped extends LocalProcessService {
  override spawn(...args: Parameters<LocalProcessService['spawn']>) {
    if (args[0].endsWith('mountvol.exe')) {
      between?.();
      between = undefined;
    }
    return super.spawn(...args);
  }
}

async function dispose() {
  activation.abort();
  for (const run of disposers.splice(0)) await run();
}

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'zz-mxc-')));
  W = join(root, 'w');
  O = join(root, 'out');
  for (const dir of [W, O, join(root, 'home'), join(root, 'tmp')]) mkdirSync(dir);
  between = undefined;
  vi.stubEnv('USERPROFILE', join(root, 'home'));
  if (!windows) return;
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
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (windows) await dispose();
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const policy = (over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  readDeny: [],
  write: [W, join(root, 'tmp')],
  approvedWrite: [],
  writeDeny: [],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [],
  dirs: [W],
  ...over,
});

const SYSTEM = process.env.SystemRoot;
const POWERSHELL = `${SYSTEM}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
/** 宿主的环境，去掉写法各异的 PATH */
const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
const credential = (p: () => SandboxPolicy, env: Record<string, string | undefined> = {}) =>
  Object.defineProperty(
    {
      sandboxPolicy: p,
      processEnv: async () => ({
        ...base,
        PATH: `${dirname(NODE)};${SYSTEM};${SYSTEM}\\System32`,
        TMPDIR: join(root, 'tmp'),
        ...env,
      }),
    },
    REACH_CREDENTIAL,
    { value: true },
  ) as unknown as ReachCredential;

type Over = Partial<SandboxCommand>;
const start = (p: SandboxPolicy | (() => SandboxPolicy), line: string, over: Over = {}) =>
  sandbox.spawn({
    cmd: 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    verbatim: true,
    cwd: W,
    credential: credential(typeof p === 'function' ? p : () => p),
    ...over,
  });
/** 在沙箱里用 cmd 跑一行，等它结束 */
const run = async (...args: Parameters<typeof start>): Promise<ExecResult> => (await start(...args)).wait();

/** 在沙箱里用 Node 跑一段，交回它各步的结果：做成的是 'OK'，没做成的是错误码 */
async function steps(p: SandboxPolicy, code: Record<string, string>, over: Over = {}): Promise<Record<string, string>> {
  const file = join(root, `${++scripts}.mjs`);
  const tried = Object.entries(code).map(
    ([name, body]) =>
      `try { const r = await (async () => { ${body} })(); out[${JSON.stringify(name)}] = r === undefined ? 'OK' : String(r); } catch (e) { out[${JSON.stringify(name)}] = e.code ?? e.message; }`,
  );
  writeFileSync(
    file,
    `import * as fs from 'node:fs'; import * as net from 'node:net'; import { spawn, spawnSync } from 'node:child_process';\nconst out = {};\n${tried.join('\n')}\nconsole.log(JSON.stringify(out)); process.exit(0);`,
  );
  const { stdout, stderr, code: exit } = await run(p, '', { cmd: NODE, args: [file], verbatim: false, ...over });
  expect(exit, stderr).toBe(0);
  return JSON.parse(stdout);
}
const put = (path: string, text = 'old') => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const text = (path: string) => readFileSync(path, 'utf-8');
const js = (path: string) => JSON.stringify(path);
/** 此刻没有的一个盘的根 */
const goneDrive = () =>
  [...'BDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => `${letter}:\\`).find(drive => !existsSync(drive))!;

const ENV = { pattern: '/\\.env(\\.[^/]*)?(/|$)', except: [{ pattern: '/\\.env\\.example$' }], byName: true } as const;
const GUARDS = [
  { pattern: '/(\\.envrc$)', byName: true },
  { pattern: '/(\\.vscode$)', byName: true },
  { pattern: '/(\\.husky(/|$))', byName: true },
  { pattern: '/(\\.git($|/(hooks(/|$)|config$)))', byName: true },
] as const;
const GUARDED = { readDeny: [ENV], writeDeny: [ENV, ...GUARDS] };

describe.runIf(windows)('MXC 沙箱的读写', () => {
  it('能用；可写的根里能写，根外写不到、读得到；经目录联接、硬链接也写不到根外；退出码与两路输出照给', async () => {
    expect(sandbox.status).toEqual({ available: true });
    put(join(O, 's'), 'secret');
    const did = await steps(policy(), {
      write: `fs.writeFileSync('a', 'x')`,
      outside: `fs.writeFileSync(${js(join(O, 'a'))}, 'x')`,
      read: `return fs.readFileSync(${js(join(O, 's'))}, 'utf8')`,
      junction: `fs.symlinkSync(${js(O)}, 'j', 'junction'); fs.writeFileSync('j/s', 'x')`,
      hard: `fs.linkSync(${js(join(O, 's'))}, 'h'); fs.writeFileSync('h', 'x')`,
      drive: `fs.writeFileSync(${js(join(root.slice(0, 3), 'zz-aalis-new'))}, 'x')`,
    });
    expect(did).toMatchObject({ write: 'OK', outside: 'EPERM', read: 'secret' });
    expect(did.drive).not.toBe('OK');
    expect(text(join(W, 'a'))).toBe('x');
    expect(text(join(O, 's'))).toBe('secret');
    expect(await run(policy(), 'echo out& echo err>&2& exit 7')).toMatchObject({ code: 7, stdout: 'out\r\n' });
  });

  it('已经在的受保护文件当场拒：改写、改名、删除都不行，内容不变；只拒目录自己的，里面照写', async () => {
    for (const path of ['x/.envrc', '.husky/pre', '.git/hooks/a', '.git/config', '.git/HEAD', '.vscode/a.json'])
      put(join(W, path));
    const did = await steps(policy(GUARDED), {
      envrc: `fs.writeFileSync('x/.envrc', 'x')`,
      upper: `fs.writeFileSync('X/.ENVRC', 'x')`,
      stream: `fs.writeFileSync('x/.envrc::$DATA', 'x')`,
      rename: `fs.renameSync('x/.envrc', 'x/b')`,
      remove: `fs.rmSync('x/.envrc')`,
      over: `fs.writeFileSync('n', 'x'); fs.renameSync('n', 'x/.envrc')`,
      husky: `fs.writeFileSync('.husky/new', 'x')`,
      hooks: `fs.writeFileSync('.git/hooks/new', 'x')`,
      config: `fs.appendFileSync('.git/config', 'x')`,
      head: `fs.writeFileSync('.git/HEAD', 'x')`,
      vscode: `fs.writeFileSync('.vscode/a.json', 'x')`,
    });
    expect(did).toMatchObject({ head: 'OK', vscode: 'OK' });
    const { head: _, vscode: __, ...refused } = did;
    expect(Object.values(refused)).toEqual(Object.values(refused).map(() => 'EPERM'));
    for (const path of ['x/.envrc', '.husky/pre', '.git/hooks/a', '.git/config'])
      expect(text(join(W, path)), path).toBe('old');
    expect(readdirSync(join(W, '.husky'))).toEqual(['pre']);
  });

  it('读写都不得的：看得出有它，读写都拒，换哪种写法都一样；例外照读；里面放行的一处读得到，旁边的只看得到名字', async () => {
    put(join(W, '.env'), 'k=1');
    put(join(W, '.env.example'), 'k=');
    put(join(W, 'envs', '.env.local', 'open', 'f'), 'yes');
    put(join(W, 'envs', '.env.local', 'shut'), 'no');
    const open = join(W, 'envs', '.env.local', 'open');
    const p = policy({ ...GUARDED, readDeny: [{ ...ENV, except: [...ENV.except, { path: open }] }] });
    const did = await steps(p, {
      list: `return fs.readdirSync('.').includes('.env')`,
      read: `fs.readFileSync('.env')`,
      upper: `fs.readFileSync('.ENV')`,
      stream: `fs.readFileSync('.env::$DATA')`,
      long: `fs.readFileSync('\\\\\\\\?\\\\' + ${js(join(W, '.env'))})`,
      link: `fs.linkSync('.env', 'l'); return fs.readFileSync('l', 'utf8')`,
      copy: `fs.copyFileSync('.env', 'c')`,
      write: `fs.writeFileSync('.env', 'x')`,
      names: `return fs.readdirSync('envs/.env.local').join()`,
      shut: `fs.readFileSync('envs/.env.local/shut')`,
      open: `return fs.readFileSync('envs/.env.local/open/f', 'utf8')`,
      example: `return fs.readFileSync('.env.example', 'utf8')`,
    });
    const { list, open: opened, example, names, ...refused } = did;
    expect([list, opened, example, names]).toEqual(['true', 'yes', 'k=', 'open,shut']);
    expect(Object.values(refused)).toEqual(Object.values(refused).map(() => 'EPERM'));
    expect(text(join(W, '.env'))).toBe('k=1');
  });

  it('仓库里提交着读写都不得的文件与目录：git 看状态、暂存、还原改动照旧看它们没变，不当成删掉了；目录里的只看得到名字', async () => {
    const git = execFileSync('where', ['git'], { encoding: 'utf8' }).split('\r\n')[0];
    const config = { 'user.name': 'a', 'user.email': 'a@invalid', 'core.autocrlf': 'false' };
    const env = {
      ...base,
      PATH: `${dirname(git)};${dirname(NODE)};${SYSTEM};${SYSTEM}\\System32`,
      TMPDIR: join(root, 'tmp'),
      GIT_CONFIG_COUNT: String(Object.keys(config).length),
      ...Object.fromEntries(
        Object.entries(config).flatMap(([key, value], n) => [
          [`GIT_CONFIG_KEY_${n}`, key],
          [`GIT_CONFIG_VALUE_${n}`, value],
        ]),
      ),
    };
    const own = (...args: string[]) => execFileSync(git, args, { cwd: W, env, encoding: 'utf8', stdio: 'pipe' });
    for (const name of ['a', '.env.production', '.env/prod/x', '.env/y']) {
      put(join(W, name), 'old');
      // 与索引同一秒写的，git 要读内容才认得出没变
      utimesSync(join(W, name), 1_600_000_000, 1_600_000_000);
    }
    own('init', '-q');
    own('add', '-A');
    own('commit', '-qm', 'one');
    const over = { credential: credential(() => policy(GUARDED), env) };
    const seen = async (line: string) => {
      writeFileSync(join(W, 'a'), 'new');
      const { stdout, stderr } = await run(policy(), line, over);
      return [stdout, stderr, text(join(W, 'a'))];
    };
    expect(await seen('git status --porcelain')).toEqual([' M a\n', '', 'new']);
    expect(await run(policy(), 'git status --porcelain', { ...over, readOnly: true })).toMatchObject({
      stdout: ' M a\n',
      stderr: '',
    });
    expect(await seen('git restore .')).toEqual(['', '', 'old']);
    expect(await seen('git add -A&& git diff --cached --name-status')).toEqual(['M\ta\n', '', 'new']);
    const did = await steps(policy(GUARDED), {
      names: `return fs.readdirSync('.env', { recursive: true }).join()`,
      read: `fs.readFileSync('.env/prod/x')`,
      write: `fs.writeFileSync('.env/prod/x', '')`,
      made: `fs.writeFileSync('.env/z', '')`,
      remove: `fs.rmSync('.env/y')`,
    });
    expect(did).toEqual({ names: 'prod,y,prod\\x', read: 'EPERM', write: 'EPERM', made: 'EPERM', remove: 'EPERM' });
  });

  it('装着受保护的项的各级目录改不了名、删不掉，里面照写；不装的照常；命令一结束就放开', async () => {
    put(join(W, 'pk', 'a', 'b', '.env'), 'k=1');
    put(join(W, 'plain', 'f'));
    const p = policy(GUARDED);
    const did = await steps(p, {
      top: `fs.renameSync('pk', 'pk2')`,
      mid: `fs.renameSync('pk/a', 'pk/a2')`,
      last: `fs.renameSync('pk/a/b', 'pk/a/b2')`,
      gone: `fs.rmSync('pk', { recursive: true })`,
      inner: `fs.writeFileSync('pk/a/b/new', 'x')`,
      plain: `fs.renameSync('plain', 'plain2')`,
    });
    expect(did).toMatchObject({ top: 'EPERM', mid: 'EPERM', last: 'EPERM', inner: 'OK', plain: 'OK' });
    expect(text(join(W, 'pk', 'a', 'b', '.env'))).toBe('k=1');
    renameSync(join(W, 'pk'), join(W, 'moved'));
  });

  it.each([
    ['删掉', 'rd /s /q app\\.vscode'],
    ['挪走', 'move app\\.vscode moved'],
  ])('旁边有里面没有受保护的文件的 .vscode，命令先把它%s：装着 .env 的目录照样改不了名', async (_, first) => {
    put(join(W, 'app', '.vscode', 'extensions.json'), '{}');
    put(join(W, 'app', '.env'), 'k=1');
    const { stdout } = await run(policy(GUARDED), `${first}& ren app app2& type app2\\.env`);
    expect([stdout.includes('k=1'), readdirSync(W).includes('app'), readdirSync(join(W, 'app'))]).toEqual([
      false,
      true,
      ['.env'],
    ]);
  });

  it.each([
    ['附加目录，.env 直接放在它里面', '.env'],
    ['仓库的 git 目录，config 直接在它里面', 'config'],
  ])('另一个可写的根，下级没有受保护的（%s）：没有开着的，命令同样挪不走它，里面那一处照样碰不得', async (_, name) => {
    const extra = join(O, 'extra');
    const file = put(join(extra, name), 'k=1');
    const own = { under: extra, rest: '^/config$' };
    const p = policy({
      ...GUARDED,
      write: [W, join(root, 'tmp'), extra],
      readDeny: [...GUARDED.readDeny, own],
      writeDeny: [...GUARDED.writeDeny, own],
    });
    const did = await steps(p, {
      moved: `fs.renameSync(${js(extra)}, 'moved')`,
      read: `fs.readFileSync(${js(file)})`,
      inner: `fs.writeFileSync(${js(join(extra, 'new'))}, 'x')`,
    });
    expect(did).toEqual({ moved: 'EPERM', read: 'EPERM', inner: 'OK' });
  });

  it('沙箱外的程序在命令跑着时照常改受保护的文件（写好新的再改名换上）', async () => {
    put(join(W, '.git', 'hooks', 'a'));
    put(join(W, '.git', 'config'));
    const handle = await start(policy(GUARDED), 'ping -n 3 127.0.0.1 >nul');
    writeFileSync(join(W, '.git', 'config.lock'), 'new');
    renameSync(join(W, '.git', 'config.lock'), join(W, '.git', 'config'));
    await handle.wait();
    expect(text(join(W, '.git', 'config'))).toBe('new');
  });

  it('目录里只有它一个受保护的：命令跑着时换不掉它，原地写得进，写过之后目录照样挪不走；命令结束就换得掉', async () => {
    const env = put(join(W, 'pk', '.env'));
    const swap = () => renameSync(put(join(W, 'pk', 'tmp'), 'swapped'), env);
    const handle = await start(policy(GUARDED), 'ping -n 3 127.0.0.1 >nul& ren pk pk2');
    expect(swap).toThrow('EPERM');
    copyFileSync(put(join(W, 'pk', 'tmp'), 'new'), env);
    expect((await handle.wait()).code).toBe(1);
    expect(text(env)).toBe('new');
    swap();
    expect(text(env)).toBe('swapped');
  });

  it('批过写、还没有的路径建得出（含要连上级一起建的、先写临时文件再改名的），同一个目录里别的改不了、建不出', async () => {
    put(join(O, 'old'));
    const [file, deep, dir] = [join(O, 'new'), join(O, 'deep', 'er', 'f'), join(O, 'dir')];
    const approvedWrite = [file, deep, dir];
    const p = policy({ write: [W, join(root, 'tmp'), ...approvedWrite], approvedWrite });
    const did = await steps(p, {
      file: `fs.writeFileSync(${js(file)}, 'x'); fs.appendFileSync(${js(file)}, 'y')`,
      deep: `fs.mkdirSync(${js(dirname(deep))}, { recursive: true }); fs.writeFileSync(${js(deep)}, 'x')`,
      dir: `fs.mkdirSync(${js(join(dir, 'a'))}, { recursive: true }); fs.writeFileSync(${js(join(dir, 'a', 't'))}, 'x'); fs.renameSync(${js(join(dir, 'a', 't'))}, ${js(join(dir, 'a', 'f'))})`,
      old: `fs.writeFileSync(${js(join(O, 'old'))}, 'x')`,
      side: `fs.writeFileSync(${js(join(O, 'side'))}, 'x')`,
    });
    expect(did).toEqual({ file: 'OK', deep: 'OK', dir: 'OK', old: 'EPERM', side: 'EPERM' });
    expect([text(file), readdirSync(O).sort()]).toEqual(['xy', ['deep', 'dir', 'new', 'old']]);
  });

  it('批准写用户主目录里的新文件：那里总有系统独占着的文件，照样建得出', async () => {
    const path = join(HOME, `zz-aalis-${crypto.randomUUID()}`, 'a', 'x.txt');
    const p = policy({ write: [W, join(root, 'tmp'), path], approvedWrite: [path] });
    try {
      const made = `fs.mkdirSync(${js(dirname(path))}, { recursive: true }); fs.writeFileSync(${js(path)}, 'x')`;
      expect(await steps(p, { made })).toEqual({ made: 'OK' });
    } finally {
      rmSync(dirname(dirname(path)), { recursive: true, force: true });
    }
  });

  it('批过写、已经在的根外文件：原地改写、删掉都行，写好新的换不上去', async () => {
    const [plain, over, gone] = ['plain', 'over', 'gone'].map(name => put(join(O, name)));
    const approvedWrite = [plain, over, gone];
    const did = await steps(policy({ write: [W, join(root, 'tmp'), ...approvedWrite], approvedWrite }), {
      plain: `fs.writeFileSync(${js(plain)}, 'x')`,
      over: `fs.writeFileSync('n', 'x'); fs.renameSync('n', ${js(over)})`,
      gone: `fs.rmSync(${js(gone)})`,
    });
    expect(did).toEqual({ plain: 'OK', over: 'EPERM', gone: 'OK' });
  });

  it('按名字读不得的，在用户主目录里也盖住；AppData 里不找，写成具体位置的照样盖住', async () => {
    const at = (...names: string[]) => put(join(root, 'home', ...names), 'k=1');
    const cookies = at('AppData', 'Local', 'zz', 'Cookies');
    const spots = { env: at('proj', '.env'), data: at('AppData', 'Local', 'zz', '.env'), cookies };
    const p = policy({ ...GUARDED, readDeny: [ENV, { path: cookies }] });
    const read = Object.entries(spots).map(([name, path]) => [name, `return fs.readFileSync(${js(path)}, 'utf8')`]);
    expect(await steps(p, Object.fromEntries(read))).toEqual({ env: 'EPERM', data: 'k=1', cookies: 'EPERM' });
  });

  it('工作区与临时区在盖住的目录里面（默认工作区这样）：Node 的脚本与 git 照常；旁边的只看得到名字，命令起来之后才有的也读不到', async () => {
    const data = join(root, 'data');
    const [work, tmp] = [join(data, 'workspace'), join(data, 'tmp', 'sessions', 'mine')];
    mkdirSync(tmp, { recursive: true });
    put(join(work, 'a.cjs'), `console.log('cjs', require('./b.cjs'))`);
    put(join(work, 'b.cjs'), 'module.exports = 1');
    put(join(tmp, 't.js'), `console.log('tmp', require('./u.js'))`);
    put(join(tmp, 'u.js'), 'module.exports = 2');
    const secret = put(join(data, 'secrets.yaml'), 'k=1');
    const state = put(join(data, 'state', 's.json'), 'k=1');
    const late = join(data, 'tmp', 'sessions', 'late', 'x');
    const other = dirname(put(join(data, 'tmp', 'sessions', 'other', 'pdf-1', 'x')));
    const hidden = { path: data, except: [{ path: work }, { path: tmp }] };
    const p = policy({ readDeny: [hidden], writeDeny: [hidden], write: [work, tmp], dirs: [work] });
    const over = { cwd: work };
    expect(await run(p, `"${NODE}" a.cjs&& "${NODE}" ${join(tmp, 't.js')}`, over)).toMatchObject({
      code: 0,
      stdout: 'cjs 1\ntmp 2\n',
      stderr: '',
    });
    const git = execFileSync('where', ['git'], { encoding: 'utf8' }).split('\r\n')[0];
    expect((await run(p, `"${git}" status`, over)).stderr).toContain('not a git repository');
    const watching = steps(
      p,
      {
        names: `return fs.readdirSync(${js(data)}).join()`,
        state: `fs.readdirSync(${js(dirname(state))})`,
        other: `fs.readdirSync(${js(dirname(other))})`,
        inOther: `fs.readdirSync(${js(other)})`,
        secret: `fs.readFileSync(${js(secret)})`,
        write: `fs.writeFileSync(${js(join(data, 'x'))}, '')`,
        late: `fs.writeFileSync('up', ''); for (;;) try { return fs.readFileSync(${js(late)}, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; await new Promise(r => setTimeout(r, 20)); }`,
      },
      over,
    );
    await vi.waitFor(() => expect(existsSync(join(work, 'up'))).toBe(true), { timeout: 20_000 });
    put(late, 'k=1');
    expect(await watching).toEqual({
      names: 'secrets.yaml,state,tmp,workspace',
      ...{ state: 'EPERM', other: 'EPERM', inOther: 'EPERM', secret: 'EPERM', write: 'EPERM', late: 'EPERM' },
    });
  });

  it('受保护的文件整条路径超过 260 个字符：命令照常起，那一处读不到、装着它的目录改不了名', async () => {
    const top = 'd'.repeat(60);
    const env = put(join(W, top, 'e'.repeat(60), 'f'.repeat(60), 'g'.repeat(60), '.env'), 'k=1');
    const did = await steps(policy(GUARDED), {
      ran: '',
      read: `fs.readFileSync(${js(env)})`,
      moved: `fs.renameSync(${js(top)}, 'moved')`,
    });
    expect(did).toEqual({ ran: 'OK', read: 'EPERM', moved: 'EPERM' });
  });

  it('默认受保护的几类，在这个用户的主目录里有的都列不出，命令照常跑', async () => {
    const readDeny = await guardRules(
      'guardReadWrite',
      ['@credentials', '@keychain', '@browsers'],
      contextOf({
        paths: reachPaths(join(root, 'data'), join(root, 'app')),
        userHome: HOME,
        platform: 'win32',
        form: 'source',
        codeDirs: [],
      }),
    );
    const there = readDeny.flatMap(rule => ('path' in rule && existsSync(rule.path) ? [rule.path] : []));
    // 每台都有的：解开凭据的密钥
    expect(there.some(path => path.endsWith('/Microsoft/Protect'))).toBe(true);
    const list = there.map(path => [
      path,
      `return fs.statSync(${js(path)}).isDirectory() ? fs.readdirSync(${js(path)}).length : fs.openSync(${js(path)})`,
    ]);
    expect(
      await steps(policy({ readDeny }), {
        ...Object.fromEntries(list),
        temp: "fs.writeFileSync(process.env.TEMP + '/zz.txt', '')",
      }),
    ).toEqual({ ...Object.fromEntries(there.map(path => [path, 'EPERM'])), temp: 'OK' });
  });

  it('受保护的位置里有这个用户自己没有权限的：命令照常跑，那里读不到，在沙箱里改权限、把上级改名也读不到', async () => {
    put(join(W, 'data', 'pg', 's'), 'no-pg');
    put(join(W, 'data', 'cfg', '.env'), 'no-env');
    const shut = [join(W, 'data', 'pg'), join(W, 'data', 'cfg', '.env')];
    for (const path of shut) execFileSync('icacls', [path, '/deny', '*S-1-1-0:(F)']);
    try {
      const p = policy({ ...GUARDED, writeDeny: [...GUARDED.writeDeny, { path: shut[0] }] });
      const open = 'icacls data\\pg /remove:d *S-1-1-0& icacls data\\cfg\\.env /remove:d *S-1-1-0';
      const read = (at: string) => `type ${at}\\pg\\s& type ${at}\\cfg\\.env`;
      const { stdout } = await run(p, `echo ran& ${open}& ${read('data')}& ren data moved& ${read('moved')}`);
      expect(stdout).toContain('ran');
      expect(stdout).not.toMatch(/no-(pg|env)/);
    } finally {
      const at = existsSync(join(W, 'data')) ? 'data' : 'moved';
      execFileSync('icacls', [join(W, at), '/reset', '/t', '/c'], { stdio: 'ignore' });
    }
  });

  it('受保护的文件正被别的程序独占着：不执行，写明是哪一个；放开之后照常', async () => {
    const env = put(join(W, 'data', '.env'), 'k=1');
    const lock = `$f = [IO.File]::Open('${env}', 'Open', 'Read', 'None'); 'held'; [Console]::In.ReadLine() | Out-Null`;
    const holder = spawn(POWERSHELL, ['-NoProfile', '-Command', lock], { stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      await new Promise(resolve => holder.stdout.once('data', resolve));
      await expect(run(policy(GUARDED), 'type data\\.env')).rejects.toThrow(env);
    } finally {
      holder.stdin.end('\n');
      await new Promise(resolve => holder.once('exit', resolve));
    }
    expect(await run(policy(GUARDED), 'echo ran& type data\\.env')).toMatchObject({ stdout: 'ran\r\n' });
  });

  it('命令自己以 -1 退出、错误输出是一行 JSON：照原样，不写成没有执行', async () => {
    const stderr = '{"error":{"message":"quota exceeded"}}';
    const code = `console.error(${JSON.stringify(stderr)}); process.exitCode = -1`;
    const ended = await run(policy(), '', { cmd: NODE, args: ['-e', code], verbatim: false });
    expect(ended).toMatchObject({ code: 0xffffffff, stderr: `${stderr}\n` });
  });

  it('两个目录的名字只差组合与分解写法、只差 ß 与 ss：里面的 .env 都读不到', async () => {
    const pairs = [
      ['프로젝트'.normalize('NFD'), '프로젝트'.normalize('NFC')],
      ['strasse', 'straße'],
    ].flat();
    for (const name of pairs) put(join(W, name, '.env'));
    const read = `return fs.readdirSync('.').map(name => { try { return fs.readFileSync(name + '/.env', 'utf8'); } catch (e) { return e.code; } }).join();`;
    expect(await steps(policy({ readDeny: [ENV], writeDeny: [ENV] }), { read })).toEqual({
      read: pairs.map(() => 'EPERM').join(),
    });
  });

  // 只碰本机自己的共享服务：没有这个共享名，与远端断开了一样由网络那一层报错
  it('附加目录在打不开的网络共享上：别处的命令照常执行', async () => {
    const share = `\\\\localhost\\zz-aalis-${crypto.randomUUID()}\\photos`;
    const p = policy({ write: [W, join(root, 'tmp'), share], dirs: [W, share] });
    expect(await run(p, 'echo ran')).toMatchObject({ code: 0, stdout: 'ran\r\n', stderr: '' });
  });

  it('工作目录在读写都不得的目录里：不执行，写明原因', async () => {
    const shut = join(root, 'home', 'shut');
    mkdirSync(shut, { recursive: true });
    const rule = { path: shut };
    await expect(run(policy({ readDeny: [rule], writeDeny: [rule] }), 'cd', { cwd: shut })).rejects.toThrow('读不到');
  });

  it('文件工具要写的在不在的盘上：照常交回', () => {
    sandbox.expectWrite!(`${goneDrive()}zz\\a.txt`)();
  });

  it('工作目录不在（连它所在的盘也不在的一样）：不执行', async () => {
    for (const cwd of [join(W, 'gone'), `${goneDrive()}proj`])
      await expect(run(policy(), 'echo x', { cwd })).rejects.toThrow('不在，没有执行');
  });

  it('读限在根里：根外读不到、连有没有都看不出；系统命令与 PATH 上的工具链照常', async () => {
    put(join(O, 's'), 'secret');
    const p = policy({ readWithin: [W, join(root, 'tmp'), join(root, 'scripts')] });
    mkdirSync(join(root, 'scripts'));
    put(join(root, 'scripts', 's.mjs'), `import fs from 'node:fs'; console.log(fs.existsSync(${js(join(O, 's'))}))`);
    const args = [join(root, 'scripts', 's.mjs')];
    expect(await run(p, '', { cmd: NODE, args, verbatim: false })).toMatchObject({ code: 0, stdout: 'false\n' });
    expect((await run(p, `type "${join(O, 's')}"`)).stdout).toBe('');
    expect((await run(p, 'echo x| findstr x')).stdout.trim()).toBe('x');
  });

  it('读限在根里，PATH 里的一项在可写的目录里、换成了指到别处的联接：不放它指的目录', async () => {
    put(join(O, 's'), 'secret');
    symlinkSync(O, join(W, 'bin'), 'junction');
    const p = policy({ readWithin: [W, join(root, 'tmp')] });
    const readWith = async (dir: string) => {
      const over = { credential: credential(() => p, { PATH: `${dir};${SYSTEM}\\System32` }) };
      return (await run(p, `type "${join(O, 's')}"`, over)).stdout;
    };
    expect(await readWith(O), '对照：直接写在 PATH 里的').toBe('secret');
    expect(await readWith(join(W, 'bin'))).toBe('');
  });

  it('读限在根里、不在仓库里、没有 package.json：Node 的脚本与 git 照常往上找到头；经过的各级只看得到名字，里面别的文件夹列不出', async () => {
    put(join(W, 'a.js'), `console.log('js', require('./b').b)`);
    put(join(W, 'b.js'), 'exports.b = 1');
    const beside = put(join(root, 'beside'));
    put(join(O, 's'));
    const p = policy({ readWithin: [W, join(root, 'tmp')] });
    expect(await run(p, `"${NODE}" a.js`)).toMatchObject({ code: 0, stdout: 'js 1\n', stderr: '' });
    const git = execFileSync('where', ['git'], { encoding: 'utf8' }).split('\r\n')[0];
    const own = { USERPROFILE: join(root, 'tmp'), HOME: join(root, 'tmp') };
    const PATH = `${dirname(git)};${dirname(NODE)};${SYSTEM};${SYSTEM}\\System32`;
    const over = { credential: credential(() => p, { ...own, PATH }) };
    expect((await run(p, 'git status', over)).stderr).toContain('not a git repository');
    expect(await run(p, 'git init -q && git config user.name zz && git config user.name', over)).toMatchObject({
      code: 0,
      stdout: 'zz\n',
    });
    const looked = put(
      join(W, 'look.cjs'),
      `const fs = require('node:fs'); const at = f => { try { return f(); } catch (e) { return e.code; } };
      console.log(at(() => fs.readdirSync(${js(root)}).includes('beside')), at(() => fs.readFileSync(${js(beside)}, 'utf8')), at(() => fs.readdirSync(${js(O)})))`,
    );
    expect((await run(p, `"${NODE}" "${looked}"`)).stdout).toBe('true EPERM EPERM\n');
  });

  it('要单独保护的太多：不起，写明怎么办', async () => {
    for (let i = 0; i < 4001; i++) put(join(W, 'd', `.env.${i}`));
    await expect(run(policy(GUARDED), 'echo x')).rejects.toThrow('要单独保护的位置太多');
  });

  it('起之前装着受保护文件的目录换成了另一个：重新找，按新的盖', async () => {
    put(join(W, 'p', '.env'), 'k=1');
    put(join(W, 'other', '.env'), 'k=2');
    between = () => {
      renameSync(join(W, 'p'), join(W, 'q'));
      renameSync(join(W, 'other'), join(W, 'p'));
    };
    const did = await steps(policy(GUARDED), {
      p: `fs.readFileSync('p/.env')`,
      q: `fs.readFileSync('q/.env')`,
    });
    expect(did).toEqual({ p: 'EPERM', q: 'EPERM' });
  });
});

describe.runIf(windows)('MXC 沙箱：命令新建了受保护的文件', () => {
  it('没有人可问：改名挪开，结果写明原来的写法；.env 留着、下一条读不到；准了的留着', async () => {
    const p = policy(GUARDED);
    const made = await run(p, 'mkdir .husky& echo x>.husky\\pre& echo k>.env& echo y>plain');
    expect(made.stderr).toContain(`${join(W, '.husky')} 改名为 ${join(W, '.husky.blocked')}`);
    expect(readdirSync(W).sort()).toEqual(['.env', '.husky.blocked', 'plain']);
    expect((await run(p, 'type .env')).stdout).toBe('');
    const asked: string[][] = [];
    const approveCreated = async (paths: readonly string[]) => {
      asked.push([...paths]);
      return true;
    };
    expect((await run(p, 'echo x>.envrc', { approveCreated })).stderr).toBe('');
    expect(asked).toEqual([[join(W, '.envrc')]]);
    expect(existsSync(join(W, '.envrc'))).toBe(true);
  });

  it('没批的目录正被后起的命令开着里面的文件，挪不开：后起的结束时再问、再挪', async () => {
    const at = (name: string) => js(join(W, name));
    /** 写下 made，等 until 出现 */
    const script = (name: string, made: string, until: string) => {
      const code = `import * as fs from 'node:fs'; ${made}; const t = setInterval(() => fs.existsSync(${at(until)}) && clearInterval(t), 50);`;
      return { cmd: NODE, args: [put(join(root, `${name}.mjs`), code)], verbatim: false };
    };
    const shown = (name: string) => vi.waitFor(() => expect(existsSync(join(W, name))).toBe(true), { timeout: 30_000 });
    const p = policy(GUARDED);
    const hook = `fs.mkdirSync('.husky'); fs.writeFileSync('.husky/pre', '')`;
    const first = (await start(p, '', script('first', hook, 'go1'))).wait();
    await shown('.husky/pre');
    const asked = vi.fn(async (_paths: readonly string[]) => false);
    const opened = `fs.openSync('.husky/pre', 'r'); fs.writeFileSync('started', '')`;
    const second = (await start(p, '', { ...script('second', opened, 'go2'), approveCreated: asked })).wait();
    await shown('started');
    put(join(W, 'go1'));
    const { stderr } = await first;
    put(join(W, 'go2'));
    await second;
    expect(stderr).toContain('没能恢复');
    expect(asked.mock.calls).toEqual([[[join(W, '.husky')]]]);
    expect(readdirSync(W).filter(name => name.startsWith('.'))).toEqual(['.husky.blocked']);
  }, 90_000);

  it('装在下级目录里的、受保护的目录联接被命令删掉：命令结束后建回来，指向不变', async () => {
    put(join(O, 'hooks', 'pre'));
    mkdirSync(join(W, 'pkg'));
    symlinkSync(join(O, 'hooks'), join(W, 'pkg', '.husky'), 'junction');
    const { code, stderr } = await run(policy(GUARDED), 'rmdir pkg\\.husky');
    expect([code, stderr]).toEqual([0, expect.stringContaining('换回原来的链接')]);
    expect(realpathSync.native(join(W, 'pkg', '.husky'))).toBe(join(O, 'hooks'));
    expect(text(join(O, 'hooks', 'pre'))).toBe('old');
  });

  it('Node 经管道起子进程（测试的多进程、构建里的 execSync）：收得到输出，照常结束', async () => {
    const child = `['-e', 'console.log(1); process.send?.(2)']`;
    expect(
      await steps(policy(), {
        sync: `return spawnSync(process.execPath, ${child}, { encoding: 'utf8' }).stdout.trim();`,
        ipc: `const own = spawn(process.execPath, ${child}, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); return new Promise(done => own.on('message', done));`,
      }),
    ).toEqual({ sync: '1', ipc: '2' });
  });

  it('受保护的文件写成短文件名、经卷编号：一样读不到', async () => {
    const env = put(join(W, '.env'), 'k=1');
    put(join(W, 'plain'), 'p=1');
    const said = (line: string) =>
      spawnSync('cmd.exe', ['/d', '/c', line], { encoding: 'utf8', windowsVerbatimArguments: true }).stdout.trim();
    const short = said(`for %I in ("${env}") do @echo %~sI`);
    const volume = said(`mountvol ${W.slice(0, 3)} /L`) + W.slice(3);
    const read = async (path: string) => (await run(policy(GUARDED), `type "${path}"`)).stdout;
    expect(await Promise.all([short, `${volume}\\.env`, `${volume}\\plain`].map(read))).toEqual(['', '', 'p=1']);
  });

  it('原来就有、里面没有受保护的文件的 .vscode，换成了文件：改名挪开', async () => {
    put(join(W, '.vscode', 'extensions.json'));
    const { code, stderr } = await run(policy(GUARDED), 'ren .vscode old& echo x>.vscode');
    expect([code, stderr]).toEqual([0, expect.stringContaining(`改名为 ${join(W, '.vscode.blocked')}`)]);
    expect(readdirSync(W).sort()).toEqual(['.vscode.blocked', 'old']);
  });

  it('命令把目录改成列不出的：下一条命令照样读不到里面的', async () => {
    put(join(W, 'd', 'x'));
    const p = policy(GUARDED);
    await run(p, 'echo k=1>d\\.env& icacls d /deny *S-1-1-0:(RD)');
    const { stdout } = await run(p, 'icacls d /remove:d *S-1-1-0 >nul& type d\\.env');
    expect(stdout).not.toContain('k=1');
  });

  it('装着它的目录改不了属性（普通用户的 C 盘根就是）：命令新建的照样改名挪开', async () => {
    execFileSync('icacls', [W, '/deny', '*S-1-1-0:(WA)']);
    const { stderr } = await run(policy(GUARDED), 'echo x>.envrc');
    execFileSync('icacls', [W, '/remove:d', '*S-1-1-0']);
    expect(readdirSync(W)).toEqual(['.envrc.blocked']);
    expect(stderr).toContain(`改名为 ${join(W, '.envrc.blocked')}`);
  });

  it('事先就有的硬链接，经另一个名字读得到', async () => {
    put(join(W, '.env'), 'k=1');
    linkSync(join(W, '.env'), join(W, 'other'));
    expect((await run(policy(GUARDED), 'type other')).stdout).toBe('k=1');
  });
});

describe.runIf(windows)('MXC 沙箱的环境、网络与进程', () => {
  const listen = async (reply: string) => {
    const server = createServer(socket => {
      socket.on('error', () => {});
      socket.end(reply);
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as { port: number }).port;
  };
  const dial = (port: number) =>
    `return await new Promise((ok, no) => net.connect(${port}, '127.0.0.1').on('data', d => ok(d)).on('error', no))`;

  it('环境变量照给，临时目录与 LOCALAPPDATA 是给的那一个；参数里的引号、感叹号与百分号照原样', async () => {
    const env = { ZZ: 'a b!&"c"' };
    const did = await steps(
      policy(),
      {
        tmp: `return process.env.TEMP + '|' + process.env.TMP`,
        local: `return process.env.LOCALAPPDATA`,
        zz: `return process.env.ZZ`,
        own: `return 'x!y%z'`,
      },
      { env },
    );
    const tmp = join(root, 'tmp');
    expect(did).toEqual({ tmp: `${tmp}|${tmp}`, local: base.LOCALAPPDATA, zz: env.ZZ, own: 'x!y%z' });
    put(join(W, 'argv.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    const args = ['argv.mjs', 'a b', 'x&y', '!z!', '%OS%', 'say "hi"', '中文', ''];
    const { stdout } = await run(policy(), '', { cmd: NODE, args, verbatim: false });
    expect(JSON.parse(stdout)).toEqual(args.slice(1));
  });

  it('交给系统的 shell 的一条命令：带引号的程序名与参数、中文、管道照常', async () => {
    put(join(W, '一 二', 'argv.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    const line = `"${NODE}" "一 二\\argv.mjs" "a & b" 中文 && dir /b | findstr .`;
    expect(await run(policy(), '', shellCommand(line, W, 'win32'))).toMatchObject({
      code: 0,
      stdout: '["a & b","中文"]\n一 二\r\n',
      stderr: '',
    });
  });

  it('断网时连不上本机的端口；联网时只连得上公网代理的那一个', async () => {
    const proxyPort = await listen('proxy');
    const other = await listen('other');
    const off = await steps(policy(), { proxy: dial(proxyPort), other: dial(other) });
    expect(Object.values(off).every(each => !['proxy', 'other'].includes(each))).toBe(true);
    const on = await steps(policy({ network: { proxyPort } }), { proxy: dial(proxyPort), other: dial(other) });
    expect(on.proxy).toBe('proxy');
    expect(on.other).not.toBe('other');
  });

  it('看不到沙箱外的进程的命令行，也停不了它', { timeout: 60_000 }, async () => {
    const outside = spawn(NODE, ['-e', 'setInterval(() => {}, 1000)', 'zz-outside-marker'], { stdio: 'ignore' });
    try {
      const query = 'Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }';
      const own = execFileSync(POWERSHELL, ['-NoProfile', '-Command', query], { encoding: 'utf8' });
      expect(own).toContain('zz-outside-marker');
      const { stdout } = await run(policy(), `${POWERSHELL} -NoProfile -Command "${query}"`);
      expect(stdout).not.toContain('zz-outside-marker');
      expect(await steps(policy(), { kill: `process.kill(${outside.pid})` })).toEqual({ kill: 'EPERM' });
    } finally {
      outside.kill();
    }
  });

  it('留在后台的进程随命令结束停下；中止时整棵树停下，之后目录改得了名', async () => {
    put(join(W, 'pk', '.env'));
    // 另起一个脱离出去的，它每隔一会儿往文件里添一个字
    put(
      join(W, 'beat.mjs'),
      `import fs from 'node:fs'; setInterval(() => fs.appendFileSync(process.argv[2], 'x'), 20);`,
    );
    put(
      join(W, 'bg.mjs'),
      `import { spawn } from 'node:child_process'; import fs from 'node:fs';
       spawn(process.execPath, ['beat.mjs', process.argv[2]], { detached: true, stdio: 'ignore' }).unref();
       setInterval(() => { if (fs.existsSync(process.argv[2]) && !process.argv[3]) process.exit(0); }, 20);`,
    );
    const beats = (name: string) => (existsSync(join(W, name)) ? text(join(W, name)).length : 0);
    const stopped = async (name: string) => {
      const then = beats(name);
      await new Promise(resolve => setTimeout(resolve, 500));
      return beats(name) === then && then > 0;
    };
    expect(await run(policy(GUARDED), '', { cmd: NODE, args: ['bg.mjs', 'one'], verbatim: false })).toMatchObject({
      code: 0,
    });
    expect(await stopped('one')).toBe(true);
    const stop = new AbortController();
    const args = ['bg.mjs', 'two', 'stay'];
    const handle = await start(policy(GUARDED), '', { cmd: NODE, args, verbatim: false, signal: stop.signal });
    await vi.waitFor(() => expect(beats('two')).toBeGreaterThan(0), { timeout: 10_000 });
    expect(() => renameSync(join(W, 'pk'), join(W, 'pk2'))).toThrow();
    stop.abort();
    await handle.wait();
    expect(await stopped('two')).toBe(true);
    renameSync(join(W, 'pk'), join(W, 'pk2'));
  });
});
