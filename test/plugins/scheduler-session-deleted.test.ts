import { afterEach, describe, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import schedulerPlugin, { scheduler } from '../../packages/plugin-scheduler/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, type LogEntry, LogHub } from '../../packages/schema-log/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { storedRoom } from '../fixtures/rooms.js';
import { provideSchedulerAgent, provideSchedulerDeps } from '../fixtures/scheduler.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 会话管理删除会话时叫停指向它的动态任务，调度器从任务表与存档中删除这些任务。子会话跟随父会话删除时同样处理。
// 调度器停用期间错过删除时，激活时按 targetGeneration 与目标会话的删除次数核对。即使会话按固定 ID 重建，动态任务也会被清掉。
// 调度器到点和立即执行前再次核对，发现目标已删除就跳过投递并清掉动态任务，其他会话的任务不受影响。
// 配置任务只按目标会话是否永久删除判断。永久删除时不执行、不记账，调度器提示修改配置，并拒绝指向该会话的新建与修改。
// 按固定 ID 建档的会话可以重建，配置任务照常执行。未建档或会话管理不在时也照常执行。
// 真插件：会话管理（会话表里预置两个群的房间与一个网页新建的会话连同它的子会话，记录都带着 idGenerated）、工具注册表与定时任务；
// cron-engine 是替身，tick() 让订阅着的一齐到点。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const OTHER = 'onebot:10000:group:20002';
/** 按固定 id 建档的本机会话 */
const LOCAL = 'zz-local';
/** 网页新建的会话与它的子会话：id 由会话管理给 */
const WEB = 'session-0000aaaa';
const CHILD = 'session-0000bbbb';
/** 预置的 id 由会话管理给的会话记录 */
const generated = (id: string, fields: Record<string, unknown>) => ({
  id,
  children: [],
  status: 'waiting',
  createdAt: 1,
  updatedAt: 1,
  idGenerated: true,
  ...fields,
});
const JOBS = 'data:/scheduler-jobs.json';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** cron-engine 的替身：订阅记下回调，撤订时删掉；tick() 让此刻订阅着的一齐到点 */
function cronDouble() {
  const subscribed = new Set<() => void>();
  return {
    service: {
      subscribe(_expr: string, fire: () => void) {
        subscribed.add(fire);
        return () => void subscribed.delete(fire);
      },
      validate: () => ({ ok: true }),
      nextFireTime: () => null,
    },
    tick() {
      for (const fire of [...subscribed]) fire();
    },
  };
}

/** 动态任务：经服务建，执行身份是 owner */
const dynamic = (name: string, sessionId: string) => ({
  name,
  cron: '0 9 * * *',
  sessionId,
  platform: 'onebot',
  content: '<提醒内容>',
  enabled: true,
  people: ['webui:console'],
});

/** 配置文件里的任务 */
const fromConfig = (name: string, sessionId: string, extra: Record<string, unknown> = {}) => ({
  name,
  cron: '0 9 * * *',
  sessionId,
  platform: 'onebot',
  content: '<提醒内容>',
  ...extra,
});

/**
 * withSessionManager 为 false 时不装会话管理；persisted 是激活之前持久化文件里已有的动态任务，deletions 是会话管理记下的各会话
 * 删过的次数；unreadable 时记忆后端读不出会话表（见 {@link bootUnread}）
 */
async function boot(
  jobs: unknown[] = [],
  {
    withSessionManager = true,
    persisted,
    deletions = {},
    unreadable = false,
  }: {
    withSessionManager?: boolean;
    persisted?: unknown[];
    deletions?: Record<string, number>;
    unreadable?: boolean;
  } = {},
) {
  const hub = new LogHub();
  const logs: LogEntry[] = [];
  const off = hub.onEntry(entry => void logs.push(entry));
  const app = new App({ logger: new DefaultLogger('app', 'info', hub) });
  const pages = pageHost();
  cleanups.push(async () => {
    await app.stop();
    pages.dispose();
    off();
  });
  await registerHubs(app);
  const host = app.bind({ provide, services, sessionManager, events, contributions });
  const store = memoryStorage(persisted ? { [JOBS]: JSON.stringify({ jobs: persisted, onceFired: {} }) } : {});
  host.provide.use(storage, store.service as never);
  const mem = fakeMemory({
    [ROOM]: generated(ROOM, storedRoom(ROOM)),
    [OTHER]: generated(OTHER, storedRoom(OTHER)),
    [WEB]: generated(WEB, { createdFrom: 'webui', children: [CHILD] }),
    [CHILD]: generated(CHILD, { parentId: WEB }),
  });
  await mem.commitMetadata(
    Object.entries(deletions).map(([key, times]) => ({
      op: 'put',
      namespace: 'sessions-deletions',
      key,
      data: { times },
    })),
  );
  const listing = unreadable && vi.spyOn(mem, 'listMetadata').mockRejectedValue(new Error('<连不上>'));
  host.provide.use(memory, mem as never);
  // agent 的替身：定时任务必需它；会话管理删会话时经它的 clearing 按住这个会话，替身直接清
  provideSchedulerAgent(host.provide.use);
  const cron = cronDouble();
  host.provide.use(cronEngine, cron.service as never);
  host.provide.use(webuiServer, pages.service);
  await provideSchedulerDeps(app, { agent: false });
  await app.plugins.register(toolsPlugin, {});
  if (withSessionManager) await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(schedulerPlugin, { jobs });
  const started: string[] = [];
  host.events.use.on('scheduler:job:start', name => void started.push(name));
  const svc = () => {
    const found = host.services.use.get(scheduler);
    if (!found) throw new Error('scheduler 服务未注册');
    return found;
  };
  return {
    app,
    sm: () => host.sessionManager.use,
    /** 会话表读得出了：等会话管理再读一次 */
    async readable() {
      if (listing) listing.mockRestore();
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(host.sessionManager.use.getSession(ROOM)).toBeDefined());
    },
    /** 会话管理换到另一个记忆后端（优先级更高的一家上线） */
    switchMemory: (mem: ReturnType<typeof fakeMemory>) =>
      host.provide.use(memory, mem as never, { priority: 10, entryId: 'memory-preferred' }),
    svc,
    pages,
    started,
    jobs: () =>
      svc()
        .getJobs()
        .map(job => job.name),
    /** 持久化文件里的动态任务名 */
    persisted: () =>
      (JSON.parse(store.files.get(JOBS) ?? '{"jobs":[]}').jobs as Array<{ name: string }>).map(j => j.name),
    /** 持久化文件里的动态任务记下的目标会话删过的次数：任务名 → 次数 */
    targetGenerations: () =>
      Object.fromEntries(
        (
          JSON.parse(store.files.get(JOBS) ?? '{"jobs":[]}').jobs as Array<{ name: string; targetGeneration: unknown }>
        ).map(j => [j.name, j.targetGeneration]),
      ),
    /** 定时任务登记的会话名下的事（session:holdings） */
    holdings: () => {
      const found = host.contributions.use
        .collect('session:holdings')
        .find(handle => handle.key.startsWith(`${schedulerPlugin.name}/`));
      if (!found) throw new Error('定时任务没有登记 session:holdings');
      return found.spec;
    },
    /** 持久化文件里配置文件中一次性任务的执行记录 */
    onceFired: () => JSON.parse(store.files.get(JOBS) ?? '{"onceFired":{}}').onceFired as Record<string, string>,
    infos: () => logs.filter(entry => entry.level === 'info').map(entry => entry.message),
    /** 在会话 OTHER 的回合里调 scheduler_create_job（确认放行），回解析后的回执 */
    async createByTool(args: Record<string, unknown>) {
      const toolSvc = host.services.use.get(tools);
      if (!toolSvc) throw new Error('tools 服务未注册');
      toolSvc.setExecutionGuard(async () => ({ ok: true }));
      const res = await toolSvc.execute(
        'scheduler_create_job',
        { cron: '0 9 * * *', content: '<提醒内容>', ...args },
        toolRequest({ sessionId: OTHER, platform: 'onebot' }),
      );
      return JSON.parse(res.content) as Record<string, unknown>;
    },
    /** scheduler_list_jobs 列出的任务 */
    async listByTool() {
      const toolSvc = host.services.use.get(tools);
      if (!toolSvc) throw new Error('tools 服务未注册');
      toolSvc.setExecutionGuard(async () => ({ ok: true }));
      const res = await toolSvc.execute(
        'scheduler_list_jobs',
        {},
        toolRequest({ sessionId: OTHER, platform: 'onebot' }),
      );
      return JSON.parse(res.content).jobs as Array<Record<string, unknown>>;
    },
    /** 不经会话管理发一次删除事件 */
    emitDeleted: (sessionId: string) => host.events.use.emit('session:deleted', sessionId),
    /** 订阅着的 cron 任务一齐到点，等执行的开头跑完 */
    async tick() {
      cron.tick();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

describe('会话删掉时删掉指着它的动态任务', () => {
  it('删掉群的会话：指着它的动态任务停掉计时、从任务表与持久化文件里删掉，页面重取，记一条 info；指着别的会话的照常', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('to-room', ROOM));
    t.svc().addJob(dynamic('to-other', OTHER));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-room', 'to-other']));
    const invalidated = t.pages.invalidations.length;

    await t.sm().deleteSession(ROOM);

    expect(t.jobs()).toEqual(['to-other']);
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-other']));
    expect(t.pages.invalidations.length, '任务表变了，页面要重取').toBeGreaterThan(invalidated);
    expect(t.infos()).toContain(`会话 ${ROOM} 已删除，删掉它的 1 个定时任务`);
    await t.tick();
    expect(t.started, '删掉的任务的 cron 订阅已撤').toEqual(['to-other']);
  });

  it('子会话随父会话删掉：指着子会话的任务同样删掉', async () => {
    const t = await boot();
    const child = await t.sm().createChildSession(ROOM);
    const grandchild = await t.sm().createChildSession(child.id);
    t.svc().addJob(dynamic('to-child', child.id));
    t.svc().addJob(dynamic('to-grandchild', grandchild.id));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-child', 'to-grandchild']));

    await t.sm().deleteSession(ROOM);

    expect(t.jobs()).toEqual([]);
    await vi.waitFor(() => expect(t.persisted()).toEqual([]));
  });

  it('按固定 id 建档的本机会话删掉：指着它的动态任务同样删掉（不算删过，之后照常补建，任务不留着）', async () => {
    const t = await boot();
    await t.sm().ensureSession(LOCAL);
    t.svc().addJob(dynamic('to-local', LOCAL));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-local']));

    await t.sm().deleteSession(LOCAL);

    expect(t.sm().isRetired(LOCAL)).toBe(false);
    expect(t.jobs()).toEqual([]);
    await vi.waitFor(() => expect(t.persisted()).toEqual([]));
    expect(t.infos()).toContain(`会话 ${LOCAL} 已删除，删掉它的 1 个定时任务`);
  });

  it('删别的会话不动它；没有任务指着的会话删掉时不记日志', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('to-room', ROOM));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-room']));

    await t.sm().deleteSession(OTHER);

    expect(t.jobs()).toEqual(['to-room']);
    expect(t.infos().filter(line => line.includes('个定时任务'))).toEqual([]);
    await t.tick();
    expect(t.started).toEqual(['to-room']);
  });
});

