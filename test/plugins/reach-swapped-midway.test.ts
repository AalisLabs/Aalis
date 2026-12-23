import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureDir, gitDirOf, readRegular } from '../../packages/plugin-reach/src/host-dirs.js';
import { sandboxEnv } from '../../packages/plugin-reach/src/process-env.js';
import { sessionTmpOf, sweepSessionTmp } from '../../packages/plugin-reach/src/session-tmp.js';
import { atEveryStep, fsSteps } from '../helpers/fs-steps.js';
import { openFiles } from '../helpers/open-files.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 触及每次调用从围栏的根推出来的（仓库的 git 目录、建窗口的文件夹与临时区）：看盘的途中，哪一步根或它的上级被沙箱里的命令换成了
// 指到别处的链接都一样，不把别处的当成这里的，也不在别处建。
// ════════════════════════════════════════════════════════════

vi.mock('node:fs/promises', async importOriginal => {
  const { stepped } = await import('../helpers/fs-steps.js');
  return stepped(await importOriginal<typeof import('node:fs/promises')>());
});

let base: string;
let up: string;
let home: string;
let elsewhere: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'zz-reach-midway-')));
  up = join(base, 'up');
  home = join(up, 'home');
  elsewhere = join(base, 'elsewhere');
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** 重新摆好：up/home 是空目录，elsewhere 与 elsewhere/home 里各有东西 fill */
const lay = (fill: (dir: string) => void) => () => {
  for (const name of readdirSync(base)) rmSync(join(base, name), { recursive: true });
  mkdirSync(home, { recursive: true });
  for (const dir of [elsewhere, join(elsewhere, 'home')]) {
    mkdirSync(dir);
    fill(dir);
  }
};
/** 沙箱里的命令做得到的那一步：把 path 挪走或删掉，原处换成指到 to 的链接 */
const swap = (path: string, to: string, remove: (path: string) => void) => () => {
  remove(path);
  symlinkSync(to, path);
};
const swaps = () =>
  [(path: string) => renameSync(path, join(base, 'gone')), (path: string) => rmSync(path, { recursive: true })].flatMap(
    remove => [swap(home, elsewhere, remove), swap(up, elsewhere, remove)],
  );

