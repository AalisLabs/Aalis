import { storage } from '@aalis/api-storage';
import { tools } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import { App, provide, services } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { originTurnOf } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import { Bus } from '../../packages/plugin-events/src/index.js';
import schedulerPlugin, { type SchedulerService, scheduler } from '../../packages/plugin-scheduler/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { mkConfig, noFileStorage } from '../fixtures/authority.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { provideSchedulerDeps } from '../fixtures/scheduler.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// scheduler 触发时代谁执行：任务存的是建它那一轮的人（`平台:账号` 的名单），触发时消息带这份名单，那一轮的等级与权限组按
// 名单里各人此刻的现查。owner 只能来自显式来源，绝不能由「字段缺失」推断：
//   - 触发路径不为空名单发明身份：`webui:console` 是 authority 的 owner 快速通道，补上它就是提权；
//   - 持久化文件里没有名单的任务按匿名载入（升级前的老任务与写坏的同形），补 owner 同样是提权；
//   - 反向：静态 YAML 任务不写名单**应当**是 owner——能写配置文件的人本就是 owner，把它一起降权会让现有定时任务静默失效；
//     写 `[]` 即匿名。
// 执行任务时只发任务开始、那条消息与任务完成三个事件。
// ════════════════════════════════════════════════════════════

type People = IncomingMessage['people'];

/** 启动一个装了 scheduler 的实例，触发指定任务，返回它发出的 inbound:message 上的名单。 */
async function peopleOfTriggeredJob(
  schedulerConfig: Record<string, unknown>,
  setup?: (svc: SchedulerService) => void,
  jobName = 'j',
  storageSeed?: Record<string, string>,
): Promise<{ people: People; emitted: boolean }> {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  const host = app.bind({ provide, services, events });
  // 内存 storage 必需而非锦上添花：没有它，`loadDynamicJobs` 的 `readFile` 必抛并被内层 catch 吞成 `[]`，
  // 持久化往返那条分支在整个测试集里一次都不会执行
  host.provide.use(storage, memoryStorage(storageSeed).service as never);
  await provideSchedulerDeps(app);
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(cronEnginePlugin, {});
  await app.plugins.register(schedulerPlugin, schedulerConfig);

  let people: People;
  let emitted = false;
  host.events.use.on('inbound:message', msg => {
    emitted = true;
    people = msg.people;
  });

  const svc = host.services.use.get(scheduler);
  expect(svc, 'scheduler 服务未注册').toBeDefined();
  setup?.(svc as SchedulerService);
  await (svc as SchedulerService).triggerJob(jobName);
  await app.stop();
  return { people, emitted };
}

const baseJob = { name: 'j', interval: 3600, content: 'x', sessionId: 'internal', platform: 'internal', enabled: true };
const MEMBER = { platform: 'onebot', userId: '10001' };

