import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { snapshot, watchDir } from '../../packages/util-content-dirs/src/files.js';
import {
  checkRelPath,
  type DirFollower,
  followDir,
  listFolders,
  MAX_YAML_CHARS,
  moveWithin,
  parseYaml,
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
  /** 给了时，监听挂上了、一个事件都不来（Linux 上监听数用完时就是这样，不报错），记下挂过的 */
  deaf: undefined as undefined | (EventEmitter & { closed?: true })[],
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const watch = (...args: Parameters<typeof fs.watch>) => {
    if (!hooks.deaf) return fs.watch(...args);
    const watcher = Object.assign(new EventEmitter(), { close: () => Object.assign(watcher, { closed: true }) });
    hooks.deaf.push(watcher);
    return watcher;
  };
  return { ...fs, watch };
});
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
  hooks.deaf = undefined;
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
  mkdirSync(join(root, 'b'));
  const empty = await snapshot(root, 'tool.yaml');
  renameSync(join(root, 'b'), join(root, 'c'));
  expect(await snapshot(root, 'tool.yaml')).not.toBe(empty);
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

  it('文件头超过上限的当成没有', () => {
    const text = (size: number) => `---\n${'x'.repeat(size - 1)}\n---\n正文\n`;
    expect(splitFrontmatter(text(MAX_YAML_CHARS))?.body).toBe('正文\n');
    expect(splitFrontmatter(text(MAX_YAML_CHARS + 1))).toBeUndefined();
  });
});

describe('parseYaml', () => {
  it('写坏的抛错；键是空的、数字的照收', () => {
    expect(parseYaml('a: [1, {b: x}] # 注释\n2: 二\n: 空\n')).toEqual({ a: [1, { b: 'x' }], 2: '二', '': '空' });
    expect(parseYaml('')).toBeNull();
    expect(() => parseYaml('a: b: c')).toThrow('Nested mappings');
  });

  it.each([
    ['出错的那一行', 'a: 1\nb: x: y\r\nc: 3\n', ' at line 2, column 4: b: x: y'],
    ['没收尾的指到最后一行有字的', 'a: 1\nb: "x\n\n', ' at line 2, column 6: b: "x'],
    [
      '长的一行只写出错处前后各 40 个字符',
      `a: "${'甲'.repeat(100)}" ${'乙'.repeat(100)}\n`,
      ` at line 1, column 107: ${'甲'.repeat(38)}" ${'乙'.repeat(40)}`,
    ],
  ])('写坏的写明第几行第几列与那一行的原文：%s', (_what, text, where) => {
    let message = '';
    try {
      parseYaml(text);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message.slice(message.indexOf(' at line'))).toBe(where);
  });

  it('一行里错误多、单独的回车又多的，拒得一样快', () => {
    const from = performance.now();
    expect(() => parseYaml(`a: [${','.repeat(600)}] #${'\r'.repeat(3000)}x\n`)).toThrow(' at line 1, column 6: a: [,,');
    expect(performance.now() - from).toBeLessThan(1000);
  });

  it('拿映射当键的照收（没加引号的 {{占位符}} 就是这样）', () => {
    const warned = vi.spyOn(process, 'emitWarning').mockReturnValue();
    expect(parseYaml('a: {{title}}')).toEqual({ a: { '{ title }': null } });
    expect(warned).not.toHaveBeenCalled();
  });

  // 引用一层套一层、空列表的引用叠着引用、合并键、连写的标签：几百个字符就能让解析库算几秒到几分钟
  it.each([
    ['锚点', 'a: &a 1'],
    ['引用', 'a: *a'],
    ['标签', '!a !a !a'],
    ['指令', '%YAML 1.1\n--- #\n<<: {a: 1}'],
    ['以 % 开头的值', 'a: %5'],
  ])('%s不收', (_what, text) => {
    expect(() => parseYaml(text)).toThrow('不收锚点、引用、标签与 % 指令');
  });

  it('文字里的 & * ! % 不算：引号里的、块文字里的、不在开头的', () => {
    const text = `a: "*粗*"\nb: |\n  *列* &\n  !x\n  %y\nc: 1 & 2 * 3!\nd:\n  - '&z'\n`;
    expect(parseYaml(text)).toEqual({ a: '*粗*', b: '*列* &\n!x\n%y\n', c: '1 & 2 * 3!', d: ['&z'] });
  });

  it.each([
    ['方括号', (n: number) => '['.repeat(n) + ']'.repeat(n)],
    ['减号连写', (n: number) => '- '.repeat(n)],
    ['问号连写', (n: number) => '? '.repeat(n)],
    ['缩进', (n: number) => Array.from({ length: n }, (_, i) => `${' '.repeat(i)}a:`).join('\n')],
  ])('嵌套至多 32 层：%s', (_what, nested) => {
    expect(() => parseYaml(nested(32))).not.toThrow();
    expect(() => parseYaml(nested(33))).toThrow('嵌套超过 32 层');
  });

  it.each(['- ', '? ', ':  '])('行内的里面连写的「%s」也至多 32 个，分开写的不限', mark => {
    expect(() => parseYaml(`[${mark.repeat(32)}`)).not.toThrow('嵌套');
    expect(() => parseYaml(`[${mark.repeat(33)}`)).toThrow('嵌套超过 32 层');
    expect(parseYaml('- a: 1\n'.repeat(40))).toHaveLength(40);
  });
});

