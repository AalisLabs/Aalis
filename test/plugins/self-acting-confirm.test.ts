import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ApprovalRequest, approvals } from '../../packages/api-approval/src/index.js';
import { authority, type OperationPolicy, type UserIdentity } from '../../packages/api-authority/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { backgroundTasks, tools as toolsService } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import schedulerPlugin, { type SchedulerService, scheduler } from '../../packages/plugin-scheduler/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideAgent } from '../fixtures/agent.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { passingReach } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 替 owner 在后台继续做、存下来以后自己生效、或替人去别的会话做事的工具统一「只有 owner、要确认」：子代理的建、改设置、删，
// 编排的定义、跑、删，停后台任务（会话之间传话按读别的会话判，见 subagent-sessions.test.ts）。只看不改的（等子代理、列会话、
// 列编排、看运行记录、看定时任务）定 2 级、不确认。定时任务的建、停、启、删按目标会话与任务的主人判（见 scheduler-scope.test.ts），
// 这里经真守卫核任务的主人那一层：动自己建的范围内 0 级，动别人建的范围外只有 owner、要确认。别人的一轮门槛不够，拒绝，owner 关掉确认也一样；owner 的一轮里，owner 在覆盖（authorityOverrides）里把这一项的
// 确认关掉就免，不关的出卡给 owner 批，没有审批服务时拒绝。
// 真工具注册表、权限插件、子代理（含编排）与定时任务插件；会话管理、会话设置与网关用替身，记下子代理插件经它们做的事；编排
// 定义的写与删另交判定，触及用放行一切、照常经执行守卫的替身。缺省不装
// 审批服务，要审批的调用一律被拒、不生效；要出卡的用例另装审批替身：记下请求，一律由 OWNER 批准。
// ════════════════════════════════════════════════════════════

const OWNER = { platform: 'onebot', userId: '99999' };
const MEMBER = { platform: 'onebot', userId: '30001' };
/** 调用所在的会话与它的直接子代理 */
const PARENT = 'onebot:parent';
const CHILD = 'onebot:parent::child';
const WF = 'zz-wf';
/** 每个用例开始前已经存着的编排 WF：被拒的调用不能改它、删它、跑它 */
const STORED = `id: ${WF}
name: 原有
trigger:
  type: manual
nodes:
  - id: pause
    type: wait
    seconds: 0
`;
const YAML = `id: ${WF}
trigger:
  type: manual
nodes:
  - id: noop
    type: tool
    tool: scheduler_list_jobs
`;
/** 只有 owner、要确认的工具与一次合法调用的参数（background_stop 的任务 id 由用例补上） */
const OWNER_CONFIRM: Array<[string, Record<string, unknown>]> = [
  ['subagent_create', { task: '<任务>' }],
  ['subagent_set_setting', { id: CHILD, key: 'persona', value: '<人设>' }],
  ['subagent_delete', { id: CHILD }],
  ['workflow_define', { yaml: YAML }],
  ['workflow_run', { id: WF }],
  ['workflow_remove', { id: WF }],
  ['background_stop', {}],
];
/** 只看不改的：2 级、不确认 */
const READ_ONLY: Array<[string, Record<string, unknown>]> = [
  ['subagent_wait', { ids: [CHILD], timeout_seconds: 0 }],
  ['session_list', {}],
  ['workflow_list', {}],
  ['workflow_get_runs', {}],
  ['scheduler_list_jobs', {}],
];
/** owner 在覆盖里关掉全部这些工具的确认 */
const CONFIRM_OFF = Object.fromEntries(OWNER_CONFIRM.map(([name]) => [`tool:${name}`, { confirm: false }]));
/** 守卫的话（见 plugin-authority 的字典）：要确认的、没有审批服务时出不了卡；门槛只有 owner */
const NEEDS_CONFIRM = '要确认';
const NEEDS_APPROVAL = `${NEEDS_CONFIRM}；审批服务不在`;
const OWNER_ONLY = '只限 owner';

let base: string;
let apps: App[];

/** 审批替身：把每个审批请求记进 requests，一律由 OWNER 批准 */
const approvalsDouble = (requests: ApprovalRequest[]) =>
  definePlugin({
    name: 'zz-approvals',
    uses: { provide },
    apply({ provide }) {
      provide.use(approvals, {
        async request(req) {
          requests.push(req);
          return { approvalId: `zz-${requests.length}`, approved: true };
        },
        list: () => [],
        attachSurface: () => {
          throw new Error('替身不接审批面');
        },
      });
    },
  });

