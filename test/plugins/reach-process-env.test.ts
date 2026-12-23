import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OriginTurn } from '../../packages/api-authority/src/index.js';
import { processService, withoutProxyVariables } from '../../packages/api-process/src/index.js';
import { type SandboxCommand, sandbox } from '../../packages/api-sandbox/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type App, type Logger, provide } from '../../packages/core/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { sandboxEnv } from '../../packages/plugin-reach/src/process-env.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import {
  dir,
  OWNER_QQ,
  OWNER_TURN,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  sessionTmpIn,
  startReach,
} from '../fixtures/reach-host.js';
import { deepTree } from '../helpers/deep-tree.js';
import { onPlatform } from '../helpers/on-platform.js';
import { alive } from '../helpers/processes.js';
import { within } from '../helpers/settling.js';

// ════════════════════════════════════════════════════════════
// 子进程环境只从凭据来：在用户主目录下用 owner 的 login shell 取完整环境（取到一次就一直用），取不到时用守护
// 进程的、1 分钟后再取；宿主执行用完整的，沙箱内同样是完整的登录环境，不按名字或值猜凭据，只去掉本实例的变量（应用名的前缀，
// 缺省 AALIS_*）与 SSH_AUTH_SOCK，注入沙箱要的几项（git 的命令行配置接在原有的后面编号）。login shell 用一个假 shell：它记下
// 每次被调用时所在的目录、模拟 rc 文件的输出与导出（全是占位值），再照常执行取环境的命令。所在的目录里有 .zz-version 时照它换
// 工具链（同按 .nvmrc 切版本的钩子）：工作区的会话在沙箱里、场所的目录下另取一次，认得到它。
// ════════════════════════════════════════════════════════════

/** rc 文件导出、沙箱里不带的变量：本实例自己的与 ssh-agent 的 socket（占位值） */
const RC_DROPPED = {
  AALIS_DATA: '/zz/aalis-home',
  SSH_AUTH_SOCK: '/zz/agent.sock',
};
/** rc 文件导出的其余变量，沙箱里照样带上：名字或值像凭据的也一样（占位值） */
const RC_KEPT = {
  ZZ_FROM_RC: '1',
  GITHUB_TOKEN: 'zz-placeholder',
  DB_PASS: 'zz-placeholder',
  MYSQL_PWD: 'zz-placeholder',
  TOKENIZERS_PARALLELISM: 'false',
  GOOGLE_APPLICATION_CREDENTIALS: '/zz/credentials.json',
  DATABASE_URL: 'postgres://zz-user:zz-placeholder@db.invalid/app',
  GIT_AUTHOR_NAME: 'zz-author',
  TERM_SESSION_ID: 'zz-term',
};

let dirs: ReachDirs;
let log: string;
const saved: Record<string, string | undefined> = {};
const apps: App[] = [];

/**
 * 写假 shell：failWhile 指的文件存在时只打印一行就失败退出，hangWhile 指的文件存在时把进程号写进旁边的 .pid 文件后卡住
 * （rc 文件等输入、连网）；extra 是 rc 文件另外导出的变量
 */
function fakeShell(opts: { failWhile?: string; hangWhile?: string; extra?: Record<string, string> } = {}): string {
  const shell = join(dirs.base, 'bin', 'zz-shell');
  mkdirSync(join(dirs.base, 'bin'), { recursive: true });
  const exports = Object.entries({ ...RC_DROPPED, ...RC_KEPT, ...opts.extra })
    .map(([k, v]) => `export ${k}='${v.replaceAll("'", "'\\''")}'`)
    .join('\n');
  writeFileSync(
    shell,
    [
      '#!/bin/sh',
      `pwd -P >> '${log}'`,
      'echo zz-rc-noise',
      opts.failWhile ? `[ -e '${opts.failWhile}' ] && exit 1` : '',
      opts.hangWhile ? `[ -e '${opts.hangWhile}' ] && { echo $$ > '${opts.hangWhile}.pid'; exec sleep 30; }` : '',
      exports,
      // 启动脚本在沙箱里取不到的（如钥匙串里的令牌）：取成空的
      `case "$TMPDIR" in '${dirs.data}'*) export GITHUB_TOKEN= ;; esac`,
      `export PATH='${join(dirs.base, 'node', 'bin')}':"$PATH"`,
      'if [ -e .zz-version ]; then export ZZ_VERSION="$(cat .zz-version)"; export PATH="$PWD/toolchain/$ZZ_VERSION/bin:$PATH"; unset DB_PASS ZZ_DAEMON_ONLY; fi',
      'for last; do :; done',
      'if [ -e .zz-broken ]; then /bin/sh -c "$last"; exit 1; fi',
      'exec /bin/sh -c "$last"',
      '',
    ].join('\n'),
  );
  chmodSync(shell, 0o755);
  return shell;
}

beforeEach(() => {
  dirs = reachDirs();
  log = join(dirs.base, 'shell.log');
  for (const key of ['HOME', 'SHELL', 'ZZ_DAEMON_ONLY']) saved[key] = process.env[key];
  process.env.HOME = dirs.user;
  process.env.ZZ_DAEMON_ONLY = '1';
  // 本机的 Node：bin/node 与头文件
  mkdirSync(join(dirs.base, 'node', 'bin'), { recursive: true });
  mkdirSync(join(dirs.base, 'node', 'include', 'node'), { recursive: true });
  writeFileSync(join(dirs.base, 'node', 'bin', 'node'), '#!/bin/sh\n');
  chmodSync(join(dirs.base, 'node', 'bin', 'node'), 0o755);
  writeFileSync(join(dirs.base, 'node', 'include', 'node', 'node.h'), '');
  writeFileSync(
    join(dirs.user, '.npmrc'),
    [
      'registry=https://registry.npmmirror.com/',
      '//registry.npmjs.org/:_authToken=zz-placeholder',
      '_auth=zz-placeholder',
      '//npm.zz.invalid/:username=zz-user',
      '//npm.zz.invalid/:_password=zz-placeholder',
      'key="-----BEGIN PRIVATE KEY-----zz-placeholder"',
      'cert=zz-placeholder',
      '@zz:registry=https://npm.zz.invalid/',
      'cafile=/zz/ca.pem',
      '',
    ].join('\n'),
  );
});

afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeDirs(dirs);
});

/** 预置的聊天窗口会话 */
const WINDOW = 'onebot:10000:group:20001';

async function start(logger?: Logger, name?: string, authority?: false) {
  const started = await startReach(dirs, {
    rooms: { [WINDOW]: undefined },
    ...(logger && { logger }),
    ...(name && { name }),
    ...(authority === false && { authority }),
  });
  apps.push(started.app);
  const sm = started.host.sessionManager.use;
  const svc = started.host.reach.use;
  const webui = (await sm.createSession({ name: 'w' }, { createdFrom: 'webui' })).id;
  return { app: started.app, sm, svc, webui, paths: started.paths };
}

