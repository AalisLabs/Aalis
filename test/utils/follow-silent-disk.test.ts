import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  type DirFollower,
  followDir,
  listFolders,
  readWithin,
} from '../../packages/util-node-content-dirs/src/index.js';
import { cut, disk, mend } from '../fixtures/disks.js';
import { removeTemp, tempDir } from '../fixtures/skill-dirs.js';
import { within } from '../helpers/settling.js';

// 项目里的技能、用户工具在断开的网络盘上：每一轮的比对不去碰它，保留上一版、告警一次；挂监听是在主线程上打开目录，也不去挂

const watched = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async original => {
  // 断开的盘不来事件，只靠每一轮的比对
  const watch = (dir: string) => {
    watched.push(dir);
    return { on() {}, close() {} };
  };
  return { ...(await original<typeof import('node:fs')>()), watch };
});
vi.mock('node:fs/promises', async original => (await import('../fixtures/disks.js')).withDisk(await original()));

const temps: string[] = [];
let follower: DirFollower | undefined;
afterEach(async () => {
  follower?.close();
  await mend();
  removeTemp(temps);
});

/** 盘上的一个目录；follow 开始跟着它，读出各文件夹里 F 的内容 */
function onDisk() {
  temps.push(tempDir('zz-follow-'));
  disk.dir = join(temps[0], 'nas');
  watched.length = 0;
  const dir = join(disk.dir, 'proj', 'tools');
  const put = (name: string, text: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'F'), text);
  };
  put('one', '甲');
  let latest: string[] | undefined;
  const errors: string[] = [];
  const follow = () => {
    follower = followDir(dir, {
      file: 'F',
      read: async () => Promise.all((await listFolders(dir)).map(folder => readWithin(folder, 'F'))),
      apply: found => {
        latest = found;
      },
      onError: (kind, err) => void errors.push(`${kind} ${(err as Error).message}`),
    });
    return follower;
  };
  return { put, errors, latest: () => latest, follow };
}

it('跟上之后断开：几轮的比对都在 5 秒后做完、之后的不再等，保留上一版、只告警一次、只占一个线程；接回来之后照跟', async () => {
  const { put, errors, latest, follow } = onDisk();
  await follow().ready;
  expect(latest()).toEqual(['甲']);
  await cut();
  await within(Promise.all([1, 2, 3, 4].map(() => follower?.settle())), 8000);
  await within(Promise.all([1, 2].map(() => follower?.settle())), 500);
  expect(latest()).toEqual(['甲']);
  expect(errors).toEqual([expect.stringMatching(/^read .*nas 没有回话/)]);
  expect(disk.most).toBe(1);
  put('two', '乙');
  await mend();
  await follower?.settle();
  expect(latest()).toEqual(['甲', '乙']);
});

it('一开始就断开的：第一遍在 5 秒后算读完，不去挂监听；接回来之后的比对读到、挂上', async () => {
  const { latest, follow } = onDisk();
  await cut();
  await within(follow().ready, 8000);
  expect(latest()).toBeUndefined();
  expect(watched).toEqual([]);
  await mend();
  await follower?.settle();
  expect(latest()).toEqual(['甲']);
  expect(watched).toHaveLength(1);
});
