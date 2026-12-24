import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type StorageService,
  type StorageWatchEvent,
  storage as storageService,
} from '../../packages/api-storage/src/index.js';
import { App } from '../../packages/core/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// watch 文件 URI 分支：曾直接 fs.watch 文件本身——回调给的 filename 是文件自己的名字，
// 拼到相对路径后事件路径翻倍（notes/a.txt/a.txt）；且 watcher 绑定 inode，storage 的
// 原子写（临时文件 rename 覆盖）换掉 inode 后再无事件。现改为监听父目录按文件名过滤。
//
// 监听器归属：watch 建的 fs 监听器曾只由调用方的退订关闭，提供者重启 / 卸载后旧监听器仍在，
// 继续上报一个已不属于当前存储根的旧路径。现登记为提供者这次激活的清理项，随提供者一并关闭。
//
// 被换掉（删了再放、改名换上）时报一次、之后照样有事件：监听着的、它上面各级、它里面的一项。Linux 上系统的监听认的是挂上那一刻的那个
// 目录；macOS 上的认路径，但上一级被改名换上时，挂在里面的收不到。这一组跑在哪个系统上就守哪个；Linux 的另有照它的样子做的替身上的
// 一组，见 storage-local-watch-linux.test.ts。
// ════════════════════════════════════════════════════════════

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const waitUntil = async (pred: () => boolean, timeoutMs = 4000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await sleep(20);
  }
  return pred();
};

