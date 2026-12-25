import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReachCredential } from '../../packages/api-reach/src/index.js';
import type { RenewedFile } from '../../packages/api-storage/src/index.js';
import { realDiskCheckpoint } from '../fixtures/real-disk-checkpoint.js';

// ════════════════════════════════════════════════════════════
// 移到命令不经批准写不了的位置（受保护的、围栏外的）：里面的普通文件各另写一份换上，命令先前建的硬链接、开着的描述符改不到移进去的
// 那一份；权限位、修改时间与内容照旧，检查点照样回滚、撤销得了。移到命令自己写得了的位置照旧改名。隔离档，围栏是工作目录。
// ════════════════════════════════════════════════════════════

let disk: Awaited<ReturnType<typeof realDiskCheckpoint>>;
beforeEach(async () => {
  disk = await realDiskCheckpoint('isolated');
});
afterEach(() => disk.close());

const none = { errors: [], conflicts: [] };
const HOOK = '.git/hooks/pre-commit';
/** 批一次：整个换掉这几处 */
const approve = (...paths: string[]) =>
  disk.credential.require(
    paths.map(path => ({ effect: 'write', path: disk.at(path), whole: true })),
    async () => ({ ok: true }),
  );
const idOf = (path: string) => lstatSync(disk.at(path)).ino;
/** 命令的动作：给 path 另起一个名字，开着它的描述符；交回经这两样各改一次 */
function handles(path: string) {
  mkdirSync(dirname(disk.at('spare/x')), { recursive: true });
  const name = `spare/${path.replaceAll('/', '-')}`;
  linkSync(disk.at(path), disk.at(name));
  const fd = openSync(disk.at(path), constants.O_WRONLY | constants.O_APPEND);
  return () => {
    writeSync(fd, '，经描述符加的');
    closeSync(fd);
    appendFileSync(disk.at(name), '，经另一个名字加的');
  };
}

describe('移进去之后，命令先前留的名字与描述符改不到它', () => {
  it.each([
    ['受保护的文件', HOOK],
    ['围栏外的文件', '../outside/tool.sh'],
  ])('%s', async (_what, to) => {
    disk.put('draft', '批过的');
    const change = handles('draft');
    await approve(to);
    await disk.files.move('draft', to);
    change();
    expect(readFileSync(disk.at(to), 'utf-8')).toBe('批过的');
  });

  it('整个目录：每一层的都是', async () => {
    const files = ['kit/settings.json', 'kit/hooks/a.sh', 'kit/hooks/deep/b.sh'];
    for (const path of files) disk.put(path, '批过的');
    const changes = files.map(handles);
    await approve('.claude');
    await disk.files.move('kit', '.claude');
    for (const change of changes) change();
    for (const path of files) expect(readFileSync(disk.at(path.replace('kit', '.claude')), 'utf-8')).toBe('批过的');
  });
});

it('回滚移出来过，撤销再移进去的也是', async () => {
  mkdirSync(disk.at(dirname(HOOK)), { recursive: true });
  disk.put('draft', '批过的');
  await approve(HOOK);
  await disk.turn(() => disk.files.move('draft', HOOK));
  expect(await disk.rollback()).toMatchObject(none);
  const change = handles('draft');
  expect(await disk.undo()).toMatchObject(none);
  change();
  expect(readFileSync(disk.at(HOOK), 'utf-8')).toBe('批过的');
});

