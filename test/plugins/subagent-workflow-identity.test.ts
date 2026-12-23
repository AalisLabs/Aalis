import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '../../packages/api-approval/src/index.js';
import { authority, type OperationPolicy, type UserIdentity } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { approvingPlugin } from '../fixtures/approvals.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { passingReach } from '../fixtures/reach.js';
import { registerWorkflowDependencies } from '../fixtures/workflow.js';

// ════════════════════════════════════════════════════════════
// 工作流的运行身份（一份名单）取定义者与调用者里不全是 owner 的一方：调用者名单全是 owner 的账号时取定义者，否则取调用者。
// 定义者由本插件的入口记下（workflow_define 取这次调用那一轮的人，工作流页取登录的 owner）；覆盖即换成覆盖者，记在运行历史
// 文件的记录里、连同定义文件文本的哈希；定时与事件触发以定义者作调用者，工作流页「立即运行」的调用者是登录的 owner。手写的、
// 文件被改过的、记录读不出的没有定义者，按匿名（空名单）。权限服务不在时判不出 owner，调用者与定义者两份名单不是逐项相同的按
// 匿名。
// 真 storage-local、会话管理（tool 节点在工作流的锚会话里调）、真工具注册表与权限插件：zz_whoami 记下每次执行时的名单；
// zz_owner_only 的门槛只有 owner，运行身份不全是 owner 的被拒。workflow_define、workflow_run、workflow_remove 只有 owner、要确认（与别的替 owner 做事的操作同一规则），
// 覆盖里关掉了它们的确认：owner 的一轮定义、调用与删除不问；别人的一轮门槛不够，没有审批服务时做不了。要审批的用例另装审批
// 替身：记下请求，一律由 OWNER 批准，几个人的一轮经它批过之后调用者就是这几个人。
// ════════════════════════════════════════════════════════════

const OWNER = { platform: 'onebot', userId: '99999' };
const MEMBER = { platform: 'onebot', userId: '30001' };
const CONSOLE = { platform: 'webui', userId: 'console' };
const ID = 'zz-wf';

const yamlOf = (trigger: string) => `id: ${ID}
trigger:
${trigger}
nodes:
  - id: who
    type: tool
    tool: zz_whoami
  - id: act
    type: tool
    tool: zz_owner_only
    deps: [who]
`;
const MANUAL = yamlOf('  type: manual');
const ON_PING = yamlOf('  type: event\n  event: zz:ping');

let base: string;
let apps: App[];
let hosts: PageHost[];
/** 每次执行 zz_whoami 时的运行身份（工具调用上下文的 people，空名单即匿名） */
let actors: Array<readonly UserIdentity[]>;
/** zz_owner_only 真正执行的次数 */
let ownerOnlyRuns: number;

const defsDir = () => join(base, 'self', 'subagent', 'workflows');
const defFile = () => join(defsDir(), `${ID}.yaml`);
const runsFile = () => join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json');

interface Boot {
  owners?: UserIdentity[];
  /** 给了就在权限插件之前装审批替身，请求记在这里 */
  approvals?: ApprovalRequest[];
  authorityOverrides?: Record<string, Partial<OperationPolicy>>;
}

