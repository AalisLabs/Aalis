import { describe, expect, it } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import { mkConfig } from '../fixtures/authority.js';
import { silentLogger } from '../helpers/silent-logger.js';

// users.json 重读与写盘失败：重读以文件重建内存表，再叠加自上次成功落盘以来改过的键（内存优先）。
// 读取期间与写盘失败之后的改动还没进文件，按文件值覆盖就是静默撤回封禁；
// 运行中从文件里删掉的记录则要随重读生效。写盘失败要留下标记，管理入口据此在回执里注明。
// 记录里的权限组（groups）同样：读取只留非空字符串组名并去重，空数组不写盘，清空也以内存为准。

/**
 * 内存 users.json：failing 时读写都抛（存储根不可用）。readGate 给出时读卡在闸上：
 * 内容在发起读取时就已取到，闸只推迟交回（字节读完、close 等后续步骤还没走完）
 */
type DiskUsers = Record<string, Record<string, unknown>>;

function memStorage(initial: DiskUsers) {
  const disk = { text: JSON.stringify({ version: 5, users: initial }) };
  const state: { failing: boolean; readGate?: Promise<void>; writeGate?: Promise<void>; writes: number } = {
    failing: false,
    writes: 0,
  };
  const storage = {
    readFile: async () => {
      const text = disk.text;
      if (state.readGate) await state.readGate;
      if (state.failing) throw new Error('未知存储根: data');
      return text;
    },
    writeFile: async (_uri: string, data: string) => {
      if (state.writeGate) await state.writeGate;
      if (state.failing) throw new Error('未知存储根: data');
      state.writes++;
      disk.text = data;
    },
  } as unknown as StorageService;
  const users = (): DiskUsers => JSON.parse(disk.text).users;
  const edit = (next: DiskUsers): void => {
    disk.text = JSON.stringify({ version: 5, users: next });
  };
  return { storage, state, users, edit };
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>(r => {
    open = () => r();
  });
  return { promise, open };
}

const levelOf = (m: AuthorityManager, userId: string) =>
  m.listUsers().find(u => u.platform === 'onebot' && u.userId === userId)?.level;

