import { expect, it, onTestFinished, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import schedulerPlugin, { scheduler } from '../../packages/plugin-scheduler/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { formatTimeLabel } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { readPages } from '../fixtures/paging.js';
import { provideSchedulerAgent, provideSchedulerDeps, provideSchedulerTools } from '../fixtures/scheduler.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const path = 'data:/scheduler-jobs.json';
const basic = { name: 'probe', content: 'first', platform: 'internal', sessionId: 'target', enabled: true };
const generatedId = 'session-0000aaaa';
const now = Date.parse('2030-03-09T00:00:00Z');
const soon = new Date(now + 1000).toISOString();
/** 交给模型的时刻：带日期的本地时间 */
const local = (ts: number) => formatTimeLabel(ts, now);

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
  host.provide.use(
    memory,
    fakeMemory({
      [generatedId]: {
        id: generatedId,
        children: [],
        status: 'waiting',
        createdAt: 1,
        updatedAt: 1,
        idGenerated: true,
        createdFrom: 'webui',
      },
    }) as never,
  );
  provideSchedulerAgent(host.provide.use);
  await provideSchedulerDeps(app, { agent: false });
  await app.plugins.register(sessionManagerPlugin);
  const handlers = provideSchedulerTools(host.provide.use);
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
  const createPeriodic = (schedule: { cron: string } | { interval: number } = { interval: 600 }) =>
    handlers.get('scheduler_create_job')!({ ...basic, ...schedule }, toolContext({ sessionId: 'target' }));
  return { app, pages, messages, mem, host, service, handlers, createPeriodic, svc: service() };
}

it('任务里的指令只在内容是人写下的时候执行：配置文件里的、定时任务页建的与改过的声明 ownerApproved，她用工具建的与服务没写明的不声明；重载之后一样', async () => {
  const owner = { platform: 'webui', userId: 'console' };
  const { app, pages, host, handlers, service } = await boot([{ ...basic, name: '配置里的', interval: 3600 }]);
  const approved: Record<string, boolean | undefined> = {};
  host.events.use.on('inbound:message', msg => {
    approved[msg.content] = msg.ownerApproved;
  });
  const input = { sessionId: 'target', platform: 'internal', enabled: true, interval: 3600 };
  for (const name of ['她建的', '她建的页面改过']) {
    const made = await handlers.get('scheduler_create_job')!(
      { name, interval: 3600, content: name, sessionId: 'target' },
      toolContext({ sessionId: 'target', people: [owner] }),
    );
    expect(JSON.parse(String(made))).toMatchObject({ ok: true });
  }
  await pages.act('scheduler', 'createJob', { input: { ...input, name: '页面建的', content: '页面建的' } });
  await pages.act('scheduler', 'editJob', { rowKey: '她建的页面改过', input: { ...input, content: '她建的页面改过' } });
  service().addJob({ ...basic, name: '服务没写明', content: '服务没写明', interval: 3600 });
  service().addJob({ ...basic, name: '服务写明', content: '服务写明', interval: 3600, ownerApproved: true });
  const expected = {
    first: true,
    她建的: undefined,
    她建的页面改过: true,
    页面建的: true,
    服务没写明: undefined,
    服务写明: true,
  };
  for (const when of ['建好之后', '重载之后']) {
    if (when === '重载之后') {
      for (const key of Object.keys(approved)) delete approved[key];
      // 不是 owner 经工具建的重复任务，两次投递至少隔 limits.minIntervalMinutes（默认十分钟）；这里没有权限服务，谁都不算 owner
      await vi.advanceTimersByTimeAsync(600_000);
      await app.plugins.reload(schedulerPlugin.name);
    }
    for (const job of service().getJobs()) await service().triggerJob(job.name);
    expect(approved, when).toStrictEqual(expected);
  }
});

it.each(['', '  \t '])('工具、页面和服务拒绝空白任务名 %j，其他任务仍可查看', async name => {
  const { svc, handlers, pages, mem } = await boot([{ ...basic, interval: 60 }]);
  const job = { ...basic, name, interval: 600 };
  const result = await handlers.get('scheduler_create_job')!(job, toolContext({ sessionId: 'target' }));
  expect(JSON.parse(String(result)).error).toContain('名称不能为空');
  expect((await pages.act('scheduler', 'createJob', { input: job })).status).not.toBe(200);
  expect(() => svc.addJob(job)).toThrow('名称不能为空');
  expect(() => svc.setJob(job)).toThrow('名称不能为空');
  await expect(pages.data('scheduler', 'jobs')).resolves.toMatchObject([{ name: basic.name }]);
  expect(mem.files.has(path)).toBe(false);
});

it.each([{}, { name: 'same' }])('静态任务重名时指出冲突，只投递第一条 %j', async fields => {
  const { pages, messages } = await boot(['a', 'b'].map(content => ({ ...fields, interval: 5, content })));
  await vi.advanceTimersByTimeAsync(5100);
  expect(messages).toEqual(['a']);
  expect(toSource(pages.notices())).toMatchObject([
    { level: 'error', title: expect.stringMatching(/jobs\[1\].*重名/) },
  ]);
});

