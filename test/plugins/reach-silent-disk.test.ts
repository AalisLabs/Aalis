import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessService } from '../../packages/api-process/src/index.js';
import { matchesRule, REACH_CREDENTIAL, type ReachCredential } from '../../packages/api-reach/src/index.js';
import { prepareCommand, type SandboxService } from '../../packages/api-sandbox/src/index.js';
import { type MutationReader, storage } from '../../packages/api-storage/src/index.js';
import type { App, LifecycleCap, Provide } from '../../packages/core/src/index.js';
import { workspaceEnvs } from '../../packages/plugin-reach/src/process-env.js';
import sandboxOs from '../../packages/plugin-sandbox-os/src/index.js';
import { cut, disk, mend } from '../fixtures/disks.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 项目、附加目录在断开的网络盘上时的工具调用：签发凭据、判路径、列目录与起命令都不去碰那块盘，写明原因；别的盘上的照常。一块盘
// 至多占线程池的一个线程，头一次等 5 秒，之后不等
// ════════════════════════════════════════════════════════════

vi.mock('node:fs/promises', async original => (await import('../fixtures/disks.js')).withDisk(await original()));

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
  disk.dir = dir(join(dirs.base, 'nas'));
});
afterEach(async () => {
  await mend();
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

const put = (path: string, text = ''): string => {
  writeFileSync(join(dir(dirname(path)), basename(path)), text);
  return path;
};

/** 一个项目的会话，给它签发凭据；extra 是它的附加目录 */
async function session(root: string, extra?: string) {
  const { app, host } = await startReach(dirs);
  apps.push(app);
  const id = await projectSession(host.sessionManager.use, root);
  if (extra) {
    const added = await host.reach.use.addDir(host.sessionManager.use.placeOf(id), extra);
    expect(added).toEqual({ path: extra });
  }
  const sign = () => host.reach.use.forCall(ownerTurn(id));
  await sign();
  return { app, host, id, sign };
}
const writable = async (credential: ReachCredential, path: string) =>
  (await credential.permitted('write', path)) !== undefined;
/** 沙箱里的命令写不写得了：判路径要盘回话，命令的策略不用 */
const guarded = (credential: ReachCredential, path: string) =>
  credential.sandboxPolicy().writeDeny.some(rule => matchesRule(rule, path, process.platform));

it('受保护的路径写着断开的盘上的一处：插件照样起得来，那一处按写法拦，记一条 warn', async () => {
  const keys = dir(join(disk.dir, 'keys'));
  await cut();
  const warns: string[] = [];
  const logger = { ...silentLogger(), warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')) };
  logger.child = () => logger;
  const { app, host } = await within(startReach(dirs, { logger, reach: { guardWrite: [keys] } }), 8000);
  apps.push(app);
  const id = await projectSession(host.sessionManager.use, dir(join(dirs.user, 'proj')));
  expect(guarded(await host.reach.use.forCall(ownerTurn(id)), join(keys, 'a'))).toBe(true);
  expect(warns.filter(line => line.includes(keys))).toEqual([expect.stringContaining(`${disk.dir} 没有回话`)]);
  expect(disk.most).toBe(1);
});

describe('签发凭据', () => {
  it('附加目录在断开的盘上：照样签得出，项目里的照读写，那个目录里的 .git 照拦；头一次等 5 秒，之后不等', async () => {
    const root = dir(join(dirs.user, 'proj'));
    const notes = dir(join(disk.dir, 'notes'));
    const { sign } = await session(root, notes);
    await cut();
    const first = await within(Promise.all([sign(), sign(), sign(), sign()]), 7000);
    for (const credential of first) {
      expect(await writable(credential, join(root, 'a.txt'))).toBe(true);
      expect(guarded(credential, join(notes, '.git', 'hooks', 'pre-commit'))).toBe(true);
    }
    for (let i = 0; i < 5; i++) expect(await writable(await within(sign(), 500), join(root, 'a.txt'))).toBe(true);
    expect(disk.most).toBe(1);
  });

  it('仓库的 .git 指到断开的盘上：照样签得出，.git 改不了；接回来之后的调用照常认', async () => {
    const root = dir(join(dirs.user, 'proj'));
    const store = join(disk.dir, 'notes', 'store');
    put(join(root, '.git'), `gitdir: ${store}\n`);
    put(join(store, 'HEAD'), 'ref: refs/heads/main\n');
    const { sign } = await session(root, join(disk.dir, 'notes'));
    await cut();
    const credential = await within(sign(), 7000);
    expect(disk.most).toBe(1);
    expect(await writable(credential, join(root, 'a.txt'))).toBe(true);
    expect(await writable(credential, join(root, '.git'))).toBe(false);
    await mend();
    expect(await writable(await sign(), join(store, 'hooks', 'pre-commit'))).toBe(false);
  });
});

describe('判路径', () => {
  it('路径在断开的盘上：写明原因的错，不去碰；判几次、几次调用合起来至多占一个线程；接回来之后照常', async () => {
    const root = dir(join(disk.dir, 'proj'));
    const file = put(join(root, 'a.txt'), '甲');
    const { sign } = await session(root);
    await cut();
    const credential = await within(sign(), 7000);
    const { cwd } = credential;
    expect(cwd).toBe(root);
    const reason = `${disk.dir} 没有回话`;
    await expect(credential.require([{ effect: 'read', path: file }], async () => ({ ok: true }))).rejects.toThrow(
      reason,
    );
    for (const each of [credential, await within(sign(), 500)])
      await expect(within(each.permitted('read', file), 500)).rejects.toThrow(reason);
    expect(disk.most).toBe(1);
    await mend();
    expect(await (await sign()).permitted('read', file)).toMatchObject({ path: file });
  });

  it('整个换掉的不跟随那一项自己：指到断开的盘上的链接照样删得掉、移得走', async () => {
    const root = dir(join(dirs.user, 'proj'));
    symlinkSync(dir(join(disk.dir, 'data')), join(root, 'data'));
    const { sign } = await session(root);
    await cut();
    const credential = await sign();
    const judged = await within(credential.permitted('write', join(root, 'data'), true), 500);
    expect(judged?.path).toBe(join(root, 'data'));
    expect(disk.most).toBe(0);
  });

  it('列目录：里面指到断开的盘上的链接跳过，别的照列', async () => {
    const root = dir(join(dirs.user, 'proj'));
    put(join(root, 'a.txt'));
    symlinkSync(dir(join(disk.dir, 'data')), join(root, 'data'));
    const { app, sign } = await session(root);
    const files = app.bind({ storage }).storage.use.local(await sign());
    await cut();
    expect((await within(files.list(root), 7000)).map(({ name }) => name)).toEqual(['a.txt']);
    expect((await within(files.list(root), 500)).map(({ name }) => name)).toEqual(['a.txt']);
    expect(disk.most).toBe(1);
  });
});

describe('本机文件视图', () => {
  it('判过之后盘断开：读、写、看、删都抛出原因，不去碰', async () => {
    const root = dir(join(disk.dir, 'proj'));
    const file = put(join(root, 'a.txt'), '甲');
    const { app, sign } = await session(root);
    const files = app.bind({ storage }).storage.use.local(await sign());
    await cut();
    const each = [
      files.stat(file),
      files.lstat(file),
      files.readFile(file),
      files.list(root),
      files.writeFile(file, '乙'),
      files.mkdir(join(root, 'new')),
      files.move(file, join(root, 'b.txt')),
      files.delete(file),
    ];
    for (const result of await within(Promise.allSettled(each), 7000))
      expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('没有回话') } });
    expect(disk.most).toBe(1);
    await mend();
    expect(readFileSync(file, 'utf8')).toBe('甲');
  });

  it('记录方在改动做完之后隔一阵再来看（检查点收尾），那时盘断开了：抛出原因，至多占一个线程；接回来之后照看', async () => {
    const root = dir(join(disk.dir, 'proj'));
    const { app, sign } = await session(root);
    let reader: MutationReader | undefined;
    const files = app.bind({ storage }).storage.use.local(await sign(), async (_path, _op, given) => {
      reader = given;
      return undefined;
    });
    const written = ['a.txt', 'b.txt', 'c.txt'].map(name => join(root, name));
    for (const path of written) await files.writeFile(path, '甲');
    expect((await reader?.lstat(written[2]))?.size).toBe(3);
    await cut();
    const looks = written.flatMap(path => [reader?.lstat(path), reader?.createReadStream(path)]);
    for (const result of await within(Promise.allSettled(looks), 7000))
      expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('没有回话') } });
    expect(disk.most).toBe(1);
    await mend();
    expect((await reader?.lstat(written[2]))?.size).toBe(3);
  });
});

