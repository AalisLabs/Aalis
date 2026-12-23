import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OriginTurn } from '../../packages/api-authority/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { seatbeltProfile } from '../../packages/plugin-sandbox-os/src/seatbelt.js';
import { allows } from '../fixtures/reach.js';
import {
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';

// ════════════════════════════════════════════════════════════
// 围栏的根（窗口的文件夹、工作区与项目目录、附加目录、本会话临时区）在沙箱里可写，根本身也能被挪走、换成指到别处的链接或别的
// 东西。触及每次调用从根推出来的（仓库的 git 目录、建窗口的文件夹与本会话临时区）按激活时定下的真实路径取，不跟换进来的链接：
// 根被换掉之后，经它够到的按范围外判，也不改从上级找外层仓库。
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const MEMBER = '30001';
const memberTurn: OriginTurn = {
  sessionId: GROUP,
  platform: 'onebot',
  userId: MEMBER,
  people: [{ platform: 'onebot', userId: MEMBER }],
  inbound: {},
};
const asRoot = process.getuid?.() === 0;

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];
beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

async function start(opts: Parameters<typeof startReach>[1] = {}) {
  const started = await startReach(dirs, { rooms: { [GROUP]: undefined }, ...opts });
  apps.push(started.app);
  return { ...started, sm: started.host.sessionManager.use, svc: started.host.reach.use };
}

