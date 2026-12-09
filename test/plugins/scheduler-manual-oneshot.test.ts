import { afterEach, describe, expect, it, vi } from 'vitest';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import schedulerPlugin, { scheduler } from '../../packages/plugin-scheduler/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { provideSchedulerDeps } from '../fixtures/scheduler.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 没到点的一次性任务手动执行（计划任务页「立即执行」与服务的 triggerJob 都经它）算执行过：与到点同一条路走，先记下再执行，
// 执行完配置里的停用、动态的删掉，到点不再执行。
// 真插件 + 内存 storage + 假 cron-engine（runAt 不经 cron），假时钟推进到 runAt 之后。
// ════════════════════════════════════════════════════════════

const JOBS = 'data:/scheduler-jobs.json';
const DAY = 86_400_000;

const job = (name: string, runAt: string) => ({
  name,
  runAt,
  content: 'x',
  sessionId: 'internal',
  platform: 'internal',
  enabled: true,
});

let app: App | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await app?.stop();
  app = undefined;
});

/** 起一个实例（配置里放 jobs），交回执行过的任务名（按次）与 scheduler 服务 */
async function boot(mem: ReturnType<typeof memoryStorage>, jobs: unknown[]) {
  app = new App({ logger: silentLogger() });
  provideEvents(app);
  const host = app.bind({ provide, events, services });
  host.provide.use(cronEngine, {
    subscribe: () => () => {},
    validate: () => ({ ok: true }),
    nextFireTime: () => null,
  } as never);
  host.provide.use(storage, mem.service as never);
  await provideSchedulerDeps(app);
  const started: string[] = [];
  host.events.use.on('scheduler:job:start', name => {
    started.push(name);
  });
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(schedulerPlugin, { jobs });
  const service = host.services.use.get(scheduler);
  if (!service) throw new Error('scheduler 服务没有提供');
  return { started, service };
}

describe('scheduler 手动执行没到点的一次性任务', () => {
  it('配置里的：执行一次，记下「任务名 + runAt」并停用，到点不再执行', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const mem = memoryStorage();
    const runAt = new Date(Date.now() + DAY).toISOString();
    const { started, service } = await boot(mem, [job('once', runAt)]);

    expect(await service.triggerJob('once')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['once']);
    expect(JSON.parse(mem.files.get(JOBS) ?? 'null')).toEqual({ jobs: [], onceFired: { once: runAt } });
    expect(service.getJobs().find(j => j.name === 'once')?.enabled).toBe(false);
    expect(vi.getTimerCount(), '到点的定时器撤掉').toBe(0);

    await vi.advanceTimersByTimeAsync(DAY + 1000);
    expect(started).toEqual(['once']);

    // 执行过、停用了的再手动执行：照常执行一次，记录不变
    expect(await service.triggerJob('once')).toBe(true);
    expect(started).toEqual(['once', 'once']);
    expect(JSON.parse(mem.files.get(JOBS) ?? 'null')).toEqual({ jobs: [], onceFired: { once: runAt } });
  });

  it('动态的：执行一次，从任务表与持久化文件里删掉，到点不再执行', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const mem = memoryStorage();
    const { started, service } = await boot(mem, []);
    service.addJob(job('dyn', new Date(Date.now() + DAY).toISOString()));

    // 等这次执行完才交回：交回时已从任务表里删掉
    expect(await service.triggerJob('dyn')).toBe(true);
    expect(started).toEqual(['dyn']);
    expect(service.getJobs().some(j => j.name === 'dyn')).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(mem.files.get(JOBS) ?? 'null')).toEqual({ jobs: [], onceFired: {} });

    await vi.advanceTimersByTimeAsync(DAY + 1000);
    expect(started).toEqual(['dyn']);
  });

  it('到点那次还在执行时手动执行：不再执行，任务留在表上直到那次执行完', async () => {
    const mem = memoryStorage();
    const { started, service } = await boot(mem, []);
    let release = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    app?.bind({ events }).events.use.on('scheduler:job:start', () => held);
    // runAt 已过：排 0ms 定时器，下一轮就执行，停在开始事件上
    service.addJob(job('dyn', new Date(Date.now() - 1000).toISOString()));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(service.getJobs().find(j => j.name === 'dyn')?.running, '前置：到点那次在执行').toBe(true);

    expect(await service.triggerJob('dyn')).toBe(true);
    expect(service.getJobs().find(j => j.name === 'dyn')?.running).toBe(true);
    release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(started).toEqual(['dyn']);
    expect(service.getJobs().some(j => j.name === 'dyn')).toBe(false);
  });
});