async function boot({
  owners = [OWNER],
  approvals: requests,
  authorityOverrides = {
    'tool:workflow_define': { confirm: false },
    'tool:workflow_run': { confirm: false },
    'tool:workflow_remove': { confirm: false },
  },
}: Boot = {}) {
  const { app } = hostedApp({ owners, authorityOverrides });
  apps.push(app);
  await registerHubs(app);
  const pages = pageHost();
  hosts.push(pages);
  await registerWorkflowDependencies(app, pages, base);
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionManagerPlugin);
  if (requests) await app.plugins.register(approvingPlugin(requests), {});
  await app.plugins.register(authorityPlugin, {});
  const host = app.bind({ tools: toolsService, events });
  const probe = (name: string) => ({
    type: 'function' as const,
    function: { name, description: '探针', parameters: { type: 'object' as const, properties: {} } },
  });
  host.tools.use.register({
    policy: { level: 0, confirm: false },
    definition: probe('zz_whoami'),
    handler: async (_args, ctx) => {
      actors.push(ctx.people);
      return 'ok';
    },
  });
  host.tools.use.register({
    policy: { level: 'owner', confirm: false },
    definition: probe('zz_owner_only'),
    handler: async () => {
      ownerOnlyRuns++;
      return 'ok';
    },
  });
  // 写与删工作流定义要交判定：放行一切、照常经执行守卫的替身
  app.bind({ provide }).provide.use(reach, passingReach);
  await app.plugins.register(subagentPlugin, {});
  for (const p of [
    storageLocalPlugin,
    toolsPlugin,
    cronEnginePlugin,
    sessionManagerPlugin,
    authorityPlugin,
    subagentPlugin,
  ]) {
    const state = app.plugins.getPlugin(p.name)?.state;
    if (state !== 'active') throw new Error(`${p.name} 未激活（state=${state}）`);
  }
  /** 以某人的身份在他亲手发起的一轮里调一个工具（这一轮的人缺省即物理发言者），结果按 JSON 读 */
  const tool = async (
    name: string,
    args: Record<string, unknown>,
    who: UserIdentity,
    people: readonly UserIdentity[] = [who],
  ) =>
    JSON.parse(
      (await host.tools.use.execute(name, args, { sessionId: 'internal', ...who, people, inbound: {} })).content,
    );
  const act = async (action: string, body: Record<string, unknown>, expected = 200) => {
    const reply = await pages.act('workflows', action, body);
    expect(reply.status, JSON.stringify(reply.body)).toBe(expected);
    return reply.body;
  };
  /** owner 看到的定义与最近一次运行 */
  const listed = async (): Promise<Array<{ id: string }>> => (await tool('workflow_list', {}, OWNER)).workflows;
  const lastRun = async () => (await tool('workflow_get_runs', { limit: 1 }, OWNER)).runs[0];
  return { app, tool, act, listed, lastRun, events: host.events.use, host };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'aalis-wf-identity-'));
  mkdirSync(join(base, 'state'), { recursive: true });
  mkdirSync(defsDir(), { recursive: true });
  apps = [];
  hosts = [];
  actors = [];
  ownerOnlyRuns = 0;
});

afterEach(async () => {
  for (const app of apps) await app.stop();
  for (const pages of hosts) pages.dispose();
  rmSync(base, { recursive: true, force: true });
});