const shellCalls = () => readFileSync(log, 'utf8').trim().split('\n');

describe('取 login shell 的环境', () => {
  it('工作区与项目的会话同样在用户主目录下取：场所的主目录沙箱里可写，交互式 shell 的提示符与钩子会读当前目录里的文件；只取一次，宿主执行用完整的环境', async () => {
    process.env.SHELL = fakeShell();
    const { paths, sm, svc, webui } = await start();
    expect(existsSync(paths.workspace), '默认工作区目录在').toBe(true);
    const cred = await svc.forCall(ownerTurn(webui));
    const host = await cred.processEnv('host');
    expect(host).toMatchObject({ ...RC_DROPPED, ...RC_KEPT, ZZ_DAEMON_ONLY: '1', HOME: dirs.user });
    await cred.processEnv('sandbox');

    const proj = join(dirs.base, 'code', 'proj');
    mkdirSync(proj, { recursive: true });
    await (await svc.forCall(ownerTurn(await projectSession(sm, proj)))).processEnv('host');
    expect(shellCalls()).toEqual([dirs.user]);
  });

  it('聊天窗口的会话在用户主目录下取：窗口的文件夹沙箱里可写，交互式 shell 的提示符与钩子会读当前目录里的文件', async () => {
    process.env.SHELL = fakeShell();
    const { svc } = await start();
    await (await svc.forCall(ownerTurn(WINDOW))).processEnv('host');
    expect(shellCalls()).toEqual([dirs.user]);
  });

  it('login shell 失败时用守护进程的环境，1 分钟后再取一次；取到的一直用', async () => {
    const broken = join(dirs.base, 'rc-broken');
    writeFileSync(broken, '');
    process.env.SHELL = fakeShell({ failWhile: broken });
    const { svc, webui } = await start();
    const hostEnv = async () => (await svc.forCall(ownerTurn(webui))).processEnv('host');
    const first = await hostEnv();
    expect(first.ZZ_DAEMON_ONLY).toBe('1');
    expect(first).not.toHaveProperty('ZZ_FROM_RC');

    rmSync(broken);
    expect(await hostEnv(), '1 分钟内沿用守护进程的环境').not.toHaveProperty('ZZ_FROM_RC');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await hostEnv()).toMatchObject({ ZZ_FROM_RC: '1' });

    writeFileSync(broken, '');
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect(await hostEnv(), '取到的一直用').toMatchObject({ ZZ_FROM_RC: '1' });
    expect(shellCalls()).toHaveLength(2);
  });

  it('取环境途中停用：login shell 随之停下，以中止原因拒绝，不按取不到告警', async () => {
    const hang = join(dirs.base, 'rc-hang');
    writeFileSync(hang, '');
    process.env.SHELL = fakeShell({ hangWhile: hang });
    const warns: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
      error() {},
      child: () => logger,
    };
    const { app, svc, webui } = await start(logger);
    const cred = await svc.forCall(ownerTurn(webui));
    const failure = cred.processEnv('host').then(
      () => undefined,
      (err: unknown) => err,
    );
    await expect.poll(() => readFileSync(`${hang}.pid`, 'utf8')).toMatch(/^\d+\n$/);
    const pid = Number(readFileSync(`${hang}.pid`, 'utf8'));
    await app.plugins.disable('@aalis/plugin-reach');
    // 取环境的时限是 10 秒，这里只等 poll 的 5 秒：停下来的只能是中止
    await expect.poll(() => alive(pid)).toBe(false);
    expect(await failure).toMatchObject({ name: 'AbortError' });
    expect(warns.filter(line => line.includes('login shell'))).toEqual([]);
  });
});

