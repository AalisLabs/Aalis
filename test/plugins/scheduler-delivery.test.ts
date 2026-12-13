import { expect, it, onTestFinished, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import schedulerPlugin, { scheduler } from '../../packages/plugin-scheduler/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { provideSchedulerDeps } from '../fixtures/scheduler.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const path = 'data:/scheduler-jobs.json';
const basic = { name: 'probe', content: 'first', platform: 'internal', sessionId: 'target', enabled: true };
const now = Date.parse('2030-03-09T00:00:00Z');
const soon = new Date(now + 1000).toISOString();

function delayWrites(mem: ReturnType<typeof memoryStorage>) {
  const put = mem.service.writeFile;
  const gate = deferred<void>();
  mem.service.writeFile = async (...args) => {
    await gate.promise;
    await put(...args);
  };
  return gate;
}

async function boot(jobs: unknown[] = [], mem = memoryStorage()) {
  vi.useFakeTimers({ now, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const app = new App({ logger: silentLogger() });
  const pages = pageHost();
  onTestFinished(async () => {
    await app.stop();
    pages.dispose();
    vi.useRealTimers();
  });
  await registerHubs(app);
  const host = app.bind({ provide, events, services });
  host.provide.use(storage, mem.service as never);
  host.provide.use(webuiServer, pages.service);
  const id = 'session-0000aaaa';
  host.provide.use(
    memory,
    fakeMemory({
      [id]: {
        id,
        children: [],
        status: 'waiting',
        createdAt: 1,
        updatedAt: 1,
        idGenerated: true,
        createdFrom: 'webui',
      },
    }) as never,
  );
  host.provide.use(agent, {
    arrive: async () => {},
    clearing: (_ids: unknown, clear: () => Promise<unknown>) => clear(),
  } as never);
  await provideSchedulerDeps(app, { agent: false });
  await app.plugins.register(sessionManagerPlugin);
  const handlers = new Map<string, RegisteredTool['handler']>();
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => handlers.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await app.plugins.register(cronEnginePlugin);
  await app.plugins.register(schedulerPlugin, { jobs });
  const messages: string[] = [];
  host.events.use.on('inbound:message', msg => {
    messages.push(msg.content);
  });
  const service = () => {
    const svc = host.services.use.get(scheduler);
    if (!svc) throw new Error('scheduler 未激活');
    return svc;
  };
  return { app, pages, messages, mem, host, service, handlers, sessionId: id, svc: service() };
}

it('混填间隔和一次性时间的配置在删除后不再触发', async () => {
  const { svc, messages, pages } = await boot([{ ...basic, interval: 5, runAt: soon }]);
  expect(svc.getJobs()[0].nextRun).toBe(0);
  expect(pages.notices().map(n => n.id)).toContain('unscheduled:probe');
  await vi.advanceTimersByTimeAsync(5100);
  svc.removeJob('probe');
  await vi.advanceTimersByTimeAsync(11000);
  expect(messages).toEqual([]);
});

it('动态 cron 重载后仍按指定时区订阅和显示', async () => {
  const { app, svc, service, messages } = await boot();
  for (const zone of ['Asia/Shanghai', 'America/New_York']) {
    svc.addJob({ ...basic, name: zone, content: zone, cron: '0 9 * * *', timeZone: zone });
  }
  const times = () =>
    service()
      .getJobs()
      .map(j => new Date(j.nextRun).toISOString());
  const before = times();
  expect(before).toEqual(['2030-03-09T01:00:00.000Z', '2030-03-09T14:00:00.000Z']);
  await app.plugins.reload(schedulerPlugin.name);
  const after = times();
  // 次日纽约进入夏令时，上午九点改为 13:00 UTC。让引擎第一次求值就落在这一分钟。
  vi.setSystemTime(new Date('2030-03-10T12:59:00Z'));
  await vi.advanceTimersByTimeAsync(60100);
  expect({ after, messages }).toEqual({ after: before, messages: ['America/New_York'] });
});

it('无法解析的 runAt 不能在页面报成功并替换原定时器', async () => {
  const { pages, svc, messages } = await boot();
  svc.addJob({ ...basic, interval: 5 });
  const result = await pages.act('scheduler', 'editJob', {
    rowKey: 'probe',
    input: {
      content: 'new',
      sessionId: 'target',
      platform: 'internal',
      enabled: true,
      runAt: 'bad-date',
    },
  });
  await vi.advanceTimersByTimeAsync(5001);
  expect({ accepted: result.status === 200, messages }).toEqual({ accepted: false, messages: ['first'] });
});

it('存档的 enabled 写成字符串时不能按启用执行并覆盖原文件', async () => {
  const original = JSON.stringify({ jobs: [{ ...basic, runAt: soon, enabled: 'false' }], onceFired: {} });
  const { messages, mem } = await boot([], memoryStorage({ [path]: original }));
  await vi.advanceTimersByTimeAsync(2000);
  expect({ messages, same: mem.files.get(path) === original }).toEqual({ messages: [], same: true });
});

it('同名 addJob 后重载前后应执行相同内容', async () => {
  const { app, svc, messages } = await boot();
  svc.addJob({ ...basic, interval: 5 });
  expect(() => svc.addJob({ ...basic, interval: 5, content: 'second' })).toThrow();
  await vi.advanceTimersByTimeAsync(5001);
  await app.plugins.reload(schedulerPlugin.name);
  await vi.advanceTimersByTimeAsync(5001);
  expect(messages).toEqual(['first', 'first']);
});

it('一次性任务投递时存储中已写好执行记录', async () => {
  const mem = memoryStorage();
  const gate = delayWrites(mem);
  const { svc, host } = await boot([{ ...basic, runAt: soon }], mem);
  const seen: string[] = [];
  host.events.use.on('inbound:message', () => {
    seen.push(JSON.parse(mem.files.get(path) ?? '{}').onceFired?.probe ?? 'missing');
  });
  const task = svc.triggerJob('probe');
  await vi.advanceTimersByTimeAsync(0);
  gate.resolve();
  await task;
  expect(seen).toEqual([soon]);
});

it('从未执行过的禁用一次性任务手动执行后不再在表上', async () => {
  const { svc, messages } = await boot();
  svc.addJob({ ...basic, runAt: soon, enabled: false });
  await svc.triggerJob('probe');
  expect(messages).toEqual(['first']);
  expect(svc.getJobs().map(j => j.name)).toEqual([]);
});

it('恢复间隔任务时下次执行时间不能在过去', async () => {
  const { svc, messages, mem } = await boot();
  svc.addJob({ ...basic, interval: 5 });
  await vi.advanceTimersByTimeAsync(5100);
  svc.pauseJob('probe');
  await vi.advanceTimersByTimeAsync(15000);
  expect(messages).toEqual(['first']);
  expect(JSON.parse(mem.files.get(path)!).jobs[0].paused).toBe(true);
  svc.resumeJob('probe');
  expect(svc.getJobs()[0].nextRun - Date.now()).toBe(4900);
});

it('任务开始之后删完目标会话再投递时应跳过', async () => {
  const { svc, app, host, messages, sessionId } = await boot();
  svc.addJob({ ...basic, sessionId, interval: 5 });
  const sm = app.bind({ sessionManager }).sessionManager.use;
  const order: string[] = [];
  host.events.use.on('scheduler:job:start', async () => {
    await sm.deleteSession(sessionId);
    order.push('deleted');
  });
  await svc.triggerJob('probe');
  expect(svc.getJobs()).toEqual([]);
  expect({ order, messages }).toEqual({ order: ['deleted'], messages: [] });
});

it('任务开始后同名替换并删除原会话时保留指向其他会话的新任务', async () => {
  const { svc, app, host, sessionId } = await boot();
  svc.addJob({ ...basic, sessionId, interval: 5 });
  host.events.use.on('scheduler:job:start', async () => {
    svc.setJob({ ...basic, interval: 5 });
    await app.bind({ sessionManager }).sessionManager.use.deleteSession(sessionId);
  });
  await svc.triggerJob('probe');
  expect(svc.getJobs().map(job => job.sessionId)).toEqual([basic.sessionId]);
});

it('同时省略任务名与会话时默认会话应使用最终的任务名', async () => {
  const { svc } = await boot([{ interval: 5, content: 'first' }]);
  const [job] = svc.getJobs();
  expect(job.sessionId).toBe(`scheduler::${job.name}`);
});

it('禁用着的任务不能在页面报恢复成功后仍没有定时器', async () => {
  const { svc, pages, messages } = await boot();
  svc.addJob({ ...basic, interval: 5, enabled: false });
  const result = await pages.act('scheduler', 'resumeJob', { rowKey: 'probe' });
  await vi.advanceTimersByTimeAsync(5001);
  expect(result.status).not.toBe(200);
  expect(messages).toEqual([]);
});

it.each(['remove', 'pause', 'resume'])('等待 %s 答复时同名重建的任务不受影响', async action => {
  const { svc, handlers } = await boot();
  svc.addJob({ ...basic, interval: 5 });
  const answer = deferred<{ ok: true }>();
  const waiting = deferred();
  const operate = handlers.get(`scheduler_${action}_job`)!;
  const completed = operate(
    { name: 'probe' },
    {
      ...toolContext({ sessionId: 's' }),
      approveFor: () => {
        waiting.resolve();
        return answer.promise;
      },
    },
  );
  await waiting.promise;
  svc.removeJob('probe');
  svc.addJob({ ...basic, interval: 10, content: 'second' });
  answer.resolve({ ok: true });
  expect(JSON.parse(String(await completed)).error).toContain('任务已变化');
  expect(svc.getJobs().map(j => j.content)).toEqual(['second']);
});

it('cron 引擎同一拍补三分钟时每个到点的分钟都投递', async () => {
  const { svc, messages } = await boot();
  svc.addJob({ ...basic, cron: '* * * * *' });
  await vi.advanceTimersByTimeAsync(60100);
  expect(messages).toHaveLength(1);
  vi.setSystemTime(Date.now() + 120000);
  await vi.advanceTimersByTimeAsync(60000);
  expect(messages).toHaveLength(4);
});

it.each([
  { cron: '* * * * *', interval: 5 },
  { interval: 5, runAt: soon },
  { runAt: soon, paused: true },
  {},
])('服务拒收无效组合 %j 且不撤销原任务', async fields => {
  const { svc, messages } = await boot();
  svc.addJob({ ...basic, interval: 5 });
  expect(() => svc.setJob({ ...basic, ...fields })).toThrow();
  await vi.advanceTimersByTimeAsync(5100);
  expect(messages).toEqual(['first']);
});
it('一次性任务未能写入执行记录时不投递，也不把失败记成执行过', async () => {
  const mem = memoryStorage();
  mem.service.writeFile = async () => {
    throw new Error('ENOSPC');
  };
  const { svc, messages, pages } = await boot([{ ...basic, runAt: soon }], mem);
  await vi.advanceTimersByTimeAsync(1100);
  expect(messages).toEqual([]);
  expect(svc.getJobs()[0].runCount).toBe(0);
  expect((await pages.act('scheduler', 'triggerJob', { rowKey: 'probe' })).status).not.toBe(200);
});

it('写入失败的一次性任务不会在保存其他任务时记为已执行', async () => {
  const { svc, mem } = await boot([{ ...basic, runAt: soon }]);
  vi.spyOn(mem.service, 'writeFile').mockRejectedValueOnce(new Error('ENOSPC'));
  await svc.triggerJob('probe');
  svc.addJob({ ...basic, name: 'another', interval: 5 });
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(mem.files.get(path)!).onceFired).toEqual({});
});

it('动态一次性任务从存档删除之前不投递，写入途中不能再次手动触发', async () => {
  const { svc, mem, messages } = await boot();
  svc.addJob({ ...basic, runAt: soon });
  await vi.advanceTimersByTimeAsync(0);
  const gate = delayWrites(mem);
  const first = svc.triggerJob('probe');
  const second = svc.triggerJob('probe');
  await vi.advanceTimersByTimeAsync(0);
  const during = messages.slice();
  gate.resolve();
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(during).toEqual([]);
  expect(messages).toEqual(['first']);
  expect(JSON.parse(mem.files.get(path)!).jobs).toEqual([]);
});

it.each([
  'name',
  'platform',
  'sessionId',
  'content',
  'paused',
  'cron',
  'interval',
  'runAt',
  'timeZone',
])('存档中的 %s 类型错误会阻止后续写入', async field => {
  const original = JSON.stringify({ jobs: [{ ...basic, interval: 5, [field]: {} }], onceFired: {} });
  const { svc, mem } = await boot([], memoryStorage({ [path]: original }));
  expect(svc.getJobs()).toEqual([]);
  svc.addJob({ ...basic, name: 'another', interval: 5 });
  await vi.advanceTimersByTimeAsync(0);
  expect(mem.files.get(path)).toBe(original);
});

it('一次性任务写入时同名重建不投递被替换的内容，也不删除新任务', async () => {
  const { svc, mem, messages, app, service } = await boot();
  svc.addJob({ ...basic, runAt: soon });
  await vi.advanceTimersByTimeAsync(0);
  const gate = delayWrites(mem);
  const task = svc.triggerJob('probe');
  svc.setJob({ ...basic, content: 'second', interval: 5 });
  gate.resolve();
  await task;
  await app.plugins.reload(schedulerPlugin.name);
  expect(service().getJobs()[0].content).toBe('second');
  await vi.advanceTimersByTimeAsync(5001);
  expect(messages).toEqual(['second']);
});

it('混填 cron 和固定间隔不挂订阅', async () => {
  const { messages } = await boot([{ ...basic, cron: '* * * * *', interval: 5 }]);
  await vi.advanceTimersByTimeAsync(60100);
  expect(messages).toEqual([]);
});
it('空白 cron 由调度器指出缺少定时方式', async () => {
  const { svc } = await boot();
  expect(() => svc.addJob({ ...basic, cron: '  ' })).toThrow(/必须填写其中之一/);
});
it('存档损坏时不运行无法确定执行状态的静态任务，仅在内存执行新建的一次性任务', async () => {
  const { svc, messages, mem } = await boot([{ ...basic, runAt: soon }], memoryStorage({ [path]: '{' }));
  expect(await svc.triggerJob('probe')).toBe(false);
  svc.addJob({ ...basic, name: 'new', content: 'second', runAt: soon });
  expect(await svc.triggerJob('new')).toBe(true);
  expect(messages).toEqual(['second']);
  expect(mem.files.get(path)).toBe('{');
});
it('已经记录过的静态任务手动再执行不重复写记录', async () => {
  const mem = memoryStorage({ [path]: JSON.stringify({ jobs: [], onceFired: { probe: soon } }) });
  const write = vi.spyOn(mem.service, 'writeFile');
  const { svc, messages } = await boot([{ ...basic, runAt: soon }], mem);
  await svc.triggerJob('probe');
  expect(write).not.toHaveBeenCalled();
  expect(messages).toEqual(['first']);
});
it('暂停跨过 cron 触发点后恢复时重算下一次', async () => {
  const { svc } = await boot();
  svc.addJob({ ...basic, cron: '* * * * *' });
  svc.pauseJob('probe');
  await vi.advanceTimersByTimeAsync(60100);
  svc.resumeJob('probe');
  expect(svc.getJobs()[0].nextRun).toBe(now + 120000);
});
it('补发分钟在当前执行期间暂停时清空', async () => {
  const { svc, host, messages } = await boot();
  svc.addJob({ ...basic, cron: '* * * * *' });
  await vi.advanceTimersByTimeAsync(60100);
  const gate = deferred<void>();
  host.events.use.on('scheduler:job:start', () => gate.promise);
  vi.setSystemTime(Date.now() + 120000);
  await vi.advanceTimersByTimeAsync(60000);
  svc.pauseJob('probe');
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(messages).toHaveLength(2);
});
it('一次性任务投递结束前同名重建不会误删新任务', async () => {
  const { svc, host } = await boot();
  svc.addJob({ ...basic, runAt: soon });
  host.events.use.on('scheduler:job:done', () => {
    svc.setJob({ ...basic, content: 'new', interval: 5 });
  });
  await svc.triggerJob('probe');
  expect(svc.getJobs().map(j => j.content)).toEqual(['new']);
});

it('执行记录写入期间删除任务不会再发出任务开始事件', async () => {
  const { svc, host } = await boot();
  svc.addJob({ ...basic, runAt: soon });
  const started = vi.fn();
  host.events.use.on('scheduler:job:start', started);
  const running = svc.triggerJob('probe');
  svc.removeJob('probe');
  expect(await running).toBe(false);
  expect(started).not.toHaveBeenCalled();
});

it('存档省略 enabled 时仍按默认启用执行', async () => {
  const original = JSON.stringify({ jobs: [{ ...basic, enabled: undefined, interval: 5 }], onceFired: {} });
  const { messages } = await boot([], memoryStorage({ [path]: original }));
  await vi.advanceTimersByTimeAsync(5100);
  expect(messages).toEqual(['first']);
});

it('禁用的固定间隔任务不占用定时器', async () => {
  const { svc } = await boot();
  const before = vi.getTimerCount();
  svc.addJob({ ...basic, interval: 5, enabled: false });
  expect(vi.getTimerCount()).toBe(before);
});