it('任务列表按关键词和状态过滤后分页，只返回命中页的调度与投递记录', async () => {
  const { handlers, svc } = await boot();
  for (const name of ['other', 'job1', 'job2', 'job3', 'job4'])
    svc.addJob({ ...basic, name, interval: 5, enabled: name !== 'job1' });
  await svc.triggerJob('job2');
  await svc.triggerJob('job3');
  const format = vi.spyOn(Date.prototype, 'getMonth');
  onTestFinished(() => {
    format.mockRestore();
  });
  const result = await handlers.get('scheduler_list_jobs')!(
    { keyword: ' Job ', status: 'enabled', offset: 1.5, limit: 1.5 },
    toolContext({ sessionId: 'target' }),
  );
  expect(format).toHaveBeenCalledOnce();
  expect(JSON.parse(String(result))).toMatchObject({
    total: 5,
    matched: 3,
    limit: 1,
    offset: 1,
    returned: 1,
    has_more: true,
    keyword: 'job',
    status: 'enabled',
    jobs: [{ name: 'job3', schedule: '每 5s', lastRun: local(now), runCount: 1 }],
  });
});

it('任务列表的一页放不下时少给几条，照 next_offset 翻到底每个任务各给一次', async () => {
  const names = Array.from({ length: 130 }, (_, i) => `每天早上的第${i}件事`);
  const { handlers } = await boot(names.map(name => ({ ...basic, name, cron: '@daily' })));
  // 32K 的窗口
  const list = async (offset: number, resultMaxTokens?: number) =>
    String(
      await handlers.get('scheduler_list_jobs')!(
        { limit: 100, offset },
        toolContext({ sessionId: 'target', resultMaxTokens }),
      ),
    );
  const seen = await readPages<{ name: string }>(offset => list(offset, 4_800), 'jobs', 4_800);
  expect(seen.map(job => job.name)).toEqual(names);
  expect(JSON.parse(await list(0))).toMatchObject({ returned: 100, has_more: true, next_offset: 100 });
});

/** 一次性运行时间读不成时的报错：页上、配置里与工具同一句 */
const badRunAt =
  '一次性运行时间（runAt）读不成：写成 2026-05-19T15:46+08:00 这样，年月日用连字符，月、日、时、分各两位，带时区，要有这一天';

it('scheduler_list_jobs 带上没排上的原因；写坏的一次性时间照原文列出', async () => {
  const { handlers } = await boot([
    { name: 'bad-time', runAt: 'not-a-time' },
    { name: 'bad-cron', cron: 'nope' },
    { name: 'fine', cron: '@daily' },
  ]);
  const listed = JSON.parse(
    String(await handlers.get('scheduler_list_jobs')!({}, toolContext({ sessionId: 'target' }))),
  );
  expect(listed.jobs).toEqual([
    expect.objectContaining({ schedule: '一次性@not-a-time', unscheduled: badRunAt }),
    expect.objectContaining({ schedule: 'nope', unscheduled: expect.stringMatching(/\S/) }),
    expect.not.objectContaining({ unscheduled: expect.anything() }),
  ]);
});

it.each([
  [{}, 30],
  [{ limit: 0, offset: -1 }, 30],
  [{ limit: -1 }, 1],
] as const)('任务列表按分页下限和缺省值返回调度，未投递时没有上次时间 %j', async (input, limit) => {
  const { handlers } = await boot([{ ...basic, cron: '@daily' }, { name: 'once', runAt: soon }, { name: 'empty' }]);
  const result = await handlers.get('scheduler_list_jobs')!(input, toolContext({ sessionId: 'target' }));
  const page = JSON.parse(String(result));
  expect(page).toMatchObject({ limit, offset: 0 });
  expect(page).not.toHaveProperty('status');
  const expected = [
    { schedule: '@daily', lastRun: null },
    { schedule: `一次性@${local(now + 1000)}`, lastRun: null },
    { schedule: '未设置', lastRun: null },
  ];
  expect(page.jobs).toMatchObject(expected.slice(0, limit));
});

it('混填间隔和一次性时间的配置在删除后不再触发', async () => {
  const { svc, messages, pages } = await boot([{ ...basic, interval: 5, runAt: soon }]);
  expect(svc.getJobs()[0].nextRun).toBe(0);
  expect(pages.notices().map(n => n.id)).toContain('unscheduled:probe');
  await vi.advanceTimersByTimeAsync(5100);
  svc.removeJob('probe');
  await vi.advanceTimersByTimeAsync(11000);
  expect(messages).toEqual([]);
});