describe('watchDir', () => {
  it('一阵变动静下来才通知一次；关掉之后不再通知', async () => {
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
    // 关的时候还没静下来的也不通知
    writeFileSync(join(dir, 'before.txt'), 'x');
    await new Promise(resolve => setTimeout(resolve, 150));
    close();
    writeFileSync(join(dir, 'after.txt'), 'x');
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(calls).toBe(1);
  });
});

it('监听出错：关掉它、交给 onError', () => {
  hooks.deaf = [];
  const errors: unknown[] = [];
  watchDir(
    temp(),
    () => {},
    err => errors.push(err),
  );
  const failure = new Error('句柄用完');
  hooks.deaf[0].emit('error', failure);
  expect([errors, hooks.deaf[0].closed]).toEqual([[failure], true]);
});

describe('followDir', () => {
  /** 跟着 <临时目录>/followed，读出各文件夹里 F 的内容 */
  async function following() {
    const dir = join(temp(), 'followed');
    const put = (content: string) => {
      mkdirSync(join(dir, 'one'), { recursive: true });
      writeFileSync(join(dir, 'one', 'F'), content);
      // 内容不同的，快照也一样
      utimesSync(join(dir, 'one', 'F'), 1_000_000, 1_000_000);
    };
    const seen: string[][] = [];
    const errors: string[] = [];
    const follower = followDir(dir, {
      file: 'F',
      read: async () => (await listFolders(dir)).map(folder => readFileSync(join(folder, 'F'), 'utf-8')),
      apply: found => void seen.push(found),
      onError: kind => void errors.push(kind),
    });
    follows.push(follower);
    await follower.ready;
    return { dir, put, follower, errors, latest: () => seen.at(-1), reads: () => seen.length };
  }
  const follows: DirFollower[] = [];
  afterEach(() => {
    for (const each of follows.splice(0)) each.close();
  });

  it('监听挂着却不来事件：改了的下一次比对时读到，监听只挂一个，关掉时关掉它', async () => {
    hooks.deaf = [];
    const { put, follower, latest } = await following();
    for (const content of ['甲', '乙乙']) {
      put(content);
      await follower.settle();
      expect(latest()).toEqual([content]);
    }
    expect(hooks.deaf.map(each => each.closed)).toEqual([undefined]);
    follower.close();
    expect(hooks.deaf.map(each => each.closed)).toEqual([true]);
  });

  it('第一遍还没读完就关掉：不挂监听', async () => {
    hooks.deaf = [];
    const follower = followDir(temp(), { file: 'F', read: async () => 0, apply() {}, onError() {} });
    follower.close();
    await follower.ready;
    expect(hooks.deaf).toEqual([]);
  });

  it('目录还不存在：不挂监听；建出来之后，下一次比对时挂上', async () => {
    hooks.deaf = [];
    const { put, follower } = await following();
    await follower.settle();
    expect(hooks.deaf).toEqual([]);
    put('甲');
    await follower.settle();
    expect(hooks.deaf).toHaveLength(1);
  });

  it('监听出错之后，下一次比对时重新挂上', async () => {
    hooks.deaf = [];
    const { put, follower, errors } = await following();
    put('甲');
    await follower.settle();
    hooks.deaf[0].emit('error', new Error('坏了'));
    expect(errors).toEqual(['watch']);
    await follower.settle();
    expect(hooks.deaf.map(each => each.closed)).toEqual([true, undefined]);
  });

  it('有的文件夹看不了：别的变了、看不了的变成没有了，照样重读，没有变动时比对多少次都不重读', async () => {
    hooks.deaf = [];
    const dir = temp();
    for (const name of ['bad1', 'bad2', 'bad3']) {
      mkdirSync(join(dir, name));
      // 绕圈的链接：不是不存在，也看不了
      symlinkSync('F', join(dir, name, 'F'));
    }
    let reads = 0;
    const follower = followDir(dir, { file: 'F', read: async () => ++reads, apply() {}, onError() {} });
    follows.push(follower);
    await follower.ready;
    for (let i = 0; i < 20; i++) await follower.settle();
    expect(reads).toBe(1);
    mkdirSync(join(dir, 'one'));
    await follower.settle();
    expect(reads).toBe(2);
    rmSync(join(dir, 'bad1', 'F'));
    await follower.settle();
    expect(reads).toBe(3);
  });

  it('没有变动时，比对多少次都不重读', async () => {
    const { put, follower, reads } = await following();
    put('甲');
    await follower.settle();
    await new Promise(resolve => setTimeout(resolve, 1000));
    const before = reads();
    for (let i = 0; i < 3; i++) await follower.settle();
    expect(reads()).toBe(before);
  });

  it('装着它的目录挪走，那里又建了一个：之后的变动，比对时都读得到', async () => {
    const { dir, put, follower, latest } = await following();
    put('甲');
    await follower.settle();
    renameSync(join(dir, '..'), `${join(dir, '..')}-old`);
    temps.push(`${join(dir, '..')}-old`);
    for (const content of ['乙乙', '丙']) {
      put(content);
      await follower.settle();
      expect(latest()).toEqual([content]);
    }
  });

  it('跟着的目录删掉、过后又建出来：先读成没有，建出来的与之后的变动，比对时都读得到', async () => {
    const { dir, put, follower, errors, latest } = await following();
    put('甲');
    await follower.settle();
    expect(latest()).toEqual(['甲']);
    rmSync(dir, { recursive: true });
    await vi.waitFor(() => expect(latest()).toEqual([]), 3000);
    for (const content of ['乙', '丙丙']) {
      put(content);
      await follower.settle();
      expect(latest()).toEqual([content]);
    }
    expect(errors).toEqual([]);
  });

  it('挂上监听之后变过，再删掉、换成与挂上时快照一样的：照读到的换上', async () => {
    const { dir, put, follower, latest } = await following();
    put('甲');
    await follower.settle();
    await new Promise(resolve => setTimeout(resolve, 100));
    put('乙');
    await vi.waitFor(() => expect(latest()).toEqual(['乙']), 3000);
    rmSync(dir, { recursive: true });
    put('丁');
    await vi.waitFor(() => expect(latest()).toEqual(['丁']), 3000);
  });
});
