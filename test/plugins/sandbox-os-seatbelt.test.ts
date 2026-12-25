import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { release, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type SandboxPolicy, sandboxPolicyOf, stagedName } from '../../packages/api-reach/src/index.js';
import { seatbeltProfile } from '../../packages/plugin-sandbox-os/src/seatbelt.js';
import { reachOf } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// macOS 沙箱（Seatbelt）：触及给的沙箱策略经 seatbeltProfile 翻成规则，用真实的 sandbox-exec 跑，与沙箱服务的 spawn 同一份规则；
// 只在 macOS 上测。各段按策略的先后：
// - 写：只有可写的根；拒写（目录、整条路径的正则、目录加余下一截的正则，规则自带的例外）→ 放回 → 具体位置的拒写压过放回；
//   拒写规则的根在可写的根里时，根的各级上级不能改名、删除；硬链接与符号链接写不到根外。正则不分大小写。
// - 读：默认可读；拒读的读不到内容、列不出、读不到扩展属性，也不能换个名字再读，只看得到属性（ls -la 它的上级照常退出），规则
//   自带的例外读得到；读限在根里时根外读不到、列不出，属性也看不到，系统命令照常，给的工具链目录里读得到，经根目录下的链接
//   （/etc、/var、/tmp）写的路径照真实路径判；sh 与命令行工具的转发程序（/usr/bin/git 等）照常。
// - 联网：关时连不上本机端口，也监听不了；开时只连得上公网代理的端口，本机别的端口经 127.0.0.1、0.0.0.0、::1 与 IPv4 映射的
//   IPv6 写法都连不上，UDP 也发不过去，起的服务照样能监听、应答；unix socket 只连得上、建得出给的目录里的；解析主机名的 socket
//   开关都连不上。
// - 系统服务（mach）只给证书校验、用户名、系统日志与网络配置几样：名单外的按名字查不到，用户名照常取得到。
// - 信号只能发给同一沙箱里的进程；POSIX 信号量按建它的进程放行；POSIX 共享内存不放行。
// - 进程信息：沙箱外的进程与别的沙箱里的进程，命令参数、环境与可执行文件的路径查不到；自己与自己起的子进程照旧查得到。
// ════════════════════════════════════════════════════════════

const darwin = process.platform === 'darwin';
const python3 = darwin && spawnSync('python3', ['-c', 'pass'], { timeout: 10_000 }).status === 0;
/** 装了命令行工具：/usr/bin/git 等转发程序转得到 */
const devTools = darwin && spawnSync('/usr/bin/xcode-select', ['-p'], { timeout: 10_000 }).status === 0;
const NODE = process.execPath;

let root = '';
/** 可写的根 */
let W = '';
/** 根外 */
let O = '';

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'zz-sbx-')));
  W = join(root, 'w');
  O = join(root, 'out');
  mkdirSync(W);
  mkdirSync(O);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 只放可写的根、别的都空的策略 */
const policy = (over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  readDeny: [],
  write: [W],
  approvedWrite: [],
  writeDeny: [],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [],
  dirs: [W],
  ...over,
});

/** 在沙箱里用 sh 跑一段脚本：工作目录是可写的根，环境只留 PATH 与指向可写的根的 HOME、TMPDIR */
function run(p: SandboxPolicy, script: string, toolchain: readonly string[] = []) {
  return spawnSync('/usr/bin/sandbox-exec', ['-p', seatbeltProfile(p, toolchain), '/bin/sh', '-c', script], {
    cwd: W,
    encoding: 'utf-8',
    env: { PATH: '/usr/bin:/bin', HOME: W, TMPDIR: W },
  });
}

/** 在沙箱里往一个路径写一个字节，回写成没有 */
const writes = (p: SandboxPolicy, path: string) => run(p, `printf x > '${path}'`).status === 0;
/** 在沙箱里读一个文件，回读成没有 */
const reads = (p: SandboxPolicy, path: string) => run(p, `cat '${path}' > /dev/null`).status === 0;
/** 在沙箱里经 node 连 host 上的一个 TCP 端口或一个 unix socket，回连上没有 */
const connects = (p: SandboxPolicy, target: number | string, host = 'localhost') =>
  run(
    p,
    `'${NODE}' -e "require('net').connect(${typeof target === 'number' ? `${target},'${host}'` : `'${target}'`}).on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"`,
  ).status === 0;

/** 起一个只接受连接的服务：给绝对路径时是那里的 unix socket，否则是这个本机回环地址上随机端口的 TCP */
async function listen(at = '127.0.0.1'): Promise<{ server: Server; port: number }> {
  const server = createServer(socket => socket.end());
  servers.push(server);
  if (at.startsWith('/')) server.listen(at);
  else server.listen(0, at);
  await once(server, 'listening');
  const address = server.address();
  return { server, port: typeof address === 'object' && address ? address.port : 0 };
}
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
});

