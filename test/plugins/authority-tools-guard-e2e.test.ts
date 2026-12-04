import { describe, expect, it } from 'vitest';
import { authority, type OperationPolicy } from '../../packages/api-authority/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { provide, services } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { selfInitiatedActor } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// authority 执行守卫 —— tools 侧端到端
//
// 与 authority-guard-e2e.test.ts（commands 侧）成对。补它是因为实测发现：
// 把 plugin-authority 里 **tools 侧**的 `setExecutionGuard` 注入整块摘掉，
// 1191 个用例零转红 —— 而 AI 调 shell.exec / 文件写删这类危险工具走的正是这半，
// commands 那半只覆盖用户手敲的斜杠指令。
//
// 这里同样不测 authorize 的数学（那有密集单测），只测接线事实：
//   1. 门槛高于调用者等级的工具执行不到，够的执行到，只有 owner 的只有 owner 执行到
//   2. 没写声明的工具按 2 级、要确认
//   3. owner 在宿主配置 authorityOverrides 里对一个操作改的门槛与确认生效
// 另加一条：工具的身份取自 `ToolCallContext` 的授权身份 actor，而 scheduler 触发的 AI 正是靠它把
// **创建者**的等级带过来的（plugin-agent 经 originTurnOf 按 `incoming.actor ?? 发言者` 算）。
// 那条链在 commands 侧已被钉住，这里钉 tools 侧的入参形状。
// ════════════════════════════════════════════════════════════

async function makeApp(appConfig: Record<string, unknown> = {}) {
  // authority 读的是顶层宿主配置（owners / authorityOverrides 等），不是插件入参
  const { app } = hostedApp(appConfig);
  provideEvents(app);
  app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
  // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(authorityPlugin, {});
  return app;
}

type Caller = { platform: string; userId?: string; actor?: { platform: string; userId: string } };