describe('storage-local watch', () => {
  let base: string;
  let app: App;
  let storage: StorageService;
  let warnings: string[];

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-watch-'));
    // data 根是插件内部根，映射到数据目录的 state/
    mkdirSync(join(base, 'state', 'notes'), { recursive: true });
    writeFileSync(join(base, 'state', 'notes', 'a.txt'), 'v0');
    warnings = [];
    const logger = Object.assign(silentLogger(), { warn: (message: string) => void warnings.push(message) });
    logger.child = () => logger;
    app = new App({ logger });
    provideHostPaths(app, base);
    await app.plugins.register(storageLocal, {});
    // 停在 pending 会让「没有事件」看起来像被测行为出错，先把激活闸的结果钉死
    expect(app.plugins.getPlugin(storageLocal.name)?.state, 'storage-local 未激活').toBe('active');
    // 本插件管多个根（workspace 与各内部根），按 URI 的根名分发到 data 根
    storage = app.bind({ storage: storageService }).storage.use;
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('事件路径不翻倍；原子覆盖写换掉 inode 后仍有事件', async () => {
    const events: StorageWatchEvent[] = [];
    const unwatch = storage.watch!('data:/notes/a.txt', e => {
      events.push(e);
    });
    try {
      await sleep(1500); // 等 watcher 就绪；挂上之后补报的不算
      events.length = 0;

      await storage.writeFile('data:/notes/a.txt', 'v1');
      expect(await waitUntil(() => events.length >= 1), '第一次覆盖写应有事件').toBe(true);
      for (const e of events) {
        expect(e.uri).toBe('data:/notes/a.txt');
        expect(e.path).toBe('notes/a.txt');
      }

      const seen = events.length;
      await sleep(150); // 越过去抖窗口
      await storage.writeFile('data:/notes/a.txt', 'v2');
      expect(await waitUntil(() => events.length > seen), '第二次原子覆盖后无事件：watcher 绑在旧 inode 上').toBe(true);
      expect(events.every(e => e.path === 'notes/a.txt')).toBe(true);
    } finally {
      unwatch();
    }
  });

  it.each(['data:/notes/a.txt', 'data:/notes/sub'])('监听 %s：同一目录里、上一级里别的东西变了不报', async uri => {
    const root = join(base, 'state');
    mkdirSync(join(root, 'notes', 'sub'));
    const events: StorageWatchEvent[] = [];
    const unwatch = storage.watch!(uri, e => void events.push(e));
    try {
      await sleep(1500); // 等 watcher 就绪；建的时候的事件与挂上之后补报的不算
      events.length = 0;
      writeFileSync(join(root, 'notes', 'other.txt'), 'x');
      writeFileSync(join(root, 'other.txt'), 'x');
      await sleep(500);
      expect(events).toEqual([]);
    } finally {
      unwatch();
    }
  });

  it.each(['reload', 'unload'] as const)('提供者关闭（%s）后旧监听器关掉，不再报事件', async action => {
    /** 本进程开着的监听器个数 */
    const open = () => process.getActiveResourcesInfo().filter(each => each === 'FSEventWrap').length;
    const before = open();
    const events: StorageWatchEvent[] = [];
    const unwatch = storage.watch!('data:/notes', e => {
      events.push(e);
    });
    await sleep(100); // 等 watcher 就绪
    expect(open()).toBeGreaterThan(before);

    if (action === 'reload') await app.plugins.reload(storageLocal.name);
    else await app.plugins.unload(storageLocal.name);
    await sleep(100);
    expect(open()).toBe(before);
    // 关闭前 FSEvents 可能迟到投递的事件不算，只看关闭之后
    events.length = 0;

    writeFileSync(join(base, 'state', 'notes', 'after-close.txt'), 'x');
    await sleep(500);
    expect(events, '旧监听器在提供者关闭后仍在上报').toEqual([]);
    // 已被提供者关掉的监听，调用方再退订是空操作
    expect(() => unwatch()).not.toThrow();
  });

  // macOS 上本进程的监听共用系统的一条事件流，挂上、撤掉哪一处它都重建，还没送到的变化随之丢掉
  it.each(['挂上', '撤掉'])('改完马上%s别处的监听：这些改动照样都报得出', async how => {
    const dirs = Array.from({ length: 20 }, (_, i) => `d${i}`);
    for (const dir of dirs) mkdirSync(join(base, 'state', 'notes', dir));
    await sleep(500); // 建的时候的事件不算
    const heard = new Set<string>();
    const watch = (dir: string) => storage.watch!(`data:/notes/${dir}`, () => void heard.add(dir));
    const others = how === '撤掉' ? dirs.map(() => storage.watch!('data:/notes/a.txt', () => {})) : [];
    if (how === '撤掉') {
      for (const dir of dirs) watch(dir);
      await sleep(1500); // 等 watcher 就绪；挂上之后补报的不算
      heard.clear();
    }
    for (const [i, dir] of dirs.entries()) {
      if (how === '挂上') watch(dir);
      writeFileSync(join(base, 'state', 'notes', dir, 'new.txt'), 'x');
      others[i]?.();
    }
    await waitUntil(() => heard.size === dirs.length);
    expect(dirs.filter(dir => !heard.has(dir))).toEqual([]);
  });

  // 监听的地址、被换掉的那一处与之后原地改的文件（相对存储根）
  it.each([
    ['目录自己', 'data:/notes', 'notes', 'notes/a.txt'],
    ['目录的上一级', 'data:/notes/sub', 'notes', 'notes/sub/b.txt'],
    ['存储根', 'data:/notes', '', 'notes/a.txt'],
    ['目录里面的目录', 'data:/notes', 'notes/sub', 'notes/sub/b.txt'],
    ['目录里面的文件', 'data:/notes', 'notes/a.txt', 'notes/a.txt'],
    ['文件自己', 'data:/notes/a.txt', 'notes/a.txt', 'notes/a.txt'],
    ['文件所在的目录', 'data:/notes/a.txt', 'notes', 'notes/a.txt'],
  ])('%s（%s）被换掉：报一次，之后原地再改照样有事件', async (_what, uri, swapped, edited) => {
    const root = join(base, 'state');
    const build = (dir: string) => {
      mkdirSync(join(dir, 'notes', 'sub'), { recursive: true });
      writeFileSync(join(dir, 'notes', 'a.txt'), '备份');
      writeFileSync(join(dir, 'notes', 'sub', 'b.txt'), '备份');
    };
    build(root);
    const events: StorageWatchEvent[] = [];
    const unwatch = storage.watch!(uri, e => void events.push(e));
    await sleep(1500); // 挂上之后补报的不算
    try {
      for (const way of ['删了再放', '改名换上']) {
        const spare = join(base, `spare-${way}`);
        build(spare);
        await sleep(300); // 上一次改的事件都送完
        events.length = 0;
        const target = join(root, swapped);
        if (way === '删了再放') rmSync(target, { recursive: true });
        else renameSync(target, join(base, 'old'));
        renameSync(join(spare, swapped), target);
        expect(await waitUntil(() => events.length > 0), `${way}：换掉没有报`).toBe(true);
        await sleep(300); // 换掉这一下的事件都送完
        events.length = 0;
        writeFileSync(join(root, edited), way);
        expect(await waitUntil(() => events.some(e => e.path === edited)), `${way}：再改没有报`).toBe(true);
      }
    } finally {
      unwatch();
    }
  });

  // 系统管理员不受权限位约束；Windows 没有这样的权限位
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '存储根的上一级没有读权限：记一次告警，监听的照样有事件',
    async () => {
      chmodSync(base, 0o300);
      try {
        const paths: string[] = [];
        const unwatch = storage.watch!('data:/notes', e => void paths.push(e.path));
        await sleep(200); // 等 watcher 就绪
        writeFileSync(join(base, 'state', 'notes', 'a.txt'), 'v1');
        expect(await waitUntil(() => paths.includes('notes/a.txt'))).toBe(true);
        unwatch();
        expect(warnings).toEqual([expect.stringMatching(/data:\/notes.*EACCES/)]);
      } finally {
        chmodSync(base, 0o700);
      }
    },
  );
});