describe('UserStore 重读：以文件重建，未落盘的改动以内存为准', () => {
  it('运行中从文件删掉的记录随重读消失，下次保存不写回', async () => {
    const disk = memStorage({ 'onebot:a': { level: 2 }, 'onebot:b': { level: -1 } });
    const m = new AuthorityManager(mkConfig(), silentLogger(), disk.storage);
    await m.init();
    disk.edit({ 'onebot:a': { level: 2 } }); // 手工删掉 b
    await m.init(); // storage 换人触发重读

    expect(levelOf(m, 'b'), '重读把文件里没有的旧记录并回来了').toBeUndefined();
    m.setUserLevel({ platform: 'onebot', userId: 'c' }, 1);
    m.save();
    await m.flushed();
    expect(Object.keys(disk.users()).sort()).toEqual(['onebot:a', 'onebot:c']);
  });

  it('重读在飞期间改的是文件里已有的用户：以内存为准并落盘', async () => {
    const disk = memStorage({ 'onebot:x': { level: 3 } });
    const m = new AuthorityManager(mkConfig(), silentLogger(), disk.storage);
    await m.init();
    const g = gate();
    disk.state.readGate = g.promise;
    const reloading = m.init();
    m.setUserLevel({ platform: 'onebot', userId: 'x' }, -1);
    m.save();
    g.open();
    await reloading;
    await m.flushed();

    expect(levelOf(m, 'x'), '重读用文件值盖掉了读取期间的封禁').toBe(-1);
    expect(disk.users()['onebot:x']?.level).toBe(-1);
  });

  it('写盘失败期间的改动与删除：有失败标记，重读后仍以内存为准并补写', async () => {
    const disk = memStorage({ 'onebot:x': { level: 3 }, 'onebot:y': { level: -2 } });
    const errors: string[] = [];
    const logger = {
      child: () => logger,
      debug() {},
      info() {},
      warn() {},
      error: (msg: string) => errors.push(msg),
    } as unknown as Logger;
    const m = new AuthorityManager(mkConfig(), logger, disk.storage);
    await m.init();

    disk.state.failing = true;
    m.setUserLevel({ platform: 'onebot', userId: 'x' }, -1);
    m.removeUser('onebot', 'y');
    m.save();
    await m.flushed();
    expect(m.lastSaveFailed, '写盘失败没有留下标记').toBe(true);
    expect(
      errors.some(e => e.includes('保存用户等级数据失败')),
      '写盘失败应记 error',
    ).toBe(true);

    disk.state.failing = false;
    await m.init(); // storage 换人：follow 触发重读，收尾补写
    await m.flushed();

    expect(levelOf(m, 'x')).toBe(-1);
    expect(levelOf(m, 'y'), '写盘失败期间删掉的记录被文件值复活').toBeUndefined();
    expect(disk.users()).toEqual({ 'onebot:x': { level: -1 } });
    expect(m.lastSaveFailed, '写盘成功后应清除失败标记').toBe(false);
  });

  it('写盘成功只清掉快照已含的改动：写在飞时又改的键，重读时仍以内存为准', async () => {
    const disk = memStorage({});
    const m = new AuthorityManager(mkConfig(), silentLogger(), disk.storage);
    await m.init();
    const x = { platform: 'onebot', userId: 'x' };

    const g = gate();
    disk.state.writeGate = g.promise;
    m.setUserLevel(x, 1);
    m.save(); // 快照 x=1，写卡在闸上
    m.setUserLevel(x, 2); // 写在飞时再改，不保存
    g.open();
    await m.flushed();
    disk.state.writeGate = undefined;
    expect(disk.users()['onebot:x']?.level, '前置：文件里是快照值').toBe(1);

    await m.init();
    expect(levelOf(m, 'x'), '快照之后的改动被当成已落盘，重读用文件值盖掉了').toBe(2);
  });

  it('重读与在飞的写重叠：读到写入前的内容、写先成功，刚写入的封禁仍以内存为准', async () => {
    const disk = memStorage({ 'onebot:x': { level: 3 } });
    const m = new AuthorityManager(mkConfig(), silentLogger(), disk.storage);
    await m.init();

    const w = gate();
    disk.state.writeGate = w.promise;
    m.setUserLevel({ platform: 'onebot', userId: 'x' }, -1);
    m.save(); // 快照 x=-1，写卡在闸上
    const r = gate();
    disk.state.readGate = r.promise;
    const reloading = m.init(); // storage 换人触发重读，取到的是写入前的内容
    w.open();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(disk.users()['onebot:x']?.level, '前置：写已落盘').toBe(-1);

    r.open(); // 读的续体此时才跑：写成功已清掉 x 的脏键
    await reloading;
    await m.flushed();
    expect(levelOf(m, 'x'), '重读按写入前的内容重建，撤回了刚写进去的封禁').toBe(-1);

    m.setUserLevel({ platform: 'onebot', userId: 'y' }, 1);
    m.save();
    await m.flushed();
    expect(disk.users()['onebot:x']?.level, '下一次保存把撤回后的旧等级写回了盘上').toBe(-1);
  });

  it('排着的写在重读期间才轮到：等读完并进内存再写，读取期间的封禁不被撤回', async () => {
    const disk = memStorage({ 'onebot:x': { level: 3 } });
    const m = new AuthorityManager(mkConfig(), silentLogger(), disk.storage);
    await m.init();

    const w = gate();
    disk.state.writeGate = w.promise;
    m.setUserLevel({ platform: 'onebot', userId: 'y' }, 1);
    m.save(); // 这次写卡在闸上
    m.setUserLevel({ platform: 'onebot', userId: 'y' }, 2);
    m.save(); // 排在它之后
    const r = gate();
    disk.state.readGate = r.promise;
    const reloading = m.init(); // storage 换人触发重读，取到的是两次写之前的内容
    m.setUserLevel({ platform: 'onebot', userId: 'z' }, -1); // 读取期间封禁
    m.save();
    w.open();
    await new Promise(resolve => setTimeout(resolve, 0));
    r.open();
    await reloading;
    await m.flushed();

    expect(levelOf(m, 'z'), '读取期间的封禁被重读撤回').toBe(-1);
    expect(disk.users()['onebot:z']?.level).toBe(-1);
    expect(disk.users()['onebot:y']?.level).toBe(2);
  });

  it('排着的写在换上的那一家读不懂之后才轮到：不写，读不懂的原文件不被覆盖', async () => {
    const old = { text: JSON.stringify({ version: 5, users: {} }) };
    const next = { text: '{"version":5,"users":' };
    let current = old;
    const writeGate = gate();
    let holding = true;
    const storage = {
      readFile: async () => current.text,
      writeFile: async (_uri: string, data: string) => {
        const target = current; // 业务句柄每次调用时落到此刻选中的那一家
        if (holding) await writeGate.promise;
        target.text = data;
      },
    } as unknown as StorageService;
    const m = new AuthorityManager(mkConfig(), silentLogger(), storage);
    await m.init();

    m.setUserLevel({ platform: 'onebot', userId: 'x' }, 1);
    m.save(); // 写在旧的那一家上，卡在闸上
    m.setUserLevel({ platform: 'onebot', userId: 'x' }, 2);
    m.save(); // 排在它之后
    current = next; // storage 换人
    await m.init(); // 重读新那一家：读不懂，拒写
    expect(m.persistBlocked).toBe(true);
    holding = false;
    writeGate.open();
    await m.flushed();

    expect(next.text, '读不懂的原文件被排着的那次写盖掉了').toBe('{"version":5,"users":');
  });

  it('写盘成功后改动不再占优：之后手工改文件，重读以文件为准', async () => {
    const disk = memStorage({});
    const m = new AuthorityManager(mkConfig(), silentLogger(), disk.storage);
    await m.init();
    m.setUserLevel({ platform: 'onebot', userId: 'x' }, 1);
    m.save();
    await m.flushed();

    disk.edit({ 'onebot:x': { level: 4 } });
    await m.init();
    expect(levelOf(m, 'x')).toBe(4);
  });
});

