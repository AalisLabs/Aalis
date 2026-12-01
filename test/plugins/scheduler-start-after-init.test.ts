import { afterEach, describe, expect, it, vi } from 'vitest';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, lifecycle, provide, services } from '../../packages/core/src/index.js';
import schedulerPlugin, { scheduler } from '../../packages/plugin-scheduler/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { provideSchedulerDeps } from '../fixtures/scheduler.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 到点执行从没有正在初始化的插件那一刻开始：任务的消息要交给网关后面的整条处理链（触发判定、流控等），它们可能
// 比本插件晚初始化完，重启中的也要关完再起。之前到点的 cron 与固定间隔不执行；过期的一次性任务（配置里的、持久化的与初始化
// 期间新建的）等到那一刻执行一次，之前不记为执行过：那之前停机或重载本插件的，之后照常执行。任务从本插件激活起就在服务里。
// 真 tools 与 scheduler + 初始化停在半途的插件（放行之前一直在初始化）+ 内存 storage + 记下订阅的假 cron-engine
// + webui-server 的真实页面登记表。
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
/** 配置里一个过期的一次性任务，持久化文件里一个过期的动态一次性任务 */
const CONFIG_JOBS = [job('cfg', { runAt: PAST })];
const SEEDED = JSON.stringify({ jobs: [{ ...job('dyn', { runAt: PAST }), enabled: true }], onceFired: {} });

/** 过期的一次性任务排 0ms 定时器：等一个更晚的定时器，该执行的都已执行 */
const settle = () => new Promise(r => setTimeout(r, 20));
/** 让出两轮宏任务：只绕微任务的通知与开始执行在这之前都已做完 */
const turns = () => new Promise<void>(r => setImmediate(() => setImmediate(r)));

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
 * 启动一个实例：内存 storage、真 tools 与 scheduler、假 cron-engine（tick 调一遍当前的订阅）。slow 为真时先登记一个初始化停在
 * 半途的插件，release 放行它。delivered 是投递出的消息内容（按次）
 */
