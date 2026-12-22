import { afterEach, describe, expect, it, vi } from 'vitest';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, lifecycle, provide, services } from '../../packages/core/src/index.js';
import schedulerPlugin, { scheduler } from '../../packages/plugin-scheduler/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { provideAgent } from '../fixtures/agent.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { provideSchedulerDeps } from '../fixtures/scheduler.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 到点执行从本插件激活起就开始，不等别的插件：一个插件初始化一直不结束时，过期的一次性任务（配置里的与持久化的）照样执行一次、
// 记为执行过，cron 与固定间隔到点照样执行。任务排上之后的暂停、删除、同名重建与停用各按自己的规则生效。agent 是必需依赖：
// 它不在时本插件停在等待，过期的一次性任务不执行、不记执行过，它起来之后才执行。
// 真 tools 与 scheduler + 初始化一直不结束的插件 + 内存 storage + 记下订阅的假 cron-engine + webui-server 的真实页面登记表。
// ════════════════════════════════════════════════════════════

const JOBS = 'data:/scheduler-jobs.json';
const PAST = '2026-01-01T00:00:00.000Z';

const job = (name: string, schedule: Record<string, unknown>) => ({
  name,
  ...schedule,
  content: name,
  sessionId: 'internal',
  platform: 'internal',
});

/** 过期的一次性任务排 0ms 定时器：等一个更晚的定时器，该执行的都已执行 */
const settle = () => new Promise(r => setTimeout(r, 20));

let app: App | undefined;
let pages: PageHost | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
  pages?.dispose();
  pages = undefined;
  vi.useRealTimers();
});

/**
 * 一个实例的根：内存 storage、假 cron-engine（tick 调一遍当前的订阅）、定时任务页的登记表与定时任务另要的服务，agent 为假时
 * 不给 agent。delivered 是投递出的消息内容（按次）
 */
async function root(mem: ReturnType<typeof memoryStorage>, { agent = true } = {}) {
  const instance = new App({ logger: silentLogger() });
  app = instance;
  provideEvents(instance);
  const host = instance.bind({ provide, events, services });
  const subscribed = new Set<() => void>();
  host.provide.use(cronEngine, {
    subscribe: (_expr: string, fn: () => void) => {
      subscribed.add(fn);
      return () => subscribed.delete(fn);
    },
    validate: () => ({ ok: true }),
    nextFireTime: () => null,
  } as never);
  host.provide.use(storage, mem.service as never);
  await provideSchedulerDeps(instance, { agent });
  const page = pageHost();
  pages = page;
  host.provide.use(webuiServer, page.service);
  const delivered: string[] = [];
  host.events.use.on('inbound:message', (message: IncomingMessage) => {
    delivered.push(String(message.content));
  });
  return { instance, host, subscribed, page, delivered };
}