describe('UserStore 的权限组', () => {
  const config = () => mkConfig({ authorityGroups: { a: ['tool:x'], b: ['tool:y'], ops: ['tool:z'] } });
  const groupsOf = (m: AuthorityManager, userId: string) =>
    m.listUsers().find(u => u.platform === 'onebot' && u.userId === userId)?.groups;

  it('groups 读写往返；空数组不写盘', async () => {
    const disk = memStorage({ 'onebot:y': { level: 1, groups: ['a'] } });
    const m = new AuthorityManager(config(), silentLogger(), disk.storage);
    await m.init();
    m.setUserGroups({ platform: 'onebot', userId: 'x' }, ['a', 'b']);
    m.setUserGroups({ platform: 'onebot', userId: 'y' }, []);
    m.save();
    await m.flushed();
    expect(disk.users()).toEqual({ 'onebot:x': { groups: ['a', 'b'] }, 'onebot:y': { level: 1 } });

    const reloaded = new AuthorityManager(config(), silentLogger(), disk.storage);
    await reloaded.init();
    expect(groupsOf(reloaded, 'x')).toEqual(['a', 'b']);
    expect(groupsOf(reloaded, 'y')).toEqual([]);
  });

  it('坏值丢弃：不是数组的 groups、不是字符串与空的组名；重复的去掉；什么都不剩的记录不载入', async () => {
    const disk = memStorage({
      'onebot:a': { level: 1, groups: 'ops' },
      'onebot:b': { groups: ['ops', 3, '', 'ops', null] },
      'onebot:c': { groups: [7] },
    });
    const m = new AuthorityManager(config(), silentLogger(), disk.storage);
    await m.init();
    expect(groupsOf(m, 'a')).toEqual([]);
    expect(groupsOf(m, 'b')).toEqual(['ops']);
    expect(groupsOf(m, 'c')).toBeUndefined();
  });

  it('读取失败拒写期间清空组：重读成功后仍为空，文件里的等级保留', async () => {
    const disk = memStorage({ 'onebot:x': { level: 2, groups: ['ops'] } });
    const m = new AuthorityManager(config(), silentLogger(), disk.storage);
    disk.state.failing = true;
    await m.init(); // 读不出 → 拒写，内存表是空的
    disk.state.failing = false;
    m.setUserGroups({ platform: 'onebot', userId: 'x' }, []);
    await m.init(); // storage 换人，重读成功
    expect(groupsOf(m, 'x'), '重读用文件里的组盖掉了拒写期间的清空').toEqual([]);
    expect(levelOf(m, 'x')).toBe(2);
    await m.flushed();
    expect(disk.users()['onebot:x']).toEqual({ level: 2 });
  });

  it('读取失败拒写期间清空组、记录里别的都没有：重读成功后没有这条记录，也不写进文件', async () => {
    const disk = memStorage({ 'onebot:y': { level: 1 }, 'onebot:z': { groups: ['ops'] } });
    const m = new AuthorityManager(config(), silentLogger(), disk.storage);
    disk.state.failing = true;
    await m.init();
    disk.state.failing = false;
    m.setUserGroups({ platform: 'onebot', userId: 'x' }, []);
    m.setUserGroups({ platform: 'onebot', userId: 'z' }, []);
    await m.init();
    expect(groupsOf(m, 'x'), '文件里没有这条记录').toBeUndefined();
    expect(groupsOf(m, 'z'), '文件里只有组').toBeUndefined();
    await m.flushed();
    expect(disk.users()).toEqual({ 'onebot:y': { level: 1 } });
  });
});