describe('配置文件里的任务：目标会话删掉之后不执行、标出原因', () => {
  it('到点不执行、立即执行回原因，任务照样列着，提示指向配置；指着别的会话的照常；停用的不提示', async () => {
    const t = await boot([
      fromConfig('daily', ROOM),
      fromConfig('other', OTHER),
      fromConfig('off', ROOM, { enabled: false }),
    ]);

    await t.sm().deleteSession(ROOM);
    await t.tick();

    expect(t.started).toEqual(['other']);
    expect(t.jobs(), '配置文件不动，任务照样列着').toEqual(['daily', 'other', 'off']);
    expect(toSource(t.pages.notices())).toEqual([
      expect.objectContaining({
        id: 'target-deleted:daily',
        level: 'error',
        title: '定时任务「daily」的目标会话已删除，不会运行',
        detail: expect.stringContaining(ROOM),
        open: 'config',
      }),
    ]);
    expect(toSource(await t.pages.act('scheduler', 'triggerJob', { rowKey: 'daily' }))).toEqual({
      status: 500,
      body: { error: '任务 daily 的目标会话已删除，这次没有执行' },
    });
    expect(t.started).toEqual(['other']);
    expect(t.svc().getJobs()).toContainEqual(expect.objectContaining({ name: 'daily', runCount: 0 }));
  });

  it('定时任务页的状态写目标会话已删除，不出下次执行与「暂停」，scheduler_list_jobs 带上原因，停用的不带；找回目标会话后恢复。两次页面都重取', async () => {
    const hourly = { cron: undefined, interval: 3600 };
    const t = await boot([fromConfig('hourly', ROOM, hourly), fromConfig('off', ROOM, { ...hourly, enabled: false })]);
    const row = async () => toSource((await t.pages.data<Array<Record<string, unknown>>>('scheduler', 'jobs'))[0]);
    const reasons = async () => (await t.listByTool()).map(job => [job.name, job.unscheduled]);
    const ready = { status: { text: '就绪' }, nextRun: expect.any(Number), pausable: true };
    const scheduled = [
      ['hourly', undefined],
      ['off', undefined],
    ];
    expect(await row()).toMatchObject(ready);
    expect(await reasons()).toEqual(scheduled);

    let invalidated = t.pages.invalidations.length;
    await t.sm().deleteSession(ROOM);
    expect(t.pages.invalidations.length).toBeGreaterThan(invalidated);
    const deleted = await row();
    expect(deleted).toMatchObject({ status: { text: '目标会话已删除', state: 'attention' }, pausable: false });
    expect(deleted.nextRun).toBeUndefined();
    expect(await reasons()).toEqual([
      ['hourly', '目标会话已删除'],
      ['off', undefined],
    ]);
    // 之后再问到同一个答案：提示已在，页面不再重取
    invalidated = t.pages.invalidations.length;
    await t.pages.act('scheduler', 'triggerJob', { rowKey: 'hourly' });
    expect(t.pages.invalidations.length).toBe(invalidated);

    t.switchMemory(fakeMemory({ [ROOM]: generated(ROOM, storedRoom(ROOM)) }));
    await pluginsSettled(t.app);
    invalidated = t.pages.invalidations.length;
    expect(await t.app.plugins.reload(sessionManagerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);
    expect(t.pages.invalidations.length).toBeGreaterThan(invalidated);
    expect(await row()).toMatchObject(ready);
    expect(await reasons()).toEqual(scheduled);
  });

  it('在定时任务页删掉这条任务时提示一并撤回', async () => {
    const t = await boot([fromConfig('daily', ROOM)]);
    await t.sm().deleteSession(ROOM);
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-deleted:daily']);

    expect(t.svc().removeJob('daily')).toBe(true);

    expect(t.pages.notices()).toEqual([]);
  });

  it('按固定 id 建档的本机会话删掉之后照常补建，不算删过：不提示、照常执行，补建之后与本插件重载之后也照常执行', async () => {
    const t = await boot([fromConfig('local', LOCAL)]);
    await t.sm().ensureSession(LOCAL);

    await t.sm().deleteSession(LOCAL);
    expect(t.pages.notices()).toEqual([]);
    await t.tick();
    expect(t.started).toEqual(['local']);

    await t.sm().ensureSession(LOCAL);
    await t.tick();
    expect(t.started).toEqual(['local', 'local']);

    expect(await t.app.plugins.reload(schedulerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);
    expect(t.pages.notices()).toEqual([]);
    await t.tick();
    expect(t.started).toEqual(['local', 'local', 'local']);
  });

  it('一次性任务到点时目标会话已删除：不执行，也不记为执行过（之后激活时与停机时错过的一样补一次）', async () => {
    // 假的定时器与时钟：到点在删会话之后，不受激活快慢影响
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const runAt = new Date(Date.now() + 60_000).toISOString();
    const t = await boot([{ name: 'once', runAt, sessionId: ROOM, platform: 'onebot', content: '<提醒内容>' }]);

    await t.sm().deleteSession(ROOM);
    await vi.advanceTimersByTimeAsync(61_000);

    expect(t.started).toEqual([]);
    expect(t.onceFired()).toEqual({});
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-deleted:once']);
  });

  it('目标会话从没建过档的照常执行（会话表里没有它不算删掉）', async () => {
    const t = await boot([fromConfig('fixed', LOCAL)]);
    await t.tick();
    expect(t.started).toEqual(['fixed']);
    expect(t.pages.notices()).toEqual([]);
  });

  it('换后端找回目标会话后撤回提示并照常执行，再次删除会话时重新提示', async () => {
    const t = await boot([fromConfig('daily', ROOM)]);
    await t.sm().deleteSession(ROOM);
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-deleted:daily']);

    t.switchMemory(fakeMemory({ [ROOM]: generated(ROOM, storedRoom(ROOM)) }));
    await pluginsSettled(t.app);
    await vi.waitFor(() => expect(t.sm().isRetired(ROOM)).toBe(false));
    await t.tick();

    expect(t.started).toEqual(['daily']);
    expect(t.pages.notices()).toEqual([]);
    await t.sm().deleteSession(ROOM);
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-deleted:daily']);
  });

  it('本插件重载之后：指着删过的会话的照样提示、到点与立即执行都不执行', async () => {
    const t = await boot([fromConfig('daily', ROOM), fromConfig('other', OTHER)]);
    await t.sm().deleteSession(ROOM);

    expect(await t.app.plugins.reload(schedulerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);

    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-deleted:daily']);
    await t.tick();
    expect(t.started).toEqual(['other']);
    expect(toSource(await t.pages.act('scheduler', 'triggerJob', { rowKey: 'daily' }))).toEqual({
      status: 500,
      body: { error: '任务 daily 的目标会话已删除，这次没有执行' },
    });
    expect(t.started).toEqual(['other']);
  });

  it('目标是网页新建的会话：删掉之后、会话管理重载之后都不执行，照样提示', async () => {
    const t = await boot([fromConfig('web', WEB), fromConfig('other', OTHER)]);
    await t.sm().deleteSession(WEB);
    await t.tick();
    expect(t.started).toEqual(['other']);

    expect(await t.app.plugins.reload(sessionManagerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);

    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-deleted:web']);
    await t.tick();
    expect(t.started).toEqual(['other', 'other']);
  });
});

describe('删除那一刻本插件不在：激活时按会话管理记下的删过的 id 认出来', () => {
  it('停用期间删掉群的会话，之后启用：指着它的动态任务从任务表与持久化文件里删掉，记一条 info；配置文件里的提示、到点不执行；指着没建过档的 id 的照常', async () => {
    const t = await boot([fromConfig('daily', ROOM), fromConfig('other', OTHER)]);
    t.svc().addJob(dynamic('to-room', ROOM));
    t.svc().addJob(dynamic('to-fixed', LOCAL));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-room', 'to-fixed']));

    expect(await t.app.plugins.disable(schedulerPlugin.name)).toBe(true);
    await t.sm().deleteSession(ROOM);
    expect(await t.app.plugins.enable(schedulerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);

    expect(t.jobs()).toEqual(['daily', 'other', 'to-fixed']);
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-fixed']));
    expect(t.infos()).toContain('目标会话已删除，删掉 1 个定时任务：to-room');
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-deleted:daily']);
    await t.tick();
    expect(t.started).toEqual(['other', 'to-fixed']);
  });

  it('停用期间删掉网页新建的会话（连同子会话），之后启用：指着它们的动态任务删掉', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('to-web', WEB));
    t.svc().addJob(dynamic('to-child', CHILD));
    t.svc().addJob(dynamic('to-other', OTHER));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-web', 'to-child', 'to-other']));

    expect(await t.app.plugins.disable(schedulerPlugin.name)).toBe(true);
    await t.sm().deleteSession(WEB);
    expect(await t.app.plugins.enable(schedulerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);

    expect(t.jobs()).toEqual(['to-other']);
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-other']));
    expect(t.infos()).toContain('目标会话已删除，删掉 2 个定时任务：to-web、to-child');
    await t.tick();
    expect(t.started).toEqual(['to-other']);
  });

  it('停用期间删掉群的会话、过了一次性任务的时间，之后启用：不补执行、不记为执行过，照样提示', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const runAt = new Date(Date.now() + 60_000).toISOString();
    const t = await boot([{ name: 'once', runAt, sessionId: ROOM, platform: 'onebot', content: '<提醒内容>' }]);

    expect(await t.app.plugins.disable(schedulerPlugin.name)).toBe(true);
    await t.sm().deleteSession(ROOM);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await t.app.plugins.enable(schedulerPlugin.name)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(t.started).toEqual([]);
    expect(t.onceFired()).toEqual({});
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-deleted:once']);
  });
});

/**
 * 换到另一个记忆后端：会话表里有 OTHER，记下的删过的 id 里有 ROOM，ROOM 删过 1 次（不发删除事件，会话管理没换，答案变成删过）
 */
async function retireRoomBySwitch(t: Awaited<ReturnType<typeof boot>>) {
  const mem = fakeMemory({ [OTHER]: storedRoom(OTHER) });
  await mem.commitMetadata([
    { op: 'put', namespace: 'sessions-retired', key: ROOM, data: {} },
    { op: 'put', namespace: 'sessions-deletions', key: ROOM, data: { times: 1 } },
  ]);
  t.switchMemory(mem);
  await pluginsSettled(t.app);
  expect(t.sm().isRetired(ROOM)).toBe(true);
  expect(t.sm().generationOf(ROOM)).toBe(1);
}

describe('动态任务到点、立即执行时才问到目标删过：删掉', () => {
  it('到点：不执行，从任务表与持久化文件里删掉、撤掉 cron 订阅，页面重取，记一条 info', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('to-room', ROOM));
    t.svc().addJob(dynamic('to-other', OTHER));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-room', 'to-other']));
    await retireRoomBySwitch(t);
    expect(t.jobs(), '没有删除事件，任务还在').toEqual(['to-room', 'to-other']);
    const invalidated = t.pages.invalidations.length;

    await t.tick();

    expect(t.started).toEqual(['to-other']);
    expect(t.jobs()).toEqual(['to-other']);
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-other']));
    expect(t.pages.invalidations.length, '任务表变了，页面要重取').toBeGreaterThan(invalidated);
    expect(t.infos()).toContain('目标会话已删除，删掉 1 个定时任务：to-room');
    await t.tick();
    expect(t.started).toEqual(['to-other', 'to-other']);
  });

  it('一次性任务到点：不执行，任务删掉、落盘，不留在任务表里', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const t = await boot();
    const runAt = new Date(Date.now() + 60_000).toISOString();
    t.svc().addJob({ ...dynamic('once', ROOM), cron: undefined, runAt });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.persisted()).toEqual(['once']);
    await retireRoomBySwitch(t);

    await vi.advanceTimersByTimeAsync(61_000);

    expect(t.started).toEqual([]);
    expect(t.jobs()).toEqual([]);
    expect(t.persisted()).toEqual([]);
  });

  it('定时任务页立即执行：不执行，回原因，任务删掉', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('to-room', ROOM));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-room']));
    await retireRoomBySwitch(t);

    expect(toSource(await t.pages.act('scheduler', 'triggerJob', { rowKey: 'to-room' }))).toEqual({
      status: 500,
      body: { error: '任务 to-room 的目标会话已删除，这次没有执行，任务已删掉' },
    });
    expect(t.started).toEqual([]);
    expect(t.jobs()).toEqual([]);
    await vi.waitFor(() => expect(t.persisted()).toEqual([]));
  });
});