/** 在 dir 放一个仓库：.git 下有 HEAD、objects 与一条分支引用，交回分支引用的路径 */
function repoAt(dir: string): string {
  mkdirSync(join(dir, '.git', 'objects'), { recursive: true });
  mkdirSync(join(dir, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const ref = join(dir, '.git', 'refs', 'heads', 'main');
  writeFileSync(ref, 'ORIGINAL\n');
  return ref;
}

describe('仓库的 git 目录', () => {
  it.skipIf(process.platform !== 'darwin')(
    '沙箱里的命令把窗口文件夹挪走、原处换成指到别的仓库的链接：那个仓库的 git 目录不进可写范围，沙箱里改不了它',
    async () => {
      const { svc } = await start();
      const ref = repoAt(join(dirs.base, 'victim'));
      const first = await svc.forCall(memberTurn);
      const home = first.home!;
      // 隔离档（群的档位没设，按受众）：沙箱规则放行挪走可写的根、在原处建链接
      const swap = spawnSync(
        '/usr/bin/sandbox-exec',
        [
          '-p',
          seatbeltProfile(first.sandboxPolicy(), []),
          '/bin/sh',
          '-c',
          `mv '${home}' '${first.sessionTmp}/stash' && ln -s '${join(dirs.base, 'victim')}' '${home}'`,
        ],
        { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, cwd: first.sessionTmp },
      );
      expect(swap.status, swap.stderr).toBe(0);

      const next = await svc.forCall(memberTurn);
      const allowsWrite = await allows(next, 'write', ref);
      const inPolicy = next.sandboxPolicy().write.includes(join(dirs.base, 'victim', '.git'));
      spawnSync(
        '/usr/bin/sandbox-exec',
        ['-p', seatbeltProfile(next.sandboxPolicy(), []), '/bin/sh', '-c', `printf PWNED > '${ref}'`],
        { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, cwd: next.sessionTmp },
      );
      expect({ allowsWrite, inPolicy, refAfter: readFileSync(ref, 'utf8') }).toEqual({
        allowsWrite: false,
        inPolicy: false,
        refAfter: 'ORIGINAL\n',
      });
    },
  );

  it('项目目录换成指到别的仓库的链接：那个仓库的 git 目录不可写', async () => {
    const { sm, svc } = await start();
    const ref = repoAt(join(dirs.base, 'victim'));
    const proj = join(dirs.base, 'code', 'proj');
    mkdirSync(proj, { recursive: true });
    const session = await projectSession(sm, proj);
    renameSync(proj, join(dirs.base, 'stash'));
    symlinkSync(join(dirs.base, 'victim'), proj);
    const credential = await svc.forCall(ownerTurn(session));
    expect(await allows(credential, 'write', ref)).toBe(false);
    expect(
      credential.sandboxPolicy().write.filter(root => root.endsWith('/.git')),
      '沙箱的可写根里没有 git 目录',
    ).toEqual([]);
  });

  /** 外层仓库 code/ 里放着项目 code/proj，项目自己也是仓库；交回两边的 objects 目录 */
  const nested = () => {
    const outer = join(dirs.base, 'code');
    const proj = join(outer, 'proj');
    repoAt(outer);
    repoAt(proj);
    return { proj, outerObjects: join(outer, '.git', 'objects'), ownObjects: join(proj, '.git', 'objects') };
  };

  it('项目目录被挪走（原处不在）：不改从上级找，外层仓库的 git 目录不可写', async () => {
    const { sm, svc } = await start();
    const { proj, outerObjects, ownObjects } = nested();
    const session = await projectSession(sm, proj);
    const before = await svc.forCall(ownerTurn(session));
    expect(await allows(before, 'write', join(ownObjects, 'ab')), '挪走之前：它自己的').toBe(true);
    expect(await allows(before, 'write', join(outerObjects, 'ab')), '挪走之前：外层的').toBe(false);
    renameSync(proj, join(dirs.base, 'stash'));
    expect(await allows(await svc.forCall(ownerTurn(session)), 'write', join(outerObjects, 'ab'))).toBe(false);
  });

  it.skipIf(asRoot)('项目目录被改成没有权限进入：不改从上级找，外层仓库的 git 目录不可写', async () => {
    const { sm, svc } = await start();
    const { proj, outerObjects } = nested();
    const session = await projectSession(sm, proj);
    chmodSync(proj, 0);
    try {
      expect(await allows(await svc.forCall(ownerTurn(session)), 'write', join(outerObjects, 'ab'))).toBe(false);
    } finally {
      chmodSync(proj, 0o700);
    }
  });
});

describe('建窗口的文件夹与本会话临时区', () => {
  it('一段超过文件名的上限：建不出，签发报错（上级已经建好、看一眼就报错的也一样）', async () => {
    const long = `onebot:10000:group:${'9'.repeat(300)}`;
    const { svc } = await start({ rooms: { [GROUP]: undefined, [long]: undefined } });
    await expect(svc.forCall({ ...memberTurn, sessionId: long })).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
    // 别的群建好了放窗口文件夹与本会话临时区的上级
    await svc.forCall(memberTurn);
    await expect(svc.forCall({ ...memberTurn, sessionId: long })).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
  });

  it('两处被换成指到还不存在的地方的链接：签发照常，不在链接指向处建，经链接的按范围外判', async () => {
    const { svc } = await start();
    const first = await svc.forCall(memberTurn);
    const home = first.home!;
    const tmp = first.sessionTmp!;
    const [homeTarget, tmpTarget] = [join(dirs.base, 'home-target'), join(dirs.base, 'tmp-target')];
    renameSync(home, join(dirs.base, 'stash-home'));
    renameSync(tmp, join(dirs.base, 'stash-tmp'));
    symlinkSync(homeTarget, home);
    symlinkSync(tmpTarget, tmp);

    const next = await svc.forCall(memberTurn);
    expect({ home: next.home, sessionTmp: next.sessionTmp }).toEqual({ home, sessionTmp: tmp });
    expect([existsSync(homeTarget), existsSync(tmpTarget)]).toEqual([false, false]);
    expect([lstatSync(home).isSymbolicLink(), lstatSync(tmp).isSymbolicLink()]).toEqual([true, true]);
    expect(await allows(next, 'write', join(tmp, 'x'))).toBe(false);
    expect(await allows(next, 'write', join(home, 'x'))).toBe(false);
  });
});
