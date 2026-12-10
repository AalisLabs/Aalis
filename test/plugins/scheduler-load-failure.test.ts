import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import schedulerPlugin, { type SchedulerService, scheduler } from '../../packages/plugin-scheduler/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideSchedulerDeps } from '../fixtures/scheduler.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 动态任务整表落盘：激活时那次读若不是「文件不存在」而是别的失败（文件损坏、结构不对），
// 曾经一律当成空表，之后第一次增删改把整表写回，原有动态任务全丢。
// storage 是 required：晚于本插件上线时等它上线再激活，原有动态任务照常读回。
// 契约：只有文件不存在算全新；其它失败本次运行拒写，原文件一字不动。
// 拒写期间 scheduler_create_job 的回执注明新任务仅本次运行生效，别让用户以为已经存下。
// 真 storage-local，任务文件落在 data 根（数据目录的 state/）。
// ════════════════════════════════════════════════════════════

const JOBS = 'scheduler-jobs.json';
const job = (name: string) => ({
  name,
  interval: 3600,
  content: 'x',
  sessionId: 'internal',
  platform: 'internal',
  enabled: true,
  people: ['onebot:10001'],
});
/** 被拒的写不会有任何可等的信号：给一次本地落盘足够的时间再读 */
const settle = () => new Promise(r => setTimeout(r, 150));

describe('scheduler 动态任务：加载失败后拒绝整表回写', () => {
  let base: string;
  let app: App;

  const registerStorage = () => app.plugins.register(storageLocalPlugin);
  const registerScheduler = async () => {
    await provideSchedulerDeps(app);
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(cronEnginePlugin, {});
    await app.plugins.register(schedulerPlugin, { jobs: [] });
  };
  const svcOf = (): SchedulerService => {
    const svc = app.bind({ services }).services.use.get(scheduler);
    if (!svc) throw new Error('scheduler 服务未注册');
    return svc;
  };
  const jobsFile = join('state', JOBS);
  const readJobs = () => readFileSync(join(base, jobsFile), 'utf-8');

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-sched-load-'));
    mkdirSync(join(base, 'state'), { recursive: true });
    app = new App({ logger: silentLogger() });
    provideEvents(app);
    provideHostPaths(app, base);
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('storage 晚于本插件上线：原有动态任务照常读回，addJob 与它们一并落盘', async () => {
    writeFileSync(join(base, jobsFile), JSON.stringify({ jobs: [job('zz-old-1'), job('zz-old-2')], onceFired: {} }));

    await registerScheduler();
    await registerStorage();
    await pluginsSettled(app);
    expect(
      svcOf()
        .getJobs()
        .map(j => j.name)
        .sort(),
      '原有动态任务没有读回',
    ).toEqual(['zz-old-1', 'zz-old-2']);
    svcOf().addJob(job('zz-new'));

    await expect
      .poll(() => (JSON.parse(readJobs()).jobs as Array<{ name: string }>).map(j => j.name).sort())
      .toEqual(['zz-new', 'zz-old-1', 'zz-old-2']);
  });

  it('任务文件损坏（解析失败）：addJob 不覆盖原文件', async () => {
    const broken = '[{"name":"zz-old-1","interval":3600';
    writeFileSync(join(base, jobsFile), broken);

    await registerStorage();
    await registerScheduler();
    svcOf().addJob(job('zz-new'));
    await settle();

    expect(readJobs()).toBe(broken);
  });

  it.each([
    '[{"name":"zz-old-1"}]',
    'null',
    '"x"',
    '{"jobs":[{"name":"zz-old-1"}]}',
    '{"jobs":{},"onceFired":{}}',
    '{"jobs":[],"onceFired":{"zz-once":1}}',
  ])('合法 JSON 但结构不对（%s）：addJob 不覆盖原文件', async seeded => {
    writeFileSync(join(base, jobsFile), seeded);

    await registerStorage();
    await registerScheduler();
    svcOf().addJob(job('zz-new'));
    await settle();

    expect(readJobs()).toBe(seeded);
  });

  it('任务文件不存在：按全新照常落盘', async () => {
    await registerStorage();
    await registerScheduler();
    svcOf().addJob(job('zz-new'));

    await expect
      .poll(() => {
        try {
          return (JSON.parse(readJobs()).jobs as Array<{ name: string }>).map(j => j.name);
        } catch {
          return [];
        }
      })
      .toEqual(['zz-new']);
  });

  it('拒写期间 scheduler_create_job 回执注明未写入；文件正常时不带附注', async () => {
    const create = async (name: string): Promise<string> => {
      const toolSvc = app.bind({ services }).services.use.get(tools);
      if (!toolSvc) throw new Error('tools 服务未注册');
      toolSvc.setExecutionGuard(async () => ({ ok: true })); // 放行确认：这里只看回执
      const res = await toolSvc.execute(
        'scheduler_create_job',
        { name, interval: 3600, content: 'x' },
        toolRequest({ sessionId: 'internal', platform: 'internal' }),
      );
      return String(JSON.parse(res.content).message);
    };
    writeFileSync(join(base, jobsFile), '[{"name":"zz-old-1"');
    await registerStorage();
    await registerScheduler();
    expect(await create('zz-new')).toContain(
      `仅本次运行生效，未写入 data:/${JOBS}：它读不出来，处理办法见「需要处理」里的提示`,
    );

    await app.stop();
    rmSync(join(base, jobsFile));
    app = new App({ logger: silentLogger() });
    provideEvents(app);
    provideHostPaths(app, base);
    await registerStorage();
    await registerScheduler();
    expect(await create('zz-new')).not.toContain('未写入');
  });

  it('拒写期间的增删改不逐次告警：读不出只在激活时告警一次', async () => {
    await app.stop();
    const logHub = new LogHub();
    const warnings: string[] = [];
    logHub.onEntry(entry => {
      if (entry.level === 'warn' && entry.scope.includes('plugin-scheduler')) warnings.push(entry.message);
    });
    app = new App({ logger: new DefaultLogger('app', 'warn', logHub) });
    provideEvents(app);
    provideHostPaths(app, base);
    writeFileSync(join(base, jobsFile), '[{"name":"zz-old-1"');
    await registerStorage();
    await registerScheduler();
    expect(warnings.filter(line => line.includes('加载持久化任务失败'))).toHaveLength(1);
    const loaded = warnings.length;

    svcOf().addJob(job('zz-a'));
    svcOf().addJob(job('zz-b'));
    await settle();
    expect(warnings.slice(loaded)).toEqual([]);
  });

  it('任务文件正常：读回后 addJob 与原有任务一并落盘', async () => {
    writeFileSync(join(base, jobsFile), JSON.stringify({ jobs: [job('zz-old-1')], onceFired: {} }));

    await registerStorage();
    await registerScheduler();
    svcOf().addJob(job('zz-new'));

    await expect
      .poll(() => (JSON.parse(readJobs()).jobs as Array<{ name: string }>).map(j => j.name).sort())
      .toEqual(['zz-new', 'zz-old-1']);
  });
});