describe('工作区会话的终端环境：在沙箱里、场所的目录下另取', () => {
  /** 一家不加限制的沙箱：先等 ready，再照 cwd 与凭据给的环境起命令，记下每条命令 */
  function provideSandbox(app: App, ready?: () => Promise<unknown>): SandboxCommand[] {
    const commands: SandboxCommand[] = [];
    const host = app.bind({ provide, processService });
    host.provide.use(sandbox, {
      status: { available: true },
      spawn: async command => {
        commands.push(command);
        const env = await command.credential.processEnv('sandbox');
        await ready?.();
        return host.processService.use.spawn(command.cmd, command.args, {
          cwd: command.cwd,
          env,
          signal: command.signal,
        });
      },
    });
    return commands;
  }

  /** 项目目录里放 .zz-version 与那一版的工具链（带头文件的 Node） */
  function project(version: string): string {
    const root = join(dirs.base, 'code', 'proj');
    const prefix = join(root, 'toolchain', version);
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    mkdirSync(join(prefix, 'include', 'node'), { recursive: true });
    writeFileSync(join(prefix, 'bin', 'node'), '');
    writeFileSync(join(prefix, 'include', 'node', 'node.h'), '');
    writeFileSync(join(root, '.zz-version'), version);
    return root;
  }

  async function startProject(logger?: Logger, ready?: () => Promise<unknown>) {
    process.env.SHELL = fakeShell({ hangWhile: '.zz-hang' });
    const root = project('v1');
    const started = await start(logger);
    const commands = provideSandbox(started.app, ready);
    const session = await projectSession(started.sm, root);
    const env = async (mode: 'sandbox' | 'host', id = session) =>
      (await started.svc.forCall(ownerTurn(id))).processEnv(mode);
    return { ...started, root, commands, session, env };
  }

  it('沙箱里的命令用场所目录下的终端给的：认项目选的工具链，改了与去掉的变量都算，别的（含启动脚本在沙箱里取不到的）照旧；本机执行用用户主目录下取的', async () => {
    const { root, commands, session, env } = await startProject();
    const prefix = join(root, 'toolchain', 'v1');
    const sandboxed = await env('sandbox');
    expect(sandboxed).toMatchObject({
      ZZ_VERSION: 'v1',
      ZZ_FROM_RC: '1',
      GITHUB_TOKEN: 'zz-placeholder',
      npm_config_nodedir: prefix,
      TMPDIR: sessionTmpIn(dirs.data, session),
      GIT_CONFIG_COUNT: process.platform === 'linux' ? '11' : '8',
    });
    expect(sandboxed.PATH.split(':')[0]).toBe(join(prefix, 'bin'));
    for (const gone of ['DB_PASS', 'ZZ_DAEMON_ONLY', ...Object.keys(RC_DROPPED)])
      expect(sandboxed, gone).not.toHaveProperty(gone);
    expect(commands.map(each => [each.cmd, each.cwd])).toEqual([dirs.user, root].map(cwd => [process.env.SHELL, cwd]));
    expect(commands.map(each => each.readOnly)).toEqual([true, true]);

    const host = await env('host');
    expect(host).not.toHaveProperty('ZZ_VERSION');
    expect(host).toMatchObject({ ...RC_KEPT, ...RC_DROPPED, ZZ_DAEMON_ONLY: '1' });
    expect(shellCalls().sort()).toEqual([root, dirs.user, dirs.user].sort());
  });

  it('Linux 上沙箱里的 git：认文件变没变只看大小与改动时间（盖住的文件换成了替身），整理不放到后台', async () => {
    const { env } = await startProject();
    const sandboxed = await onPlatform('linux', () => env('sandbox'));
    const own = [8, 9, 10].map(i => [sandboxed[`GIT_CONFIG_KEY_${i}`], sandboxed[`GIT_CONFIG_VALUE_${i}`]]);
    expect(own).toEqual([
      ['core.checkStat', 'minimal'],
      ['core.trustctime', 'false'],
      ['gc.autoDetach', 'false'],
    ]);
  });

  it('起终端的环境是沙箱里的那一份，策略不带这次调用批过的目标', async () => {
    const { svc, commands, session } = await startProject();
    const cred = await svc.forCall(ownerTurn(session));
    const secret = join(dirs.user, '.ssh');
    await cred.require([{ effect: 'read', path: secret }], async () => ({ ok: true }));
    await cred.processEnv('sandbox');
    const [{ credential }] = commands;
    expect(cred.sandboxPolicy()).not.toEqual(credential.sandboxPolicy());
    expect(credential.sandboxPolicy()).toEqual((await svc.forCall(ownerTurn(session))).sandboxPolicy());
    expect(await credential.processEnv('sandbox')).toMatchObject({ TMPDIR: sessionTmpIn(dirs.data, session) });
    expect(await credential.processEnv('sandbox')).not.toHaveProperty('ZZ_FROM_RC');
  });

  it('每个会话取一次，同时来的共用；新开的会话认改过的项目文件；会话删了同一个 id 再建，重新取', async () => {
    const { root, sm, commands, env } = await startProject();
    const [one, two] = await Promise.all([env('sandbox'), env('sandbox')]);
    project('v2');
    const { ZZ_VERSION } = await env('sandbox');
    expect([one.ZZ_VERSION, two.ZZ_VERSION, ZZ_VERSION]).toEqual(['v1', 'v1', 'v1']);
    expect(commands).toHaveLength(2);
    expect(await env('sandbox', await projectSession(sm, root))).toMatchObject({ ZZ_VERSION: 'v2' });

    const again = async () => {
      await sm.ensureSession('zz-again', { name: 'a' });
      return env('sandbox', 'zz-again');
    };
    await again();
    await sm.deleteSession('zz-again');
    await again();
    expect(commands).toHaveLength(8);
  });

  it('取不到时用用户主目录下取的并告警，1 分钟后再取', async () => {
    const warns: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')),
      error() {},
      child: () => logger,
    };
    const { root, commands, env } = await startProject(logger);
    writeFileSync(join(root, '.zz-broken'), '');
    const fallback = await env('sandbox');
    expect(fallback).toMatchObject({ ZZ_FROM_RC: '1', ZZ_DAEMON_ONLY: '1' });
    expect(fallback).not.toHaveProperty('ZZ_VERSION');
    expect(warns.filter(line => line.includes(root))).toHaveLength(1);

    rmSync(join(root, '.zz-broken'));
    expect(await env('sandbox')).not.toHaveProperty('ZZ_VERSION');
    expect(commands).toHaveLength(2);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    expect(await env('sandbox')).toMatchObject({ ZZ_VERSION: 'v1' });
  });

  it('10 秒的时限从沙箱把 login shell 起起来之后算：沙箱自己起得慢的照样取得到，起来之后卡住的停下、按取不到处理', async () => {
    const ready = vi.fn(async (): Promise<unknown> => undefined);
    const { sm, root, env } = await startProject(undefined, ready);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let slow: Promise<unknown> | undefined;
    ready.mockImplementation(() => (slow ??= vi.advanceTimersByTimeAsync(30_000)));
    expect(await env('sandbox')).toMatchObject({ ZZ_VERSION: 'v1' });

    ready.mockReset();
    const hang = join(root, '.zz-hang');
    writeFileSync(hang, '');
    const stuck = env('sandbox', await projectSession(sm, root));
    await expect.poll(() => readFileSync(`${hang}.pid`, 'utf8')).toMatch(/^\d+\n$/);
    const pid = Number(readFileSync(`${hang}.pid`, 'utf8'));
    await vi.advanceTimersByTimeAsync(9000);
    expect(alive(pid)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await expect.poll(() => alive(pid)).toBe(false);
    expect(await stuck).not.toHaveProperty('ZZ_VERSION');
  });

  it('不另取的：别人的一轮、隔离档、命令在本机跑的档位、客户端报了快照的、聊天窗口的会话', async () => {
    const { app, sm, svc, root, commands, session } = await startProject();
    const tier = (id: string, value: string) =>
      app
        .bind({ sessionSettings })
        .sessionSettings.use.update({ sessionId: id }, { plugin: reachPlugin.name, key: 'tier', value });
    await (await svc.forCall(otherTurn(session))).processEnv('sandbox');
    for (const value of ['isolated', 'full']) {
      await tier(session, value);
      await (await svc.forCall(ownerTurn(session))).processEnv('sandbox');
    }
    const snap = await projectSession(sm, root);
    svc.reportEnv(snap, { PATH: '/zz/snap/bin', ZZ_SNAP: '1' });
    expect(await (await svc.forCall(ownerTurn(snap))).processEnv('sandbox')).toMatchObject({ ZZ_SNAP: '1' });
    await tier(WINDOW, 'workspace');
    await (await svc.forCall(ownerTurn(WINDOW))).processEnv('sandbox');
    expect(commands).toEqual([]);
  });
});

/** 别人在会话里亲手发来的一轮 */
const otherTurn = (sessionId: string): OriginTurn => ({
  sessionId,
  platform: 'onebot',
  userId: '12345',
  people: [{ platform: 'onebot', userId: '12345' }],
  inbound: {},
});