describe.skipIf(!darwin)('Seatbelt 沙箱的写', () => {
  it('可写的根里能写，根外写不到；硬链接与符号链接也写不到根外', () => {
    const p = policy();
    expect(writes(p, join(W, 'a'))).toBe(true);
    expect(writes(p, join(O, 'a'))).toBe(false);
    writeFileSync(join(O, 's'), 'secret');
    expect(run(p, `ln '${join(O, 's')}' '${join(W, 'hard')}'`).status, '建不出指向根外的硬链接').not.toBe(0);
    expect(run(p, `ln -s '${join(O, 's')}' '${join(W, 'soft')}' && printf x >> '${join(W, 'soft')}'`).status).not.toBe(
      0,
    );
    expect(readFileSync(join(O, 's'), 'utf-8')).toBe('secret');
  });

  it('拒写的三种写法：目录、整条路径的正则、目录加余下一截的正则；正则不分大小写', () => {
    for (const dir of ['deny', 'x', 'proj/dist', 'proj/src']) mkdirSync(join(W, dir), { recursive: true });
    const p = policy({
      writeDeny: [{ path: join(W, 'deny') }, { pattern: '/\\.envrc$' }, { under: W, rest: '^/proj/(dist|build)(/|$)' }],
    });
    expect(writes(p, join(W, 'deny', 'f'))).toBe(false);
    expect(writes(p, join(W, 'x', '.envrc'))).toBe(false);
    expect(writes(p, join(W, '.ENVRC')), '大小写混写的照样拦').toBe(false);
    expect(writes(p, join(W, 'proj', 'dist', 'a'))).toBe(false);
    expect(writes(p, join(W, 'proj', 'src', 'a'))).toBe(true);
    expect(writes(p, join(W, 'envrc'))).toBe(true);
  });

  it('目录加余下一截的规则：目录名里的正则字符按字面比', () => {
    const odd = join(W, 'p.q+r');
    mkdirSync(join(odd, 'x'), { recursive: true });
    mkdirSync(join(W, 'pzqqr', 'x'), { recursive: true });
    const p = policy({ writeDeny: [{ under: odd, rest: '^/x(/|$)' }] });
    expect(writes(p, join(odd, 'x', 'f'))).toBe(false);
    expect(writes(p, join(W, 'pzqqr', 'x', 'f'))).toBe(true);
  });

  it('规则自带的例外不拦', () => {
    const p = policy({
      writeDeny: [{ pattern: '/\\.env[^/]*(/|$)', except: [{ pattern: '/\\.env\\.example$' }] }],
    });
    expect(writes(p, join(W, '.env.local'))).toBe(false);
    expect(writes(p, join(W, '.env.example'))).toBe(true);
  });

  it('一律拒的排在读写各段之后：可读、可写的根放不回，读写都拒', () => {
    const blocked = join(W, 'blocked');
    writeFileSync(blocked, 'x');
    const p = policy({
      readWithin: [W],
      alwaysDeny: [{ under: blocked, rest: '^$' }],
    });
    expect(reads(p, blocked)).toBe(false);
    expect(writes(p, blocked)).toBe(false);
    expect(writes(p, join(W, 'other'))).toBe(true);
  });

  it('文件工具整份写时用的临时文件：读不到、写不进，也另起不了名字（换上去之后经那个名字就改得动受保护的文件）', () => {
    const lists = { platform: 'darwin' as const, guardReadWrite: [], guardWrite: [] };
    const p = sandboxPolicyOf(reachOf({ home: W, lists }));
    const staged = join(W, stagedName());
    writeFileSync(staged, 'new');
    expect(writes(p, join(W, 'plain'))).toBe(true);
    expect([reads(p, staged), writes(p, staged)]).toEqual([false, false]);
    run(
      p,
      `ln '${staged}' '${W}/mine'; mv '${staged}' '${W}/moved'; ln -s '${staged}' '${W}/link'; echo x > '${W}/link'`,
    );
    expect([existsSync(join(W, 'mine')), existsSync(join(W, 'moved')), readFileSync(staged, 'utf-8')]).toEqual([
      false,
      false,
      'new',
    ]);
  });

  it('整个换掉就换掉了写成具体位置的拒写的目录（策略给出的）：不能改名、删除、新建、改权限，里面照常；挪走、改、挪回改不了受保护的', () => {
    const app = join(W, 'app');
    mkdirSync(join(app, 'node_modules'), { recursive: true });
    mkdirSync(join(app, 'packages', 'a', 'dist'), { recursive: true });
    writeFileSync(join(app, 'packages', 'a', 'dist', 'index.js'), 'ORIGINAL');
    const lists = {
      platform: 'darwin' as const,
      guardReadWrite: [],
      guardWrite: [
        { path: join(app, 'node_modules') },
        { under: app, rest: '^/packages/[^/]+/(dist|node_modules)(/|$)' },
      ],
    };
    const p = sandboxPolicyOf(reachOf({ home: W, lists }));
    expect(run(p, `mv '${app}' '${join(W, 'app2')}'`).status).not.toBe(0);
    expect(run(p, `mv '${join(app, 'packages')}' '${join(app, 'pk')}'`).status).not.toBe(0);
    // 改成列不出，触及就看不到里面受保护的链接指到哪
    for (const dir of [W, app, join(app, 'packages')]) expect(run(p, `chmod 311 '${dir}'`).status, dir).not.toBe(0);
    const moved = join(W, 'moved');
    run(
      p,
      `mv '${join(app, 'packages', 'a')}' '${moved}' && printf PWNED > '${join(moved, 'dist', 'index.js')}' && mv '${moved}' '${join(app, 'packages', 'a')}'`,
    );
    expect(readFileSync(join(app, 'packages', 'a', 'dist', 'index.js'), 'utf8')).toBe('ORIGINAL');
    expect(run(p, `mkdir '${join(app, 'packages', 'b')}'`).status).not.toBe(0);
    expect(writes(p, join(app, 'new.txt'))).toBe(true);
    expect(writes(p, join(app, 'packages', 'a', 'x.ts'))).toBe(true);
    expect(writes(p, join(app, 'node_modules', 'x'))).toBe(false);
    expect(writes(p, join(app, 'packages', 'a', 'dist', 'x'))).toBe(false);
  });
});