it('恢复未排上的混填任务时不推算下次执行时间', async () => {
  const { svc } = await boot([{ ...basic, interval: 1, cron: '@daily' }]);
  expect(svc.pauseJob(basic.name)).toBe(true);
  expect(svc.resumeJob(basic.name)).toBe(true);
  expect(svc.getJobs()[0].nextRun).toBe(0);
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

it.each(['enabled', 'ownerApproved'])('存档的 %s 写成字符串时不执行这条任务，也不覆盖原文件', async field => {
  const original = JSON.stringify({ jobs: [{ ...basic, runAt: soon, [field]: 'false' }], onceFired: {} });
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

it.each(['写入期间', '开始事件中'])('静态一次性任务在%s被删除，重载后仍可按时投递', async when => {
  const { app, svc, host, service, mem, messages } = await boot([{ ...basic, runAt: soon }]);
  const remove = () => {
    svc.removeJob(basic.name);
  };
  const off = when === '开始事件中' ? host.events.use.on('scheduler:job:start', remove) : undefined;
  const task = svc.triggerJob(basic.name);
  if (when === '写入期间') remove();
  expect(await task).toBe(false);
  off?.();
  await app.plugins.reload(schedulerPlugin.name);
  expect(messages).toEqual([]);
  expect(JSON.parse(mem.files.get(path)!).onceFired).toEqual({});
  expect(service().getJobs()[0].enabled).toBe(true);
  await vi.advanceTimersByTimeAsync(1100);
  expect(messages).toEqual([basic.content]);
});

it('一次性任务正在投递时页面和工具说明正在执行，服务拒绝替换，执行完只投递一次并从页面消失', async () => {
  const { svc, host, messages, pages, handlers, createPeriodic, mem } = await boot();
  const { name, ...input } = { ...basic, runAt: soon };
  expect((await pages.act('scheduler', 'createJob', { input: { name, ...input } })).status).toBe(200);
  const gate = deferred();
  host.events.use.on('inbound:message', () => gate.promise);
  await vi.advanceTimersByTimeAsync(1000);
  try {
    expect(messages).toEqual(['first']);
    expect(await pages.data('scheduler', 'jobs')).toMatchObject([{ name, editable: false }]);
    const edit = await pages.act('scheduler', 'editJob', { rowKey: name, input });
    expect(toSource(edit)).toMatchObject({ status: 500, body: { error: expect.stringContaining('正在执行') } });
    expect(() => svc.setJob({ ...basic, interval: 5 })).toThrow('正在执行');
    expect(JSON.parse(String(await createPeriodic())).error).toContain('正在执行');
    const ctx = toolContext({ sessionId: basic.sessionId });
    expect(svc.removeJob(name)).toBe(false);
    for (const action of ['pause', 'resume', 'remove']) {
      const reply = await handlers.get(`scheduler_${action}_job`)!({ name }, ctx);
      expect(JSON.parse(String(reply))).toEqual({ error: expect.stringContaining('正在执行') });
      const page = await pages.act('scheduler', `${action}Job`, { rowKey: name });
      expect(toSource(page)).toMatchObject({ status: 500, body: { error: expect.stringContaining('正在执行') } });
    }
    expect(svc.getJobs()).toMatchObject([{ name, running: true }]);
  } finally {
    gate.resolve();
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(messages).toEqual(['first']);
  expect(await pages.data('scheduler', 'jobs')).toEqual([]);
  expect(JSON.parse(mem.files.get(path)!).jobs).toEqual([]);
});

it.each([
  ['删除', 'remove'],
  ['暂停', 'pause'],
])('工具和页面%s配置任务后提示修改配置才能持续停用，重载后按配置恢复', async (verb, action) => {
  const { app, handlers, pages, messages } = await boot([
    { name: 'a', content: '甲', interval: 60 },
    { name: 'b', content: '乙', interval: 60 },
  ]);
  const note = '该任务写在插件配置里，重载本插件后按配置恢复。要一直停用，请修改配置。';
  const reply = await handlers.get(`scheduler_${action}_job`)!(
    { name: 'a' },
    toolContext({ sessionId: basic.sessionId }),
  );
  expect(JSON.parse(String(reply))).toEqual({ ok: true, message: `已${verb}\n${note}` });
  const page = await pages.act('scheduler', `${action}Job`, { rowKey: 'b' });
  expect(toSource(page)).toEqual({ status: 200, body: { message: `已${verb} b\n${note}` } });
  await vi.advanceTimersByTimeAsync(60000);
  expect(messages).toEqual([]);
  await app.plugins.reload(schedulerPlugin.name);
  await vi.advanceTimersByTimeAsync(60000);
  expect(messages).toEqual(['甲', '乙']);
});

it('工具恢复配置任务只回恢复结果，周期任务投递中仍可删除', async () => {
  const { svc, handlers, host, messages } = await boot([{ ...basic, interval: 60 }]);
  expect(svc.pauseJob(basic.name)).toBe(true);
  const reply = await handlers.get('scheduler_resume_job')!(
    { name: basic.name },
    toolContext({ sessionId: basic.sessionId }),
  );
  expect(JSON.parse(String(reply))).toEqual({ ok: true, message: '已恢复' });
  const remove = vi.fn(() => svc.removeJob(basic.name));
  host.events.use.on('inbound:message', () => {
    remove();
  });
  await vi.advanceTimersByTimeAsync(120000);
  expect(remove).toHaveReturnedWith(true);
  expect(messages).toEqual([basic.content]);
  expect(svc.getJobs()).toEqual([]);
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

it('从未执行过的停用一次性任务手动执行后不再在表上', async () => {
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
  const { svc, app, host, messages } = await boot();
  svc.addJob({ ...basic, sessionId: generatedId, interval: 5 });
  const sm = app.bind({ sessionManager }).sessionManager.use;
  const order: string[] = [];
  host.events.use.on('scheduler:job:start', async () => {
    await sm.deleteSession(generatedId);
    order.push('deleted');
  });
  await svc.triggerJob('probe');
  expect(svc.getJobs()).toEqual([]);
  expect({ order, messages }).toEqual({ order: ['deleted'], messages: [] });
});

it('任务开始后同名替换并删除原会话时保留指向其他会话的新任务', async () => {
  const { svc, app, host } = await boot();
  svc.addJob({ ...basic, sessionId: generatedId, interval: 5 });
  host.events.use.on('scheduler:job:start', async () => {
    svc.setJob({ ...basic, interval: 5 });
    await app.bind({ sessionManager }).sessionManager.use.deleteSession(generatedId);
  });
  await svc.triggerJob('probe');
  expect(svc.getJobs().map(job => job.sessionId)).toEqual([basic.sessionId]);
});

it('同时省略任务名与会话时默认会话应使用最终的任务名', async () => {
  const { svc } = await boot([{ interval: 5, content: 'first' }]);
  const [job] = svc.getJobs();
  expect(job.sessionId).toBe(`scheduler::${job.name}`);
});

it('停用着的任务不能在页面报恢复成功后仍没有定时器', async () => {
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

it('一次性任务写入失败后保存其他任务不记为执行过，再次执行成功后撤回提示', async () => {
  const { svc, mem, pages } = await boot([{ ...basic, runAt: soon }]);
  vi.spyOn(mem.service, 'writeFile').mockRejectedValueOnce(new Error('ENOSPC'));
  await svc.triggerJob('probe');
  svc.addJob({ ...basic, name: 'another', interval: 5 });
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(mem.files.get(path)!).onceFired).toEqual({});
  expect(pages.notices().map(n => n.id)).toEqual(['unscheduled:probe']);
  expect(await svc.triggerJob('probe')).toBe(true);
  expect(pages.notices()).toEqual([]);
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
  svc.removeJob('probe');
  svc.addJob({ ...basic, content: 'second', interval: 5 });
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
  // 时钟跳过触发点，恢复前还没收到下一拍。
  vi.setSystemTime(now + 60100);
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
it('一次性任务完成事件中拒绝直接删除，删除目标会话后可同名重建且保留新任务', async () => {
  const { svc, host, app } = await boot();
  svc.addJob({ ...basic, sessionId: generatedId, runAt: soon });
  const removed = vi.fn(() => svc.removeJob(basic.name));
  host.events.use.on('scheduler:job:done', async () => {
    removed();
    await app.bind({ sessionManager }).sessionManager.use.deleteSession(generatedId);
    svc.addJob({ ...basic, content: 'new', interval: 5 });
  });
  await svc.triggerJob('probe');
  expect(removed).toHaveReturnedWith(false);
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

it('停用的固定间隔任务不占用定时器', async () => {
  const { svc } = await boot();
  const before = vi.getTimerCount();
  svc.addJob({ ...basic, interval: 5, enabled: false });
  expect(vi.getTimerCount()).toBe(before);
});

it('工具拒绝新建同名任务，存档和原任务不受影响', async () => {
  const { svc, handlers, mem, messages, app } = await boot();
  svc.addJob({ ...basic, interval: 5 });
  await vi.advanceTimersByTimeAsync(0);
  const original = mem.files.get(path);
  const result = await handlers.get('scheduler_create_job')!(
    { name: basic.name, content: 'other', interval: 600 },
    toolContext({ sessionId: 'target' }),
  );
  expect(JSON.parse(String(result)).error).toContain('已存在');
  await app.plugins.reload(schedulerPlugin.name);
  expect(mem.files.get(path)).toBe(original);
  await vi.advanceTimersByTimeAsync(5000);
  expect(messages).toEqual(['first']);
});

it.each([
  '1',
  '2030-03-10',
  '2030-03-10T08:30:00',
  '2030-02-29T01:30Z',
  '2030-03-10T24:01Z',
])('工具拒绝不符合绝对时间要求的 %s', async runAt => {
  const { handlers, svc } = await boot();
  const result = await handlers.get('scheduler_create_job')!({ ...basic, runAt }, toolContext({ sessionId: 'target' }));
  expect(JSON.parse(String(result)).error).toBeTruthy();
  expect(svc.getJobs()).toEqual([]);
});

it.each([
  [{ runAt: '2030-03-09T08:00:00.900+08:00' }, 900],
  [{ delaySeconds: 0.9 }, 900],
  [{ delaySeconds: 2.007 }, 2007],
  [{ delaySeconds: 0.0011 }, 2],
] as const)('工具按毫秒投递 %j', async (fields, delay) => {
  const { messages, handlers } = await boot();
  await handlers.get('scheduler_create_job')!({ ...basic, ...fields }, toolContext({ sessionId: 'target' }));
  await vi.advanceTimersByTimeAsync(delay - 1);
  expect(messages).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(messages).toEqual(['first']);
});

it.each([{ interval: -1 }, { delaySeconds: 0 }])('无效的 %j 与 runAt 混填时工具和页面都报告互斥', async extra => {
  const { pages, handlers, svc } = await boot();
  const input = { ...basic, runAt: soon, ...extra };
  const result = await handlers.get('scheduler_create_job')!(input, toolContext({ sessionId: 'target' }));
  expect(JSON.parse(String(result)).error).toContain('互斥');
  expect((await pages.act('scheduler', 'createJob', { input })).status).not.toBe(200);
  expect(svc.getJobs()).toEqual([]);
});

it.each([
  {},
  { timeZone: '' },
  { timeZone: 'Pacific/Honolulu' },
])('页面编辑按提交的时区排程，留空使用进程时区 %j', async fields => {
  const { pages, svc } = await boot();
  const cron = '0 9 * * *';
  svc.addJob({ ...basic, cron, timeZone: 'Pacific/Honolulu' });
  const [row] = await pages.data<Array<Record<string, unknown>>>('scheduler', 'jobs');
  expect(row.timeZone).toBe('Pacific/Honolulu');
  await pages.act('scheduler', 'editJob', {
    rowKey: basic.name,
    input: { cron, sessionId: 'target', content: 'second', ...fields },
  });
  const timeZone = fields.timeZone || undefined;
  svc.addJob({ ...basic, name: 'control', cron, timeZone });
  const [edited, control] = svc.getJobs();
  expect(edited).toMatchObject({ content: 'second', timeZone, nextRun: control.nextRun });
});

it('停用的一次性任务按页面原值编辑只改正文，仍停用且未暂停', async () => {
  const { pages, svc, messages } = await boot();
  svc.addJob({ ...basic, enabled: false, runAt: soon });
  const [{ runAt, sessionId, platform, enabled, paused }] = await pages.data<Array<Record<string, unknown>>>(
    'scheduler',
    'jobs',
  );
  await pages.act('scheduler', 'editJob', {
    rowKey: basic.name,
    input: { runAt, sessionId, platform, enabled, paused, content: 'second' },
  });
  expect(svc.getJobs()[0]).toMatchObject({ enabled: false, paused: false, content: 'second' });
  await vi.advanceTimersByTimeAsync(1100);
  expect(messages).toEqual([]);
});

it.each([
  '3',
  -1,
  0.5,
  Number.MAX_SAFE_INTEGER + 1,
  null,
])('显式非法的删除代数 %j 阻止整份存档加载和写入', async targetGeneration => {
  const original = JSON.stringify({ jobs: [{ ...basic, runAt: soon, targetGeneration }], onceFired: {} });
  const { svc, mem, messages, pages } = await boot([], memoryStorage({ [path]: original }));
  expect(pages.notices().map(n => n.id)).toContain('jobs-load');
  svc.addJob({ ...basic, name: 'another', interval: 5 });
  await vi.advanceTimersByTimeAsync(1100);
  expect(messages).toEqual([]);
  expect(mem.files.get(path)).toBe(original);
});

it.each(['bad-date', '1', [soon]])('执行记录中有无效时间 %s 时保留原文件且不补发', async at => {
  const original = JSON.stringify({ jobs: [], onceFired: { probe: at } });
  const { mem, messages } = await boot([{ ...basic, runAt: soon }], memoryStorage({ [path]: original }));
  await vi.advanceTimersByTimeAsync(1100);
  expect(messages).toEqual([]);
  expect(mem.files.get(path)).toBe(original);
});

it('一次性任务已记账，重载期间删除提示正在执行，重载等待开始事件结束并完成唯一一次投递', async () => {
  const { app, svc, host, messages, mem, handlers } = await boot();
  const remove = handlers.get('scheduler_remove_job')!;
  const gate = deferred();
  host.events.use.on('scheduler:job:start', () => gate.promise);
  svc.addJob({ ...basic, runAt: soon });
  await vi.advanceTimersByTimeAsync(1100);
  expect(JSON.parse(mem.files.get(path)!).jobs).toEqual([]);
  const change = app.plugins.reload(schedulerPlugin.name);
  await vi.advanceTimersByTimeAsync(10);
  const late = await svc.triggerJob(basic.name);
  const removed = svc.removeJob(basic.name);
  const reply = await remove({ name: basic.name }, toolContext({ sessionId: basic.sessionId }));
  gate.resolve();
  await change;
  expect({ late, removed }).toEqual({ late: false, removed: false });
  expect(JSON.parse(String(reply))).toEqual({ error: expect.stringContaining('正在执行') });
  expect(messages).toEqual(['first']);
});

it('固定间隔在首次投递阻塞时记下两个到点，释放后依次投递', async () => {
  const { svc, host, messages } = await boot();
  const gate = deferred();
  const started = vi.fn(() => gate.promise);
  host.events.use.on('scheduler:job:start', started);
  svc.addJob({ ...basic, interval: 5 });
  await vi.advanceTimersByTimeAsync(15100);
  expect(started).toHaveBeenCalledTimes(1);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(messages).toEqual(['first', 'first', 'first']);
});

it('非 owner 工具任务跨夏令时和重载仍按实际投递时间限频', async () => {
  vi.stubEnv('TZ', 'America/New_York');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { app, createPeriodic, messages } = await boot();
  vi.setSystemTime(new Date('2030-03-10T06:58:30Z'));
  await createPeriodic({ cron: '0,59 1,3 * * *' });
  await vi.advanceTimersByTimeAsync(32000);
  expect(messages).toEqual(['first']);
  await app.plugins.reload(schedulerPlugin.name);
  await vi.advanceTimersByTimeAsync(60000);
  expect(messages).toEqual(['first']);
  await vi.advanceTimersByTimeAsync(59 * 60000);
  expect(messages).toEqual(['first', 'first']);
});

it.each([
  [{ delaySeconds: -1 }, '「X 秒后执行一次」（delaySeconds）要大于 0，如 300 是 5 分钟后'],
  [{ delaySeconds: 0 }, '「X 秒后执行一次」（delaySeconds）要大于 0，如 300 是 5 分钟后'],
  [{ runAt: '2030-03-10T08:30:00' }, badRunAt],
  [{ runAt: '2030-03-10T8:30+08:00' }, badRunAt],
  [{ runAt: '2030-02-30T08:30+08:00' }, badRunAt],
  [{}, '必须填写其中之一'],
] as const)('工具拒收无效的单个调度参数 %j', async (fields, reason) => {
  const { handlers, svc } = await boot();
  const result = await handlers.get('scheduler_create_job')!(
    { ...basic, ...fields },
    toolContext({ sessionId: 'target' }),
  );
  expect(JSON.parse(String(result)).error).toContain(reason);
  expect(svc.getJobs()).toEqual([]);
});

it('首轮投递没有前次时间，零毫秒也能投递并作为限频起点', async () => {
  const { createPeriodic, svc, messages, host } = await boot();
  const started = vi.fn();
  host.events.use.on('scheduler:job:start', started);
  vi.setSystemTime(0);
  await createPeriodic();
  expect(await svc.triggerJob(basic.name)).toBe(true);
  expect(await svc.triggerJob(basic.name)).toBe(false);
  expect(messages).toEqual(['first']);
  expect(started.mock.calls).toEqual([[basic.name]]);
});

it('一次性任务即使存档带有周期投递时间也要投递一次并撤出存档', async () => {
  const job = { ...basic, runAt: soon, lastTrigger: now, people: [] };
  const { messages, mem } = await boot([], memoryStorage({ [path]: JSON.stringify({ jobs: [job], onceFired: {} }) }));
  await vi.advanceTimersByTimeAsync(1200);
  expect(messages).toEqual(['first']);
  expect(JSON.parse(mem.files.get(path)!).jobs).toEqual([]);
});

it('定时任务页把限频周期任务保存为一次性任务时不写入周期投递时间', async () => {
  const { createPeriodic, svc, mem, pages, messages } = await boot();
  await createPeriodic();
  await svc.triggerJob(basic.name);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(mem.files.get(path)!).jobs[0].lastTrigger).toBe(now);
  const { name, ...fields } = basic;
  expect((await pages.act('scheduler', 'editJob', { rowKey: name, input: { ...fields, runAt: soon } })).status).toBe(
    200,
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(mem.files.get(path)!).jobs[0]).not.toHaveProperty('lastTrigger');
  await vi.advanceTimersByTimeAsync(1200);
  expect(messages).toEqual(['first', 'first']);
});

it.each(['0', 1.5])('存档含无效投递时间 %j 时不启动任务', async lastTrigger => {
  const original = JSON.stringify({ jobs: [{ ...basic, interval: 5, lastTrigger }], onceFired: {} });
  const { svc, mem } = await boot([], memoryStorage({ [path]: original }));
  expect(svc.getJobs()).toEqual([]);
  expect(mem.files.get(path)).toBe(original);
});

it('页面的非法时区不能撤掉原任务', async () => {
  const { svc, pages, messages } = await boot();
  svc.addJob({ ...basic, interval: 5 });
  const result = await pages.act('scheduler', 'editJob', {
    rowKey: basic.name,
    input: { sessionId: basic.sessionId, content: 'second', cron: '@daily', timeZone: 'Mars/Olympus' },
  });
  expect(result.status).not.toBe(200);
  await vi.advanceTimersByTimeAsync(5001);
  expect(messages).toEqual(['first']);
});

it('工具任务以到点时刻起算，恰好满最短间隔时允许执行', async () => {
  const { createPeriodic, svc, messages } = await boot();
  await createPeriodic();
  await vi.advanceTimersByTimeAsync(1_199_999);
  expect(await svc.triggerJob(basic.name)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(messages).toEqual(['first', 'first']);
});

/** 开始事件的监听者花 1 毫秒：到点之后过了 1 毫秒才交出消息 */
function slowStart(host: Awaited<ReturnType<typeof boot>>['host']) {
  host.events.use.on('scheduler:job:start', () => new Promise<void>(resolve => setTimeout(resolve, 1)));
}

it.each([
  { interval: 600 },
  { cron: '*/10 * * * *' },
])('投递前多花的时间不算进限频：周期恰好等于最短间隔的工具任务 %j 每一轮按时投递', async schedule => {
  const { createPeriodic, host, messages } = await boot();
  slowStart(host);
  expect(JSON.parse(String(await createPeriodic(schedule)))).toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(3 * 600_000 + 100);
  expect(messages).toEqual(['first', 'first', 'first']);
});

it('cron 引擎有一轮比平常晚到几毫秒，下一轮照常投递', async () => {
  const { createPeriodic, messages } = await boot();
  expect(JSON.parse(String(await createPeriodic({ cron: '*/10 * * * *' })))).toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(599_000);
  // 拨快 5 毫秒：已排的计时器跟着推后，第一轮比平常晚 5 毫秒到，之后引擎按整分钟重排
  vi.setSystemTime(Date.now() + 5);
  await vi.advanceTimersByTimeAsync(2 * 600_000 + 1_100);
  expect(messages).toEqual(['first', 'first', 'first']);
});

it('固定间隔的计时器按整毫秒计时，比估的到点时刻早到 1 毫秒时这一轮与下一轮照常投递', async () => {
  const { createPeriodic, host, messages } = await boot();
  // 第一轮投递时把时钟拨回 1 毫秒：之后的计时器都比按这一轮到的时刻估出的到点时刻早到 1 毫秒
  const off = host.events.use.on('scheduler:job:start', () => {
    off();
    vi.setSystemTime(Date.now() - 1);
  });
  await createPeriodic();
  await vi.advanceTimersByTimeAsync(3 * 600_000 + 100);
  expect(messages).toEqual(['first', 'first', 'first']);
});

it('比最短间隔密的触发照旧被拒：最短间隔调大到 20 分钟后，每 10 分钟的工具任务隔一轮投一次', async () => {
  const { createPeriodic, app, host, messages } = await boot();
  slowStart(host);
  await createPeriodic();
  await app.plugins.reload(schedulerPlugin.name, { config: { jobs: [], limits: { minIntervalMinutes: 20 } } });
  await vi.advanceTimersByTimeAsync(6 * 600_000 + 100);
  expect(messages).toEqual(['first', 'first', 'first']);
});

it('限频跳过的积压触发不会留到下一轮长任务结束后补发', async () => {
  const { createPeriodic, svc, host, messages } = await boot();
  await createPeriodic();
  const gate = deferred();
  host.events.use.on('scheduler:job:start', () => gate.promise);
  const first = svc.triggerJob(basic.name);
  // 这一轮的开始事件拖了三个周期，积下三次到点
  await vi.advanceTimersByTimeAsync(1_800_000);
  gate.resolve();
  await first;
  await vi.advanceTimersByTimeAsync(0);
  // 结束时补发一次（距上一次到点已过了最短间隔），紧接着的一次不足最短间隔被跳过
  expect(messages).toEqual(['first', 'first']);
  vi.setSystemTime(Date.now() + 600000);
  // 下一轮投递耗时也达到最短间隔，期间没有新的计时器到点。
  host.events.use.on('inbound:message', () => {
    vi.setSystemTime(Date.now() + 600000);
  });
  await svc.triggerJob(basic.name);
  await vi.advanceTimersByTimeAsync(0);
  expect(messages).toEqual(['first', 'first', 'first']);
});

it('非 owner 建的周期任务在首轮前重载仍能执行', async () => {
  const { createPeriodic, app, messages } = await boot();
  await createPeriodic();
  await app.plugins.reload(schedulerPlugin.name);
  await vi.advanceTimersByTimeAsync(600000);
  expect(messages).toEqual(['first']);
});

it('手动投递时间无效的静态任务不写执行记录，重载后仍能执行动态任务', async () => {
  const { svc, app, messages, pages, mem } = await boot([{ ...basic, runAt: 'bad-date' }]);
  svc.addJob({ ...basic, name: 'other', content: 'second', interval: 5 });
  expect((await pages.act('scheduler', 'triggerJob', { rowKey: basic.name })).status).toBe(200);
  await app.plugins.reload(schedulerPlugin.name);
  expect(JSON.parse(mem.files.get(path)!).onceFired).toEqual({});
  await vi.advanceTimersByTimeAsync(5100);
  expect(messages).toEqual(['first', 'second']);
});

it('静态 @every 时区无效时不排程并提示，服务也拒收，有效时区照常运行', async () => {
  const invalid = { ...basic, cron: '@every 5s', timeZone: 'Asia/Shanghi' };
  const valid = { ...invalid, name: 'valid', content: 'second', timeZone: 'Asia/Shanghai' };
  const { svc, messages, pages } = await boot([invalid, valid]);
  expect(() => svc.addJob({ ...invalid, name: 'other' })).toThrow('无效时区 Asia/Shanghi');
  await vi.advanceTimersByTimeAsync(5100);
  expect(messages).toEqual(['second']);
  expect(svc.getJobs().find(job => job.name === basic.name)?.nextRun).toBe(0);
  expect(toSource(pages.notices())).toMatchObject([
    { id: 'unscheduled:probe', level: 'error', detail: expect.stringContaining('Asia/Shanghi') },
  ]);
});

it('服务拒绝带非法时区的 cron 新增和替换，固定间隔不受时区影响', async () => {
  const { svc, messages } = await boot();
  const invalid = { ...basic, cron: '@daily', timeZone: 'Mars/Olympus' };
  expect(() => svc.addJob(invalid)).toThrow('无效时区 Mars/Olympus');
  svc.addJob({ ...basic, interval: 5, timeZone: invalid.timeZone });
  expect(() => svc.setJob(invalid)).toThrow('无效时区 Mars/Olympus');
  await vi.advanceTimersByTimeAsync(5100);
  expect(messages).toEqual(['first']);
});

it.each(['写入期间', '开始事件中'])('改期后的静态任务在%s取消，恢复原配置不重发已执行的那次', async when => {
  const runAt = '2030-03-08T00:00:00Z';
  const onceFired = { [basic.name]: runAt };
  const mem = memoryStorage({ [path]: JSON.stringify({ jobs: [], onceFired }) });
  const { svc, app, messages, host } = await boot([{ ...basic, runAt: soon }], mem);
  if (when === '写入期间') {
    const gate = delayWrites(mem);
    const running = svc.triggerJob(basic.name);
    svc.removeJob(basic.name);
    gate.resolve();
    expect(await running).toBe(false);
  } else {
    const off = host.events.use.on('scheduler:job:start', () => {
      svc.removeJob(basic.name);
    });
    expect(await svc.triggerJob(basic.name)).toBe(false);
    off();
  }
  await vi.advanceTimersByTimeAsync(1);
  expect(JSON.parse(mem.files.get(path)!).onceFired).toEqual(onceFired);
  await app.plugins.reload(schedulerPlugin.name, { config: { jobs: [{ ...basic, runAt }] } });
  await vi.advanceTimersByTimeAsync(50);
  expect(messages).toEqual([]);
});

it('登记停用的带时区月任务用时少于一秒', async () => {
  const { svc } = await boot();
  const start = performance.now();
  svc.addJob({ ...basic, enabled: false, cron: '0 0 1 * *', timeZone: 'Asia/Shanghai' });
  expect(performance.now() - start).toBeLessThan(1000);
  expect(svc.getJobs()).toMatchObject([{ name: basic.name, enabled: false }]);
});

it.each(['写入期间', '开始事件中'])('静态任务记账%s永久删除目标时撤回本次记录，不影响其他记录', async when => {
  const mem = memoryStorage({ [path]: JSON.stringify({ jobs: [], onceFired: { other: soon } }) });
  const { app, svc, messages, host } = await boot([{ ...basic, sessionId: generatedId, runAt: soon }], mem);
  const remove = () => app.bind({ sessionManager }).sessionManager.use.deleteSession(generatedId);
  if (when === '开始事件中') {
    host.events.use.on('scheduler:job:start', async () => {
      await remove();
    });
    await vi.advanceTimersByTimeAsync(1100);
  } else {
    const gate = delayWrites(mem);
    const running = svc.triggerJob(basic.name);
    await remove();
    gate.resolve();
    expect(await running).toBe(false);
  }
  await app.plugins.reload(schedulerPlugin.name);
  expect(messages).toEqual([]);
  expect(JSON.parse(mem.files.get(path)!).onceFired).toEqual({ other: soon });
});

it.each(['写入期间', '开始事件中'])('动态任务在%s发现目标已换代，保留同名静态任务的执行记录', async when => {
  const onceFired = { [basic.name]: soon };
  const mem = memoryStorage({ [path]: JSON.stringify({ jobs: [], onceFired }) });
  const { app, svc, host, messages } = await boot([], mem);
  svc.addJob({ ...basic, runAt: soon });
  const sessions = host.services.use.get(sessionManager);
  if (!sessions) throw new Error('会话管理未激活');
  const generation = vi.spyOn(sessions, 'generationOf');
  if (when === '开始事件中') {
    host.events.use.on('scheduler:job:start', () => {
      generation.mockReturnValue(1);
    });
  }
  await vi.advanceTimersByTimeAsync(0);
  const write = vi.spyOn(mem.service, 'writeFile');
  const running = svc.triggerJob(basic.name);
  if (when === '写入期间') generation.mockReturnValue(1);
  expect(await running).toBe(false);
  await app.plugins.reload(schedulerPlugin.name);
  expect(messages).toEqual([]);
  // 记账移除动态任务和清理失效目标各写一次，不为同名静态任务另写。
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(mem.files.get(path) ?? '{}')).toEqual({ jobs: [], onceFired });
});

it.each([
  ['  ', '5', basic.name],
  [basic.name, '1e400', 'other'],
  [basic.name, '0', 'other'],
  [basic.name, '-1', 'other'],
])('存档中的任务名为 %j、间隔为 %s 时拒读并保留原文件', async (name, interval, nextName) => {
  const raw = JSON.stringify({ jobs: [{ ...basic, name, interval: 12345 }], onceFired: {} }).replace('12345', interval);
  const { app, svc, mem, pages } = await boot([], memoryStorage({ [path]: raw }));
  expect(svc.getJobs()).toEqual([]);
  expect(pages.notices().map(n => n.id)).toContain('jobs-load');
  svc.addJob({ ...basic, name: nextName, interval: 5 });
  await app.plugins.reload(schedulerPlugin.name);
  expect(mem.files.get(path)).toBe(raw);
});

it.each(['pause', 'resume'])('工具 %s 和页面区分任务不存在、未启用与一次性任务，不影响其他任务', async action => {
  const { handlers, pages, svc } = await boot([
    { ...basic, name: 'off', enabled: false, interval: 60 },
    { ...basic, name: 'once', runAt: soon },
  ]);
  const paused = action === 'resume';
  svc.addJob({ ...basic, interval: 5, paused });
  const verb = action === 'pause' ? '暂停' : '恢复';
  for (const [name, reason] of [
    ['absent', '任务不存在'],
    ['off', '任务未启用'],
    ['once', '一次性任务'],
  ]) {
    const message = `${reason}，不能${verb}`;
    const result = await handlers.get(`scheduler_${action}_job`)!({ name }, toolContext({ sessionId: 's' }));
    expect(JSON.parse(String(result))).toEqual({ error: message });
    expect(svc.getJobs().find(job => job.name === basic.name)?.paused).toBe(paused);
    expect(toSource(await pages.act('scheduler', `${action}Job`, { rowKey: name }))).toMatchObject({
      body: { error: message },
    });
  }
});

it('删除工具找不到任务时说明原因并保留其他任务的状态', async () => {
  const { svc, handlers } = await boot();
  svc.addJob({ ...basic, interval: 5 });
  const result = await handlers.get('scheduler_remove_job')!({ name: 'missing' }, toolContext({ sessionId: 's' }));
  expect(JSON.parse(String(result))).toEqual({ error: '任务不存在' });
  expect(svc.getJobs()).toMatchObject([{ name: basic.name, paused: false }]);
});

it('手动重跑已完成的静态任务时删除目标，保留上一次投递的记录', async () => {
  const { app, host, svc, mem, messages } = await boot([{ ...basic, sessionId: generatedId, runAt: soon }]);
  expect(await svc.triggerJob(basic.name)).toBe(true);
  const write = vi.spyOn(mem.service, 'writeFile');
  host.events.use.on('scheduler:job:start', async () => {
    await app.bind({ sessionManager }).sessionManager.use.deleteSession(generatedId);
  });
  expect(await svc.triggerJob(basic.name)).toBe(false);
  await app.plugins.reload(schedulerPlugin.name);
  expect(messages).toEqual(['first']);
  expect(write).not.toHaveBeenCalled();
  expect(JSON.parse(mem.files.get(path)!).onceFired).toEqual({ [basic.name]: soon });
});

it('服务按固定间隔调度 @every，保留调用方传入的表达式', async () => {
  const { svc, messages } = await boot();
  const input = { ...basic, cron: '@every 5s' };
  svc.addJob(input);
  expect(input.cron).toBe('@every 5s');
  expect(svc.getJobs()[0]).toMatchObject({ cron: undefined, interval: 5, nextRun: now + 5000 });
  await vi.advanceTimersByTimeAsync(5100);
  expect(messages).toEqual(['first']);
});
