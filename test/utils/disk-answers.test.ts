import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diskAnswers, onceAtATime } from '../../packages/util-node-content-dirs/src/index.js';

// ════════════════════════════════════════════════════════════
// 碰一个目录之前看它在的盘回不回话。文件系统是内存里的：路径是不是链接，哪几次系统调用停住。计时器是假的，5 秒不真等
// ════════════════════════════════════════════════════════════

const fs = vi.hoisted(() => ({
  /** 有的路径，是链接的记着指向哪里 */
  entries: new Map<string, string | undefined>(),
  /** 停住的：`<系统调用> <路径>`，与放开它们的 */
  silent: new Map<string, Promise<void>>(),
  calls: [] as string[],
}));
vi.mock('node:fs/promises', () => {
  const call = (name: string) => async (path: string) => {
    fs.calls.push(`${name} ${path}`);
    await fs.silent.get(`${name} ${path}`);
    if (!fs.entries.has(path)) throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
    const link = fs.entries.get(path);
    if (name === 'readlink') return link;
    return { isSymbolicLink: () => link !== undefined, isDirectory: () => !path.endsWith('.txt') };
  };
  return { lstat: call('lstat'), readlink: call('readlink'), statfs: call('statfs') };
});

/** 这一样停住，交回放开它的 */
const hold = (call: string) => {
  let release = () => {};
  fs.silent.set(
    call,
    new Promise<void>(resolve => {
      release = resolve;
    }),
  );
  return () => {
    fs.silent.delete(call);
    release();
  };
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** 落定了是什么：回了话为 true，没回话为错误的消息 */
const outcome = (path: string) => {
  const seen: { is?: true | string } = {};
  diskAnswers(path).then(
    () => {
      seen.is = true;
    },
    (err: Error) => {
      seen.is = err.message;
    },
  );
  return seen;
};
const looked = () => fs.calls.filter(each => each.startsWith('lstat')).map(each => each.slice('lstat '.length));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fs.entries.clear();
  for (const path of ['/', '/home', '/nas', '/nas/p1', '/nas/p2', '/nas/p1/a.txt']) fs.entries.set(path, undefined);
  fs.calls = [];
});
afterEach(async () => {
  await pass(100);
  vi.useRealTimers();
});

describe('走到哪', () => {
  it('跟着链接走：绝对的从头看，相对的接在链接所在的目录后面；绕成圈的停得下；不存在的也算回了话', async () => {
    fs.entries.set('/home/abs', '/nas/p1').set('/nas/p2/rel', '../p1/a.txt').set('/home/loop', 'loop');
    await diskAnswers('/home/abs/../p2/rel');
    expect(looked()).toEqual(['/home', '/home/abs', '/nas', '/nas/p1', '/nas/p2', '/nas/p2/rel', '/nas/p1/a.txt']);
    await diskAnswers('/home/loop');
    await diskAnswers('/home/没有/x');
  });

  it('看过的一级 100 毫秒之内不再看', async () => {
    await diskAnswers('/nas/p1/a.txt');
    await pass(90);
    await diskAnswers('/nas/p2');
    expect(looked()).toEqual(['/nas', '/nas/p1', '/nas/p1/a.txt', '/nas/p2']);
    await pass(100);
    // 回来了的不留计时器
    expect(vi.getTimerCount()).toBe(0);
    await diskAnswers('/nas/p2');
    expect(looked().slice(4)).toEqual(['/nas', '/nas/p2']);
  });
});

it('没给共用多久的，做完之后来的另做：改了的文件下一轮读到新的', async () => {
  let times = 0;
  const work = async () => ++times;
  expect(await Promise.all([onceAtATime('读一份', work), onceAtATime('读一份', work)])).toEqual([1, 1]);
  expect(await onceAtATime('读一份', work)).toBe(2);
});

describe('没回话的盘', () => {
  it.each([
    ['挂载点就看不回来', 'lstat /nas'],
    ['属性答得出、用量问不回来', 'statfs /nas'],
  ])('%s：各路径合起来只停着一次，5 秒后都报错、写明停在哪；之后来的随即报错，不再另看；回来之后重新看', async (_name, call) => {
    fs.entries.set('/home/abs', '/nas/p2');
    const release = hold(call);
    const looks = ['/nas/p1', '/nas/p1/a.txt', '/nas/p2', '/home/abs'].map(outcome);
    await pass(4900);
    expect(looks.map(({ is }) => is)).toEqual(Array(4).fill(undefined));
    await pass(100);
    for (const { is } of looks) expect(is).toMatch(/^\/nas 没有回话：可能是网络盘断开了、盘还在唤醒/);
    await expect(diskAnswers('/nas/p2')).rejects.toThrow('/nas 没有回话');
    expect(fs.calls.filter(each => each === call)).toHaveLength(1);
    // 好的那块盘照看
    await diskAnswers('/home');
    release();
    await pass(100);
    await diskAnswers('/nas/p1');
  });

  it('慢但 5 秒里回得来的照常用', async () => {
    const release = hold('lstat /nas');
    const looking = outcome('/nas/p1');
    await pass(4900);
    release();
    await pass(0);
    expect(looking.is).toBe(true);
  });
});
