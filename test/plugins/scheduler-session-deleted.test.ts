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
// 会话管理删除会话时叫停指向它的动态任务，调度器从任务表与存档中删除这些任务。子会话跟随父会话删除时同样处理。动态任务只在这一处
// 删：别的时候找不到目标会话（会话管理给的 id，会话表里没有），可能只是会话表换了后端，到点和立即执行都跳过，任务照留。
// 配置任务的目标找不到时不执行、不记账，调度器提示修改配置。指向找不到的会话的新建与修改当场拒绝。
// 按固定 ID 建档的会话可以重建，配置任务照常执行。未建档或会话管理不在时也照常执行。
// 真插件：会话管理（会话表里预置两个群的房间与一个网页新建的会话连同它的子会话，记录都带着 idGenerated）、工具注册表与定时任务；
// cron-engine 是替身，tick() 让订阅着的一齐到点。
// ════════════════════════════════════════════════════════════

/** 两个群的房间 */
const ROOM = 'session-00020001';
const OTHER = 'session-00020002';
const groupRoom = (id: string, groupId: string) =>
  generated(id, { ...storedRoom(`onebot:10000:group:${groupId}`), id });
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

/** withSessionManager 为 false 时不装会话管理 */
async function boot(jobs: unknown[] = [], { withSessionManager = true } = {}) {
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
  const store = memoryStorage();
  host.provide.use(storage, store.service as never);
  const mem = fakeMemory({
    [ROOM]: groupRoom(ROOM, '20001'),
    [OTHER]: groupRoom(OTHER, '20002'),
    [WEB]: generated(WEB, { createdFrom: 'webui', children: [CHILD] }),
    [CHILD]: generated(CHILD, { parentId: WEB }),
  });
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
    /** 会话管理换到另一个记忆后端（优先级更高的一家上线），交回撤下它 */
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
    /** 持久化文件的原文 */
    file: () => String(store.files.get(JOBS)),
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
        id: 'target-missing:daily',
        level: 'error',
        title: '定时任务「daily」找不到目标会话，到点不运行',
        detail: expect.stringContaining(ROOM),
        open: 'config',
      }),
    ]);
    expect(toSource(await t.pages.act('scheduler', 'triggerJob', { rowKey: 'daily' }))).toEqual({
      status: 500,
      body: { error: '现在找不到任务 daily 的目标会话，这次没有执行' },
    });
    expect(t.started).toEqual(['other']);
    expect(t.svc().getJobs()).toContainEqual(expect.objectContaining({ name: 'daily', runCount: 0 }));
  });

  it('定时任务页的状态写找不到目标会话，不出下次执行与「暂停」，scheduler_list_jobs 带上原因，停用的不带；找回目标会话后恢复。两次页面都重取', async () => {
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
    expect(deleted).toMatchObject({ status: { text: '找不到目标会话', state: 'attention' }, pausable: false });
    expect(deleted.nextRun).toBeUndefined();
    expect(await reasons()).toEqual([
      ['hourly', '找不到目标会话'],
      ['off', undefined],
    ]);
    // 之后再问到同一个答案：提示已在，页面不再重取
    invalidated = t.pages.invalidations.length;
    await t.pages.act('scheduler', 'triggerJob', { rowKey: 'hourly' });
    expect(t.pages.invalidations.length).toBe(invalidated);

    t.switchMemory(fakeMemory({ [ROOM]: generated(ROOM, storedRoom(ROOM)) }));
    await pluginsSettled(t.app);
    await vi.waitFor(() => expect(t.sm().isRetired(ROOM)).toBe(false));
    invalidated = t.pages.invalidations.length;
    expect((await t.pages.act('scheduler', 'triggerJob', { rowKey: 'hourly' })).status).toBe(200);
    expect(t.pages.invalidations.length).toBeGreaterThan(invalidated);
    expect(await row()).toMatchObject(ready);
    expect(await reasons()).toEqual(scheduled);
  });

  it('在定时任务页删掉这条任务时提示一并撤回', async () => {
    const t = await boot([fromConfig('daily', ROOM)]);
    await t.sm().deleteSession(ROOM);
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-missing:daily']);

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
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-missing:once']);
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
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-missing:daily']);

    t.switchMemory(fakeMemory({ [ROOM]: groupRoom(ROOM, '20001') }));
    await pluginsSettled(t.app);
    await vi.waitFor(() => expect(t.sm().isRetired(ROOM)).toBe(false));
    await t.tick();

    expect(t.started).toEqual(['daily']);
    expect(t.pages.notices()).toEqual([]);
    await t.sm().deleteSession(ROOM);
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-missing:daily']);
  });

  it('本插件重载之后：指着删过的会话的页上当即写明，到点与立即执行都不执行，到点时再提示', async () => {
    const t = await boot([fromConfig('daily', ROOM), fromConfig('other', OTHER)]);
    await t.sm().deleteSession(ROOM);

    expect(await t.app.plugins.reload(schedulerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);

    const rows = toSource(await t.pages.data<Array<{ status: { text: string } }>>('scheduler', 'jobs'));
    expect(rows.map(({ status }) => status.text)).toEqual(['找不到目标会话', '就绪']);

    await t.tick();
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-missing:daily']);
    expect(t.started).toEqual(['other']);
    expect(toSource(await t.pages.act('scheduler', 'triggerJob', { rowKey: 'daily' }))).toEqual({
      status: 500,
      body: { error: '现在找不到任务 daily 的目标会话，这次没有执行' },
    });
    expect(t.started).toEqual(['other']);
  });

  it('目标是网页新建的会话：删掉之后、会话管理重载之后都不执行，到点时提示', async () => {
    const t = await boot([fromConfig('web', WEB), fromConfig('other', OTHER)]);
    await t.sm().deleteSession(WEB);
    await t.tick();
    expect(t.started).toEqual(['other']);

    expect(await t.app.plugins.reload(sessionManagerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);

    await t.tick();
    expect(t.pages.notices().map(notice => notice.id)).toEqual(['target-missing:web']);
    expect(t.started).toEqual(['other', 'other']);
  });
});