describe('起命令', () => {
  it('当前目录在断开的盘上：写明原因，不起进程；在别的盘上的照起', async () => {
    const root = dir(join(disk.dir, 'proj'));
    const { sign } = await session(root);
    await cut();
    const credential = await within(sign(), 7000);
    const spawned: unknown[] = [];
    const proc = { spawn: (_cmd: string, _args: unknown, { cwd }: { cwd: string }) => void spawned.push(cwd) };
    const start = await prepareCommand(
      { sandbox: { present: false } as never, proc: proc as unknown as Pick<ProcessService, 'spawn'> },
      { credential, approve: async () => ({ ok: true }) },
    );
    const command = { cmd: '/bin/sh', args: ['-c', 'true'] };
    await expect(within(start({ ...command, cwd: root }), 500)).rejects.toThrow(`${disk.dir} 没有回话`);
    expect(spawned).toEqual([]);
    await start({ ...command, cwd: dirs.user });
    expect(spawned).toEqual([dirs.user]);
  });

  it('沙箱里的环境：PATH 里在断开的盘上的一项跳过，node 的安装在别的一项里照样找到', async () => {
    const saved = process.env.PATH;
    const tools = [join(disk.dir, 'kit', 'bin'), join(dirs.user, 'kit', 'bin')];
    for (const bin of tools) put(join(bin, 'node'));
    for (const bin of tools) put(join(bin, '..', 'include', 'node', 'node.h'));
    const { sign } = await session(dir(join(dirs.user, 'proj')));
    const credential = await sign();
    await cut();
    process.env.PATH = tools.join(delimiter);
    try {
      const env = await within(credential.processEnv('sandbox'), 7000);
      expect(env.npm_config_nodedir).toBe(dirname(tools[1]));
    } finally {
      process.env.PATH = saved;
    }
    expect(disk.most).toBe(1);
  });

  it('在项目目录里取终端环境：项目在断开的盘上时不起，用在用户主目录下取的，记一条 warn', async () => {
    const warns: string[] = [];
    const spawned: unknown[] = [];
    const envs = workspaceEnvs({
      sandbox: { present: true, use: { spawn: (command: unknown) => void spawned.push(command) } } as never,
      userHome: dirs.user,
      logger: { ...silentLogger(), warn: (...args: unknown[]) => void warns.push(args.map(String).join(' ')) },
      signal: new AbortController().signal,
    });
    await cut();
    const login = { ZZ: '1' };
    const root = dir(join(disk.dir, 'proj'));
    expect(
      await within(
        envs.get('s', root, login, async () => ({}) as ReachCredential),
        7000,
      ),
    ).toEqual(login);
    expect(spawned).toEqual([]);
    expect(warns).toEqual([expect.stringContaining(`${disk.dir} 没有回话`)]);
  });

  it.skipIf(process.platform === 'win32')('系统沙箱的工具链目录：PATH 里在断开的盘上的一项跳过，别的照放', async () => {
    const tools = [disk.dir, dirs.user].map(at => dir(join(at, 'kit', 'bin')));
    const spawned: (readonly string[])[] = [];
    const proc = {
      spawn(_cmd: string, args: readonly string[]) {
        spawned.push(args);
        return { wait: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }) };
      },
    } as unknown as ProcessService;
    let sandbox: SandboxService | undefined;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try {
      await sandboxOs.apply({
        processService: fixedRef(proc),
        logger: fixedRef(silentLogger()),
        provide: fixedRef(((_: unknown, value: SandboxService) => {
          sandbox = value;
          return () => {};
        }) as unknown as Provide),
        lifecycle: fixedRef<LifecycleCap>({
          id: sandboxOs.name,
          signal: new AbortController().signal,
          onDispose: () => () => {},
        }),
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    const none = {
      readDeny: [],
      write: [],
      writeDeny: [],
      alwaysDeny: [],
      unixSockets: [],
      approvedWrite: [],
      dirs: [],
    };
    const policy = { ...none, readWithin: [dirs.base] };
    const credential = {
      [REACH_CREDENTIAL]: true,
      processEnv: async () => ({ PATH: [...tools, '/usr/bin'].join(delimiter) }),
      sandboxPolicy: () => ({ ...policy, network: 'off' }),
    } as unknown as ReachCredential;
    await cut();
    await within(Promise.resolve(sandbox?.spawn({ cmd: 'true', args: [], cwd: dirs.base, credential })), 7000);
    const profile = spawned.at(-1)?.[1];
    expect(profile).toContain(join(dirs.user, 'kit'));
    expect(profile).not.toContain(join(disk.dir, 'kit'));
    expect(disk.most).toBe(1);
  });
});

it('附加目录在断开的盘上：去得掉；另加一个时写明没有回话。点几次都只占一个线程', async () => {
  const notes = dir(join(disk.dir, 'notes'));
  const other = dir(join(disk.dir, 'other'));
  const { host, id } = await session(dir(join(dirs.user, 'proj')), notes);
  const place = host.sessionManager.use.placeOf(id);
  await cut();
  const adding = [1, 2, 3].map(() => within(host.reach.use.addDir(place, other), 7000));
  for (const added of adding) await expect(added).rejects.toThrow('没有回话');
  const removing = [1, 2, 3].map(() => within(host.reach.use.removeDir(place, notes), 500));
  expect(await Promise.all(removing)).toContain(notes);
  expect(host.sessionManager.use.getPlace(place.key)?.extraRoots ?? []).toEqual([]);
  expect(disk.most).toBe(1);
});