async function boot(
  authorityOverrides: Record<string, Partial<OperationPolicy>> = {},
  opts: { approvals?: ApprovalRequest[] } = {},
) {
  const { app } = hostedApp({ owners: [OWNER], authorityOverrides });
  apps.push(app);
  await registerHubs(app);
  provideHostPaths(app, base);
  const host = app.bind({ tools: toolsService, backgroundTasks, services, provide, authority });
  /** 子代理插件经替身做的事，按先后 */
  const did: string[] = [];
  const parent = { id: PARENT, children: [CHILD], status: 'active' };
  const child = { id: CHILD, name: 'general-1', parentId: PARENT, children: [], status: 'active' };
  host.provide.use(sessionManager, {
    getSession: (id: string) => (id === PARENT ? parent : id === CHILD && parent.children.length ? child : undefined),
    getChildren: (id: string) => (id === PARENT && parent.children.length ? [child] : []),
    canAccess: () => ({ ok: true, inRange: true }),
    listSessions: () => [],
    isRetired: () => false,
    generationOf: () => 0,
    createSession: async ({ name }: { name: string }) => {
      did.push(`anchor ${name}`);
      return { id: `zz-anchor:${name}` };
    },
    createChildSession: async () => {
      did.push('create');
      return { id: CHILD };
    },
    updateSession: async () => {},
    deleteSession: async (id: string) => {
      did.push(`delete ${id}`);
      parent.children.length = 0;
    },
  } as never);
  host.provide.use(sessionSettings, {
    register: () => () => {},
    chain: () => ({ parts: [] }),
    childMetadata: () => ({}),
    setAs: async (people: readonly UserIdentity[], sessionId: string, key: string) => {
      did.push(`set ${sessionId} ${key} as ${people.map(who => who.userId).join('、')}`);
      return { ok: true, text: 'ok' };
    },
  } as never);
  host.provide.use(gateway, {
    ingressMessage: async (message: { sessionId: string }) => {
      did.push(`ask ${message.sessionId}`);
    },
    dispatchOutbound: async () => {},
  } as never);
  // agent 的替身：定时任务必需它，用例不执行任务
  provideAgent(host.provide.use);
  await app.plugins.register(storageLocalPlugin);
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(cronEnginePlugin, {});
  if (opts.approvals) await app.plugins.register(approvalsDouble(opts.approvals), {});
  await app.plugins.register(authorityPlugin, {});
  await app.plugins.register(schedulerPlugin, {});
  host.provide.use(reach, passingReach);
  await app.plugins.register(subagentPlugin, {});
  for (const p of [toolsPlugin, authorityPlugin, schedulerPlugin, subagentPlugin]) {
    const state = app.plugins.getPlugin(p.name)?.state;
    if (state !== 'active') throw new Error(`${p.name} 未激活（state=${state}）`);
  }
  // 可转后台的探针：转到后台后一直跑，直到被停
  host.tools.use.register({
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: { name: 'zz_slow', description: '探针', parameters: { type: 'object', properties: {} } },
    },
    background: {},
    handler: (_args, ctx) =>
      new Promise(resolve => ctx.signal?.addEventListener('abort', () => resolve('stopped'), { once: true })),
  });
  let seq = 0;
  /** 某人（或几个人的一轮）在 PARENT 里调一个工具，结果按 JSON 读；回的是一句话（改子代理设置的回执）时放在 text 里 */
  const call = async (name: string, args: Record<string, unknown>, who: UserIdentity | readonly UserIdentity[]) => {
    seq++;
    const people = 'userId' in who ? [who] : who;
    const { content } = await host.tools.use.execute(name, args, {
      sessionId: PARENT,
      ...people[0],
      people,
      inbound: {},
      turnId: `zz-turn-${seq}`,
      callId: `zz-call-${seq}`,
    });
    return (content.startsWith('{') ? JSON.parse(content) : { text: content }) as Record<string, unknown>;
  };
  /** 某人在 PARENT 里发起一个后台任务，回任务 id */
  const startTask = async (who: UserIdentity) => {
    const { taskId } = await call('zz_slow', { runInBackground: true }, who);
    expect(taskId).toEqual(expect.any(String));
    return taskId as string;
  };
  const running = (taskId: string) =>
    host.backgroundTasks.use.list().find(task => task.id === taskId)?.status === 'running';
  const jobs = () => (host.services.use.get(scheduler) as SchedulerService).getJobs();
  /** 存着的编排与运行历史，owner 经列编排、看运行记录两个工具读 */
  const workflows = async () =>
    (await call('workflow_list', {}, OWNER)).workflows as Array<{ id: string; nodeCount: number }>;
  const runs = async () => (await call('workflow_get_runs', {}, OWNER)).runs as unknown[];
  const setLevel = (who: UserIdentity, level: number) => host.authority.use.setUserLevel(who, level);
  return { call, startTask, running, jobs, workflows, runs, setLevel, did };
}

