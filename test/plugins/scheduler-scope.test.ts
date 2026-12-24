import { afterEach, describe, expect, it } from 'vitest';
import { authority, type Judgment } from '../../packages/api-authority/src/index.js';
import type { AccessVerdict } from '../../packages/api-session-manager/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import schedulerPlugin, { type SchedulerService, scheduler } from '../../packages/plugin-scheduler/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { provideSchedulerDeps, provideSchedulerTools } from '../fixtures/scheduler.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 定时任务的范围：
// - 建任务交目标会话的操作判定（不写目标时是本会话），判定在收下之前；
// - 删、停、恢复交任务的判定：建它的人都是主人（这一轮的人都在主人里才在范围内），没有人建的没有主人、在范围外；没有这个
//   任务的不交判定；
// - 不是 owner 建的任务有上限（插件配置 limits）：重复的任务相邻两次触发不短于最短间隔（固定间隔、@every 与 cron 都看），
//   每人名下的任务数与不是 owner 建的合计数；超了当场拒、写明原因；owner 建的不受限，也不计入合计。
// 工具表是只记处理函数的桩，会话管理的替身只认同一会话在范围内，权限的替身认 OWNER 是 owner；approveFor 记下交来的判定。
// ════════════════════════════════════════════════════════════

const HERE = 'onebot:10000:group:20001';
const OWNER = { platform: 'onebot', userId: '99999' };
type Person = { platform: string; userId: string };
const A = { platform: 'onebot', userId: '30001' };
const B = { platform: 'onebot', userId: '30002' };
const IN: AccessVerdict = { ok: true, inRange: true, passive: false };
const OUT: AccessVerdict = { ok: true, inRange: false, passive: false };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(config: Record<string, unknown> = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  provideEvents(app);
  const host = app.bind({ provide, services });
  host.provide.use(storage, memoryStorage().service as never);
  const handlers = provideSchedulerTools(host.provide.use);
  /** 交给会话管理判的目标与动作，按先后 */
  const asked: Array<[unknown, string]> = [];
  host.provide.use(sessionManager, {
    getSession: (id: string) => ({ id }),
    isRetired: () => false,
    generationOf: () => 0,
    canAccess: (current: string, target: unknown, action: string) => {
      asked.push([target, action]);
      return current === target ? IN : OUT;
    },
  } as never);
  host.provide.use(authority, {
    meetsLevel: (people: Array<{ userId: string }>, level: unknown) =>
      level === 'owner' && people.length > 0 && people.every(p => p.userId === OWNER.userId),
  } as never);
  await provideSchedulerDeps(app);
  await app.plugins.register(cronEnginePlugin, {});
  await app.plugins.register(schedulerPlugin, config);
  const service = host.services.use.get(scheduler) as SchedulerService;
  const judged: Array<readonly Judgment[]> = [];
  let refusal: string | undefined;
  /**
   * who（一个人或几个人的一轮）在会话 HERE 里调一个工具，结果按 JSON 读。给 earlier 的是同一步里前面还有没做完的（queued），
   * 它们在放行之前做的就是 earlier
   */
  const call = async (
    name: string,
    args: Record<string, unknown>,
    who: Person | Person[] = A,
    earlier?: () => void,
  ) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具 ${name} 未注册`);
    const people = Array.isArray(who) ? who : [who];
    const out = await handler(args, {
      ...toolContext({ sessionId: HERE, ...people[0], people }),
      queued: earlier && true,
      approveFor: async take => {
        judged.push(take);
        earlier?.();
        return refusal === undefined ? { ok: true } : { ok: false, reason: refusal };
      },
    });
    return JSON.parse(String(out)) as Record<string, unknown>;
  };
  const names = () => service.getJobs().map(job => job.name);
  return {
    service,
    call,
    asked,
    judged,
    names,
    refuse: (reason: string | undefined) => {
      refusal = reason;
    },
  };
}

/** 一次合法的建任务参数：每小时一次 */
const hourly = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  content: '<提醒>',
  interval: 3600,
  ...extra,
});

describe('建任务', () => {
  it('交目标会话的操作判定：不写目标时是本会话（范围内），写了别的会话在范围外；不放行时报原因、不建', async () => {
    const { call, asked, judged, names, refuse } = await setup();
    expect(await call('scheduler_create_job', hourly('zz-here'))).toMatchObject({ ok: true });
    expect(await call('scheduler_create_job', hourly('zz-there', { sessionId: 'zz-other' }))).toMatchObject({
      ok: true,
    });
    expect(judged).toEqual([[IN], [OUT]]);
    expect(asked).toEqual([
      [HERE, 'operate'],
      ['zz-other', 'operate'],
    ]);
    refuse('<不许>');
    expect(await call('scheduler_create_job', hourly('zz-refused'))).toEqual({ error: '<不许>' });
    expect(names()).toEqual(['zz-here', 'zz-there']);
  });

  it.each([
    ['cron 写错', { interval: undefined, cron: 'bad' }, 'cron'],
    ['间隔写错', { interval: -1 }, '间隔'],
    ['名称是空白', { name: ' ' }, '名称不能为空'],
    ['名字已经用了', { name: 'zz-taken' }, '任务「zz-taken」已存在'],
  ])('发到别的会话的，%s：回错，不交判定', async (_what, wrong, reason) => {
    const { service, call, judged, names } = await setup();
    service.addJob({ ...hourly('zz-taken'), sessionId: HERE, platform: 'onebot', enabled: true, people: [] });
    const args = hourly('zz-new', { sessionId: 'zz-other', ...wrong });
    const { error } = await call('scheduler_create_job', args, OWNER);
    expect(error).toContain(reason);
    expect(judged).toEqual([]);
    expect(names()).toEqual(['zz-taken']);
  });

  it('前面还有没做完的：重名轮到才看，这时还在的照样报已存在', async () => {
    const { call, judged, names } = await setup();
    await call('scheduler_create_job', hourly('zz-taken'));
    expect(await call('scheduler_create_job', hourly('zz-taken'), A, () => {})).toEqual({
      error: '任务「zz-taken」已存在',
    });
    expect(judged).toHaveLength(2);
    expect(names()).toEqual(['zz-taken']);
  });
});

describe('删、停、恢复', () => {
  const OPS = [
    ['scheduler_pause_job', '已暂停'],
    ['scheduler_resume_job', '已恢复'],
    ['scheduler_remove_job', '已删除'],
  ] as const;

  it('交任务的判定：建它的人都是主人，几个人一起建的就是几个主人；没有人建的没有主人；都不看 inRange', async () => {
    const { service, call, judged } = await setup();
    const jobs: Array<[string, string[]]> = [
      ['zz-a', ['onebot:30001']],
      ['zz-ab', ['onebot:30001', 'onebot:30002']],
      ['zz-none', []],
    ];
    for (const [name, people] of jobs)
      service.addJob({ ...hourly(name), sessionId: HERE, platform: 'onebot', enabled: true, people });
    for (const [name] of jobs) {
      for (const [tool, done] of OPS)
        expect(await call(tool, { name }), `${tool} ${name}`).toMatchObject({ message: done });
    }
    const byA: Judgment = { ok: true, inRange: false, holders: [A] };
    const byAB: Judgment = { ok: true, inRange: false, holders: [A, B] };
    const none: Judgment = { ok: true, inRange: false };
    expect(judged).toEqual([...Array(3).fill([byA]), ...Array(3).fill([byAB]), ...Array(3).fill([none])]);
  });

  it('一次性任务不能暂停；照暂停工具说明里的做法先删再建，能改它的时间', async () => {
    const { service, call } = await setup();
    const once = (delaySeconds: number) => ({ name: 'zz-once', content: '<提醒>', delaySeconds });
    expect(await call('scheduler_create_job', once(3600))).toMatchObject({ ok: true });
    const before = Date.parse(service.getJobs()[0].runAt!);
    expect(await call('scheduler_pause_job', { name: 'zz-once' })).toHaveProperty('error');
    expect(await call('scheduler_remove_job', { name: 'zz-once' })).toMatchObject({ ok: true });
    expect(await call('scheduler_create_job', once(7200))).toMatchObject({ ok: true });
    expect(Date.parse(service.getJobs()[0].runAt!) - before).toBeGreaterThanOrEqual(3_600_000);
  });

  it('不放行时报原因、不动任务；没有这个任务的回不存在、不交判定', async () => {
    const { service, call, judged, names, refuse } = await setup();
    service.addJob({ ...hourly('zz-b'), sessionId: HERE, platform: 'onebot', enabled: true, people: ['onebot:30002'] });
    refuse('<不许>');
    for (const [tool] of OPS) expect(await call(tool, { name: 'zz-b' }), tool).toEqual({ error: '<不许>' });
    expect(service.getJobs().map(job => [job.name, job.paused])).toEqual([['zz-b', false]]);
    for (const [tool] of OPS) expect(await call(tool, { name: 'zz-missing' }), tool).toHaveProperty('error');
    expect(judged).toHaveLength(3);
    expect(names()).toEqual(['zz-b']);
  });

  it('前面还有没做完的：没有的任务按这一轮的人建的交判定；轮到时是这一轮的人建的照做，是别人建的不动，还是没有的回不存在', async () => {
    const { service, call, judged } = await setup();
    const build = (people: string[]) => () =>
      service.addJob({ ...hourly('zz-new'), sessionId: HERE, platform: 'onebot', enabled: true, people });
    const pause = (earlier: () => void) => call('scheduler_pause_job', { name: 'zz-new' }, A, earlier);
    expect(await pause(() => {})).toEqual({ error: '任务不存在，不能暂停' });
    expect(await pause(build(['onebot:30002']))).toEqual({ error: '任务已变化，请重新查看后操作' });
    expect(service.getJobs()).toMatchObject([{ paused: false }]);
    service.removeJob('zz-new');
    expect(await pause(build(['onebot:30001']))).toMatchObject({ message: '已暂停' });
    expect(judged).toEqual(Array(3).fill([{ ok: true, inRange: false, holders: [A] }]));
  });

  it('等判定的期间：换成同名的另一个，报已变化、不动；删掉了，回不存在', async () => {
    const { service, call } = await setup();
    const job = { ...hourly('zz-a'), sessionId: HERE, platform: 'onebot', enabled: true, people: ['onebot:30001'] };
    service.addJob(job);
    const remove = (earlier: () => void) => call('scheduler_remove_job', { name: 'zz-a' }, A, earlier);
    expect(
      await remove(() => {
        service.removeJob('zz-a');
        service.addJob({ ...job, interval: 7200 });
      }),
    ).toEqual({ error: '任务已变化，请重新查看后操作' });
    expect(service.getJobs()).toMatchObject([{ interval: 7200 }]);
    expect(await remove(() => service.removeJob('zz-a'))).toEqual({ error: '任务不存在' });
  });
});

describe('不是 owner 建的任务的上限', () => {
  it('重复的任务相邻两次触发至少隔最短间隔（缺省 10 分钟）：固定间隔、@every 与 cron（含跨整点的一段）都看；一次性的不看', async () => {
    const { call, names } = await setup();
    const refused = [
      { interval: 300 },
      { interval: undefined, cron: '@every 5m' },
      { interval: undefined, cron: '*/5 * * * *' },
      { interval: undefined, cron: '0,55 * * * *' },
      { interval: undefined, cron: '0,5 9 * * *' },
    ];
    for (const [i, extra] of refused.entries()) {
      const out = await call('scheduler_create_job', hourly(`zz-short-${i}`, extra));
      expect(String(out.error), JSON.stringify(extra)).toContain('至少隔 10 分钟');
    }
    expect(names()).toEqual([]);
    await call('scheduler_create_job', hourly('zz-ten', { interval: 600 }));
    await call('scheduler_create_job', hourly('zz-cron', { interval: undefined, cron: '0,30 * * * *' }));
    // 分钟按数值排：5 与 30 隔 25 分钟，30 分到下个整点的 5 分隔 35 分钟（A 名下已有 3 个，由 B 建）
    await call('scheduler_create_job', hourly('zz-sorted', { interval: undefined, cron: '30,5 * * * *' }), B);
    await call('scheduler_create_job', hourly('zz-once', { interval: undefined, delaySeconds: 60 }));
    expect(names()).toEqual(['zz-ten', 'zz-cron', 'zz-sorted', 'zz-once']);
  });

  it('cron 读不出的不按间隔拒，照常报 cron 无效', async () => {
    const { call, names } = await setup();
    for (const cron of ['every five minutes', '61 * * * *', '0 25 * * *']) {
      const out = String((await call('scheduler_create_job', hourly('zz-bad', { interval: undefined, cron }))).error);
      expect(out, cron).toMatch(/非法 cron 表达式|cron 第 \d 字段里有一项写错/);
      expect(out, cron).not.toContain('至少隔');
    }
    expect(names()).toEqual([]);
  });

  it('最短间隔调大时 cron 的小时按数值排、跨午夜的一段也算', async () => {
    const { call, names } = await setup({ limits: { minIntervalMinutes: 480 } });
    // 3 点到 10 点隔 7 小时；22 点到次日 4 点隔 6 小时
    for (const cron of ['0 10,3,20 * * *', '0 22,4 * * *']) {
      const out = await call('scheduler_create_job', hourly('zz-short', { interval: undefined, cron }));
      expect(String(out.error), cron).toContain('至少隔 480 分钟');
    }
    await call('scheduler_create_job', hourly('zz-eight', { interval: undefined, cron: '0 0,8,16 * * *' }));
    expect(names()).toEqual(['zz-eight']);
  });

  it('每人名下最多几个（缺省 3）；不是 owner 建的合计最多几个；owner 建的不受限、不计入合计', async () => {
    const { call, names } = await setup({ limits: { total: 4 } });
    for (const i of [1, 2, 3])
      expect(await call('scheduler_create_job', hourly(`zz-a${i}`))).toMatchObject({ ok: true });
    expect(String((await call('scheduler_create_job', hourly('zz-a4'))).error)).toContain('每人最多 3 个');
    for (const i of [1, 2, 3]) await call('scheduler_create_job', hourly(`zz-o${i}`, { interval: 60 }), OWNER);
    expect(await call('scheduler_create_job', hourly('zz-b1'), B)).toMatchObject({ ok: true });
    expect(String((await call('scheduler_create_job', hourly('zz-b2'), B)).error)).toContain('合计最多 4 个');
    expect(names()).toEqual(['zz-a1', 'zz-a2', 'zz-a3', 'zz-o1', 'zz-o2', 'zz-o3', 'zz-b1']);
  });

  it('几个人的一轮逐人数：其中一人名下已满就拒', async () => {
    const { call, names } = await setup();
    for (const i of [1, 2, 3]) await call('scheduler_create_job', hourly(`zz-b${i}`), B);
    expect(String((await call('scheduler_create_job', hourly('zz-ab'), [A, B])).error)).toContain('每人最多 3 个');
    expect(await call('scheduler_create_job', hourly('zz-a'), A)).toMatchObject({ ok: true });
    expect(names()).toEqual(['zz-b1', 'zz-b2', 'zz-b3', 'zz-a']);
  });

  it('合计缺省最多 30 个', async () => {
    const { call, names } = await setup();
    const person = (i: number) => ({ platform: 'onebot', userId: `3100${i}` });
    for (let i = 0; i < 10; i++)
      for (const j of [1, 2, 3])
        expect(await call('scheduler_create_job', hourly(`zz-${i}-${j}`), person(i))).toMatchObject({ ok: true });
    expect(String((await call('scheduler_create_job', hourly('zz-more'), person(10))).error)).toContain(
      '合计最多 30 个',
    );
    expect(names()).toHaveLength(30);
  });
});