describe('按这一轮是谁与档位给的环境', () => {
  /** 登录环境里只有不带登录环境时也留下的几项（PATH、主目录、用户名、shell、语言、临时目录） */
  const loginOnly = [...Object.keys(RC_KEPT), ...Object.keys(RC_DROPPED), 'ZZ_DAEMON_ONLY'];

  it('owner 的一轮：沙箱里带登录环境（去掉两样），临时目录指向本会话临时区；本机执行是完整的登录环境', async () => {
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start();
    const cred = await svc.forCall(ownerTurn(webui));
    expect(await cred.processEnv('sandbox')).toMatchObject({
      ...RC_KEPT,
      HOME: dirs.user,
      TMPDIR: sessionTmpIn(dirs.data, webui),
    });
    expect(await cred.processEnv('host')).toMatchObject({ ...RC_KEPT, ...RC_DROPPED, ZZ_DAEMON_ONLY: '1' });
  });

  it('别人的一轮：沙箱里与本机都不带登录环境，只留找命令、用户名与语言几项；沙箱要的注入照带', async () => {
    process.env.SHELL = fakeShell({ extra: { LC_CTYPE: 'zz-locale' } });
    const { svc, webui } = await start();
    const cred = await svc.forCall(otherTurn(webui));
    const owner = await (await svc.forCall(ownerTurn(webui))).processEnv('host');
    const sandbox = await cred.processEnv('sandbox');
    expect(loginOnly.filter(key => key in sandbox)).toEqual([]);
    const tmp = sessionTmpIn(dirs.data, webui);
    expect(sandbox).toMatchObject({
      PATH: owner.PATH,
      HOME: dirs.user,
      LC_CTYPE: 'zz-locale',
      TMPDIR: tmp,
      npm_config_userconfig: join(tmp, 'npmrc'),
    });
    const host = await cred.processEnv('host');
    expect(loginOnly.filter(key => key in host)).toEqual([]);
    expect(host).toMatchObject({ PATH: owner.PATH, HOME: dirs.user });
  });

  it('隔离档：owner 的一轮沙箱里也不带登录环境，HOME 与临时目录都指向本会话临时区；本机执行照旧是完整的', async () => {
    process.env.SHELL = fakeShell();
    const { app, svc, webui } = await start();
    await app
      .bind({ sessionSettings })
      .sessionSettings.use.update({ sessionId: webui }, { plugin: reachPlugin.name, key: 'tier', value: 'isolated' });
    const cred = await svc.forCall(ownerTurn(webui));
    const sandbox = await cred.processEnv('sandbox');
    expect(loginOnly.filter(key => key in sandbox)).toEqual([]);
    const tmp = sessionTmpIn(dirs.data, webui);
    expect(sandbox).toMatchObject({ HOME: tmp, TMPDIR: tmp });
    expect(await cred.processEnv('host')).toMatchObject({ ...RC_KEPT, HOME: dirs.user });
  });

  it('几个人的一轮：名单全是 owner 的账号时带登录环境；夹着别人时按不是 owner，不带', async () => {
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start();
    const owners = [OWNER_TURN, { platform: 'onebot', userId: OWNER_QQ }];
    const allOwners = await svc.forCall({ ...ownerTurn(webui), people: owners });
    expect(await allOwners.processEnv('host')).toMatchObject({ ...RC_KEPT, ...RC_DROPPED, ZZ_DAEMON_ONLY: '1' });
    const mixed = await svc.forCall({
      ...ownerTurn(webui),
      people: [...owners, { platform: 'onebot', userId: '12345' }],
    });
    for (const mode of ['sandbox', 'host'] as const) {
      const env = await mixed.processEnv(mode);
      expect(
        loginOnly.filter(key => key in env),
        mode,
      ).toEqual([]);
    }
  });

  it('权限插件不在（判不出是不是 owner）：按不是 owner，不带登录环境', async () => {
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start(undefined, undefined, false);
    const cred = await svc.forCall(ownerTurn(webui));
    for (const mode of ['sandbox', 'host'] as const) {
      const env = await cred.processEnv(mode);
      expect(
        loginOnly.filter(key => key in env),
        mode,
      ).toEqual([]);
    }
  });
});

describe('客户端报的环境快照', () => {
  const SNAPSHOT = { PATH: '/zz/snap/bin', ZZ_SNAP: '1', AALIS_PROFILE: 'zz-profile', LC_CTYPE: 'zz-locale' };

  it('报了快照：这棵会话树里的子进程以它为基础环境，不起 login shell；宿主执行原样，沙箱里照规则去掉本实例变量；别人的一轮只留那几项', async () => {
    process.env.SHELL = fakeShell();
    const { sm, svc, webui } = await start();
    const child = (await sm.createSession({ name: 'c', parentId: webui })).id;
    svc.reportEnv(webui, SNAPSHOT);
    const owner = await svc.forCall(ownerTurn(child));
    expect(await owner.processEnv('host')).toEqual(SNAPSHOT);
    const sandbox = await owner.processEnv('sandbox');
    expect(sandbox).toMatchObject({ PATH: '/zz/snap/bin', ZZ_SNAP: '1', TMPDIR: sessionTmpIn(dirs.data, child) });
    expect('AALIS_PROFILE' in sandbox).toBe(false);
    expect(await (await svc.forCall(otherTurn(webui))).processEnv('host')).toEqual({
      PATH: '/zz/snap/bin',
      LC_CTYPE: 'zz-locale',
    });
    expect(existsSync(log), '没起 login shell').toBe(false);
  });

  it('Windows 的客户端报的写作 Path：按 PATH 取得到', async () => {
    const { svc, webui } = await start();
    await onPlatform('win32', () => svc.reportEnv(webui, { Path: 'C:\\zz\\bin' }));
    expect(await (await svc.forCall(ownerTurn(webui))).processEnv('host')).toEqual({ PATH: 'C:\\zz\\bin' });
  });

  it('新报的替换旧的', async () => {
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start();
    svc.reportEnv(webui, SNAPSHOT);
    svc.reportEnv(webui, { PATH: '/zz/newer/bin' });
    expect(await (await svc.forCall(ownerTurn(webui))).processEnv('host')).toEqual({ PATH: '/zz/newer/bin' });
  });

  it('根会话删除时快照清掉：同一个 id 建回来用 login shell 的环境；找不到根会话的不存', async () => {
    process.env.SHELL = fakeShell();
    const { sm, svc } = await start();
    await sm.ensureSession('zz-root', { name: 'r' });
    svc.reportEnv('zz-root', SNAPSHOT);
    await sm.deleteSession('zz-root');
    svc.reportEnv('zz-later', SNAPSHOT);
    for (const id of ['zz-root', 'zz-later']) {
      await sm.ensureSession(id, { name: id });
      expect(await (await svc.forCall(ownerTurn(id))).processEnv('host'), id).toMatchObject(RC_KEPT);
    }
  });
});