type Booted = Awaited<ReturnType<typeof boot>>;

/**
 * who 调一次 name，被拒、原因含 reason，什么都没做：存着的编排 WF 与 owner 发起的后台任务原样不动，替身没被调用，没有定时任务
 * 与运行
 */
async function expectRefused(
  s: Booted,
  name: string,
  args: Record<string, unknown>,
  who: UserIdentity,
  reason: string,
) {
  const taskId = await s.startTask(OWNER);
  const result = await s.call(name, name === 'background_stop' ? { taskId } : args, who);
  expect(String(result.error)).toContain(reason);
  expect(s.did).toEqual([]);
  expect(s.jobs()).toEqual([]);
  expect(await s.runs()).toEqual([]);
  expect(await s.workflows()).toEqual([
    { id: WF, name: '原有', trigger: { type: 'manual' }, nodeCount: 1, enabled: true },
  ]);
  expect(s.running(taskId)).toBe(true);
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'aalis-self-acting-'));
  mkdirSync(join(base, 'state'), { recursive: true });
  mkdirSync(join(base, 'self', 'subagent', 'workflows'), { recursive: true });
  writeFileSync(join(base, 'self', 'subagent', 'workflows', `${WF}.yaml`), STORED);
  apps = [];
});

afterEach(async () => {
  for (const app of apps) await app.stop();
  rmSync(base, { recursive: true, force: true });
});

describe('owner 的一轮', () => {
  it('owner 在覆盖里关掉了这些工具的确认：不要审批，照常生效', async () => {
    const s = await boot(CONFIRM_OFF);
    expect(await s.call('subagent_create', { task: '<任务>' }, OWNER)).toMatchObject({ id: CHILD, name: 'general-2' });
    await s.call('session_send', { to: CHILD, message: '<追问>' }, OWNER);
    await s.call('subagent_set_setting', { id: CHILD, key: 'persona', value: '<人设>' }, OWNER);
    expect((await s.call('subagent_delete', { id: CHILD }, OWNER)).deleted).toBe(true);
    expect(s.did).toEqual([
      'create',
      `ask ${CHILD}`,
      `ask ${CHILD}`,
      `set ${CHILD} persona as ${OWNER.userId}`,
      `delete ${CHILD}`,
    ]);

    await s.call('workflow_define', { yaml: YAML }, OWNER);
    expect((await s.workflows()).map(w => w.nodeCount)).toEqual([1]);
    expect((await s.call('workflow_run', { id: WF }, OWNER)).status, '编排里的步骤按定义者（owner）跑').toBe('success');
    expect(s.did.at(-1), '工具节点在编排的锚会话里调').toBe(`anchor ${WF}`);
    expect((await s.call('workflow_remove', { id: WF }, OWNER)).ok).toBe(true);
    expect(await s.workflows()).toEqual([]);

    const taskId = await s.startTask(OWNER);
    expect(await s.call('background_stop', { taskId }, OWNER)).toMatchObject({ taskId, status: 'stopped' });
  });

  it.each(OWNER_CONFIRM)('确认没关、没有审批服务：%s 照旧要确认，被拒、不生效', async (name, args) => {
    await expectRefused(await boot(), name, args, OWNER, NEEDS_APPROVAL);
  });

  it('确认没关：出卡给 owner 批（只有 owner 能批），批过的照常生效', async () => {
    const requests: ApprovalRequest[] = [];
    const s = await boot({}, { approvals: requests });
    const _approval = { reason: '<原因>' };
    await s.call('subagent_create', { task: '<任务>', _approval }, OWNER);
    await s.call('subagent_set_setting', { id: CHILD, key: 'persona', value: '<人设>', _approval }, OWNER);
    expect(requests.map(({ tool, approver }) => ({ tool, approver }))).toEqual([
      { tool: 'subagent_create', approver: 'owner' },
      { tool: 'subagent_set_setting', approver: 'owner' },
    ]);
    expect(s.did).toEqual(['create', `ask ${CHILD}`, `set ${CHILD} persona as ${OWNER.userId}`]);
  });
});