/** 会话管理读会话表的重试用尽、先用空表；readable() 之后读出来：LOCAL 早先删过 1 次 */
async function bootUnread(persisted?: unknown[]) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  const booting = boot([], { persisted, deletions: { [LOCAL]: 1 }, unreadable: true });
  await vi.advanceTimersByTimeAsync(15_000);
  const t = await booting;
  expect(t.sm().getSession(ROOM), '读不出时是空表').toBeUndefined();
  return t;
}

describe('动态任务记下目标会话删过的次数：之后变大了即目标删过', () => {
  it('停用期间删掉按固定 id 建档的目标会话、按同一 id 建回来，之后启用：指着它的动态任务删掉；回来之后新建的指着它的照常', async () => {
    const t = await boot();
    await t.sm().ensureSession(LOCAL);
    t.svc().addJob(dynamic('before', LOCAL));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['before']));
    expect(t.targetGenerations()).toEqual({ before: 0 });

    expect(await t.app.plugins.disable(schedulerPlugin.name)).toBe(true);
    await t.sm().deleteSession(LOCAL);
    await t.sm().ensureSession(LOCAL);
    expect(await t.app.plugins.enable(schedulerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);

    expect(t.jobs()).toEqual([]);
    await vi.waitFor(() => expect(t.persisted()).toEqual([]));
    expect(t.infos()).toContain('目标会话已删除，删掉 1 个定时任务：before');

    t.svc().addJob(dynamic('after', LOCAL));
    await vi.waitFor(() => expect(t.targetGenerations()).toEqual({ after: 1 }));
    await t.tick();
    expect(t.started).toEqual(['after']);
  });

  it('修改时按此刻的次数重记', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('job', OTHER));
    await t.sm().ensureSession(LOCAL);
    await t.sm().deleteSession(LOCAL);
    t.svc().setJob(dynamic('job', LOCAL));
    await vi.waitFor(() => expect(t.targetGenerations()).toEqual({ job: 1 }));
    t.svc().pauseJob('job');
    await vi.waitFor(() => expect(t.svc().getJobs()[0].paused).toBe(true));
    await new Promise(resolve => setImmediate(resolve));
    expect(t.targetGenerations(), '暂停改写这一条时次数照留').toEqual({ job: 1 });
  });

  it('激活时会话表读不出：记着 1 次的不算删过，照留、到点照常执行', async () => {
    const t = await bootUnread([{ ...dynamic('job', LOCAL), targetGeneration: 1 }]);
    expect(t.jobs()).toEqual(['job']);
    expect(t.targetGenerations()).toEqual({ job: 1 });
    await t.tick();
    expect(t.started).toEqual(['job']);
  });

  it('会话表读不出时新建的不记次数：读出来之后照留、到点照常执行', async () => {
    const t = await bootUnread();
    t.svc().addJob(dynamic('job', LOCAL));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['job']));
    expect(t.targetGenerations()).toEqual({ job: undefined });
    await t.readable();
    await t.tick();
    expect(t.jobs()).toEqual(['job']);
    expect(t.started).toEqual(['job']);
  });

  it('会话表读不出时修改：目标没换的留着原来记下的次数，换了目标的不记', async () => {
    const t = await bootUnread([
      { ...dynamic('same', LOCAL), targetGeneration: 1 },
      { ...dynamic('moved', LOCAL), targetGeneration: 1 },
    ]);
    t.svc().setJob({ ...dynamic('same', LOCAL), content: '<改过的内容>' });
    t.svc().setJob(dynamic('moved', OTHER));
    await vi.waitFor(() => expect(t.targetGenerations()).toEqual({ same: 1, moved: undefined }));
    await t.readable();
    await t.tick();
    expect(t.started).toEqual(['same', 'moved']);
  });

  it('没记次数的：目标会话删过、不会再回来的照样删掉', async () => {
    const t = await bootUnread();
    t.svc().addJob(dynamic('job', ROOM));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['job']));
    await t.readable();
    expect(await t.app.plugins.disable(schedulerPlugin.name)).toBe(true);
    await t.sm().deleteSession(ROOM);
    expect(await t.app.plugins.enable(schedulerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);
    expect(t.jobs()).toEqual([]);
  });

  it('持久化文件里记下的次数：激活时会话管理记的比它大的删掉，相等的与没记的照常', async () => {
    const t = await boot([], {
      persisted: [
        { ...dynamic('stale', LOCAL), targetGeneration: 0 },
        dynamic('unrecorded', LOCAL),
        { ...dynamic('kept', LOCAL), targetGeneration: 1 },
        { ...dynamic('zero', OTHER), targetGeneration: 0 },
      ],
      deletions: { [LOCAL]: 1 },
    });
    expect(t.jobs()).toEqual(['unrecorded', 'kept', 'zero']);
    await vi.waitFor(() => expect(t.persisted()).toEqual(['unrecorded', 'kept', 'zero']));
    expect(t.targetGenerations()).toEqual({ unrecorded: undefined, kept: 1, zero: 0 });
  });
});