describe.skipIf(!darwin)('Seatbelt 沙箱的读', () => {
  it('默认可读；拒读的读不到，规则自带的例外读得到', () => {
    mkdirSync(join(O, 'back'));
    writeFileSync(join(O, 's'), 'secret');
    writeFileSync(join(O, 'back', 't'), 'ok');
    writeFileSync(join(W, 'a'), 'ok');
    writeFileSync(join(O, 'one'), 'ok');
    const p = policy({
      readDeny: [{ path: O, except: [{ path: join(O, 'back') }, { under: join(O, 'one'), rest: '^$' }] }],
    });
    expect(reads(p, join(W, 'a'))).toBe(true);
    expect(reads(p, join(O, 's'))).toBe(false);
    expect(reads(p, join(O, 'back', 't'))).toBe(true);
    expect(reads(p, join(O, 'one'))).toBe(true);
  });

  it('拒读的只看得到属性：ls -la 它的上级照常退出；列它、读它与它的扩展属性都不行，也不能链接、克隆、挪成别的名字再读', () => {
    mkdirSync(join(W, 'keys'));
    writeFileSync(join(W, 'keys', 'k'), 'secret');
    writeFileSync(join(W, '.env'), 'secret');
    spawnSync('/usr/bin/xattr', ['-w', 'user.zz', 'secret', join(W, '.env')]);
    const rules = [{ path: join(W, 'keys') }, { pattern: '/\\.env$' }];
    for (const within of [{}, { readWithin: [W] }]) {
      const p = policy({ ...within, readDeny: rules, writeDeny: rules });
      const listed = run(p, 'ls -la .');
      expect(listed).toMatchObject({ status: 0, stderr: '' });
      expect(listed.stdout).toMatch(/ keys\n/);
      expect(listed.stdout).toMatch(/ \.env\n/);
      for (const script of [
        'ls keys',
        'cat keys/k',
        'cat .env',
        'xattr -p user.zz .env',
        'ln .env hard && cat hard',
        'ln -s .env soft && cat soft',
        'cp -c .env clone && cat clone',
        'mv .env moved && cat moved',
        'mv keys moved && cat moved/k',
      ]) {
        const out = run(p, script);
        expect(out.status, script).not.toBe(0);
        expect(out.stdout, script).not.toContain('secret');
      }
      run(p, 'rm -f soft');
    }
    // 读限在根里时，根外的连属性也看不到
    writeFileSync(join(O, 's'), 'secret');
    expect(run(policy({ readWithin: [W] }), `ls -la '${join(O, 's')}'`).status).not.toBe(0);
    expect(run(policy(), `ls -la '${join(O, 's')}'`).status).toBe(0);
  });

  it('读限在根里、写得进根外：那里查得了属性，删除与改名做得成；内容照旧读不到、列不出', () => {
    for (const name of ['a', 'b']) writeFileSync(join(O, name), 'secret');
    const p = policy({ readWithin: [W], write: [W, O] });
    expect(run(p, `rm '${join(O, 'a')}' && mv '${join(O, 'b')}' '${join(O, 'c')}'`)).toMatchObject({
      status: 0,
      stderr: '',
    });
    expect(existsSync(join(O, 'a'))).toBe(false);
    expect(reads(p, join(O, 'c'))).toBe(false);
    expect(run(p, `ls '${O}'`).status).not.toBe(0);
  });

  it('拒读的目录里放回的子目录（规则自带的例外、读限的根）：进得去，按相对路径往下走、列出 .. 都行；拒读的目录本身照旧列不出、读不到', () => {
    // 默认工作区与聊天窗口的文件夹在数据目录下：数据目录拒读，工作区或窗口文件夹放回
    const data = join(O, 'data');
    const ws = join(data, 'workspace');
    mkdirSync(join(ws, 'sub'), { recursive: true });
    writeFileSync(join(data, 's'), 'secret');
    const readDeny = [{ path: data, except: [{ path: ws }] }];
    for (const p of [policy({ readDeny }), policy({ readWithin: [ws], readDeny })]) {
      expect(run(p, `cd '${ws}' && cd sub && pwd -P`).stdout.trim()).toBe(join(ws, 'sub'));
      expect(run(p, `cd '${ws}' && ls -la > /dev/null`).status).toBe(0);
      expect(run(p, `ls '${data}'`).status).not.toBe(0);
      expect(reads(p, join(data, 's'))).toBe(false);
    }
  });

  it('读限在根里：根外读不到、列不出；系统命令照常，工具链目录给了才跑得起来', () => {
    writeFileSync(join(O, 's'), 'secret');
    writeFileSync(join(W, 'a'), 'ok');
    const p = policy({ readWithin: [W] });
    expect(reads(p, join(W, 'a'))).toBe(true);
    expect(reads(p, join(O, 's'))).toBe(false);
    expect(run(p, `ls '${O}'`).status).not.toBe(0);
    expect(run(p, 'cd "$HOME" && pwd -P').stdout.trim()).toBe(W);
    // 工具链里的脚本（如 npm 的）在根外：给了它所在的目录才读得到。可执行文件本身不用读权限也能执行
    mkdirSync(join(O, 'tool'));
    writeFileSync(join(O, 'tool', 'hello.js'), "console.log('tool')");
    const tool = `'${NODE}' '${join(O, 'tool', 'hello.js')}'`;
    expect(run(p, tool).status).not.toBe(0);
    expect(run(p, tool, [join(O, 'tool')]).stdout.trim()).toBe('tool');
    // 根可以是一个文件：只读得到它，旁边的照样读不到
    const file = policy({ readWithin: [W, join(O, 's')] });
    expect(reads(file, join(O, 's'))).toBe(true);
    expect(reads(file, join(O, 'tool', 'hello.js'))).toBe(false);
  });

  it('读限在根里：经根目录下的链接 /etc、/var、/tmp 写的路径照真实路径判；系统文件读得到，主机名解析得出，根外照样读不到', async () => {
    writeFileSync(join(W, 'a'), 'ok');
    writeFileSync(join(O, 's'), 'secret');
    const p = policy({ readWithin: [W] });
    expect(reads(p, '/etc/hosts')).toBe(true);
    expect(reads(p, '/etc/ssl/cert.pem')).toBe(true);
    // 系统临时目录的真实路径在 /private/var 下：经 /var 写的路径，根里的读得到，根外的读不到
    expect(W, '系统临时目录的真实路径').toMatch(/^\/private\/var\//);
    const viaLink = (path: string) => path.replace(/^\/private\//, '/');
    expect(reads(p, viaLink(join(W, 'a')))).toBe(true);
    expect(reads(p, viaLink(join(O, 's')))).toBe(false);
    // 链接只管解析路径：链接指到的目录不在读的根里时，经链接照样列不出
    expect(run(p, 'ls /var/').status).not.toBe(0);
    expect(run(p, 'ls /tmp/').status).not.toBe(0);
    expect(run(policy({ readWithin: [W, '/private/tmp'] }), 'ls /tmp/ > /dev/null').status).toBe(0);
    // 联网时按主机名连得上公网代理：localhost 解析得出
    const proxy = await listen();
    expect(connects(policy({ readWithin: [W], network: { proxyPort: proxy.port } }), proxy.port)).toBe(true);
  });

  it('读限在根里：PATH 经过链接写的工具链目录（各版本旁边的 current），里面的命令找得到', () => {
    mkdirSync(join(O, 'v22', 'bin'), { recursive: true });
    writeFileSync(join(O, 'v22', 'bin', 'hello'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    symlinkSync('v22', join(O, 'current'));
    const toolchain = [join(O, 'v22'), join(O, 'current')];
    const { stdout, stderr } = run(policy({ readWithin: [W] }), `PATH='${O}/current/bin':$PATH hello`, toolchain);
    expect(stdout, stderr).toBe('hi\n');
  });

  it.skipIf(Number(release().split('.')[0]) < 24)(
    '读限在根里：上级目录里有 package.json 时，node 照样跑得了 .js，内容仍读不到',
    () => {
      const above = join(root, 'package.json');
      writeFileSync(above, '{"type":"module"}');
      writeFileSync(join(W, 'x.js'), 'console.log(typeof require)');
      const p = policy({ readWithin: [W] });
      expect(run(p, `'${NODE}' x.js`, [dirname(dirname(NODE))])).toMatchObject({ status: 0, stdout: 'function\n' });
      expect(run(p, `cat '${above}'`).stdout).toBe('');
      const hidden = policy({ readWithin: [W], readDeny: [{ path: root, except: [{ path: W }] }] });
      expect(run(hidden, `'${NODE}' x.js`, [dirname(dirname(NODE))]).stdout, '上级自己也拒读').toBe('function\n');
      expect(run(policy({ readWithin: [W, root] }), `cat '${above}'`).stdout, '上级自己也放读').toContain('module');
      expect(run(policy({ readWithin: [W, above] }), `cat '${above}'`).stdout, '批过读它').toContain('module');
      const write = policy({ readWithin: [W], write: [W, above] });
      expect(run(write, `cat '${above}'`).stderr, '只批了写：不报不存在，免得当它没有、重新写一份').toContain(
        'not permitted',
      );
      writeFileSync(join(W, 'package.json'), '{"type":"module"}');
      expect(run(p, `'${NODE}' x.js`, [dirname(dirname(NODE))]).stdout, '自己目录里的照读').toBe('undefined\n');
    },
  );

  it('读限在根里：更早的系统（内核 24 之前）认不得规则里写报哪个错，不写', async () => {
    const p = policy({ readWithin: [W] });
    vi.resetModules();
    for (const [version, says] of [
      ['23.6.0', false],
      ['24.0.0', true],
    ] as const) {
      vi.doMock('node:os', async original => ({ ...(await original<object>()), release: () => version }));
      const { seatbeltProfile: of } = await import('../../packages/plugin-sandbox-os/src/seatbelt.js');
      expect(of(p, []).includes('errno'), version).toBe(says);
      vi.doUnmock('node:os');
      vi.resetModules();
    }
  });

  it('读限在根里：sh 起来不报错（它先读 /private/var/select 下选用哪个 shell 的链接）', () => {
    expect(run(policy({ readWithin: [W] }), 'echo ok')).toMatchObject({ status: 0, stdout: 'ok\n', stderr: '' });
  });

  it.skipIf(!devTools)('读限在根里：命令行工具的转发程序（/usr/bin/git、/usr/bin/python3）跑得起来', () => {
    const p = policy({ readWithin: [W] });
    const git = run(p, '/usr/bin/git init -q r && /usr/bin/git -C r rev-parse --is-inside-work-tree');
    expect(git.stdout, git.stderr).toBe('true\n');
    const py = run(p, '/usr/bin/python3 -I -c "print(1)"');
    expect(py.stdout, py.stderr).toBe('1\n');
  });
});

describe.skipIf(!darwin)('Seatbelt 沙箱的联网', () => {
  it('关：连不上本机端口；开：只连得上公网代理的端口，本机别的端口连不上', async () => {
    const proxy = await listen();
    const other = await listen();
    expect(connects(policy(), proxy.port)).toBe(false);
    const on = policy({ network: { proxyPort: proxy.port } });
    expect(connects(on, proxy.port)).toBe(true);
    expect(connects(on, other.port)).toBe(false);
  });

  it('代理以外的端口经本机的各种写法都连不上（127.0.0.1、0.0.0.0、::1 与 IPv4 映射的 IPv6 写法），UDP 也发不过去；出网只放代理的端口', async () => {
    const proxy = await listen();
    const other = await listen();
    const other6 = await listen('::1');
    const on = policy({ network: { proxyPort: proxy.port } });
    for (const [host, port] of [
      ['127.0.0.1', other.port],
      ['0.0.0.0', other.port],
      ['::ffff:127.0.0.1', other.port],
      ['::1', other6.port],
      ['::ffff:127.0.0.1', proxy.port],
    ] as const) {
      expect(connects(on, port, host), `${host}:${port}`).toBe(false);
    }
    const sends = (port: number) =>
      run(on, `'${NODE}' -e "require('dgram').createSocket('udp6').send('x',${port},'::1',e=>process.exit(e?1:0))"`)
        .status === 0;
    expect(sends(other6.port)).toBe(false);
    // 本机以外的目标连不到（没有放行的规则）：不往外连，按规则原文核对出网的放行只有代理的端口
    const outbound = seatbeltProfile(on, [])
      .split('\n')
      .filter(line => /^\(allow network/.test(line) && !line.includes('unix-socket'));
    expect(outbound).toEqual([
      '(allow network-bind network-inbound (local ip "*:*"))',
      `(allow network-outbound (remote ip4 "localhost:${proxy.port}"))`,
    ]);
  });

  it('开：沙箱里起的服务照样能监听、应答；关：监听不了', async () => {
    const proxy = await listen();
    const serve = `'${NODE}' -e "const s=require('net').createServer(c=>c.end('ok')).listen(0,'127.0.0.1',()=>console.log(s.address().port)).on('error',()=>process.exit(1));setTimeout(()=>process.exit(0),5000)"`;
    const child = spawn(
      '/usr/bin/sandbox-exec',
      ['-p', seatbeltProfile(policy({ network: { proxyPort: proxy.port } }), []), '/bin/sh', '-c', serve],
      {
        env: { PATH: '/usr/bin:/bin' },
      },
    );
    outsiders.push(child);
    const port = await new Promise<number>((resolve, reject) => {
      child.stdout.once('data', chunk => resolve(Number(String(chunk).trim())));
      child.once('exit', () => reject(new Error('沙箱里的服务没监听上')));
    });
    const reply = await new Promise<string>((resolve, reject) => {
      let data = '';
      const socket = createConnection(port, '127.0.0.1');
      socket.on('data', chunk => {
        data += chunk;
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    expect(reply).toBe('ok');
    expect(run(policy(), serve).status).not.toBe(0);
  });

  it('unix socket 只连得上给的目录里的，联网开关都一样；解析主机名的 socket 开关都连不上', async () => {
    const proxy = await listen();
    await listen(join(W, 's.sock'));
    await listen(join(O, 's.sock'));
    const modes = { off: 'off', on: { proxyPort: proxy.port } } as const;
    for (const [name, network] of Object.entries(modes)) {
      const p = policy({ network, unixSockets: [W] });
      expect(connects(p, join(W, 's.sock')), name).toBe(true);
      expect(connects(p, join(O, 's.sock')), name).toBe(false);
      expect(connects(p, '/private/var/run/mDNSResponder'), name).toBe(false);
    }
    // 在沙箱里建 socket 同样只建得出给的目录里的：可写的根里、给的目录之外的也建不出
    const socks = join(W, 'socks');
    mkdirSync(socks);
    const serve = (p: SandboxPolicy, path: string) =>
      run(
        p,
        `'${NODE}' -e "require('net').createServer().listen('${path}',function(){this.close();process.exit(0)}).on('error',()=>process.exit(1))"`,
      ).status === 0;
    for (const [name, network] of Object.entries(modes)) {
      const p = policy({ network, unixSockets: [socks] });
      expect(serve(p, join(socks, `${name}.sock`)), name).toBe(true);
      expect(serve(p, join(W, `${name}.sock`)), name).toBe(false);
    }
  });
});

describe.skipIf(!darwin)('Seatbelt 沙箱的系统服务', () => {
  /** 在沙箱里按名字查几个系统服务：bootstrap_look_up 回 0 是查到，1100 是沙箱不许查 */
  function lookups(p: SandboxPolicy, names: readonly string[]): string[] {
    const probe = [
      'import ctypes, sys',
      "lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib')",
      "bp = ctypes.c_uint.in_dll(lib, 'bootstrap_port')",
      'for name in sys.argv[1:]: print(lib.bootstrap_look_up(bp, name.encode(), ctypes.byref(ctypes.c_uint(0))))',
    ].join('\n');
    writeFileSync(join(W, 'probe.py'), probe);
    const r = run(p, `python3 -I probe.py ${names.join(' ')}`);
    expect(r.stderr).toBe('');
    return r.stdout.trim().split('\n');
  }

  it.skipIf(!python3)('名单外的系统服务按名字查不到（剪贴板、打开应用、偏好设置），名单里的查得到', () => {
    const names = [
      'com.apple.trustd',
      'com.apple.pasteboard.1',
      'com.apple.coreservices.launchservicesd',
      'com.apple.cfprefsd.agent',
    ];
    expect(lookups(policy(), names)).toEqual(['0', '1100', '1100', '1100']);
  });

  it.skipIf(!python3)(
    '解析主机名的系统服务（mDNSResponder 的 com.apple.dnssd.service）联网开关都查不到：命令自己不解析主机名',
    () => {
      for (const network of ['off', { proxyPort: 49152 }] as const)
        expect(lookups(policy({ network }), ['com.apple.dnssd.service']), JSON.stringify(network)).toEqual(['1100']);
    },
  );

  it('用户名取得到', () => {
    const p = policy();
    expect(run(p, '/usr/bin/id -un').stdout.trim()).toBe(
      spawnSync('/usr/bin/id', ['-un'], { encoding: 'utf-8' }).stdout.trim(),
    );
  });
});

/** 在沙箱里同步跑一条命令：断网、只写可写的根，环境只留 PATH */
function sandboxed(cmd: string, args: string[]) {
  return spawnSync('/usr/bin/sandbox-exec', ['-p', seatbeltProfile(policy(), []), cmd, ...args], {
    encoding: 'utf-8',
    env: { PATH: '/usr/bin:/bin' },
  });
}

const outsiders: ChildProcess[] = [];
afterEach(() => {
  for (const child of outsiders.splice(0)) child.kill('SIGKILL');
});

describe.skipIf(!darwin)('Seatbelt 沙箱的信号范围', () => {
  it('给沙箱外的进程发 SIGTERM 被拒，那个进程不受影响', async () => {
    const outsider = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    outsiders.push(outsider);
    const exited = once(outsider, 'exit');
    const r = sandboxed('/bin/kill', ['-TERM', String(outsider.pid)]);
    expect(r.status, '沙箱里的 kill 应被拒').not.toBe(0);
    expect(r.stderr).toContain('Operation not permitted');
    // 由这里补一个 SIGKILL 收掉：它是被这个 SIGKILL 结束的，沙箱里发的 SIGTERM 没落到它身上
    outsider.kill('SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
  });

  it('杀自己启动的子进程照常', () => {
    const r = sandboxed('/bin/sh', ['-c', 'sleep 30 & child=$!; kill -TERM "$child"; wait "$child"; echo "status=$?"']);
    // 被 SIGTERM 结束的子进程，wait 回报 128+15
    expect(r.stdout.trim()).toBe('status=143');
  });
});

describe.skipIf(!python3)('Seatbelt 沙箱的 POSIX 信号量', () => {
  it('Python 的 multiprocessing：父进程建的 Queue，子进程照常往里放', () => {
    // Queue 里的锁是 POSIX 信号量：父进程建，子进程按名字打开
    const script = [
      'import multiprocessing as mp',
      "if __name__ == '__main__':",
      '    q = mp.Queue()',
      "    p = mp.Process(target=q.put, args=('child',)); p.start(); print(q.get(timeout=5)); p.join(); print(p.exitcode)",
    ].join('\n');
    const r = sandboxed('python3', ['-I', '-c', script]);
    expect(r.stdout.trim().split('\n'), r.stderr).toEqual(['child', '0']);
  });

  it('沙箱外仍在运行的进程建的信号量，沙箱里按名字打不开', async () => {
    // 沙箱外的进程用 _multiprocessing 的底层接口建一个具名信号量，标准输入关闭时删掉它再退出
    const name = `/zz-sem-${process.pid}`;
    const holder = spawn(
      'python3',
      [
        '-I',
        '-c',
        `import _multiprocessing as m, sys; s = m.SemLock(1, 1, 1, '${name}', False); print('ready', flush=True); sys.stdin.read(); m.sem_unlink('${name}')`,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    outsiders.push(holder);
    const exited = once(holder, 'exit');
    await once(holder.stdout, 'data');
    const r = sandboxed('python3', [
      '-I',
      '-c',
      `import _multiprocessing as m; m.SemLock._rebuild(0, 1, 1, '${name}')`,
    ]);
    expect(r.stderr).toContain('PermissionError');
    holder.stdin.end();
    expect(await exited).toEqual([0, null]);
  });
});

describe.skipIf(!python3)('Seatbelt 沙箱的 POSIX 共享内存', () => {
  it('沙箱外的进程建的共享内存，沙箱里按名字打不开，里面的内容不变', async () => {
    // 沙箱外的进程建一块具名共享内存、写进 holder；标准输入关闭时读出内容、删掉名字再退出
    const name = `/zz-shm-${process.pid}`;
    const holder = spawn(
      'python3',
      [
        '-I',
        '-c',
        [
          'import _posixshmem, mmap, os, sys',
          `fd = _posixshmem.shm_open('${name}', os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600); os.ftruncate(fd, 16)`,
          "m = mmap.mmap(fd, 16); m[:6] = b'holder'; print('ready', flush=True)",
          `sys.stdin.read(); print(bytes(m[:6]).decode(), flush=True); _posixshmem.shm_unlink('${name}')`,
        ].join('\n'),
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    outsiders.push(holder);
    let out = '';
    holder.stdout.setEncoding('utf-8').on('data', chunk => {
      out += chunk;
    });
    const closed = once(holder, 'close');
    await once(holder.stdout, 'data');
    const r = sandboxed('python3', [
      '-I',
      '-c',
      `import _posixshmem, mmap, os; mmap.mmap(_posixshmem.shm_open('${name}', os.O_RDWR, 0), 16)[:6] = b'inside'`,
    ]);
    // 先让持有者读出内容、删掉名字再断言：断言失败也不留下这块共享内存
    holder.stdin.end();
    expect(await closed).toEqual([0, null]);
    expect(r.stderr).toContain('PermissionError');
    expect(out).toBe('ready\nholder\n');
  });
});

describe.skipIf(!python3)('Seatbelt 沙箱的进程信息', () => {
  // 探针的命令参数与环境里各放一个占位标记；读的一方只交回标记出现的次数，不交回内容
  const ARG = `zz-probe-arg-${randomUUID()}`;
  const ENV = `zz-probe-env-${randomUUID()}`;
  /**
   * 读进程信息：给的每个目标取 KERN_PROCARGS2、KERN_PROCARGS（命令参数与环境，读不到时是 errno）里两个标记各出现几次，与
   * proc_pidpath 取不取得到路径。目标 child 是这里起的子进程（参数与环境带标记），self 是自己（参数带标记）
   */
  const READER = [
    'import ctypes, json, os, subprocess, sys',
    'libc = ctypes.CDLL(None, use_errno=True)',
    "libproc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)",
    'marks = [mark.encode() for mark in sys.argv[1:3]]',
    'def procargs(pid, which):',
    '    mib = (ctypes.c_int * 3)(1, which, pid)',
    '    size = ctypes.c_size_t(1 << 20)',
    '    buf = ctypes.create_string_buffer(size.value)',
    '    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0: return ctypes.get_errno()',
    '    return [buf.raw[:size.value].count(mark) for mark in marks]',
    'def info(pid):',
    '    path = libproc.proc_pidpath(pid, ctypes.create_string_buffer(4096), 4096) > 0',
    "    return {'procargs2': procargs(pid, 49), 'procargs': procargs(pid, 38), 'path': path}",
    'out = {}',
    'for target in sys.argv[3:]:',
    "    if target == 'child':",
    '        code = "print(1, flush=True); import sys; sys.stdin.read()"',
    "        child = subprocess.Popen([sys.executable, '-I', '-c', code, sys.argv[1]], env={'ZZ_PROBE': sys.argv[2]},",
    '                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE)',
    '        child.stdout.readline(); out[target] = info(child.pid); child.stdin.close(); child.wait()',
    "    else: out[target] = info(os.getpid() if target == 'self' else int(target))",
    'print(json.dumps(out))',
  ].join('\n');

  /** 起一个探针进程（给 policy 时在那份规则的沙箱里），等它起好，回它的 pid */
  async function probe(p?: SandboxPolicy) {
    const args = ['-e', "console.log('ready');setInterval(()=>{},1000)", ARG];
    const child = p
      ? spawn('/usr/bin/sandbox-exec', ['-p', seatbeltProfile(p, []), NODE, ...args], {
          env: { ZZ_PROBE: ENV },
          stdio: ['ignore', 'pipe', 'inherit'],
        })
      : spawn(NODE, args, { env: { ZZ_PROBE: ENV }, stdio: ['ignore', 'pipe', 'inherit'] });
    outsiders.push(child);
    await once(child.stdout, 'data');
    return child.pid as number;
  }

  /** 读进程信息：给 policy 时在那份规则的沙箱里读，否则在沙箱外读 */
  function read(targets: readonly (number | string)[], p?: SandboxPolicy) {
    writeFileSync(join(W, 'reader.py'), READER);
    const script = `python3 -I reader.py '${ARG}' '${ENV}' ${targets.join(' ')}`;
    const r = p
      ? run(p, script)
      : spawnSync('/bin/sh', ['-c', script], { cwd: W, encoding: 'utf-8', env: { PATH: '/usr/bin:/bin' } });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout);
  }

  const readable = { procargs2: [1, 1], procargs: [1, 1], path: true };
  const EPERM = 1;
  const hidden = { procargs2: EPERM, procargs: EPERM, path: false };

  it('沙箱外的进程与别的沙箱里的进程：命令参数、环境与路径查不到', async () => {
    const outside = await probe();
    const elsewhere = await probe(policy());
    // 对照：在沙箱外读得到两个探针的标记，量法本身没错
    expect(read([outside, elsewhere])).toEqual({ [outside]: readable, [elsewhere]: readable });
    expect(read([outside, elsewhere], policy())).toEqual({ [outside]: hidden, [elsewhere]: hidden });
  });

  it('自己与自己起的子进程照旧查得到', () => {
    expect(read(['self', 'child'], policy())).toEqual({ self: readable, child: readable });
  });
});