async function boot(mem: ReturnType<typeof memoryStorage>, jobs: unknown[], slow: boolean) {
  const instance = new App({ logLevel: 'error' });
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
  await provideSchedulerDeps(instance);
  pages?.dispose();
  const page = pageHost();
  pages = page;
  host.provide.use(webuiServer, page.service);
  const delivered: string[] = [];
  host.events.use.on('inbound:message', (message: IncomingMessage) => {
    delivered.push(String(message.content));
  });
  let release = () => {};
  if (slow) {
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    void instance.plugins.register(
      definePlugin({
        name: 'zz-slow',
        uses: { lifecycle },
        apply: caps =>
          new Promise<void>(resolve => {
            void released.then(resolve);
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
    /** 放行停在半途的插件，等到没有正在初始化的插件 */
    async finishInit() {
      release();
      await pluginsSettled(instance);
      await settle();
    },
  };
}

const persisted = (mem: ReturnType<typeof memoryStorage>) => JSON.parse(mem.files.get(JOBS) ?? 'null');

describe('scheduler：到点执行等别的插件都初始化完才开始', () => {
  it('过期的一次性任务（配置里的与持久化的）在别的插件初始化完之前不执行、不记为执行过，之后各执行一次', async () => {
    const mem = memoryStorage({ [JOBS]: SEEDED });
    const booted = await boot(mem, CONFIG_JOBS, true);
    await settle();
    expect(booted.delivered).toEqual([]);
    expect(mem.files.get(JOBS)).toBe(SEEDED);

    await booted.finishInit();
    expect(booted.delivered.sort()).toEqual(['cfg', 'dyn']);
    expect(persisted(mem)).toEqual({ jobs: [], onceFired: { cfg: PAST } });
  });

  it('别的插件初始化完之前停机：过期的一次性任务不记为执行过，下次启动执行一次', async () => {
    const mem = memoryStorage({ [JOBS]: SEEDED });
    const first = await boot(mem, CONFIG_JOBS, true);
    await settle();
    await first.app.stop();
    expect(first.delivered).toEqual([]);
    expect(mem.files.get(JOBS)).toBe(SEEDED);

    const second = await boot(mem, CONFIG_JOBS, false);
    await settle();
    expect(second.delivered.sort()).toEqual(['cfg', 'dyn']);
    expect(persisted(mem)).toEqual({ jobs: [], onceFired: { cfg: PAST } });
  });

  it('别的插件初始化完之前重载本插件：不记为执行过，新实例在那一刻执行一次', async () => {
    const mem = memoryStorage({ [JOBS]: SEEDED });
    const booted = await boot(mem, CONFIG_JOBS, true);
    await booted.app.plugins.reload(schedulerPlugin.name);
    await settle();
    expect(booted.delivered).toEqual([]);
    expect(mem.files.get(JOBS)).toBe(SEEDED);

    await booted.finishInit();
    expect(booted.delivered.sort()).toEqual(['cfg', 'dyn']);
  });

  it('任务从本插件激活起就在服务里：别的插件还在初始化时照样列出', async () => {
    const { service } = await boot(memoryStorage({ [JOBS]: SEEDED }), CONFIG_JOBS, true);
    expect(service.getJobs().map(j => j.name)).toEqual(['cfg', 'dyn']);
  });

  it('cron 与固定间隔在别的插件初始化完之前到点不执行，之后照常', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const booted = await boot(memoryStorage(), [job('c', { cron: '* * * * *' }), job('i', { interval: 5 })], true);
    booted.tick();
    vi.advanceTimersByTime(5_000);
    await settle();
    expect(booted.delivered).toEqual([]);

    await booted.finishInit();
    booted.tick();
    vi.advanceTimersByTime(5_000);
    await settle();
    expect(booted.delivered.sort()).toEqual(['c', 'i']);

    // 开始之后插件状态再变：不再挂第二份
    await booted.app.plugins.register(definePlugin({ name: 'zz-later', apply() {} }), {});
    await pluginsSettled(booted.app);
    expect(booted.subscriptions()).toBe(1);
  });

  it('有插件停用之后清理不返回、一直显示正在关：重载的本插件照常开始，不被它挡住', async () => {
    const booted = await boot(memoryStorage(), [job('c', { cron: '* * * * *' })], false);
    await pluginsSettled(booted.app);
    if (booted.subscriptions() !== 1) throw new Error('前置：cron 已排上');
    const closing = deferred();
    const stuck = definePlugin({
      name: 'zz-stuck',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => closing.promise);
      },
    });
    await booted.app.plugins.register(stuck, {});
    const disabling = booted.app.plugins.disable(stuck.name);
    await booted.app.plugins.reload(schedulerPlugin.name);
    await turns();
    const whileClosing = [booted.app.plugins.getPlugin(stuck.name)?.state, booted.subscriptions()];

    closing.resolve();
    await disabling;
    expect(whileClosing).toEqual(['deactivating', 1]);
  });

  it('下次执行在开始的那一刻才估（固定间隔从这一刻起算），之前没有；计划任务页随之重取', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const booted = await boot(memoryStorage(), [job('i', { interval: 5 })], true);
    expect(booted.service.getJobs()[0]?.nextRun).toBe(0);
    vi.setSystemTime(Date.now() + 3_000);
    const before = booted.pages.invalidations.length;

    await booted.finishInit();
    expect(booted.service.getJobs()[0]?.nextRun).toBe(Date.now() + 5_000);
    expect(booted.pages.invalidations.slice(before)).toEqual([
      { instance: '@aalis/plugin-scheduler', pageKey: 'scheduler' },
    ]);
  });

  it('开始之前暂停再恢复的任务：下次执行同样等到开始的那一刻才估', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const booted = await boot(memoryStorage(), [job('i', { interval: 5 })], true);
    expect(booted.service.pauseJob('i')).toBe(true);
    expect(booted.service.resumeJob('i')).toBe(true);
    expect(booted.service.getJobs()[0]?.nextRun).toBe(0);

    await booted.finishInit();
    expect(booted.service.getJobs()[0]?.nextRun).toBe(Date.now() + 5_000);
  });

  it('手动立即执行不等别的插件：还有插件在初始化时照常执行', async () => {
    const booted = await boot(memoryStorage(), [job('m', { cron: '* * * * *' })], true);
    expect(await booted.service.triggerJob('m')).toBe(true);
    expect(booted.delivered).toEqual(['m']);
  });

  it('开始之前删掉的任务（配置里的与经服务新建的）之后不执行，同名重建的只按新的那条执行一次', async () => {
    const booted = await boot(memoryStorage(), CONFIG_JOBS, true);
    booted.service.addJob({ ...job('gone', { runAt: PAST }), enabled: true });
    booted.service.addJob({ ...job('kept', { runAt: PAST }), enabled: true });
    booted.service.setJob({ ...job('kept', { runAt: PAST }), content: 'rebuilt', enabled: true });
    expect(booted.service.removeJob('cfg')).toBe(true);
    expect(booted.service.removeJob('gone')).toBe(true);

    await booted.finishInit();
    expect(booted.delivered).toEqual(['rebuilt']);
  });

  it('开始之前暂停的周期任务：开始之后到点不执行，恢复之后照常', async () => {
    const booted = await boot(memoryStorage(), [job('c', { cron: '* * * * *' })], true);
    expect(booted.service.pauseJob('c')).toBe(true);
    await booted.finishInit();
    booted.tick();
    await settle();
    expect(booted.delivered).toEqual([]);

    expect(booted.service.resumeJob('c')).toBe(true);
    booted.tick();
    await settle();
    expect(booted.delivered).toEqual(['c']);
  });

  it('开始之后别的插件再进入初始化：到点照常执行', async () => {
    const booted = await boot(memoryStorage(), [job('c', { cron: '* * * * *' })], true);
    await booted.finishInit();
    void booted.app.plugins.register(
      definePlugin({
        name: 'zz-later',
        uses: { lifecycle },
        apply: caps =>
          new Promise<void>(resolve => {
            caps.lifecycle.use.signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      }),
      {},
    );
    await settle();
    expect(booted.app.plugins.getPlugin('zz-later')?.state).toBe('activating');
    booted.tick();
    await settle();
    expect(booted.delivered).toEqual(['c']);
  });

  it('开始之前本插件被停用：别的插件初始化完之后不执行任何任务，不留定时器与 cron 订阅，计划任务页不重取，持久化文件不动', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const mem = memoryStorage({ [JOBS]: SEEDED });
    const booted = await boot(mem, [...CONFIG_JOBS, job('c', { cron: '* * * * *' }), job('i', { interval: 5 })], true);
    expect(await booted.app.plugins.disable(schedulerPlugin.name)).toBe(true);
    const before = booted.pages.invalidations.length;

    await booted.finishInit();
    booted.tick();
    vi.advanceTimersByTime(5_000);
    await settle();
    expect(booted.delivered).toEqual([]);
    expect(booted.subscriptions()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(mem.files.get(JOBS)).toBe(SEEDED);
    // 对插件状态的订阅随拆卸撤掉：别的插件初始化完时本插件不再有动作
    expect(booted.pages.invalidations.slice(before)).toEqual([]);
  });

  it('初始化期间经服务新建的一次性任务同样等到那一刻执行，之前不从持久化文件里删掉', async () => {
    const mem = memoryStorage();
    const booted = await boot(mem, [], true);
    booted.service.addJob({ ...job('late', { runAt: PAST }), enabled: true });
    await settle();
    expect(booted.delivered).toEqual([]);
    expect(persisted(mem).jobs.map((j: { name: string }) => j.name)).toEqual(['late']);

    await booted.finishInit();
    expect(booted.delivered).toEqual(['late']);
    expect(persisted(mem).jobs).toEqual([]);
  });
});