describe('别人的一轮', () => {
  it.each(OWNER_CONFIRM)('2 级群友调 %s：只有 owner，owner 关掉了确认也被拒、不生效', async (name, args) => {
    const s = await boot(CONFIRM_OFF);
    s.setLevel(MEMBER, 2);
    await expectRefused(s, name, args, MEMBER, `"tool:${name}" ${OWNER_ONLY}`);
  });

  it('自己发起的后台任务也停不了：停后台任务不另判发起者，与别的只有 owner 的工具同一规则', async () => {
    const s = await boot();
    s.setLevel(MEMBER, 2);
    const taskId = await s.startTask(MEMBER);
    expect(String((await s.call('background_stop', { taskId }, MEMBER)).error)).toContain(NEEDS_CONFIRM);
    expect(s.running(taskId)).toBe(true);
  });
});

describe('定时任务：动自己建的范围内 0 级，动别人建的范围外只有 owner（范围外一律要确认）', () => {
  const job = (who: UserIdentity) => ({ name: `zz-${who.userId}`, content: '提醒', interval: 3600 });
  const states = (s: Booted) => s.jobs().map(j => ({ name: j.name, paused: j.paused }));

  it.each([
    ['0 级群友', MEMBER],
    ['owner', OWNER],
  ])('%s在本会话建、停、启、删自己建的：不出卡，照常生效', async (_label, who) => {
    const s = await boot();
    const { name } = job(who);
    await s.call('scheduler_create_job', job(who), who);
    expect(states(s)).toEqual([{ name, paused: false }]);
    await s.call('scheduler_pause_job', { name }, who);
    expect(states(s)).toEqual([{ name, paused: true }]);
    await s.call('scheduler_resume_job', { name }, who);
    expect(states(s)).toEqual([{ name, paused: false }]);
    await s.call('scheduler_remove_job', { name }, who);
    expect(states(s)).toEqual([]);
  });

  it.each([
    'scheduler_pause_job',
    'scheduler_resume_job',
    'scheduler_remove_job',
  ])('%s 动别人建的：在范围外，谁调都要确认、没有审批服务时被拒；覆盖里关掉确认也一样（只管范围内）', async tool => {
    for (const overrides of [{}, { [`tool:${tool}`]: { confirm: false } }]) {
      const s = await boot(overrides);
      await s.call('scheduler_create_job', job(OWNER), OWNER);
      await s.call('scheduler_create_job', job(MEMBER), MEMBER);
      const before = states(s);
      expect(String((await s.call(tool, { name: job(OWNER).name }, MEMBER)).error)).toContain(NEEDS_APPROVAL);
      expect(String((await s.call(tool, { name: job(MEMBER).name }, OWNER)).error)).toContain(NEEDS_APPROVAL);
      expect(states(s)).toEqual(before);
    }
  });

  it('几个人一起建的归他们共有：其中一人、几人一起动都不出卡；夹着建它的人以外的人在范围外，要确认', async () => {
    const s = await boot();
    const PEER = { platform: 'onebot', userId: '30002' };
    const OUTSIDER = { platform: 'onebot', userId: '30003' };
    const name = 'zz-shared';
    await s.call('scheduler_create_job', { name, content: '提醒', interval: 3600 }, [MEMBER, PEER]);
    await s.call('scheduler_pause_job', { name }, MEMBER);
    expect(states(s)).toEqual([{ name, paused: true }]);
    await s.call('scheduler_resume_job', { name }, PEER);
    expect(states(s)).toEqual([{ name, paused: false }]);
    for (const who of [OUTSIDER, [MEMBER, OUTSIDER]])
      expect(String((await s.call('scheduler_pause_job', { name }, who)).error)).toContain(NEEDS_APPROVAL);
    expect(states(s)).toEqual([{ name, paused: false }]);
    await s.call('scheduler_remove_job', { name }, [PEER, MEMBER]);
    expect(states(s)).toEqual([]);
  });
});

describe('只看不改的：2 级、不确认', () => {
  it.each(READ_ONLY)('%s：1 级被拒，2 级群友调照常', async (name, args) => {
    const s = await boot();
    s.setLevel(MEMBER, 1);
    expect(String((await s.call(name, args, MEMBER)).error)).toContain(`"tool:${name}" 需等级 2`);
    s.setLevel(MEMBER, 2);
    expect((await s.call(name, args, MEMBER)).error).toBeUndefined();
  });
});