describe('移进去的与原来一样', () => {
  it('权限位、修改时间、内容照旧；链接还是链接，空目录还在；源不在了，不留临时文件', async () => {
    for (const [i, path] of ['kit/a', 'kit/d/b', 'kit/d/c', 'kit/d/empty'].entries()) {
      disk.put(path, path.endsWith('empty') ? '' : path);
      utimesSync(disk.at(path), 1_700_000_000, 1_700_000_000.001 + i * 0.123);
    }
    mkdirSync(disk.at('kit/空的'));
    symlinkSync('没有的', disk.at('kit/link'));
    chmodSync(disk.at('kit/a'), 0o755);
    chmodSync(disk.at('kit/d/b'), 0o444);
    chmodSync(disk.at('kit/d'), 0o700);
    const seen = (dir: string) =>
      Object.keys(disk.tree(dir)).map(name => {
        const { mode, mtime } = lstatSync(disk.at(`${dir}/${name}`));
        // 换文件时目录自己的修改时间会变
        return [name, mode, name.endsWith('/') ? undefined : mtime.toISOString()];
      });
    const [before, tree] = [seen('kit'), disk.tree('kit')];
    await approve('.claude');
    await disk.files.move('kit', '.claude');
    expect([seen('.claude'), disk.tree('.claude')]).toEqual([before, tree]);
    expect(disk.tree()).not.toHaveProperty('kit/');
  });

  it('里面有读不出的文件：报错，整个还在原处，目标那里什么都没有', async () => {
    disk.put('kit/a', 'a');
    disk.put('kit/b', 'b');
    chmodSync(disk.at('kit/b'), 0);
    await approve('.claude');
    await expect(disk.files.move('kit', '.claude')).rejects.toThrow('EACCES');
    chmodSync(disk.at('kit/b'), 0o644);
    expect(disk.tree()).toEqual({ 'kit/': null, 'kit/a': 'a', 'kit/b': 'b' });
  });

  it('开着的描述符一直在往里加：照移过去那时的大小换，不跟着读下去', async () => {
    disk.put('log', 'x'.repeat(256 * 1024));
    const fd = openSync(disk.at('log'), constants.O_WRONLY | constants.O_APPEND);
    // 事件循环每转一圈加的，比读流一次读的（64 KiB）多；跟着读的话，要到停手才读得完，与写的一样长
    const more = Buffer.alloc(70 * 1024, 'y');
    await approve(HOOK);
    let left = 5000;
    const add = () => {
      if (left <= 0) return;
      left--;
      writeSync(fd, more);
      setImmediate(add);
    };
    add();
    await disk.files.move('log', HOOK);
    left = 0;
    expect(lstatSync(disk.at(HOOK)).size).toBeLessThan(fstatSync(fd).size);
    closeSync(fd);
  });

  /** 在 from/a 已经移过去、还没另写时做 act；移动报错 */
  const failing = async (act: () => void) => {
    const credential: ReachCredential = Object.create(disk.credential, {
      require: {
        value: (...args: Parameters<ReachCredential['require']>) => {
          act();
          return disk.credential.require(...args);
        },
      },
    });
    await approve(HOOK);
    const move = disk.storage.local(credential).move(disk.at('from/a'), disk.at(HOOK));
    await expect(move).rejects.toThrow('EACCES');
  };

  it('换不成，也放不回原处：文件留在移到的那里，不当占位删掉', async () => {
    disk.put('from/a', 'a');
    chmodSync(disk.at('from/a'), 0);
    await failing(() => chmodSync(disk.at('from'), 0o555));
    chmodSync(disk.at('from'), 0o755);
    chmodSync(disk.at(HOOK), 0o644);
    expect(disk.tree()).toMatchObject({ 'from/': null, [HOOK]: 'a' });
  });

  it('换不成，也放不回原处的，算移过去了：回滚照样移得回', async () => {
    disk.put('from/a', 'a');
    const dir = disk.at(dirname(HOOK));
    mkdirSync(dir, { recursive: true });
    const before = disk.tree();
    await disk.turn(() => failing(() => chmodSync(dir, 0o555)));
    chmodSync(dir, 0o755);
    expect(await disk.rollback()).toEqual({ tree: before, ...none });
  });
});

it('另写到一半中止：抛中止的原因，整个放回原处，目标那里什么都没有；检查点照样回滚', async () => {
  const names = Array.from({ length: 200 }, (_, i) => String(i));
  for (const name of names) disk.put(`kit/${name}`, name);
  const before = disk.tree();
  const ids = (dir: string) => names.map(name => lstatSync(disk.at(`${dir}/${name}`), { throwIfNoEntry: false })?.ino);
  const old = ids('kit');
  await approve('.claude');
  const stop = new AbortController();
  await disk.turn(async () => {
    await disk.files.write('另一个', '新的');
    const moving = disk.files.move('kit', '.claude', { signal: stop.signal });
    while (!ids('.claude').some((id, i) => id !== undefined && id !== old[i])) await new Promise(setImmediate);
    stop.abort(new Error('停下了'));
    await expect(moving).rejects.toThrow('停下了');
  });
  expect(disk.tree()).toEqual({ ...before, 另一个: '新的' });
  const kept = ids('kit').filter((id, i) => id === old[i]);
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(names.length);
  expect(await disk.rollback()).toEqual({ tree: before, ...none });
});

it.each([
  ['移成了', 0o644, '.claude'],
  ['没移成、放回原处', 0, 'kit'],
])('%s：另写过的各个，照此刻在哪、什么样子报给记录方', async (_what, mode, top) => {
  const names = Array.from({ length: 40 }, (_, i) => `n${i}`);
  for (const name of names) disk.put(`kit/d/${name}`, name);
  linkSync(disk.at('kit/d/n0'), disk.at('n0'));
  disk.put('kit/z', '读不出');
  chmodSync(disk.at('kit/z'), mode);
  const was = names.map(name => idOf(`kit/d/${name}`));
  await approve('.claude');
  const told: RenewedFile[] = [];
  const view = disk.storage.local(
    disk.credential,
    async () => async (_, renewed) => void told.push(...(renewed ?? [])),
  );
  await view.move(disk.at('kit'), disk.at('.claude')).catch(() => {});
  const swapped = names.filter((name, i) => idOf(`${top}/d/${name}`) !== was[i]);
  expect(swapped.length).toBeGreaterThan(0);
  const files = told.map(({ now }) => now).filter(({ name }) => name !== 'z');
  expect(files.map(({ name }) => name).sort()).toEqual(swapped.sort());
  for (const now of files) expect(now).toEqual(await view.lstat(disk.at(`${top}/d/${now.name}`)));
});