describe('等级表变了的通知', () => {
  it('设等级、设组、删记录与重读落定之后各调一次 watchUsers 交的回调；删不存在的记录不调；摘掉之后不再调', async () => {
    const disk = memStorage({ 'onebot:a': { level: 2 } });
    const m = new AuthorityManager(mkConfig({ authorityGroups: { ops: ['tool:x'] } }), silentLogger(), disk.storage);
    let calls = 0;
    const off = m.watchUsers(() => void calls++);
    await m.init();
    expect(calls, '重读落定').toBe(1);
    m.setUserLevel({ platform: 'onebot', userId: 'b' }, -1);
    m.setUserGroups({ platform: 'onebot', userId: 'b' }, ['ops']);
    m.removeUser('onebot', 'a');
    m.removeUser('onebot', 'zz');
    expect(calls).toBe(4);
    off();
    m.setUserLevel({ platform: 'onebot', userId: 'b' }, 1);
    await m.init();
    expect(calls).toBe(4);
  });
});

describe('UserStore 载入手改坏了的记录', () => {
  /** 按 users 载入一次，交回管理器、存储与记下的告警 */
  async function load(users: Record<string, unknown>) {
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger(), warn: (...args: unknown[]) => void warnings.push(args.join(' ')) };
    logger.child = () => logger;
    const disk = memStorage(users as DiskUsers);
    const m = new AuthorityManager(mkConfig(), logger, disk.storage);
    await m.init();
    return { m, disk, warnings };
  }
  const dropped = (key: string, field: string) =>
    `users.json 里 "${key}" 的 ${field} 写得不对，写坏的部分不载入，下次保存时不写回`;

  it('写坏的项丢弃：不是整数的等级（含写成字符串的封禁）、不是非空字符串的备注与组名、不认的字段，每项记一条 warn；什么都不剩的记录不载入，下次保存时都不写回', async () => {
    const { m, disk, warnings } = await load({
      'onebot:a': { level: 1.5, note: '老朋友' },
      'onebot:b': { level: 2, note: 42 },
      'onebot:c': { level: '-1' },
      'onebot:d': { note: { text: '老朋友' }, groups: 'ops' },
      'onebot:e': { levle: -1, groups: ['ops', '', 7] },
    });
    expect(m.listUsers().map(({ userId, level, note, groups }) => ({ userId, level, note, groups }))).toEqual([
      { userId: 'a', level: 0, note: '老朋友', groups: [] },
      { userId: 'b', level: 2, note: undefined, groups: [] },
      { userId: 'e', level: 0, note: undefined, groups: ['ops'] },
    ]);
    expect(warnings).toEqual([
      dropped('onebot:a', 'level'),
      dropped('onebot:b', 'note'),
      dropped('onebot:c', 'level'),
      dropped('onebot:d', 'note'),
      dropped('onebot:d', 'groups'),
      dropped('onebot:e', 'levle'),
      dropped('onebot:e', 'groups'),
    ]);
    m.setUserLevel({ platform: 'onebot', userId: 'f' }, 1);
    m.save();
    await m.flushed();
    expect(disk.users()).toEqual({
      'onebot:a': { note: '老朋友' },
      'onebot:b': { level: 2 },
      'onebot:e': { groups: ['ops'] },
      'onebot:f': { level: 1 },
    });
  });

  it('整条不是对象的不载入，各记一条 warn；写对的（空的组列表、重复的组名也是）不告警', async () => {
    const { m, warnings } = await load({
      'onebot:a': null,
      'onebot:b': -1,
      'onebot:c': [-1],
      'onebot:d': { level: -1, note: '封', groups: [] },
      'onebot:e': { groups: ['ops', 'ops'] },
    });
    expect(m.listUsers().map(({ userId, level, groups }) => ({ userId, level, groups }))).toEqual([
      { userId: 'd', level: -1, groups: [] },
      { userId: 'e', level: 0, groups: ['ops'] },
    ]);
    expect(warnings).toEqual(
      ['a', 'b', 'c'].map(id => `users.json 里 "onebot:${id}" 的记录不是对象，不载入，下次保存时不写回`),
    );
  });

  it('拆不出「平台:用户 ID」的键（没有冒号、平台为空）不载入，各记一条 warn；别的照常载入、按第一个冒号拆', async () => {
    const { m, warnings } = await load({ zz: { level: 3 }, ':123': { level: 2 }, 'onebot:a:b': { level: 1 } });
    expect(m.listUsers().map(u => [u.platform, u.userId, u.level])).toEqual([['onebot', 'a:b', 1]]);
    expect(warnings).toEqual([expect.stringContaining('"zz"'), expect.stringContaining('":123"')]);
  });
});