describe.skipIf(process.platform === 'win32')('看盘的途中哪一步换成了链接都一样', () => {
  it('找仓库的 git 目录：这里没有仓库、链接指到的地方有，不认', async () => {
    for (const step of swaps())
      await atEveryStep({
        lay: lay(dir => {
          mkdirSync(join(dir, '.git', 'objects'), { recursive: true });
          writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
        }),
        step,
        act: () => gitDirOf(home, base, process.platform),
        check: (when, found) => expect(found, when).toEqual([]),
      });
  });

  it('找仓库的 git 目录：自己有仓库、外面还有一层，途中自己被挪走（原处空着或换成断掉的链接），不把外层的当成它的', async () => {
    const repo = (dir: string) => {
      mkdirSync(join(dir, '.git', 'objects'), { recursive: true });
      writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    };
    for (const dangling of [false, true])
      await atEveryStep({
        lay() {
          lay(() => {})();
          repo(up);
          repo(home);
        },
        step() {
          renameSync(home, join(base, 'gone'));
          if (dangling) symlinkSync(join(base, 'none'), home);
        },
        act: () => gitDirOf(home, base, process.platform),
        check: (when, found) => expect(JSON.stringify(found), when).not.toContain(join(up, '.git')),
      });
  });

  it('`.git` 是链接时逐级解析：不经换进来的链接走到别处', async () => {
    for (const step of swaps())
      await atEveryStep({
        lay() {
          lay(dir => {
            mkdirSync(join(dir, 'a'));
            symlinkSync('/zz-elsewhere', join(dir, 'a', 'b'));
          })();
          mkdirSync(join(home, 'a', 'k'), { recursive: true });
          symlinkSync('k', join(home, 'a', 'b'));
          symlinkSync(join('a', 'b', 'c'), join(home, '.git'));
        },
        step,
        act: () => gitDirOf(home, base, process.platform),
        check: (when, found) => expect(JSON.stringify(found), when).not.toContain('zz-elsewhere'),
      });
  });

  it.each([
    ['是空的', []],
    ['有同名的', ['new']],
  ])('清扫本会话临时区：里面刚改过、链接指到的地方%s、很久没动，不删', async (_what, names) => {
    const own = sessionTmpOf(home, 's');
    const sub = join(own, 'sub');
    const still = join(elsewhere, 'home');
    const remove = vi.fn(async () => {});
    await atEveryStep({
      lay() {
        lay(dir => {
          for (const name of names) writeFileSync(join(dir, name), '');
        })();
        mkdirSync(sub, { recursive: true });
        writeFileSync(join(sub, 'new'), '');
        for (const path of [...names.map(name => join(still, name)), still, sub, own]) utimesSync(path, 0, 0);
      },
      step: () => {
        renameSync(sub, join(dirname(own), 'gone'));
        symlinkSync(still, sub);
      },
      act: () =>
        sweepSessionTmp(home, () => undefined, remove, Date.now(), silentLogger(), new AbortController().signal),
      check: when => expect(remove, when).not.toHaveBeenCalled(),
    });
  });

  it('建目录：不在链接指到的地方建', async () => {
    for (const step of swaps())
      await atEveryStep({
        lay: lay(() => {}),
        step,
        act: () => ensureDir(join(home, 'x', 'y'), 0o700),
        check(when) {
          expect(readdirSync(elsewhere), when).toEqual(['home']);
          expect(readdirSync(join(elsewhere, 'home')), when).toEqual([]);
        },
      });
  });

  it('建目录：上级不在时连同上级建出来；看过之后别人先建了的照用', async () => {
    await atEveryStep({
      lay: lay(() => {}),
      step: () => mkdirSync(join(home, 'x', 'y'), { recursive: true }),
      act: () => ensureDir(join(home, 'x', 'y'), 0o700).then(() => true),
      check(when, made) {
        expect(made, when).toBe(true);
        expect(existsSync(join(home, 'x', 'y')), when).toBe(true);
      },
    });
  });

  it('建目录：连同上级建的，上级用同样的权限位', async () => {
    lay(() => {})();
    await ensureDir(join(home, 'x', 'y'), 0o700);
    for (const dir of [join(home, 'x'), join(home, 'x', 'y')]) expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('建目录：连根目录都不在（Windows 上没有这个盘符）时报不存在，不一直往上找', async () => {
    const steps: string[] = [];
    fsSteps.before = () => {
      steps.push('');
      if (steps.length > 50) throw new Error('一直在往上找');
      throw Object.assign(new Error('ENOENT: 没有这个盘符'), { code: 'ENOENT' });
    };
    try {
      await expect(ensureDir(join(home, 'x'), 0o700)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      fsSteps.before = undefined;
    }
  });

  it('按判过的路径读一个文件：读成的、超过上限的、不是普通文件的，都关掉', async () => {
    const file = join(up, 'f');
    mkdirSync(home, { recursive: true });
    writeFileSync(file, 'abc');
    const read = async () => [await readRegular(file, 3), await readRegular(file, 1), await readRegular(home, 3)];
    const [whole, over, dir] = await read();
    // 超过上限的读到多一个字节就停
    expect([String(whole), over, dir]).toEqual(['abc', 2, undefined]);
    const before = openFiles();
    await read();
    expect(openFiles()).toBe(before);
  });

  it('npm 配置副本：途中原处被换成了目录，放不上去的副本不留在临时区里', async () => {
    const npmrc = join(home, 'npmrc');
    await atEveryStep({
      lay: lay(() => {}),
      step() {
        rmSync(npmrc, { force: true });
        mkdirSync(npmrc);
      },
      act: () => sandboxEnv({ PATH: '/usr/bin:/bin' }, home, join(elsewhere, '.npmrc'), 'AALIS_', false, undefined),
      check: when =>
        expect(
          readdirSync(home, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name !== 'npmrc'),
          when,
        ).toEqual([]),
    });
  });
});