/** 启动一个实例：root 之上真 tools 与 scheduler。slow 为真时先登记一个初始化一直不结束的插件 */
async function boot(mem: ReturnType<typeof memoryStorage>, jobs: unknown[], slow = false) {
  const { instance, host, subscribed, page, delivered } = await root(mem);
  if (slow) {
    void instance.plugins.register(
      definePlugin({
        name: 'zz-slow',
        uses: { lifecycle },
        apply: caps =>
          new Promise<void>(resolve => {
            caps.lifecycle.use.signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      }),
      {},
    );
  }
  await instance.plugins.register(toolsPlugin, {});
  await instance.plugins.register(schedulerPlugin, { jobs });
  if (instance.plugins.getPlugin(schedulerPlugin.name)?.state !== 'active') throw new Error('前置：scheduler 已激活');
  if (slow && instance.plugins.getPlugin('zz-slow')?.state !== 'activating') throw new Error('前置：zz-slow 在初始化');
  const service = host.services.use.get(scheduler);
  if (!service) throw new Error('前置：scheduler 服务已提供');
  return {
    app: instance,
    delivered,
    pages: page,
    service,
    subscriptions: () => subscribed.size,
    tick: () => {
      for (const fn of [...subscribed]) fn();
    },
  };
}

const persisted = (mem: ReturnType<typeof memoryStorage>) => JSON.parse(mem.files.get(JOBS) ?? 'null');

describe('scheduler：到点执行不等别的插件', () => {
  it('一个插件初始化一直不结束时：过期的一次性任务（配置里的与持久化的）各执行一次、记为执行过，cron 与固定间隔到点执行', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const mem = memoryStorage({
      [JOBS]: JSON.stringify({ jobs: [{ ...job('dyn', { runAt: PAST }), enabled: true }], onceFired: {} }),
    });
    const booted = await boot(
      mem,
      [job('cfg', { runAt: PAST }), job('c', { cron: '* * * * *' }), job('i', { interval: 5 })],
      true,
    );
    await settle();
    expect(booted.delivered.sort()).toEqual(['cfg', 'dyn']);
    expect(persisted(mem)).toEqual({ jobs: [], onceFired: { cfg: PAST } });

    booted.tick();
    vi.advanceTimersByTime(5_000);
    await settle();
    expect(booted.delivered.slice(2).sort()).toEqual(['c', 'i']);
    expect(booted.app.plugins.getPlugin('zz-slow')?.state).toBe('activating');
  });

  it('固定间隔从排程时起算，暂停后恢复仍保留原定的下次执行时间', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const booted = await boot(memoryStorage(), [job('i', { interval: 5 })]);
    expect(booted.service.getJobs()[0]?.nextRun).toBe(Date.now() + 5_000);

    vi.advanceTimersByTime(3_000);
    expect(booted.service.pauseJob('i')).toBe(true);
    expect(booted.service.resumeJob('i')).toBe(true);
    expect(booted.service.getJobs()[0]?.nextRun).toBe(Date.now() + 2_000);
  });

  it('暂停的周期任务到点不执行，恢复之后照常', async () => {
    const booted = await boot(memoryStorage(), [job('c', { cron: '* * * * *' })]);
    expect(booted.service.getJobs()[0].nextRun).toBe(0);
    expect(booted.service.pauseJob('c')).toBe(true);
    booted.tick();
    await settle();
    expect(booted.delivered).toEqual([]);

    expect(booted.service.resumeJob('c')).toBe(true);
    booted.tick();
    await settle();
    expect(booted.delivered).toEqual(['c']);
  });

  it('删掉的任务（配置里的与经服务新建的）之后不执行，同名重建的只按新的那条执行一次', async () => {
    const booted = await boot(memoryStorage(), [job('cfg', { cron: '* * * * *' })]);
    booted.service.addJob({ ...job('gone', { cron: '* * * * *' }), enabled: true });
    booted.service.addJob({ ...job('kept', { cron: '* * * * *' }), enabled: true });
    booted.service.setJob({ ...job('kept', { cron: '* * * * *' }), content: 'rebuilt', enabled: true });
    expect(booted.service.removeJob('cfg')).toBe(true);
    expect(booted.service.removeJob('gone')).toBe(true);

    booted.tick();
    await settle();
    expect(booted.delivered).toEqual(['rebuilt']);
    expect(booted.subscriptions()).toBe(1);
  });

  it('本插件停用之后不再执行任何任务，不留定时器与 cron 订阅，定时任务页不再重取，持久化文件不动', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const mem = memoryStorage();
    const booted = await boot(mem, [job('c', { cron: '* * * * *' }), job('i', { interval: 5 })]);
    const saved = mem.files.get(JOBS);
    expect(await booted.app.plugins.disable(schedulerPlugin.name)).toBe(true);
    const before = booted.pages.invalidations.length;

    booted.tick();
    vi.advanceTimersByTime(5_000);
    await settle();
    expect(booted.delivered).toEqual([]);
    expect(booted.subscriptions()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(mem.files.get(JOBS)).toBe(saved);
    expect(booted.pages.invalidations.slice(before)).toEqual([]);
  });
});

describe('scheduler：agent 不在时不到点执行', () => {
  it('agent 由一个初始化卡住的插件提供：过期的一次性任务不执行、不记执行过，agent 起来之后才执行', async () => {
    const mem = memoryStorage({
      [JOBS]: JSON.stringify({ jobs: [{ ...job('dyn', { runAt: PAST }), enabled: true }], onceFired: {} }),
    });
    const saved = mem.files.get(JOBS);
    const { instance, delivered } = await root(mem, { agent: false });
    const gate = deferred();
    void instance.plugins.register(
      definePlugin({
        name: 'zz-agent',
        uses: { provide, lifecycle },
        apply: async caps => {
          const { signal } = caps.lifecycle.use;
          await Promise.race([gate.promise, new Promise(resolve => signal.addEventListener('abort', resolve))]);
          if (!signal.aborted) provideAgent(caps.provide.use);
        },
      }),
      {},
    );
    await instance.plugins.register(toolsPlugin, {});
    await instance.plugins.register(schedulerPlugin, { jobs: [job('cfg', { runAt: PAST })] });
    await settle();
    expect(delivered).toEqual([]);
    expect(mem.files.get(JOBS)).toBe(saved);

    gate.resolve();
    await vi.waitFor(() => expect(delivered.sort()).toEqual(['cfg', 'dyn']));
    await vi.waitFor(() => expect(persisted(mem)).toEqual({ jobs: [], onceFired: { cfg: PAST } }));
  });
});
