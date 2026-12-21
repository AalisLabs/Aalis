import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { snapshot, watchDir } from '../../packages/util-content-dirs/src/files.js';
import {
  checkRelPath,
  moveWithin,
  readWithin,
  removeWithin,
  splitFrontmatter,
} from '../../packages/util-content-dirs/src/index.js';
import { removeTemp, tempDir } from '../fixtures/skill-dirs.js';
import { within } from '../helpers/settling.js';

// 本机内容目录的工具：相对路径校验、按真实路径限在根内读、删与挪、拆 frontmatter、递归监听（静下才通知一次）。目录是临时目录。

/** 系统调用之间插进的一步：判过之后、打开之前（beforeOpen），按打开的句柄取过属性之后（afterStat） */
const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as (() => void) | undefined,
  afterStat: undefined as (() => void) | undefined,
}));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: (async (...args: Parameters<typeof fs.open>) => {
      hooks.beforeOpen?.();
      const file = await fs.open(...args);
      const stat = file.stat.bind(file);
      file.stat = (async (...statArgs: Parameters<typeof file.stat>) => {
        const result = await stat(...statArgs);
        hooks.afterStat?.();
        return result;
      }) as typeof file.stat;
      return file;
    }) as typeof fs.open,
  };
});

const temps: string[] = [];
afterEach(() => {
  hooks.beforeOpen = undefined;
  hooks.afterStat = undefined;
  removeTemp(temps);
});

const temp = () => {
  const dir = tempDir('zz-content-dirs-');
  temps.push(dir);
  return dir;
};

describe('checkRelPath', () => {
  it('规整成 / 分段；空的、绝对路径（含盘符）、有空段、. 与 .. 段的抛错', () => {
    expect(checkRelPath('scripts\\run.sh')).toBe('scripts/run.sh');
    for (const rel of ['', '/etc/passwd', 'C:\\x', 'a//b', './a', 'a/../../b', '..']) {
      expect(() => checkRelPath(rel), rel).toThrow();
    }
  });
});