describe('scheduler 的名单不得由缺省推断出 owner', () => {
  it('动态建任务时名单为空（匿名）→ 触发时消息带空名单，不得回填 webui:console', async () => {
    const { people, emitted } = await peopleOfTriggeredJob({ jobs: [] }, svc => svc.addJob({ ...baseJob, people: [] }));
    expect(emitted, '任务未触发，本用例没测到东西').toBe(true);
    expect(
      people,
      `匿名创建者被回填成 ${JSON.stringify(people)}；若为 webui:console 即 owner 快速通道，构成提权`,
    ).toEqual([]);
  });

  it('经服务建任务时不给名单，或名单有一项拆不开 → 触发时空名单（匿名），不补 owner、不丢掉那一项', async () => {
    for (const people of [undefined, ['onebot:10001', 'nocolon']]) {
      const triggered = await peopleOfTriggeredJob({ jobs: [] }, svc => svc.addJob({ ...baseJob, people }));
      expect(triggered.emitted, '任务未触发，本用例没测到东西').toBe(true);
      expect(triggered.people, JSON.stringify(people)).toEqual([]);
    }
  });

  it('动态建任务时带名单 → 原样透传（权限跟这几个人走）', async () => {
    const { people } = await peopleOfTriggeredJob({ jobs: [] }, svc =>
      svc.addJob({ ...baseJob, people: ['onebot:10001', 'zz-platform:a:b'] }),
    );
    expect(people).toEqual([MEMBER, { platform: 'zz-platform', userId: 'a:b' }]);
  });

  it('静态 YAML 任务不写名单 → 仍是 owner（能写配置文件的人本就是 owner）', async () => {
    const { people } = await peopleOfTriggeredJob({ jobs: [{ name: 'j', interval: 3600, content: 'x' }] });
    expect(people).toEqual([{ platform: 'webui', userId: 'console' }]);
  });

  it('静态 YAML 任务写 [] → 匿名', async () => {
    const { people } = await peopleOfTriggeredJob({ jobs: [{ name: 'j', interval: 3600, content: 'x', people: [] }] });
    expect(people).toEqual([]);
  });

  it('静态 YAML 任务显式写了名单 → 用其值（可降权）', async () => {
    const { people } = await peopleOfTriggeredJob({
      jobs: [{ name: 'j', interval: 3600, content: 'x', people: ['onebot:10001'] }],
    });
    expect(people).toEqual([MEMBER]);
  });

  it('静态 YAML 任务的名单写成不是列表 → 拒绝激活，不按「不写」补成 owner', async () => {
    for (const bad of ['onebot:10001', true, { platform: 'onebot', userId: '10001' }]) {
      const app = new App({ logger: silentLogger() });
      provideEvents(app);
      try {
        app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
        await provideSchedulerDeps(app);
        await app.plugins.register(toolsPlugin, {});
        await app.plugins.register(cronEnginePlugin, {});
        await app.plugins.register(schedulerPlugin, {
          jobs: [{ name: 'j', interval: 3600, content: 'x', people: bad }],
        });
        await pluginsSettled(app);
        const entry = app.plugins.getPlugin(schedulerPlugin.name);
        expect(entry?.state, JSON.stringify(bad)).toBe('error');
        expect(summarizeError(entry?.failure)).toContain('people');
      } finally {
        await app.stop();
      }
    }
  });

  it('持久化里没有名单的任务（升级前的老任务）→ 载回来是匿名，不得补 owner；写坏的同样', async () => {
    for (const extra of [{}, { people: 'onebot:10001' }, { people: ['10001'] }]) {
      const persisted = JSON.stringify({
        jobs: [{ ...baseJob, ...extra }],
        onceFired: {},
      });
      const { people, emitted } = await peopleOfTriggeredJob({ jobs: [] }, undefined, 'j', {
        'data:/scheduler-jobs.json': persisted,
      });
      expect(emitted, '持久化任务没被载入，本用例没测到东西').toBe(true);
      expect(people, `创建者未知的持久化任务被补成 ${JSON.stringify(people)}；未知不等于 owner`).toEqual([]);
    }
  });

  it('持久化里带名单的任务：载回来照用', async () => {
    const persisted = JSON.stringify({ jobs: [{ ...baseJob, people: ['onebot:10001'] }], onceFired: {} });
    const { people } = await peopleOfTriggeredJob({ jobs: [] }, undefined, 'j', {
      'data:/scheduler-jobs.json': persisted,
    });
    expect(people).toEqual([MEMBER]);
  });
});

// ════════════════════════════════════════════════════════════
// 静态任务的名单写错（有一项没有冒号、平台或账号为空）是配置错误：这条任务不载入，WebUI 出一条错误提示，不补成 owner（写名单
// 通常是为了降权，补成 owner 与作者意图相反）。配置文件里写了的名字照旧归配置文件：持久化里同名的动态任务不顶上来，经服务与
// 工具也建不了同名的任务。
// ════════════════════════════════════════════════════════════

describe('静态任务的名单写错：不载入，提示去改配置', () => {
  async function start(storageSeed?: Record<string, string>) {
    const app = new App({ logger: silentLogger() });
    provideEvents(app);
    const host = app.bind({ provide, services });
    host.provide.use(storage, memoryStorage(storageSeed).service as never);
    const pages = pageHost();
    host.provide.use(webuiServer, pages.service);
    await provideSchedulerDeps(app);
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(schedulerPlugin, {
      jobs: [
        { name: 'nocolon', interval: 3600, content: 'x', people: ['onebot:1', '<占位账号>'] },
        { name: 'noplatform', interval: 3600, content: 'x', people: [':10001'] },
        { name: 'noaccount', interval: 3600, content: 'x', people: ['onebot:'] },
        { name: 'ok', interval: 3600, content: 'x' },
      ],
    });
    return { app, pages, svc: host.services.use.get(scheduler), toolSvc: host.services.use.get(tools) };
  }

  it('插件照常激活，名单写错的不在任务表里，各出一条错误提示去改配置文件', async () => {
    const { app, pages, svc } = await start();
    try {
      expect(app.plugins.getPlugin(schedulerPlugin.name)?.state).toBe('active');
      expect(svc?.getJobs().map(job => job.name)).toEqual(['ok']);
      expect(pages.notices()).toEqual([
        expect.objectContaining({ id: 'unscheduled:nocolon', level: 'error', open: 'config' }),
        expect.objectContaining({ id: 'unscheduled:noplatform', level: 'error', open: 'config' }),
        expect.objectContaining({ id: 'unscheduled:noaccount', level: 'error', open: 'config' }),
      ]);
    } finally {
      await app.stop();
    }
  });

  it('经服务与 scheduler_create_job 建同名的任务：报来自配置文件，不载入，提示还在', async () => {
    const { app, pages, svc, toolSvc } = await start();
    try {
      if (!svc || !toolSvc) throw new Error('scheduler 或 tools 服务未注册');
      expect(() => svc.addJob({ ...baseJob, name: 'nocolon', content: 'z', people: [] })).toThrow('来自配置文件');
      toolSvc.setExecutionGuard(async () => ({ ok: true }));
      const res = await toolSvc.execute(
        'scheduler_create_job',
        { name: 'nocolon', interval: 3600, content: 'z' },
        { sessionId: 'internal', platform: 'onebot', people: [{ platform: 'onebot', userId: '30001' }] },
      );
      expect(JSON.parse(res.content).error).toContain('来自配置文件');
      expect(svc.getJobs().map(job => job.name)).toEqual(['ok']);
      expect(pages.notices().map(notice => notice.id)).toEqual([
        'unscheduled:nocolon',
        'unscheduled:noplatform',
        'unscheduled:noaccount',
      ]);
    } finally {
      await app.stop();
    }
  });

  it('持久化里同名的动态任务也不载入', async () => {
    const persisted = JSON.stringify({
      jobs: [{ ...baseJob, name: 'nocolon', content: 'y', people: [] }],
      onceFired: {},
    });
    const { app, svc } = await start({ 'data:/scheduler-jobs.json': persisted });
    try {
      expect(svc?.getJobs().map(job => job.name)).toEqual(['ok']);
    } finally {
      await app.stop();
    }
  });
});