describe('定时任务登记会话名下的事（session:holdings）', () => {
  it('count 只数删除会撤掉或停下的：指着给的会话的动态任务，加上指着系统给 id 的会话、启用着的配置文件里的任务；指着按固定 id 建档的会话的配置文件里的任务不算', async () => {
    const t = await boot([
      fromConfig('cfg-room', ROOM),
      fromConfig('cfg-local', LOCAL),
      fromConfig('cfg-off', ROOM, { enabled: false }),
    ]);
    await t.sm().ensureSession(LOCAL);
    t.svc().addJob(dynamic('dyn-room', ROOM));
    t.svc().addJob(dynamic('dyn-local', LOCAL));
    t.svc().addJob(dynamic('dyn-other', OTHER));
    const { count, label } = t.holdings();

    expect(toSource(label)).toBe('定时任务');
    expect(count([ROOM])).toBe(2);
    expect(count([LOCAL])).toBe(1);
    expect(count([ROOM, LOCAL, OTHER])).toBe(4);
    expect(count([WEB, CHILD])).toBe(0);
  });

  it('stop 撤掉指着这些会话的动态任务、落盘、每个会话记一条 info；删除事件不再撤', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('to-room', ROOM));
    t.svc().addJob(dynamic('to-web', WEB));
    t.svc().addJob(dynamic('to-other', OTHER));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-room', 'to-web', 'to-other']));

    await t.holdings().stop([ROOM, WEB]);
    expect(t.jobs()).toEqual(['to-other']);
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-other']));
    expect(t.infos()).toContain(`会话 ${ROOM} 已删除，删掉它的 1 个定时任务`);
    expect(t.infos()).toContain(`会话 ${WEB} 已删除，删掉它的 1 个定时任务`);

    await t.emitDeleted(OTHER);
    expect(t.jobs()).toEqual(['to-other']);
  });
});