it.each(['a', 'b'])('工具节点从 a 调用 %s，直接或间接回到 a 时拒绝创建下一次运行', async next => {
  const { app, tool } = await boot();
  const calls = [['a', next]];
  if (next === 'b') calls.push(['b', 'a']);
  for (const [id, target] of calls) {
    const yaml = `id: ${id}
trigger: {type: manual}
nodes:
  - {id: prepare, type: wait, seconds: 1}
  - {id: next, type: tool, deps: [prepare], tool: workflow_run, args: {id: ${target}}}`;
    expect((await tool('workflow_define', { yaml }, OWNER)).ok).toBe(true);
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const first = tool('workflow_run', { id: 'a' }, OWNER);
  try {
    await vi.advanceTimersByTimeAsync(12000);
    const { runs } = await tool('workflow_get_runs', {}, OWNER);
    expect(runs).toHaveLength(next === 'a' ? 1 : 2);
    expect(runs[0]).toMatchObject({ workflowId: next, status: 'failed', error: expect.stringContaining('递归') });
    expect(runs).not.toContainEqual(expect.objectContaining({ status: 'running' }));
  } finally {
    vi.useRealTimers();
    await app.plugins.disable(subagentPlugin.name);
    await first;
  }
});

describe('工作流的运行身份：定义者与调用者里不全是 owner 的一方', () => {
  it('定义者后来不是 owner 了：owner 经 workflow_run 调用按他执行，只有 owner 的一步被拒', async () => {
    const first = await boot({ owners: [OWNER, MEMBER] });
    expect((await first.tool('workflow_define', { yaml: MANUAL }, OWNER)).ok).toBe(true);
    await first.tool('workflow_run', { id: ID }, OWNER);
    expect(actors, '对照：owner 定义、owner 调用按 owner 执行').toEqual([[OWNER]]);
    expect(ownerOnlyRuns).toBe(1);
    expect((await first.tool('workflow_define', { yaml: MANUAL }, MEMBER)).ok).toBe(true);
    await first.app.stop();

    const second = await boot();
    await second.tool('workflow_run', { id: ID }, OWNER);
    expect(actors).toEqual([[OWNER], [MEMBER]]);
    expect(ownerOnlyRuns, '按他执行过不了只有 owner 的门槛').toBe(1);
  });

  it('物理发言者是 owner 的自发回合定义不了：这一轮没有人，过不了只有 owner 的门槛', async () => {
    const s = await boot();
    const result = await s.tool('workflow_define', { yaml: MANUAL }, OWNER, []);
    expect(result.error).toContain('只限 owner');
    expect(await s.listed()).toEqual([]);
  });

  it.each([
    ['workflow_define 定义、事件触发', 'tool', 'event', OWNER],
    ['工作流页定义、事件触发', 'page', 'event', CONSOLE],
  ] as const)('owner 定义的工作流由触发器触发（%s）：按定义者执行，只有 owner 的一步照常', async (_label, via, _fire, definer) => {
    const s = await boot();
    if (via === 'tool') await s.tool('workflow_define', { yaml: ON_PING }, OWNER);
    else await s.act('defineWorkflow', { input: { yaml: ON_PING } });
    // 事件触发器订阅的是不在事件表里的自定义事件
    await (s.events as unknown as { emit(event: string): Promise<void> }).emit('zz:ping');
    await expect.poll(async () => (await s.lastRun())?.status).toBe('success');
    expect(actors).toEqual([[definer]]);
    expect(ownerOnlyRuns).toBe(1);
  });

  it('工作流页「立即运行」按定义者执行，停用再启用不换定义者', async () => {
    const s = await boot();
    await s.tool('workflow_define', { yaml: MANUAL }, OWNER);
    await s.act('disableWorkflow', { rowKey: ID });
    await s.act('enableWorkflow', { rowKey: ID });
    await s.act('runWorkflow', { rowKey: ID });
    expect(actors).toEqual([[OWNER]]);
    expect(ownerOnlyRuns).toBe(1);
  });

  it('权限服务不在时判不出 owner：「立即运行」成员定义的工作流按匿名', async () => {
    const s = await boot({ owners: [OWNER, MEMBER] });
    await s.tool('workflow_define', { yaml: MANUAL }, MEMBER);
    expect(await s.app.plugins.disable(authorityPlugin.name)).toBe(true);
    expect(JSON.stringify(await s.act('runWorkflow', { rowKey: ID }, 500))).toContain('未安装权限插件');
    expect(actors).toEqual([[]]);
  });

  it('权限服务不在时，同一身份定义又调用的工作流按这个身份执行', async () => {
    const s = await boot();
    await s.act('defineWorkflow', { input: { yaml: MANUAL } });
    expect(await s.app.plugins.disable(authorityPlugin.name)).toBe(true);
    expect(JSON.stringify(await s.act('runWorkflow', { rowKey: ID }, 500))).toContain('未安装权限插件');
    expect(actors).toEqual([[CONSOLE]]);
  });

  it('几个人同轮经 workflow_run 跑（owner 批过）：节点按调用者名单执行，每个节点调用时现查：运行中把成员降到 0 级，之后门槛 1 的节点过不了', async () => {
    const requests: ApprovalRequest[] = [];
    const s = await boot({ approvals: requests });
    (s.app.bind({ authority }).authority.use as AuthorityManager).setUserLevel(MEMBER, 1);
    let level1Runs = 0;
    const probe = (name: string) => ({
      type: 'function' as const,
      function: { name, description: '探针', parameters: { type: 'object' as const, properties: {} } },
    });
    s.host.tools.use.register({
      policy: { level: 0, confirm: false },
      definition: probe('zz_demote'),
      handler: async () => {
        (s.app.bind({ authority }).authority.use as AuthorityManager).setUserLevel(MEMBER, 0);
        return 'ok';
      },
    });
    s.host.tools.use.register({
      policy: { level: 1, confirm: false },
      definition: probe('zz_level1'),
      handler: async () => {
        level1Runs++;
        return 'ok';
      },
    });
    const yaml = `id: ${ID}
trigger:
  type: manual
nodes:
  - id: who
    type: tool
    tool: zz_whoami
  - id: demote
    type: tool
    tool: zz_demote
    deps: [who]
  - id: lvl1
    type: tool
    tool: zz_level1
    deps: [demote]
`;
    expect((await s.tool('workflow_define', { yaml }, OWNER)).ok).toBe(true);
    const run = await s.tool('workflow_run', { id: ID, _approval: { reason: '<原因>' } }, OWNER, [OWNER, MEMBER]);
    expect(run).toMatchObject({ ok: false, status: 'failed', error: expect.stringContaining('lvl1') });
    expect(requests.map(({ tool, people }) => ({ tool, people }))).toEqual([
      { tool: 'workflow_run', people: [OWNER, MEMBER] },
    ]);
    expect(actors).toEqual([[OWNER, MEMBER]]);
    expect(level1Runs, '成员此刻是 0 级').toBe(0);
  });
});

describe('定义者记录', () => {
  it('定义者不写进定义文件；文件没被改过的，重启后照旧按定义者', async () => {
    const first = await boot({ owners: [OWNER, MEMBER] });
    await first.tool('workflow_define', { yaml: MANUAL }, MEMBER);
    expect(readFileSync(defFile(), 'utf8')).not.toMatch(/30001/);
    await first.app.stop();

    const second = await boot();
    await second.tool('workflow_run', { id: ID }, OWNER);
    expect(actors).toEqual([[MEMBER]]);
    expect(ownerOnlyRuns).toBe(0);
  });

  it('几个人同轮（owner 批过）定义的：记录里存两人的名单（平台:账号），重启后 owner 调用按这份名单执行', async () => {
    const requests: ApprovalRequest[] = [];
    const first = await boot({ approvals: requests });
    const defined = await first.tool('workflow_define', { yaml: MANUAL, _approval: { reason: '<原因>' } }, OWNER, [
      OWNER,
      MEMBER,
    ]);
    expect(defined.ok).toBe(true);
    await first.app.stop();
    expect(JSON.parse(readFileSync(runsFile(), 'utf8')).definers[ID]).toEqual({
      people: ['onebot:99999', 'onebot:30001'],
      sha256: expect.any(String),
    });

    const second = await boot();
    await second.tool('workflow_run', { id: ID }, OWNER);
    expect(actors).toEqual([[OWNER, MEMBER]]);
    expect(ownerOnlyRuns).toBe(0);
  });

  it.each([
    ['定义文件在磁盘上被改过', () => writeFileSync(defFile(), `${readFileSync(defFile(), 'utf8')}# 改过\n`)],
    ['运行历史文件读不出', () => writeFileSync(runsFile(), '{')],
    [
      '记录里的名单有一项拆不开（丢掉那一项会把定义者变成别人）',
      () => {
        const data = JSON.parse(readFileSync(runsFile(), 'utf8'));
        data.definers[ID].people = ['onebot:99999', 'nocolon'];
        writeFileSync(runsFile(), JSON.stringify(data));
      },
    ],
  ])('%s：重启后按匿名，owner 调用也一样', async (_label, tamper) => {
    const first = await boot();
    await first.tool('workflow_define', { yaml: MANUAL }, OWNER);
    await first.app.stop();
    tamper();

    const second = await boot();
    await second.tool('workflow_run', { id: ID }, OWNER);
    expect(actors).toEqual([[]]);
    expect(ownerOnlyRuns).toBe(0);
  });

  it('手写进定义目录的定义按匿名，文件里写的 definedBy 不认', async () => {
    writeFileSync(defFile(), `${MANUAL}definedBy:\n  platform: onebot\n  userId: '99999'\n`);
    const s = await boot();
    await s.tool('workflow_run', { id: ID }, OWNER);
    expect(actors).toEqual([[]]);
    expect(ownerOnlyRuns).toBe(0);
  });

  it('定义文件在磁盘上改过之后停用再启用：改的内容生效，没有定义者，与重载一样按匿名', async () => {
    const s = await boot();
    await s.tool('workflow_define', { yaml: MANUAL }, OWNER);
    writeFileSync(defFile(), readFileSync(defFile(), 'utf8').replace(/\bwho\b/g, 'edited'));
    await s.act('disableWorkflow', { rowKey: ID });
    await s.act('enableWorkflow', { rowKey: ID });
    const run = await s.tool('workflow_run', { id: ID }, OWNER);
    expect(run.nodes).toContainEqual(expect.objectContaining({ id: 'edited', status: 'success' }));
    expect(actors).toEqual([[]]);
    expect(ownerOnlyRuns).toBe(0);
  });

  it.each(['经 workflow_remove 删除', '手删文件后重启一次'])('定义没了（%s）再手写同样的文本：按匿名', async how => {
    const first = await boot();
    await first.tool('workflow_define', { yaml: MANUAL }, OWNER);
    const text = readFileSync(defFile(), 'utf8');
    if (how === '经 workflow_remove 删除') {
      expect((await first.tool('workflow_remove', { id: ID }, OWNER)).ok).toBe(true);
      await first.app.stop();
    } else {
      await first.app.stop();
      rmSync(defFile());
      await (await boot()).app.stop();
    }
    writeFileSync(defFile(), text);

    const last = await boot();
    await last.tool('workflow_run', { id: ID }, OWNER);
    expect(actors).toEqual([[]]);
  });
});

describe('定义工作流要 owner 审批', () => {
  it('确认没关、没有审批服务时拒绝、不保存', async () => {
    const s = await boot({ authorityOverrides: {} });
    const result = await s.tool('workflow_define', { yaml: MANUAL }, OWNER);
    expect(result.error).toContain('要确认；没有审批服务');
    expect(await s.listed()).toEqual([]);
    expect(existsSync(defFile())).toBe(false);
  });

  it('owner 批了才保存：审批里是工作流原文，只有 owner 能批', async () => {
    const requests: ApprovalRequest[] = [];
    const s = await boot({ approvals: requests, authorityOverrides: {} });
    expect((await s.tool('workflow_define', { yaml: MANUAL, _approval: { reason: '<原因>' } }, OWNER)).ok).toBe(true);
    expect(requests.map(({ tool, args, approver }) => ({ tool, yaml: args.yaml, approver }))).toEqual([
      { tool: 'workflow_define', yaml: MANUAL, approver: 'owner' },
    ]);
    expect((await s.listed()).map(def => def.id)).toEqual([ID]);
  });

  it('工作流页「新建或覆盖」照旧不问', async () => {
    const requests: ApprovalRequest[] = [];
    const s = await boot({ approvals: requests });
    await s.act('defineWorkflow', { input: { yaml: MANUAL } });
    expect(requests).toEqual([]);
  });

  it('覆盖里关掉确认时 owner 的回合免', async () => {
    const s = await boot({ authorityOverrides: { 'tool:workflow_define': { confirm: false } } });
    expect((await s.tool('workflow_define', { yaml: MANUAL }, OWNER)).ok).toBe(true);
  });
});

// 运行的出错原因带会话 id（agent 节点的几句都写「会话=…」，私聊会话的 id 带对方的账号）：交给模型的运行历史与定时任务列表
// 同一档，只看不改的 2 级，低于 2 级的群友让她列不出来
describe('运行历史要 2 级', () => {
  it('0 级的成员调 workflow_get_runs 被拒，owner 照常', async () => {
    const s = await boot();
    await s.tool('workflow_define', { yaml: MANUAL }, OWNER);
    await s.tool('workflow_run', { id: ID }, OWNER);
    expect((await s.tool('workflow_get_runs', {}, MEMBER)).error).toContain('「tool:workflow_get_runs」需等级 2');
    expect((await s.tool('workflow_get_runs', {}, OWNER)).runs).toHaveLength(1);
  });
});