/** 换到一家没有 ROOM 的记忆后端：会话管理找不到这个会话，也没有发删除 */
async function loseRoom(t: Awaited<ReturnType<typeof boot>>) {
  const mem = fakeMemory({ [OTHER]: generated(OTHER, storedRoom(OTHER)) });
  await mem.commitMetadata([{ op: 'put', namespace: 'sessions-retired', key: ROOM, data: {} }]);
  const back = t.switchMemory(mem);
  await vi.waitFor(() => expect(t.sm().isRetired(ROOM)).toBe(true));
  return async () => {
    back();
    await vi.waitFor(() => expect(t.sm().getSession(ROOM)).toBeDefined());
  };
}

describe('没有删会话而找不到目标：动态任务不执行、照留', () => {
  it('换到一家没有这些会话的后端再重载：一条不少、文件不变，到点跳过并记一行；换回来照常执行；真的删会话时删掉', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('to-room', ROOM));
    t.svc().addJob(dynamic('to-other', OTHER));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-room', 'to-other']));
    const file = t.file();

    const back = await loseRoom(t);
    expect(await t.app.plugins.reload(schedulerPlugin.name)).toBe(true);
    await pluginsSettled(t.app);
    await t.tick();
    expect(t.started).toEqual(['to-other']);
    expect(t.jobs()).toEqual(['to-room', 'to-other']);
    expect(t.file()).toBe(file);
    expect(t.infos()).toContain(`找不到任务 to-room 的目标会话 ${ROOM}，不执行`);
    expect(t.pages.notices(), '提示叫人去改配置文件，只给写在配置文件里的').toEqual([]);

    await back();
    await t.tick();
    expect(t.started).toEqual(['to-other', 'to-room', 'to-other']);

    await t.sm().deleteSession(ROOM);
    expect(t.jobs()).toEqual(['to-other']);
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-other']));
  });

  it('一次性任务到点时找不到：不执行，照留在文件里；找得到了、下次激活时与停机时错过的一样补一次', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    const t = await boot();
    const runAt = new Date(Date.now() + 60_000).toISOString();
    t.svc().addJob({ ...dynamic('once', ROOM), cron: undefined, runAt });
    await vi.waitFor(() => expect(t.persisted()).toEqual(['once']));

    const back = await loseRoom(t);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(t.started).toEqual([]);
    expect(t.persisted()).toEqual(['once']);

    await back();
    expect(await t.app.plugins.reload(schedulerPlugin.name)).toBe(true);
    await vi.waitFor(() => expect(t.started).toEqual(['once']));
    expect(t.persisted()).toEqual([]);
  });

  it('定时任务页立即执行：不执行，回原因，任务照留', async () => {
    const t = await boot();
    t.svc().addJob(dynamic('to-room', ROOM));
    await vi.waitFor(() => expect(t.persisted()).toEqual(['to-room']));
    await loseRoom(t);

    expect(toSource(await t.pages.act('scheduler', 'triggerJob', { rowKey: 'to-room' }))).toEqual({
      status: 500,
      body: { error: '现在找不到任务 to-room 的目标会话，这次没有执行' },
    });
    expect(t.started).toEqual([]);
    expect(t.persisted()).toEqual(['to-room']);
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
    const reason = `找不到会话 ${ROOM}：换一个目标会话`;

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