// ════════════════════════════════════════════════════════════
// 建任务存的是这次调用那一轮的人（工具调用上下文的 people）；空名单即匿名。
// ════════════════════════════════════════════════════════════

describe('scheduler_create_job 存这次调用那一轮的人', () => {
  /** 以这一轮的人调 scheduler_create_job（守卫放行），触发建好的任务，回它发出的消息 */
  async function triggeredBy(people: Array<{ platform: string; userId: string }>) {
    const app = new App({ logger: silentLogger() });
    provideEvents(app);
    const host = app.bind({ provide, services, events });
    host.provide.use(storage, memoryStorage().service as never);
    await provideSchedulerDeps(app);
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(schedulerPlugin, { jobs: [] });
    const toolSvc = host.services.use.get(tools);
    if (!toolSvc) throw new Error('tools 服务未注册');
    toolSvc.setExecutionGuard(async () => ({ ok: true }));
    const res = await toolSvc.execute(
      'scheduler_create_job',
      { name: 'j', delaySeconds: 600, content: '<提醒内容>' },
      { sessionId: 'internal', platform: 'onebot', people },
    );
    expect(JSON.parse(res.content)).toMatchObject({ ok: true });
    let triggered: IncomingMessage | undefined;
    host.events.use.on('inbound:message', msg => {
      triggered = msg;
    });
    await host.services.use.get(scheduler)?.triggerJob('j');
    await app.stop();
    if (!triggered) throw new Error('任务没有触发');
    return triggered;
  }

  it('一个人的一轮：存他', async () => {
    const member = { platform: 'onebot', userId: '30001' };
    expect((await triggeredBy([member])).people).toEqual([member]);
  });

  it('没有人的一轮：按匿名存，触发时空名单', async () => {
    expect((await triggeredBy([])).people).toEqual([]);
  });

  it('几个人的一轮（owner 批过）：存两人的名单，触发时消息带这份名单；建完把乙降级，触发那一轮按乙此刻的等级判', async () => {
    const A = { platform: 'onebot', userId: '30001' };
    const B = { platform: 'onebot', userId: '30002' };
    const manager = new AuthorityManager(mkConfig(), silentLogger(), noFileStorage);
    manager.setUserLevel(A, 1);
    manager.setUserLevel(B, 1);
    const message = await triggeredBy([A, B]);
    expect(message.people).toEqual([A, B]);
    manager.setUserLevel(B, 0);
    expect(toSource(manager.authorize(originTurnOf([message]).people, { capability: 'tool:x', level: 1 }))).toContain(
      '需等级 1（当前 0）',
    );
  });
});

describe('执行任务发的事件', () => {
  it('只发任务开始、那条消息与任务完成，不另广播通用的触发事件', async () => {
    const app = new App({ logger: silentLogger() });
    const bus = new Bus(app.logger);
    const emitted: string[] = [];
    const emit = bus.emit.bind(bus);
    bus.emit = ((name: string, ...args: never[]) => {
      emitted.push(name);
      return emit(name as never, ...args);
    }) as typeof bus.emit;
    app.bind({ provide }).provide.use(events, bus);
    app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
    await provideSchedulerDeps(app);
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(schedulerPlugin, { jobs: [] });
    const svc = app.bind({ services }).services.use.get(scheduler) as SchedulerService;
    svc.addJob({ ...baseJob, people: [] });
    emitted.length = 0;
    await svc.triggerJob('j');
    await app.stop();
    expect(emitted.filter(name => !name.startsWith('tool:'))).toEqual([
      'scheduler:job:start',
      'inbound:message',
      'scheduler:job:done',
    ]);
  });
});
