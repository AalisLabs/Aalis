import { dirname } from 'node:path';
import { expect, it } from 'vitest';
import type { LocalFiles, LocalItem } from '../../packages/api-storage/src/index.js';
import { type Item, Ledger } from '../../packages/plugin-checkpoint/src/ledger.js';
import { revert } from '../../packages/plugin-checkpoint/src/revert.js';
import { webStream } from '../fixtures/web-stream.js';

// ════════════════════════════════════════════════════════════
// 一轮里动很多样不同的东西：记录、收尾与回滚的耗时随个数线性地涨。磁盘是内存里的一张表，量到的只有记账自己的计算。个数到 8 倍，
// 线性的耗时到 8 倍左右，平方的到 64 倍；几次里取最短的，机器忙时也分得开。
// ════════════════════════════════════════════════════════════

const DIRS = 50;
const absent = (path: string) => Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });

function world(n: number) {
  const disk = new Map<string, { id: string; data?: Buffer }>();
  /** 各目录里有几样 */
  const counts = new Map<string, number>();
  let ids = 0;
  const count = (path: string, by: number) => counts.set(dirname(path), (counts.get(dirname(path)) ?? 0) + by);
  const place = (path: string, one: { id: string; data?: Buffer }) => {
    if (!disk.has(path)) count(path, 1);
    disk.set(path, one);
  };
  const put = (path: string, data?: Buffer) => place(path, { id: `${ids++}`, data });
  const remove = (path: string) => void (disk.delete(path) && count(path, -1));
  put('/');
  put('/w');
  for (let d = 0; d < DIRS; d++) put(`/w/d${d}`);
  const view = {
    lstat: async (path: string) => {
      const found = disk.get(path);
      if (!found) throw absent(path);
      const { id, data } = found;
      const same = { mtime: '', birthtime: '', nlink: 1, mode: 0o700 };
      return { ...same, path, id, isDirectory: !data, size: data?.length ?? 0 } as LocalItem;
    },
    readFile: async (path: string) => disk.get(path)!.data!,
    createReadStream: async (path: string) => webStream([disk.get(path)!.data!]),
    writeFile: async (path: string, data: Buffer) => put(path, data),
    mkdir: async (path: string) => put(path),
    delete: async (path: string) => remove(path),
    rmdir: async (path: string) => {
      if (!disk.has(path)) throw absent(path);
      if (counts.get(path)) throw Object.assign(new Error(`ENOTEMPTY ${path}`), { code: 'ENOTEMPTY' });
      remove(path);
    },
    move: async (from: string, to: string) => {
      place(to, disk.get(from)!);
      remove(from);
      return { from, to };
    },
  } as unknown as LocalFiles;
  const ledger = new Ledger();
  const blobs = new Map<string, Buffer>();
  const record = async (path: string, op: Parameters<Ledger['record']>[2], toPath?: string, big = false) => {
    const report = await ledger.record(view, path, op, toPath, async there => {
      if (big) return { size: there.size, mtime: there.mtime };
      const blob = `${blobs.size}`;
      blobs.set(blob, disk.get(path)!.data!);
      return { blob };
    });
    report('done');
  };
  const paths = Array.from({ length: n }, (_, i) => `/w/d${i % DIRS}/f${i}`);
  return { disk, put, view, ledger, blobs, record, paths };
}
type World = ReturnType<typeof world>;

const NEW = Buffer.from('new');
const old = ({ put, paths }: World) => {
  for (const path of paths) put(path, Buffer.from('old'));
};
const nothing = () => {};
const write = async ({ record, put }: World, path: string) => {
  await record(path, 'write');
  put(path, NEW);
};
const mkdir = async ({ record, put }: World, path: string) => {
  await record(path, 'mkdir');
  put(path);
};
const rename = async ({ record, view }: World, path: string, big?: boolean) => {
  await record(path, 'rename', `${path}x`, big);
  await view.move(path, `${path}x`);
};
/** 备好这一轮之前的，逐个动 */
const shapes: Array<[string, (each: World) => void, (each: World, path: string) => Promise<void>]> = [
  ['改已有的文件', old, write],
  ['新建文件', nothing, write],
  [
    '删文件',
    old,
    async ({ record, view }, path) => {
      await record(path, 'delete');
      await view.delete(path);
    },
  ],
  ['改名', old, rename],
  ['改名，没有备份', old, (each, path) => rename(each, path, true)],
  [
    '新建目录与里面的文件',
    nothing,
    async (each, path) => {
      await mkdir(each, path);
      await write(each, `${path}/in`);
    },
  ],
  [
    '移进各自新建的目录',
    old,
    async (each, path) => {
      await mkdir(each, `${path}n`);
      await each.record(path, 'rename', `${path}n/in`);
      await each.view.move(path, `${path}n/in`);
    },
  ],
  [
    '目录改名',
    ({ put, paths }) => {
      for (const path of paths) put(path);
    },
    rename,
  ],
];

it.each(shapes)('%s：个数到 8 倍，耗时远不到 64 倍', async (_, prepare, act) => {
  const round = async (n: number) => {
    const each = world(n);
    prepare(each);
    const was = [...each.disk.keys()].sort();
    const start = performance.now();
    for (const path of each.paths) await act(each, path);
    const { after } = await each.ledger.settle((path, err) => expect.fail(`${path}: ${err}`));
    const result = {
      ok: true,
      restored: [],
      deleted: [],
      errors: [],
      conflicts: [],
      deletedMessages: 0,
      removedMessages: [],
    };
    const backups = { read: async (blob: string) => each.blobs.get(blob)!, max: 1024 };
    await revert({ items: each.ledger.items as Item[], after }, each.view, backups, result, false);
    const took = performance.now() - start;
    expect(result.errors.length + result.conflicts.length).toBe(0);
    expect([...each.disk.keys()].sort()).toEqual(was);
    return took;
  };
  const best = async (n: number) => Math.min(await round(n), await round(n), await round(n));
  const small = await best(300);
  const large = await best(2400);
  expect(large / small).toBeLessThan(24);
});