describe('目标会话删过的：新建与修改当场拒收，报出原因', () => {
  it('服务的 addJob 与 setJob、工具 scheduler_create_job、定时任务页的新建与编辑都拒收，任务表与持久化文件不变', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('kept', OTHER));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['kept']));
    await t.sm().deleteSession(ROOM);
    const reason = `会话 ${ROOM} 已删除，不会再回来：换一个目标会话`;

    expect(() => t.svc().addJob(dynamic('late', ROOM))).toThrow(reason);
    expect(() => t.svc().setJob(dynamic('kept', ROOM))).toThrow(reason);
    expect(await t.createByTool({ name: 'by-tool', sessionId: ROOM })).toEqual({ error: reason });
    const input = { cron: '0 9 * * *', sessionId: ROOM, platform: 'onebot', content: '<提醒内容>' };
    const refused = { status: 500, body: { error: reason } };
    expect(toSource(await t.pages.act('scheduler', 'createJob', { input: { name: 'by-page', ...input } }))).toEqual(
      refused,
    );
    expect(toSource(await t.pages.act('scheduler', 'editJob', { rowKey: 'kept', input }))).toEqual(refused);

    expect(
      t
        .svc()
        .getJobs()
        .map(job => [job.name, job.sessionId]),
    ).toEqual([['kept', OTHER]]);
    await new Promise(resolve => setImmediate(resolve));
    expect(t.persisted()).toEqual(['kept']);
    await t.tick();
    expect(t.started).toEqual(['kept']);
  });
});

describe('会话管理不在：问不了，照常执行', () => {
  it('配置文件里的任务与动态任务照常到点执行，不提示', async () => {
    const t = await boot([fromConfig('daily', ROOM)], { withSessionManager: false });
    t.svc().addJob(dynamic('to-room', ROOM));
    await t.tick();
    expect(t.started).toEqual(['daily', 'to-room']);
    expect(t.pages.notices()).toEqual([]);
  });
});
