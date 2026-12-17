import { afterEach, describe, expect, it, vi } from 'vitest';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import schedulerPlugin, { scheduler } from '../../packages/plugin-scheduler/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { cronEngineStub, provideSchedulerDeps } from '../fixtures/scheduler.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 一次性任务的 runAt 计时：
// - 远期 runAt：setTimeout 的 delay 超过 2^31-1ms（约 24.8 天）会溢出成立即触发，「一个月后提醒我」变成「现在就提醒」并随即
//   删除任务。到点前一次都不能执行。
// - 墙上时钟往前跳：计时器按单调时钟走，挂起（Linux 上不计挂起的时间）或往前校时之后，墙上时间已过 runAt 而计时器还没到点。
//   过了 runAt 最多晚一分钟左右执行；墙上时间没到（如往回校时）时照常续排，不提前执行。
// 真插件 + 假 storage + 假 cron-engine（runAt 任务不经 cron），假时钟推进时间；setSystemTime 只拨墙上时间、不推进计时器。
// ════════════════════════════════════════════════════════════

const MIN = 60_000;
const DAY = 86_400_000;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** 起调度器，换上假时钟，经计划任务页新建一次性任务 name，runAt 是此刻往后 delay 毫秒；started 收下开始执行的任务名 */
async function oneShot(name: string, delay: number) {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  const host = app.bind({ provide, services, events });
  host.provide.use(storage, memoryStorage().service as never);
  host.provide.use(cronEngine, cronEngineStub);
  await provideSchedulerDeps(app);
  // 计划任务页的「新建」经 webui-server 的真实登记表调用
  const pages = pageHost();
  host.provide.use(webuiServer, pages.service);
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(schedulerPlugin, { jobs: [] });
  cleanups.push(async () => {
    await app.stop().catch(() => {});
    pages.dispose();
  });

  const started: string[] = [];
  host.events.use.on('scheduler:job:start', jobName => {
    started.push(jobName);
  });
  const jobs = () => host.services.use.get(scheduler)?.getJobs() ?? [];

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const runAt = new Date(Date.now() + delay).toISOString();
  const res = await pages.act('scheduler', 'createJob', {
    input: { name, sessionId: 'internal', platform: 'internal', content: 'x', enabled: true, runAt },
  });
  expect(res).toEqual({ status: 200, body: { message: expect.objectContaining({ source: `已保存任务 ${name}` }) } });
  return { started, jobs };
}

describe('scheduler 一次性任务的 runAt 计时', () => {
  it('runAt = +30 天：推进 25 天不执行，到点执行一次并删除', async () => {
    const { started, jobs } = await oneShot('far', 30 * DAY);

    // 25 天已越过 setTimeout 上限：溢出写法在这里早就执行并删掉任务了
    await vi.advanceTimersByTimeAsync(25 * DAY);
    expect(started, '未到 runAt 不得执行').toEqual([]);
    expect(
      jobs().some(j => j.name === 'far'),
      '未到点任务不得被删除',
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(5 * DAY + 1000);
    expect(started).toEqual(['far']);
    expect(
      jobs().some(j => j.name === 'far'),
      '一次性任务执行后自动删除',
    ).toBe(false);
  });

  it('挂起或往前校时之后墙上时间已过 runAt：一分钟内执行', async () => {
    const { started } = await oneShot('remind', 120 * MIN);
    // 挂起三小时：墙上时间往前走、计时器没走，醒来时已过 runAt 一小时
    vi.setSystemTime(Date.now() + 180 * MIN);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(started).toEqual(['remind']);
  });

  it('墙上时间还没到 runAt（往回校时）：计时器走满原定的时长也照常续排，墙上时间到了才执行', async () => {
    const { started } = await oneShot('remind', 120 * MIN);
    vi.setSystemTime(Date.now() - 30 * MIN);
    await vi.advanceTimersByTimeAsync(149 * MIN);
    expect(started, '墙上时间没到 runAt 不得执行').toEqual([]);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(started).toEqual(['remind']);
  });
});