describe('readWithin', () => {
  it('读根下的文件；经符号链接落到根外的、超过上限的抛错', async () => {
    const root = temp();
    const outside = temp();
    writeFileSync(join(root, 'in.md'), '里面的');
    writeFileSync(join(outside, 'secret.md'), '外面的');
    symlinkSync(join(outside, 'secret.md'), join(root, 'out.md'));
    expect(await readWithin(root, 'in.md')).toBe('里面的');
    for (const limit of [9, 9.5, Number.MAX_VALUE]) expect(await readWithin(root, 'in.md', limit)).toBe('里面的');
    await expect(readWithin(root, 'out.md')).rejects.toThrow('之外');
    await expect(readWithin(root, 'in.md', 3)).rejects.toThrow('超出大小上限 9B > 3B');
  });

  // 打开命名管道要等写入方，等不到就一直挂着，占着的线程放不开
  it.skipIf(process.platform === 'win32')('命名管道不打开，报不是普通文件', async () => {
    const root = temp();
    const fifo = join(root, 'SKILL.md');
    execFileSync('mkfifo', [fifo]);
    try {
      await expect(within(readWithin(root, 'SKILL.md'), 2000)).rejects.toThrow('不是普通文件');
    } finally {
      // 打开了它、等着写入方的读端：开一次写端放开它（没人等时打开报错，不管）
      try {
        closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
    }
  });

  /** 判过之后、打开之前把 path 换成 make 造的东西，只换一次 */
  const swapBeforeOpen = (path: string, make: () => void) => {
    hooks.beforeOpen = () => {
      hooks.beforeOpen = undefined;
      rmSync(path);
      make();
    };
  };

  it.skipIf(process.platform === 'win32')('判过之后换成命名管道：不挂住，报不是普通文件', async () => {
    const root = temp();
    const file = join(root, 'SKILL.md');
    writeFileSync(file, '里面的');
    swapBeforeOpen(file, () => execFileSync('mkfifo', [file]));
    try {
      await expect(within(readWithin(root, 'SKILL.md'), 2000)).rejects.toThrow('不是普通文件');
    } finally {
      try {
        closeSync(openSync(file, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
    }
  });

  it.skipIf(process.platform === 'win32')('判过之后换成指向根外的链接：不读', async () => {
    const root = temp();
    const outside = temp();
    writeFileSync(join(outside, 'secret.md'), '外面的');
    writeFileSync(join(root, 'in.md'), '里面的');
    swapBeforeOpen(join(root, 'in.md'), () => symlinkSync(join(outside, 'secret.md'), join(root, 'in.md')));
    await expect(readWithin(root, 'in.md')).rejects.toMatchObject({ code: 'ELOOP' });
  });

  // 别的系统上只不跟随最后一段
  it.skipIf(process.platform !== 'darwin')('判过之后上级目录换成指向根外的链接：不读', async () => {
    const root = temp();
    const outside = temp();
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'in.md'), '里面的');
    writeFileSync(join(outside, 'in.md'), '外面的');
    hooks.beforeOpen = () => {
      hooks.beforeOpen = undefined;
      rmSync(join(root, 'sub'), { recursive: true });
      symlinkSync(outside, join(root, 'sub'));
    };
    await expect(readWithin(root, 'sub/in.md')).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('按句柄核过大小之后文件变大：读到超过上限就停下，报超出大小上限', async () => {
    const root = temp();
    writeFileSync(join(root, 'in.md'), 'abc');
    hooks.afterStat = () => {
      hooks.afterStat = undefined;
      appendFileSync(join(root, 'in.md'), 'defgh');
    };
    await expect(readWithin(root, 'in.md', 5)).rejects.toThrow('超出大小上限 6B > 5B');
  });
});

describe('removeWithin', () => {
  it('删根下的真实文件夹；符号链接、根本身与根外的抛错、不删', async () => {
    const root = temp();
    const outside = temp();
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    symlinkSync(join(root, 'b'), join(root, 'link'));
    await expect(removeWithin(root, join(root, 'link'))).rejects.toThrow('符号链接');
    await expect(removeWithin(root, root)).rejects.toThrow('不在');
    await expect(removeWithin(root, outside)).rejects.toThrow('不在');
    expect([existsSync(join(root, 'b')), existsSync(root), existsSync(outside)]).toEqual([true, true, true]);
    await removeWithin(root, join(root, 'a'));
    expect(existsSync(join(root, 'a'))).toBe(false);
  });
});

it('目录快照默认只跟踪入口文件，附属文件变化不触发工具重读', async () => {
  const root = temp();
  const dir = join(root, 'a');
  mkdirSync(dir);
  writeFileSync(join(dir, 'tool.yaml'), '工具');
  const before = await snapshot(root, 'tool.yaml');
  writeFileSync(join(dir, '说明.txt'), '说明');
  expect(await snapshot(root, 'tool.yaml')).toBe(before);
});

describe('moveWithin', () => {
  it('把根下的真实文件夹挪到另一个根下、名字不变；符号链接、根本身、根外的与目标已在的抛错、不挪', async () => {
    const root = temp();
    const to = temp();
    const outside = temp();
    mkdirSync(join(root, 'a'));
    writeFileSync(join(root, 'a', 'tool.yaml'), 'zz');
    mkdirSync(join(root, 'b'));
    mkdirSync(join(to, 'b'));
    symlinkSync(join(root, 'a'), join(root, 'link'));
    await expect(moveWithin(root, join(root, 'link'), to)).rejects.toThrow('符号链接');
    await expect(moveWithin(root, root, to)).rejects.toThrow('不在');
    await expect(moveWithin(root, outside, to)).rejects.toThrow('不在');
    await expect(moveWithin(root, join(root, 'b'), to)).rejects.toThrow('已经有');
    expect([existsSync(join(root, 'a')), existsSync(join(root, 'b')), existsSync(outside)]).toEqual([true, true, true]);
    await moveWithin(root, join(root, 'a'), to);
    expect([existsSync(join(root, 'a')), readFileSync(join(to, 'a', 'tool.yaml'), 'utf-8')]).toEqual([false, 'zz']);
  });
});

describe('splitFrontmatter', () => {
  it('第一行是 --- 且往下另有一行 --- 才拆，正文去掉开头的空行', () => {
    expect(splitFrontmatter('---\nname: a\n---\n\n正文\n')).toEqual({
      head: 'name: a\n',
      header: '---\nname: a\n---',
      body: '正文\n',
    });
    expect(splitFrontmatter('正文\n---\nname: a\n---\n')).toBeUndefined();
    expect(splitFrontmatter('---\nname: a\n')).toBeUndefined();
  });
});

describe('watchDir', () => {
  it('一阵变动静下来才通知一次；关掉之后不再通知；目录不存在时挂不上', async () => {
    const dir = temp();
    let calls = 0;
    const close = watchDir(
      dir,
      () => calls++,
      () => {},
    );
    await new Promise(resolve => setTimeout(resolve, 100));
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.txt`), String(i));
    await new Promise(resolve => setTimeout(resolve, 1000));
    expect(calls).toBe(1);
    close();
    writeFileSync(join(dir, 'after.txt'), 'x');
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(calls).toBe(1);
    expect(() =>
      watchDir(
        join(dir, 'none'),
        () => {},
        () => {},
      ),
    ).toThrow();
  });
});