describe('沙箱内的环境', () => {
  it('只去掉 AALIS_* 与 SSH_AUTH_SOCK；其余登录环境照样带上，不按名字或值猜凭据，HOME 是 owner 的', async () => {
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start();
    const env = await (await svc.forCall(ownerTurn(webui))).processEnv('sandbox');
    expect(Object.keys(RC_DROPPED).filter(key => key in env)).toEqual([]);
    expect(env).toMatchObject({ ...RC_KEPT, HOME: dirs.user });
  });

  it('本实例的变量按应用名的前缀认：应用名是 zzapp 时去掉 ZZAPP_*，AALIS_* 不是这个实例的，照样带上', async () => {
    process.env.SHELL = fakeShell({ extra: { ZZAPP_DATA: '/zz/zzapp-home' } });
    const { svc, webui } = await start(undefined, 'zzapp');
    const env = await (await svc.forCall(ownerTurn(webui))).processEnv('sandbox');
    expect('ZZAPP_DATA' in env).toBe(false);
    expect(env.AALIS_DATA).toBe(RC_DROPPED.AALIS_DATA);
  });

  it('注入 npm 的用户配置（去掉认证键的副本）、本机 Node 的头文件、浏览器缓存目录、关掉 pnpm 的构建产物缓存，SSH 地址的拉取走 HTTPS', async () => {
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start();
    const cred = await svc.forCall(ownerTurn(webui));
    const env = await cred.processEnv('sandbox');
    const tmp = sessionTmpIn(dirs.data, webui);
    expect(env.npm_config_userconfig).toBe(join(tmp, 'npmrc'));
    expect(readFileSync(join(tmp, 'npmrc'), 'utf8').trim().split('\n')).toEqual([
      'registry=https://registry.npmmirror.com/',
      '@zz:registry=https://npm.zz.invalid/',
      'cafile=/zz/ca.pem',
    ]);
    expect(env.npm_config_nodedir).toBe(join(dirs.base, 'node'));
    expect(env.PUPPETEER_CACHE_DIR).toBe(join(tmp, 'puppeteer'));
    expect(env.npm_config_side_effects_cache).toBe('false');
    const gitConfig = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ]);
    expect(gitConfig).toEqual(
      expect.arrayContaining([
        ['url.https://github.com/.insteadOf', 'git@github.com:'],
        ['url.git@github.com:.pushInsteadOf', 'git@github.com:'],
      ]),
    );
    // 宿主执行用完整的环境，不带沙箱的注入
    const host = await cred.processEnv('host');
    expect(host.npm_config_userconfig).not.toBe(env.npm_config_userconfig);
    expect(Object.values(host)).not.toContain('url.https://github.com/.insteadOf');
  });

  it('login 环境里原有的 git 命令行配置照样带上，沙箱注入的几项接在它们后面编号', async () => {
    const extraheader = ['http.https://github.com/.extraheader', 'AUTHORIZATION: basic zz-placeholder'];
    const parameters = "'http.extraheader'='AUTHORIZATION: basic zz-placeholder'";
    process.env.SHELL = fakeShell({
      extra: {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: extraheader[0],
        GIT_CONFIG_VALUE_0: extraheader[1],
        GIT_CONFIG_PARAMETERS: parameters,
      },
    });
    const { svc, webui } = await start();
    const env = await (await svc.forCall(ownerTurn(webui))).processEnv('sandbox');
    const [first, ...injected] = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ]);
    expect(first).toEqual(extraheader);
    expect(injected).toContainEqual(['url.https://github.com/.insteadOf', 'git@github.com:']);
    expect(injected.every(([key, value]) => key && value)).toBe(true);
    expect(env.GIT_CONFIG_PARAMETERS).toBe(parameters);
  });

  it('login 环境里 git 命令行配置的计数不是数字时（git 读不了那组），注入的几项从 0 编号', async () => {
    process.env.SHELL = fakeShell({ extra: { GIT_CONFIG_COUNT: 'zz' } });
    const { svc, webui } = await start();
    const env = await (await svc.forCall(ownerTurn(webui))).processEnv('sandbox');
    const pairs = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
      env[`GIT_CONFIG_KEY_${i}`],
      env[`GIT_CONFIG_VALUE_${i}`],
    ]);
    expect(pairs[0]).toEqual(['url.https://github.com/.insteadOf', 'git@github.com:']);
    expect(pairs.every(([key, value]) => key && value)).toBe(true);
  });
});