/** 注册一个探针工具（policy 不给即没写声明）并执行，返回是否真跑到了 handler、以及返回串。 */
async function runTool(
  policy: OperationPolicy | undefined,
  caller: Caller,
  opts: { appConfig?: Record<string, unknown>; memberOf?: string[]; level?: number } = {},
): Promise<{ ran: boolean; out: string }> {
  const app = await makeApp(opts.appConfig);
  // 宿主侧按根激活取绑定接口：探针工具的登记与真实插件走同一条门面
  const host = app.bind({ tools, services });
  const who = caller.actor ?? (caller.userId ? { platform: caller.platform, userId: caller.userId } : undefined);
  if (who && (opts.memberOf || opts.level !== undefined)) {
    // 成员关系只在实现上（契约不加方法），测试取这次激活的实例
    const manager = host.services.use.get(authority) as AuthorityManager | undefined;
    if (!manager) throw new Error('authority 服务未注册');
    if (opts.memberOf) manager.setUserGroups(who, opts.memberOf);
    if (opts.level !== undefined) manager.setUserLevel(who, opts.level);
  }
  let ran = false;
  host.tools.use.register({
    groups: ['probe'],
    ...(policy ? { policy } : {}),
    definition: {
      type: 'function',
      function: { name: 'probe_tool', description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => {
      ran = true;
      return 'ran';
    },
  });

  if (!host.tools.present) throw new Error('tools 服务未注册');
  const svc = host.tools.use;
  // 人亲手发起的一轮：出得了卡的话卡卡在审批服务不在上
  const out = await svc.execute('probe_tool', {}, toolRequest({ sessionId: 's1', inbound: {}, ...caller }));
  await app.stop();
  return { ran, out: out.content };
}

const OWNER: Caller = { platform: 'webui', userId: 'console' };
const ALICE: Caller = { platform: 'onebot', userId: 'alice' };
const L1: OperationPolicy = { level: 1, confirm: false };
const overrides = (policy: Partial<OperationPolicy>) => ({ authorityOverrides: { 'tool:probe_tool': policy } });

describe('authority 执行守卫真的挂在 tools 上', () => {
  it('门槛 1 的工具：0 级执行不到、1 级执行到（守卫 fail-open 时前一条会失败）', async () => {
    const anon = await runTool(L1, ALICE);
    expect(anon.ran, '门槛 1 的工具被 0 级用户执行了 —— tools 侧守卫没生效').toBe(false);
    expect(anon.out).toContain('需等级 1');
    expect((await runTool(L1, ALICE, { level: 1 })).ran).toBe(true);
  });

  it('owner 能执行门槛 1、不确认的工具（权限系统没把自己锁死）', async () => {
    expect((await runTool(L1, OWNER)).ran).toBe(true);
  });

  it('只有 owner 的工具：9 级执行不到，owner 执行到', async () => {
    const policy: OperationPolicy = { level: 'owner', confirm: false };
    const high = await runTool(policy, ALICE, { level: 9 });
    expect(high.ran).toBe(false);
    expect(high.out).toContain('只限 owner');
    expect((await runTool(policy, OWNER)).ran).toBe(true);
  });

  it('要确认的工具：owner 也过不去，因为本实例没有审批服务', async () => {
    // 确认对 owner 同样生效（防注入借权）。没有审批服务就没人能批，写成断言钉住：哪天有人让 owner 自动跳过确认，这里会红。
    // 有审批服务时的批准与拒绝见 authority-approvals-e2e.test.ts。
    const { ran, out } = await runTool({ level: 0, confirm: true }, OWNER);
    expect(ran).toBe(false);
    // 拒绝原因要指出「无处询问」，否则用户会以为是 owner 拒绝了
    expect(out).toContain('审批服务不在');
  });

  it('没写声明的工具按 2 级、要确认：关掉确认后 1 级被等级挡、2 级执行到；不关时 2 级与 owner 被确认挡', async () => {
    const low = await runTool(undefined, ALICE, { level: 1, appConfig: overrides({ confirm: false }) });
    expect(low.ran).toBe(false);
    expect(low.out).toContain('需等级 2');
    expect((await runTool(undefined, ALICE, { level: 2, appConfig: overrides({ confirm: false }) })).ran).toBe(true);
    const enough = await runTool(undefined, ALICE, { level: 2 });
    expect([enough.ran, enough.out.includes('审批服务不在')]).toEqual([false, true]);
    expect((await runTool(undefined, OWNER)).out).toContain('审批服务不在');
  });

  it('覆盖能把门槛调成只有 owner，也能把只有 owner 调低', async () => {
    const raised = await runTool(L1, ALICE, { level: 5, appConfig: overrides({ level: 'owner' }) });
    expect(raised.ran).toBe(false);
    expect(raised.out).toContain('只限 owner');
    const lowered = await runTool({ level: 'owner', confirm: false }, ALICE, { appConfig: overrides({ level: 0 }) });
    expect(lowered.ran).toBe(true);
  });

  it('覆盖关掉没写声明的工具的确认：门槛不变，够门槛的非 owner 直接做，不在回合里的调用也能用', async () => {
    const appConfig = overrides({ confirm: false });
    expect((await runTool(undefined, ALICE, { level: 2, appConfig })).ran, '确认的覆盖只对 owner 生效了').toBe(true);
    expect((await runTool(undefined, ALICE, { level: 1, appConfig })).ran, '关掉确认把门槛也放宽了').toBe(false);
    // toolRequest 不带 inbound：不在由入站消息驱动的回合里（编排的节点、MCP 服务端等）
    const autonomous = await runTool(
      undefined,
      { ...ALICE, actor: { platform: 'onebot', userId: 'alice' } },
      {
        level: 2,
        appConfig,
      },
    );
    expect(autonomous.ran).toBe(true);
  });

  it('判定没接上时按普通门槛：范围内门槛 0、普通门槛只有 owner 的工具，0 级执行不到', async () => {
    const { ran, out } = await runTool({ level: 'owner', inScope: 0, confirm: false }, ALICE);
    expect(ran).toBe(false);
    expect(out).toContain('只限 owner');
  });

  it('身份取自 ToolCallContext —— 换个身份结论就变（证明守卫读的是入参不是全局态）', async () => {
    const anon = await runTool(L1, ALICE);
    const owner = await runTool(L1, OWNER);
    expect([anon.ran, owner.ran], '两种身份得到同一结论 —— 守卫没在读 callCtx').toEqual([false, true]);
  });

  it('无主体的授权身份（没有人的注入）：物理发言者是 owner 也不放行门槛 1 的工具——等级按默认、owner 判定不命中空串', async () => {
    // 没有人的注入回填 selfInitiatedActor，它就是授权身份：授权轴按它，不回退到物理发言者字段
    const { ran, out } = await runTool(L1, { ...OWNER, actor: selfInitiatedActor('webui') });
    expect(ran, '无主体 actor 被当成 owner 放行了 —— 空 userId 命中了 owner/等级查表').toBe(false);
    expect(out).toContain('error');
  });

  it('权限组：组里写 tool-group:probe 的 0 级成员能调 probe 组里门槛 1 的工具，别人照旧不能', async () => {
    const appConfig = { authorityGroups: { probers: ['tool-group:probe'] } };
    const member = await runTool(L1, { platform: 'onebot', userId: 'm1' }, { appConfig, memberOf: ['probers'] });
    expect(member.ran, '守卫没把工具的分组交给权限服务，或权限服务没按所属组放行').toBe(true);
    const other = await runTool(L1, { platform: 'onebot', userId: 'm2' }, { appConfig });
    expect(other.ran).toBe(false);
  });
});
