import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listFiles, moveWithin, readWithin, removeWithin } from '../../packages/util-node-content-dirs/src/index.js';
import { removeTemp, tempDir } from '../fixtures/skill-dirs.js';
import { atEveryStep } from '../helpers/fs-steps.js';

// 删、挪根下的一个文件夹时，项目的目录在沙箱里可写：列过之后不论哪一步，它、它的上级或里面的一级换成了指到别处的链接，别处的不动。

vi.mock('node:fs/promises', async importOriginal => {
  const { stepped } = await import('../helpers/fs-steps.js');
  return stepped(await importOriginal<typeof import('node:fs/promises')>());
});

const TREE = ['deep', 'deep/file', 'file'];
let base: string;
beforeEach(() => {
  base = tempDir('zz-content-midway-');
});
afterEach(() => removeTemp([base]));

/** 重新摆好：project 与 elsewhere 里各有一份 tools/x，里面是 {@link TREE} */
const lay = () => {
  for (const name of readdirSync(base)) rmSync(join(base, name), { recursive: true });
  mkdirSync(join(base, 'global'));
  for (const top of ['project', 'elsewhere']) {
    const x = join(base, top, 'tools', 'x');
    mkdirSync(join(x, 'deep'), { recursive: true });
    for (const file of ['file', 'deep/file']) writeFileSync(join(x, file), top);
  }
};

describe.skipIf(process.platform === 'win32').each<[string, (root: string, dir: string) => Promise<void>]>([
  ['删', removeWithin],
  ['挪', (root, dir) => moveWithin(root, dir, join(base, 'global'))],
])('%s根下的一个文件夹', (_name, act) => {
  it.each(['', 'tools', 'tools/x', 'tools/x/deep'])('列过之后 project/%s 换成了链接：别处的不动', async level => {
    const swapped = join(base, 'project', level);
    await atEveryStep({
      lay,
      step() {
        rmSync(swapped, { recursive: true, force: true });
        symlinkSync(join(base, 'elsewhere', level), swapped);
      },
      act: () => act(join(base, 'project', 'tools'), join(base, 'project', 'tools', 'x')),
      check: when =>
        expect(readdirSync(join(base, 'elsewhere'), { recursive: true }).sort(), when).toEqual([
          'tools',
          'tools/x',
          ...TREE.map(path => `tools/x/${path}`),
        ]),
    });
  });

  it('途中它换成了指到同一个根下另一个文件夹的链接：那一个不动', async () => {
    const tools = join(base, 'project', 'tools');
    await atEveryStep({
      lay() {
        lay();
        mkdirSync(join(tools, 'y'));
        writeFileSync(join(tools, 'y', 'file'), 'y');
      },
      step() {
        rmSync(join(tools, 'x'), { recursive: true, force: true });
        symlinkSync(join(tools, 'y'), join(tools, 'x'));
      },
      act: () => act(tools, join(tools, 'x')),
      check: when => expect(readdirSync(join(tools, 'y')), when).toEqual(['file']),
    });
  });
});

it.skipIf(process.platform === 'win32').each(['', 'tools', 'tools/x', 'tools/x/deep'])(
  '读、列一个文件夹：列过之后 project/%s 换成了链接，读不到、列不出别处的',
  async level => {
    const swapped = join(base, 'project', level);
    const dir = join(base, 'project', 'tools', 'x');
    await atEveryStep({
      lay() {
        lay();
        for (const name of ['there', 'deep/there']) writeFileSync(join(base, 'elsewhere', 'tools', 'x', name), '');
      },
      step() {
        rmSync(swapped, { recursive: true, force: true });
        symlinkSync(join(base, 'elsewhere', level), swapped);
      },
      act: async () => [...(await listFiles(dir)), await readWithin(dir, 'deep/file').catch(() => '')],
      check(when, got = []) {
        for (const theirs of ['there', 'deep/there', 'elsewhere']) expect(got, when).not.toContain(theirs);
      },
    });
  },
);

it.skipIf(process.platform === 'win32')('挪到的根途中换成了链接：不挪到它指到的地方', async () => {
  await atEveryStep({
    // 前三次调用取两个根的真实路径、看文件夹本身：那之前换的，等于根本来就指到别处
    from: 4,
    lay,
    step() {
      rmSync(join(base, 'global'), { recursive: true });
      symlinkSync(join(base, 'elsewhere'), join(base, 'global'));
    },
    act: () => moveWithin(join(base, 'project', 'tools'), join(base, 'project', 'tools', 'x'), join(base, 'global')),
    check: when => expect(readdirSync(join(base, 'elsewhere')), when).toEqual(['tools']),
  });
});

it('挪到的根本身是链接：挪进它指到的目录', async () => {
  lay();
  symlinkSync(join(base, 'global'), join(base, 'link'));
  await moveWithin(join(base, 'project', 'tools'), join(base, 'project', 'tools', 'x'), join(base, 'link'));
  expect(readdirSync(join(base, 'global'))).toEqual(['x']);
});

it.skipIf(process.platform === 'win32').each(['tools', 'tools/x', 'tools/x/deep'])(
  '列一个文件夹里的文件时，project/%s 换成了链接：不列别处的',
  async level => {
    const swapped = join(base, 'project', level);
    await atEveryStep({
      // 第一次调用取它的真实路径：那之前换的，等于本来就指到别处
      from: 2,
      lay() {
        lay();
        for (const at of ['', 'deep']) writeFileSync(join(base, 'elsewhere', 'tools', 'x', at, 'only-there'), '');
      },
      step() {
        rmSync(swapped, { recursive: true, force: true });
        symlinkSync(join(base, 'elsewhere', level), swapped);
      },
      act: () => listFiles(join(base, 'project', 'tools', 'x')),
      check: (when, found) => expect(found?.join(), when).not.toContain('only-there'),
    });
  },
);