it('正在另写一个大文件时中止：不等它写完，放回原处', async () => {
  disk.put('big', 'x'.repeat(200 * 1024 * 1024));
  mkdirSync(disk.at(dirname(HOOK)), { recursive: true });
  const inside = () => readdirSync(disk.at(dirname(HOOK)));
  const id = idOf('big');
  await approve(HOOK);
  const stop = new AbortController();
  const moving = disk.files.move('big', HOOK, { signal: stop.signal });
  // 移过去的旁边多出写到一半的那一份
  while (inside().length < 2) await new Promise(setImmediate);
  stop.abort(new Error('停下了'));
  await expect(moving).rejects.toThrow('停下了');
  expect([idOf('big'), inside()]).toEqual([id, []]);
});

it('移到命令自己写得了的位置：照旧改名，还是同一个文件', async () => {
  disk.put('draft', '草稿');
  const id = idOf('draft');
  await disk.files.move('draft', 'docs/a');
  expect(idOf('docs/a')).toBe(id);
});

describe('检查点照样认得', () => {
  /** 超过备份上限的内容 */
  const BIG = 'B'.repeat(3000);
  const undone = async (body: () => Promise<unknown>) => {
    mkdirSync(disk.at(dirname(HOOK)), { recursive: true });
    const before = disk.tree();
    await disk.turn(body);
    const after = disk.tree();
    expect(await disk.rollback()).toEqual({ tree: before, ...none });
    expect(await disk.undo()).toEqual({ tree: after, ...none });
  };

  it.each<[string, Record<string, string>, () => Promise<unknown>]>([
    [
      '移进去的文件',
      { draft: '草稿' },
      async () => {
        await approve(HOOK);
        await disk.files.move('draft', HOOK);
      },
    ],
    [
      '移进去的大文件，没有备份',
      { draft: BIG },
      async () => {
        await approve(HOOK);
        await disk.files.move('draft', HOOK);
      },
    ],
    [
      '目录里另有这一轮改过的、移进来的、大的',
      { 'kit/a': 'a0', 'kit/b': 'b0', c: 'c0', big: BIG },
      async () => {
        await disk.files.write('kit/a', 'a1');
        await disk.files.move('c', 'kit/c');
        await disk.files.move('big', 'kit/big');
        await approve('.claude');
        await disk.files.move('kit', '.claude');
      },
    ],
    [
      '从受保护的位置移出来的',
      { [HOOK]: '钩子', '.claude/x': 'x0', '.claude/big': BIG },
      async () => {
        await approve(HOOK, '.claude');
        await disk.files.move(HOOK, 'old');
        await disk.files.move('.claude', 'kit');
      },
    ],
  ])('%s：回滚回到这一轮之前，撤销回到回滚之前', async (_what, before, body) => {
    for (const [path, content] of Object.entries(before)) disk.put(path, content);
    await undone(body);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['移进来的', () => disk.files.move('big', 'kit/big')],
    ['她写的', () => disk.files.write('kit/hers', BIG)],
  ])('目录移进去没成、整个放回原处，里面有这一轮%s大文件：照样回滚', async (_what, change) => {
    disk.put('big', BIG);
    disk.put('kit/z', '读不出的');
    const before = disk.tree();
    chmodSync(disk.at('kit/z'), 0);
    await disk.turn(async () => {
      await change();
      await approve('.claude');
      await expect(disk.files.move('kit', '.claude')).rejects.toThrow('EACCES');
    });
    chmodSync(disk.at('kit/z'), 0o644);
    expect(await disk.rollback()).toEqual({ tree: before, ...none });
  });

  it('移进目录的大文件被命令换成了另一份，目录再移进去：另一份不当成它', async () => {
    disk.put('big', BIG);
    await disk.turn(async () => {
      await disk.files.move('big', 'kit/big');
      rmSync(disk.at('kit/big'));
      await sleep(20); // 有的文件系统把刚空出来的编号给下一个新文件，建立时间按时钟的一拍记，隔开才分得出
      disk.put('kit/big', '命令的');
      await approve('.claude');
      await disk.files.move('kit', '.claude');
    });
    expect(await disk.rollback()).toEqual({
      tree: { '.claude/': null, '.claude/big': '命令的' },
      errors: ['big'],
      conflicts: [],
    });
  });

  it('她写的大文件随目录移进去，回滚照删；命令改大过的不删', async () => {
    await disk.turn(async () => {
      await disk.files.write('kit/hers', BIG);
      await disk.files.write('kit/log', '开头');
      disk.put('kit/log', BIG);
      await approve('.claude');
      await disk.files.move('kit', '.claude');
    });
    expect(await disk.rollback()).toEqual({
      tree: { '.claude/': null, '.claude/log': BIG },
      errors: ['.claude/log'],
      conflicts: [],
    });
  });
});
