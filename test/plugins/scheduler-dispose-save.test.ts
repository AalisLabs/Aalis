import { afterEach, describe, expect, it } from 'vitest';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import schedulerPlugin, { scheduler } from '../../packages/plugin-scheduler/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { cronEngineStub, provideSchedulerDeps } from '../fixtures/scheduler.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 动态任务的增删改排队下发整表写盘、不等它落定。拆卸若也不等，重启时新实例读文件读在旧实例那次写之前：
// 刚建的任务不在新实例里，不再调度；新实例下一次写盘按它的内存整表重写，那次改动从文件里也没了。
// 清理段之后拿着旧服务对象新建与修改的，不再收下：在旧实例上挂的定时器与 cron 订阅清理不再撤，照常触发，
// 还按旧实例的内存整表写盘，盖掉新实例的文件。
// 动态的一次性任务执行要等投递，可能很久：执行前先从持久化任务里删掉并写盘，执行途中重载时新实例不再执行一遍，
// 旧实例执行完也不再写盘。
// 真插件 + 写盘慢一拍的内存 storage + 假 cron-engine。
// ════════════════════════════════════════════════════════════

const WRITE_MS = 50;

let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
});

const job = (name: string) => ({
  name,
  content: 'x',
  sessionId: 'internal',
  platform: 'internal',
  enabled: true,
  people: ['onebot:10001'],
});

/** 启动一个实例：真 tools 与 scheduler、内存 storage（slowWrites 时每次写盘慢 WRITE_MS）、假 cron-engine */
async function start(slowWrites = false) {
  app = new App({ logger: silentLogger() });
  provideEvents(app);
  const mem = memoryStorage();
  const service = slowWrites
    ? {
        ...mem.service,
        async writeFile(uri: string, data: string | Buffer) {
          await new Promise(r => setTimeout(r, WRITE_MS));
          await mem.service.writeFile(uri, data);
        },
      }
    : mem.service;
  const host = app.bind({ provide, services, events });
  host.provide.use(storage, service as never);
  host.provide.use(cronEngine, cronEngineStub);
  await provideSchedulerDeps(app);
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(schedulerPlugin, { jobs: [] });
  const svcOf = () => {
    const svc = host.services.use.get(scheduler);
    if (!svc) throw new Error('scheduler 服务未注册');
    return svc;
  };
  return { app, host, mem, svcOf };
}

it('scheduler 重启：重启前刚建的动态任务在新实例里照常存在', async () => {
  const s = await start(true);
  s.svcOf().addJob({ ...job('zz-new'), interval: 3600 });
  await s.app.plugins.reload(schedulerPlugin.name);

  expect(
    s
      .svcOf()
      .getJobs()
      .map(j => j.name),
  ).toEqual(['zz-new']);
});

it('scheduler 重启之后拿着旧服务对象新建与修改：拒收，旧实例不挂定时器、不写盘', async () => {
  const s = await start();
  const old = s.svcOf();
  await s.app.plugins.reload(schedulerPlugin.name);
  s.svcOf().addJob({ ...job('zz-kept'), interval: 3600 });
  await expect.poll(() => s.mem.files.get('data:/scheduler-jobs.json') ?? '').toContain('zz-kept');
  const saved = s.mem.files.get('data:/scheduler-jobs.json');
  const started: string[] = [];
  s.host.events.use.on('scheduler:job:start', name => {
    started.push(name);
  });

  // 已过期的一次性任务：收下的话旧实例下一轮定时器就执行
  const late = { ...job('zz-late'), runAt: new Date(Date.now() - 1000).toISOString() };
  expect(() => old.addJob(late)).toThrow('定时任务服务已关闭，任务 zz-late 没有收下');
  expect(() => old.setJob(late)).toThrow('定时任务服务已关闭，任务 zz-late 没有收下');
  await new Promise(r => setTimeout(r, 20));

  expect(started, '旧实例执行了拒收的任务').toEqual([]);
  expect(s.mem.files.get('data:/scheduler-jobs.json'), '旧实例按它的内存整表写了盘').toBe(saved);
  expect(
    s
      .svcOf()
      .getJobs()
      .map(j => j.name),
  ).toEqual(['zz-kept']);
});

describe('动态一次性任务执行途中', () => {
  const JOBS = 'data:/scheduler-jobs.json';
  const savedNames = (mem: ReturnType<typeof memoryStorage>) =>
    (JSON.parse(mem.files.get(JOBS) ?? '{"jobs":[]}') as { jobs: Array<{ name: string }> }).jobs.map(j => j.name);
  /** 过期的一次性任务排 0ms 定时器：等一个更晚的定时器，该执行的都已执行 */
  const settle = () => new Promise(r => setTimeout(r, 20));

  /** 启动一个实例；第一次投递阻塞直到 release，delivering 在它到达时落定 */
  async function boot() {
    const s = await start();
    const started: string[] = [];
    s.host.events.use.on('scheduler:job:start', name => {
      started.push(name);
    });
    const delivering = deferred();
    const release = deferred();
    let held = false;
    s.host.events.use.on('inbound:message', async () => {
      if (held) return;
      held = true;
      delivering.resolve();
      await release.promise;
    });
    return { ...s, started, delivering, release };
  }

  it('重载本插件：只执行一次，执行中仍列在定时任务页，新实例的文件不被旧实例盖掉', async () => {
    const s = await boot();
    s.svcOf().addJob({ ...job('zz-once'), runAt: new Date(Date.now() - 1000).toISOString() });
    await s.delivering.promise;
    expect(s.svcOf().getJobs(), '执行中在定时任务页上显示为在跑').toMatchObject([{ name: 'zz-once', running: true }]);

    let done = false;
    const reloading = Promise.resolve(s.app.plugins.reload(schedulerPlugin.name)).then(() => {
      done = true;
    });
    await settle();
    const early = done;
    s.release.resolve();
    await reloading;
    expect(early).toBe(false);
    s.svcOf().addJob({ ...job('zz-kept'), interval: 3600 });
    await expect.poll(() => savedNames(s.mem)).toEqual(['zz-kept']);
    expect(s.started, '新实例读到了还没删掉的任务，又执行了一遍').toEqual(['zz-once']);
  });

  it('投递期间拒绝删除和同名重建，执行结束后同名新任务正常保存', async () => {
    const s = await boot();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const next = { ...job('zz-once'), runAt: later };
    const svc = s.svcOf();
    svc.addJob(next);
    const task = svc.triggerJob(next.name);
    await s.delivering.promise;
    try {
      expect(svc.removeJob(next.name)).toBe(false);
      expect(() => svc.addJob(next)).toThrow('正在执行');
      expect(savedNames(s.mem)).toEqual([]);
    } finally {
      s.release.resolve();
    }
    expect(await task).toBe(true);
    svc.addJob(next);
    expect(svc.getJobs()).toMatchObject([{ name: 'zz-once', runAt: later }]);
    await expect.poll(() => savedNames(s.mem)).toEqual(['zz-once']);
  });
});