describe('沙箱内的代理变量', () => {
  /** 登录环境里写的代理（占位地址） */
  const LOGIN_PROXY = 'http://zz-login-proxy.invalid:1';
  /** 代理变量一族，登录环境里各名字都写 */
  const FAMILY = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
    'FTP_PROXY',
    'NO_PROXY',
    'no_proxy',
    'npm_config_proxy',
    'npm_config_https_proxy',
    'npm_config_noproxy',
  ];
  /** 联网时写上的：大小写两种与 npm 的 */
  const WRITTEN = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'npm_config_proxy',
    'npm_config_https_proxy',
  ];
  const each = (names: readonly string[], value: string) => Object.fromEntries(names.map(name => [name, value]));
  /** 代理变量一族里值与 want 不同的名字：只交名字，不交值 */
  const differing = (env: Record<string, string>, want: Record<string, string>) =>
    FAMILY.filter(name => env[name] !== want[name]);

  // 本进程环境里的代理变量先去掉：登录环境与守护进程的环境里只有假 shell 写的占位值
  const stripped: Record<string, string | undefined> = {};
  beforeEach(() => {
    const kept = withoutProxyVariables(process.env);
    for (const name of Object.keys(process.env).filter(name => !(name in kept))) {
      stripped[name] = process.env[name];
      delete process.env[name];
    }
    process.env.SHELL = fakeShell({ extra: each(FAMILY, LOGIN_PROXY) });
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(stripped)) {
      process.env[name] = value;
      delete stripped[name];
    }
  });

  /** 起触及与网络服务，WebUI 会话的联网设成 network；交回凭据与网络服务给的公网代理 */
  async function networked(network: 'on' | 'off') {
    const { app, svc, webui } = await start();
    await registerNetwork(app);
    await app
      .bind({ sessionSettings })
      .sessionSettings.use.update({ sessionId: webui }, { plugin: reachPlugin.name, key: 'network', value: network });
    const proxy = await (await networkFor(app, 'zz-proxy-probe')).publicProxy();
    return { cred: await svc.forCall(ownerTurn(webui)), proxy };
  }

  it('联网时去掉登录环境里的代理变量一族，写上指向网络服务公网代理的（大小写两种与 npm 的）；本机执行照旧带登录环境里的', async () => {
    const { cred, proxy } = await networked('on');
    expect(proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const env = await onPlatform('darwin', () => cred.processEnv('sandbox'));
    expect(differing(env, each(WRITTEN, proxy))).toEqual([]);
    expect(differing(await cred.processEnv('host'), each(FAMILY, LOGIN_PROXY))).toEqual([]);
  });

  it('Linux 上命令有自己的回环地址：联网时回环地址不经代理；断网的不写', async () => {
    const env = async (network: 'on' | 'off') => {
      const { cred, proxy } = await networked(network);
      return { env: await onPlatform('linux', () => cred.processEnv('sandbox')), proxy };
    };
    const online = await env('on');
    const local = each(['NO_PROXY', 'no_proxy'], 'localhost,127.0.0.1,::1');
    expect(differing(online.env, { ...each(WRITTEN, online.proxy), ...local })).toEqual([]);
    expect(differing((await env('off')).env, {})).toEqual([]);
  });

  it('Linux 上 XDG_RUNTIME_DIR 指向本会话临时区：登录环境里的在 /run 下，沙箱里盖住了；别的系统上与本机执行的照旧', async () => {
    const { svc, webui } = await start();
    svc.reportEnv(webui, { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000' });
    const cred = await svc.forCall(ownerTurn(webui));
    const given = async (platform: NodeJS.Platform, mode: 'sandbox' | 'host') =>
      (await onPlatform(platform, () => cred.processEnv(mode))).XDG_RUNTIME_DIR;
    expect(await given('linux', 'sandbox')).toBe(cred.sessionTmp);
    expect([await given('linux', 'host'), await given('darwin', 'sandbox')]).toEqual([
      '/run/user/1000',
      '/run/user/1000',
    ]);
  });

  it('断网时登录环境里的代理变量一族同样去掉，不写公网代理的', async () => {
    const { cred } = await networked('off');
    expect(differing(await cred.processEnv('sandbox'), {})).toEqual([]);
  });

  it('签发之后换到命令在本机跑的档位：沙箱环境照样交出，没有沙箱策略，不写公网代理的', async () => {
    const { app, svc, webui } = await start();
    await registerNetwork(app);
    const cred = await svc.forCall(ownerTurn(webui));
    await app
      .bind({ sessionSettings })
      .sessionSettings.use.update({ sessionId: webui }, { plugin: reachPlugin.name, key: 'tier', value: 'full' });
    expect(cred.exec).toBe('host');
    expect(differing(await cred.processEnv('sandbox'), {})).toEqual([]);
  });

  it('网络服务不在：联网的命令不写代理变量，登录环境里的照样去掉', async () => {
    const { svc, webui } = await start();
    expect(differing(await (await svc.forCall(ownerTurn(webui))).processEnv('sandbox'), {})).toEqual([]);
  });
});

describe('沙箱环境的 npm 配置副本', () => {
  it('临时区里的 npmrc 被换成符号链接时，换掉的是这一项本身，不写链接指向的文件', async () => {
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start();
    const cred = await svc.forCall(ownerTurn(webui));
    const victim = join(dirs.base, 'victim.yaml');
    writeFileSync(victim, 'zz: keep\n');
    const npmrc = join(sessionTmpIn(dirs.data, webui), 'npmrc');
    symlinkSync(victim, npmrc);
    await cred.processEnv('sandbox');
    expect(readFileSync(victim, 'utf8')).toBe('zz: keep\n');
    expect(lstatSync(npmrc).isFile()).toBe(true);
    expect(readFileSync(npmrc, 'utf8')).toContain('registry=https://registry.npmmirror.com/');
  });

  /** 临时区里挪开的原处：随机名，以 .npmrc- 开头的那一项（不是副本：副本已改名成 npmrc） */
  const movedAside = (tmp: string) => {
    const names = readdirSync(tmp).filter(name => name !== 'npmrc');
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^\.npmrc-/);
    return join(tmp, names[0]);
  };
  const npmrcIn = (tmp: string) => {
    expect(lstatSync(join(tmp, 'npmrc')).isFile()).toBe(true);
    expect(readFileSync(join(tmp, 'npmrc'), 'utf8')).toContain('registry=https://registry.npmmirror.com/');
  };

  it('用户主目录的 .npmrc 是链接：读激活时走到的那个文件，之后途经的链接换成了指到别处的也不跟过去', async () => {
    const dotfiles = dir(join(dirs.base, 'dotfiles'));
    const mid = join(dotfiles, 'mid');
    writeFileSync(join(dotfiles, 'npmrc'), 'registry=https://registry.npmmirror.com/\n');
    writeFileSync(join(dotfiles, 'secret'), 'ZZ_SECRET=1\n');
    symlinkSync(join(dotfiles, 'npmrc'), mid);
    rmSync(join(dirs.user, '.npmrc'), { force: true });
    symlinkSync(mid, join(dirs.user, '.npmrc'));
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start();
    rmSync(mid);
    symlinkSync(join(dotfiles, 'secret'), mid);
    await (await svc.forCall(ownerTurn(webui))).processEnv('sandbox');
    npmrcIn(sessionTmpIn(dirs.data, webui));
  });

  it.each([
    ['在激活之后换成了链接', true, (npmrc: string) => symlinkSync(join(dirs.base, 'elsewhere'), npmrc), '换成了链接'],
    ['是绕成圈的链接', false, (npmrc: string) => symlinkSync(npmrc, npmrc), '链接绕成了圈'],
    ['没有权限读', false, (npmrc: string) => writeFileSync(npmrc, '', { mode: 0 }), 'EACCES'],
  ] as const)('用户主目录的 .npmrc %s：不跟过去，照常激活，起命令报错写明原因', async (_what, live, lay, why) => {
    const npmrc = join(dirs.user, '.npmrc');
    process.env.SHELL = fakeShell();
    const swap = () => {
      rmSync(npmrc);
      lay(npmrc);
    };
    if (!live) swap();
    const { svc, webui } = await start();
    if (live) swap();
    const cred = await svc.forCall(ownerTurn(webui));
    const said = cred.processEnv('sandbox').then(String, (err: Error) => err.message);
    expect(await said).toContain(npmrc);
    expect(await said).toContain(why);
  });

  it('用户主目录没有 .npmrc、或它是断掉的链接：副本是空文件，照常起命令', async () => {
    const npmrc = join(dirs.user, '.npmrc');
    process.env.SHELL = fakeShell();
    rmSync(npmrc);
    for (const lay of [() => {}, () => symlinkSync(join(dirs.base, 'gone'), npmrc)]) {
      lay();
      const { svc, webui } = await start();
      await (await svc.forCall(ownerTurn(webui))).processEnv('sandbox');
      expect(readFileSync(join(sessionTmpIn(dirs.data, webui), 'npmrc'), 'utf8')).toBe('');
    }
  });

  it('用户主目录的 .npmrc 是命名管道：打开不挂住、不读，起命令报错写明原因', async () => {
    const npmrc = join(dirs.user, '.npmrc');
    rmSync(npmrc, { force: true });
    execFileSync('/usr/bin/mkfifo', [npmrc]);
    try {
      await expect(
        within(
          sandboxEnv(
            { PATH: '/usr/bin:/bin' },
            dir(join(dirs.base, 'tmp-p')),
            join(dirs.user, '.npmrc'),
            'AALIS_',
            false,
            undefined,
          ),
          2000,
        ),
      ).rejects.toThrow(`${npmrc} 不是普通文件`);
    } finally {
      // 挂住的读在等写入方：开一次写端放它走（没人等时打开报错，不管）
      try {
        closeSync(openSync(npmrc, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
    }
  });

  it('用户主目录的 .npmrc 超过 1 MiB：不读，起命令报错写明原因；正好 1 MiB 的照读', async () => {
    const npmrc = join(dirs.user, '.npmrc');
    const line = 'registry=https://registry.npmmirror.com/\n';
    writeFileSync(npmrc, line.padEnd(1024 * 1024 + 1, '#'));
    await expect(
      sandboxEnv(
        { PATH: '/usr/bin:/bin' },
        dir(join(dirs.base, 'tmp-big')),
        join(dirs.user, '.npmrc'),
        'AALIS_',
        false,
        undefined,
      ),
    ).rejects.toThrow(`${npmrc} 超过上限`);
    writeFileSync(npmrc, line.padEnd(1024 * 1024, '#'));
    const tmp = dir(join(dirs.base, 'tmp-exact'));
    await sandboxEnv({ PATH: '/usr/bin:/bin' }, tmp, join(dirs.user, '.npmrc'), 'AALIS_', false, undefined);
    npmrcIn(tmp);
  });

  it('原处是普通文件（上一条命令放的副本）：改名原地盖过去，临时区里不多出挪开的', async () => {
    const tmp = dir(join(dirs.base, 'tmp-f'));
    writeFileSync(join(dirs.user, '.npmrc'), 'registry=https://registry.npmmirror.com/\n');
    for (let i = 0; i < 2; i++)
      await sandboxEnv({ PATH: '/usr/bin:/bin' }, tmp, join(dirs.user, '.npmrc'), 'AALIS_', false, undefined);
    npmrcIn(tmp);
    expect(readdirSync(tmp)).toEqual(['npmrc']);
  });

  it('临时区里的 npmrc 被换成目录：原样挪到临时区里的随机名下（随临时区清扫删掉），再放上副本；目录里的链接与它指到的都不动', async () => {
    const tmp = dir(join(dirs.base, 'tmp-d'));
    const victim = join(dirs.base, 'victim.txt');
    writeFileSync(victim, 'keep');
    dir(join(tmp, 'npmrc', 'a'));
    symlinkSync(victim, join(tmp, 'npmrc', 'a', 'file-link'));
    symlinkSync(dirs.base, join(tmp, 'npmrc', 'dir-link'));
    writeFileSync(join(dirs.user, '.npmrc'), 'registry=https://registry.npmmirror.com/\n');
    const env = await sandboxEnv({ PATH: '/usr/bin:/bin' }, tmp, join(dirs.user, '.npmrc'), 'AALIS_', false, undefined);
    expect(env.npm_config_userconfig).toBe(join(tmp, 'npmrc'));
    npmrcIn(tmp);
    const aside = movedAside(tmp);
    expect(lstatSync(join(aside, 'a', 'file-link')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(aside, 'dir-link')).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });

  it('换成目录之后同时起几条命令：先到的挪开，后到的看到它已不在照样放上副本，都不报错', async () => {
    const tmp = dir(join(dirs.base, 'tmp-c'));
    dir(join(tmp, 'npmrc'));
    writeFileSync(join(dirs.user, '.npmrc'), 'registry=https://registry.npmmirror.com/\n');
    const prepare = () =>
      sandboxEnv({ PATH: '/usr/bin:/bin' }, tmp, join(dirs.user, '.npmrc'), 'AALIS_', false, undefined);
    await Promise.all([prepare(), prepare(), prepare(), prepare()]);
    npmrcIn(tmp);
    expect(readdirSync(tmp).filter(name => name !== 'npmrc').length).toBeGreaterThanOrEqual(1);
  });

  it('换成的目录按相对路径建得超过路径长度上限：照样挪开、放上副本', async () => {
    const tmp = dir(join(dirs.base, 'tmp-deep'));
    const segment = 'a'.repeat(20);
    deepTree(join(tmp, 'npmrc'), segment, deepest => writeFileSync(join(deepest, 'leaf'), 'x'));
    writeFileSync(join(dirs.user, '.npmrc'), 'registry=https://registry.npmmirror.com/\n');
    try {
      await sandboxEnv({ PATH: '/usr/bin:/bin' }, tmp, join(dirs.user, '.npmrc'), 'AALIS_', false, undefined);
      npmrcIn(tmp);
      expect(readdirSync(movedAside(tmp))).toEqual([segment]);
    } finally {
      execFileSync('/bin/rm', ['-rf', tmp]);
    }
  });

  it.skipIf(process.getuid?.() === 0)('换成的目录里有权限为 0 的子目录：照样挪开、放上副本', async () => {
    const tmp = dir(join(dirs.base, 'tmp-l'));
    const locked = dir(join(tmp, 'npmrc', 'locked'));
    writeFileSync(join(locked, 'x'), '');
    chmodSync(locked, 0);
    writeFileSync(join(dirs.user, '.npmrc'), 'registry=https://registry.npmmirror.com/\n');
    try {
      await sandboxEnv({ PATH: '/usr/bin:/bin' }, tmp, join(dirs.user, '.npmrc'), 'AALIS_', false, undefined);
      npmrcIn(tmp);
      expect(readdirSync(movedAside(tmp))).toEqual(['locked']);
    } finally {
      execFileSync('/bin/chmod', ['-R', 'u+rwx', tmp]);
    }
  });

  // 只在 macOS 上：用户能给自己的文件设锁定标志（chflags uchg），设了的目录改名不了
  it.skipIf(process.platform !== 'darwin')(
    '原处挪不开（被设了锁定标志）：报错，随机名的副本不留在临时区里',
    async () => {
      const tmp = dir(join(dirs.base, 'tmp-u'));
      const npmrc = dir(join(tmp, 'npmrc'));
      execFileSync('/usr/bin/chflags', ['uchg', npmrc]);
      try {
        await expect(
          sandboxEnv({ PATH: '/usr/bin:/bin' }, tmp, join(dirs.user, '.npmrc'), 'AALIS_', false, undefined),
        ).rejects.toMatchObject({ code: 'EPERM' });
        expect(readdirSync(tmp)).toEqual(['npmrc']);
      } finally {
        execFileSync('/usr/bin/chflags', ['nouchg', npmrc]);
      }
    },
  );

  it.skipIf(process.platform === 'win32')('本会话临时区本身被换成符号链接时拒绝，不往链接指向的目录里写', async () => {
    process.env.SHELL = fakeShell();
    const { svc, webui } = await start();
    const cred = await svc.forCall(ownerTurn(webui));
    const tmp = sessionTmpIn(dirs.data, webui);
    const elsewhere = join(dirs.base, 'elsewhere');
    mkdirSync(elsewhere);
    rmSync(tmp, { recursive: true });
    symlinkSync(elsewhere, tmp);
    await expect(cred.processEnv('sandbox')).rejects.toThrow();
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    '建副本的那一刻临时区被换成符号链接（之前看它还是目录）：不往链接指向的目录里写',
    async () => {
      const tmp = dir(join(dirs.base, 'tmp-x'));
      const elsewhere = dir(join(dirs.base, 'elsewhere'));
      const uuid = crypto.randomUUID.bind(crypto);
      // 副本的随机名在建副本之前取：在这一步换掉临时区
      const spy = vi.spyOn(crypto, 'randomUUID').mockImplementationOnce(() => {
        rmSync(tmp, { recursive: true });
        symlinkSync(elsewhere, tmp);
        return uuid();
      });
      try {
        await expect(
          sandboxEnv({ PATH: '/usr/bin:/bin' }, tmp, join(dirs.user, '.npmrc'), 'AALIS_', false, undefined),
        ).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      expect(readdirSync(elsewhere)).toEqual([]);
    },
  );

  it('npm 认得出的认证键各种写法都去掉：带引号的、引号里转义的、带转义的、键名后接注释的、[] 结尾的、只用回车分行的；npm 不当作认证键的照留', async () => {
    writeFileSync(
      join(dirs.user, '.npmrc'),
      [
        'registry=https://registry.npmmirror.com/',
        '"//registry.npmjs.org/:_authToken" = zz-q1',
        `'//r2.zz.invalid/:_password'="zz-q2"`,
        '"//r3.zz.invalid/:\\u005fauthToken"=zz-q3',
        '//r4.zz.invalid/:_authToken;note=zz-q4',
        '//r5.zz.invalid/:_auth[]=zz-q5',
        'strict-ssl=false\r_authToken=zz-q6',
        '  //r7.zz.invalid/:certfile = /zz/zz-q7.pem',
        '//r8.zz.invalid/a\\#b/:_authToken=zz-q8',
        '//r9.zz.invalid/:_authToken ;note=zz-q9',
        '@zz:registry=https://npm.zz.invalid/',
        'init-author-name=zz password _authToken',
        '_auth\\Token=zz-not-a-key',
        '@zz:keyword=zz',
      ].join('\n'),
    );
    const env = await sandboxEnv(
      { PATH: '/usr/bin:/bin' },
      dir(join(dirs.base, 'tmp-q')),
      join(dirs.user, '.npmrc'),
      'AALIS_',
      false,
      undefined,
    );
    expect(readFileSync(env.npm_config_userconfig, 'utf8').split('\n')).toEqual([
      'registry=https://registry.npmmirror.com/',
      'strict-ssl=false',
      '@zz:registry=https://npm.zz.invalid/',
      'init-author-name=zz password _authToken',
      '_auth\\Token=zz-not-a-key',
      '@zz:keyword=zz',
    ]);
  });

  it('网址里内嵌的账号密码（proxy、registry 等的值）去掉，网址其余照留；不是网址的 @ 不动', async () => {
    writeFileSync(
      join(dirs.user, '.npmrc'),
      [
        'proxy=http://zz-user:zz-pass@proxy.zz.invalid:8080/',
        'https-proxy = https://zz-user:p@ss@proxy.zz.invalid/path?q=1',
        'registry=https://zz-token@npm.zz.invalid/',
        '@zz:registry=https://zz-user:zz-pass@npm.zz.invalid/scope/',
        '@zz2:registry=HTTPS://zz-user:zz-pass@npm2.zz.invalid/',
        'zz-urls=https://zz-a:zz-p@a.zz.invalid/ https://zz-b@b.zz.invalid/',
        'noproxy=localhost',
        'init-author-email=zz@zz.invalid',
        'init-author-url=https://zz.invalid/a@b',
        'description=see https://zz.invalid or mail zz@zz.invalid',
      ].join('\n'),
    );
    const env = await sandboxEnv(
      { PATH: '/usr/bin:/bin' },
      dir(join(dirs.base, 'tmp-u')),
      join(dirs.user, '.npmrc'),
      'AALIS_',
      false,
      undefined,
    );
    expect(readFileSync(env.npm_config_userconfig, 'utf8').split('\n')).toEqual([
      'proxy=http://proxy.zz.invalid:8080/',
      'https-proxy = https://proxy.zz.invalid/path?q=1',
      'registry=https://npm.zz.invalid/',
      '@zz:registry=https://npm.zz.invalid/scope/',
      '@zz2:registry=HTTPS://npm2.zz.invalid/',
      'zz-urls=https://a.zz.invalid/ https://b.zz.invalid/',
      'noproxy=localhost',
      'init-author-email=zz@zz.invalid',
      'init-author-url=https://zz.invalid/a@b',
      'description=see https://zz.invalid or mail zz@zz.invalid',
    ]);
  });

  it('注释行（# 或 ; 开头，前面可有空白）不进副本：注释对 npm 不起作用，注释掉的认证行照样是凭据', async () => {
    writeFileSync(
      join(dirs.user, '.npmrc'),
      [
        'registry=https://registry.npmmirror.com/',
        '#//registry.npmjs.org/:_authToken=zz-c1',
        '; //npm.zz.invalid/:_password=zz-c2',
        '  # proxy=http://zz-user:zz-c3@proxy.zz.invalid/',
        '\t;note zz-c4',
        '@zz:registry=https://npm.zz.invalid/',
      ].join('\n'),
    );
    const env = await sandboxEnv(
      { PATH: '/usr/bin:/bin' },
      dir(join(dirs.base, 'tmp-c')),
      join(dirs.user, '.npmrc'),
      'AALIS_',
      false,
      undefined,
    );
    expect(readFileSync(env.npm_config_userconfig, 'utf8').split('\n')).toEqual([
      'registry=https://registry.npmmirror.com/',
      '@zz:registry=https://npm.zz.invalid/',
    ]);
  });

  it('行内注释不进副本：节名、键或值里第一个没转义的 ; 或 # 起是注释，整段引号括起的不算；注释的符号留着，读出来与原行一样；键里有注释的连等号之后都不要', async () => {
    writeFileSync(
      join(dirs.user, '.npmrc'),
      [
        'registry=https://registry.npmmirror.com/ ; //registry.npmjs.org/:_authToken=zz-i1',
        '@zz:registry=https://npm.zz.invalid/# //npm.zz.invalid/:_authToken=zz-i2',
        'init-author-name=a\\;b\\#c ; zz-i3',
        'init-license="MIT; zz-quoted # zz-quoted"',
        // 去掉 ; 与它前面的空白，剩下的两头是引号，npm 就按 JSON 解开、读成 1.0.0（原行读出的带着引号）
        'init-version = "1.0.0" ; zz-i4',
        // 去掉 # 与它前面的空白，剩下的成了节名的写法（原行是键 [zz]）
        '[zz] # zz-i5',
        '[zz-section ; zz-i6]',
        '[zz-tail]  ',
        'save-exact',
        // 等号之后 npm 读成 always-auth 的值，但它写在注释之后
        'always-auth ; //npm.zz.invalid/:_authToken=zz-i7',
        '=zz-i8',
        '   ',
        '@zz:keyword=zz',
      ].join('\n'),
    );
    const env = await sandboxEnv(
      { PATH: '/usr/bin:/bin' },
      dir(join(dirs.base, 'tmp-i')),
      join(dirs.user, '.npmrc'),
      'AALIS_',
      false,
      undefined,
    );
    const copy = readFileSync(env.npm_config_userconfig, 'utf8');
    expect(copy.split('\n')).toEqual([
      'registry=https://registry.npmmirror.com/ ;',
      '@zz:registry=https://npm.zz.invalid/#',
      'init-author-name=a\\;b\\#c ;',
      'init-license="MIT; zz-quoted # zz-quoted"',
      'init-version = "1.0.0" ;',
      '[zz] #',
      '[zz-section ;]',
      '[zz-tail]',
      'save-exact',
      'always-auth ;',
      '@zz:keyword=zz',
    ]);
    expect(copy).not.toMatch(/zz-i\d/);
  });
});
