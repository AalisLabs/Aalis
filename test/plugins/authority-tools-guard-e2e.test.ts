import { describe, expect, it } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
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
// 这里同样不测 authorize 的数学（那有密集单测），只测三件接线事实：
//   1. restricted 工具对匿名/低等级用户执行不到
//   2. owner 能执行
//   3. public 工具不受影响（守卫没误伤）
// 另加一条：工具的身份取自 `ToolCallContext` 的授权身份 actor，而 scheduler 触发的 AI 正是靠它把
// **创建者**的等级带过来的（plugin-agent 经 originTurnOf 按 `incoming.actor ?? 发言者` 算）。
// 那条链在 commands 侧已被钉住，这里钉 tools 侧的入参形状。
// ════════════════════════════════════════════════════════════

async function makeApp(appConfig: Record<string, unknown> = {}) {
  // authority 读的是顶层宿主配置（restrictedPolicy / owners / confirmOverrides 等），不是插件入参
  const { app } = hostedApp(appConfig);
  provideEvents(app);
  app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
  // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(authorityPlugin, {});
  return app;
}

/** 注册一个探针工具并执行，返回是否真跑到了 handler、以及返回串。 */
async function runTool(
  risk: 'safe' | 'sensitive' | 'dangerous' | undefined,
  caller: { platform: string; userId?: string; actor?: { platform: string; userId: string } },
  opts: { appConfig?: Record<string, unknown>; confirm?: 'always'; memberOf?: string[] } = {},
): Promise<{ ran: boolean; out: string }> {
  const app = await makeApp(opts.appConfig);
  // 宿主侧按根激活取绑定接口：探针工具的登记与真实插件走同一条门面
  const host = app.bind({ tools, services });
  // 成员关系只在实现上（契约不加方法），测试取这次激活的实例
  if (opts.memberOf && caller.userId) {
    const manager = host.services.use.get(authority) as AuthorityManager | undefined;
    if (!manager) throw new Error('authority 服务未注册');
    manager.setUserGroups({ platform: caller.platform, userId: caller.userId }, opts.memberOf);
  }
  let ran = false;
  host.tools.use.register({
    groups: ['probe'],
    ...(risk ? { risk } : {}),
    ...(opts.confirm ? { confirm: opts.confirm } : {}),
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
  const out = await svc.execute('probe_tool', {}, toolRequest({ sessionId: 's1', ...caller }));
  await app.stop();
  return { ran, out: out.content };
}

describe('authority 执行守卫真的挂在 tools 上', () => {
  it('dangerous 工具：匿名用户执行不到（守卫 fail-open 时此断言会失败）', async () => {
    const { ran, out } = await runTool('dangerous', { platform: 'onebot', userId: 'anon' });
    expect(ran, 'dangerous 工具被 level-0 用户执行了 —— tools 侧守卫没生效').toBe(false);
    expect(out, '应返回拒绝信息').toContain('error');
  });

  it('sensitive 工具：匿名用户同样执行不到（挡 level-0 正是它的用途）', async () => {
    const { ran } = await runTool('sensitive', { platform: 'onebot', userId: 'anon' });
    expect(ran).toBe(false);
  });

  it('sensitive 工具：owner 可以执行（授权轴放行，且该档不附带确认）', async () => {
    const { ran } = await runTool('sensitive', { platform: 'webui', userId: 'console' });
    expect(ran, 'owner 被守卫误拦 —— 权限系统把自己锁死了').toBe(true);
  });

  it('dangerous 工具：**owner 也过不去**，因为该档附带 confirm 而本实例没有审批服务', async () => {
    // 这不是缺陷，是设计：确认轴对 owner 同样生效（守卫注释：「owner 也吃，防注入借权」）。
    // 没有审批服务就没人能批 —— cron 等无人值守上下文要靠 skipConfirm 显式豁免，而不是靠 owner 身份自动绕过。
    // 写成断言是为了钉住这条语义：哪天有人让 owner 自动跳过确认，这里会红。
    // 有审批服务时的批准与拒绝见 authority-approvals-e2e.test.ts。
    const { ran, out } = await runTool('dangerous', { platform: 'webui', userId: 'console' });
    expect(ran).toBe(false);
    // 拒绝原因要指出「无处询问」，否则用户会以为是 owner 拒绝了
    expect(out).toContain('审批服务不在');
  });

  it('未声明 risk 的工具对普通用户照常可用（守卫不得误伤 public）', async () => {
    const { ran, out } = await runTool(undefined, { platform: 'onebot', userId: 'alice' });
    expect(ran, 'public 工具被误拦').toBe(true);
    expect(out).toBe('ran');
  });

  it('身份取自 ToolCallContext —— 换个身份结论就变（证明守卫读的是入参不是全局态）', async () => {
    const anon = await runTool('sensitive', { platform: 'onebot', userId: 'anon' });
    const owner = await runTool('sensitive', { platform: 'webui', userId: 'console' });
    expect([anon.ran, owner.ran], '两种身份得到同一结论 —— 守卫没在读 callCtx').toEqual([false, true]);
  });

  it('无主体的授权身份（没有人的注入）：物理发言者是 owner 也不放行 sensitive——等级按默认、owner 判定不命中空串', async () => {
    // 没有人的注入回填 selfInitiatedActor，它就是授权身份：授权轴按它，不回退到物理发言者字段
    const { ran, out } = await runTool('sensitive', {
      platform: 'webui',
      userId: 'console',
      actor: selfInitiatedActor('webui'),
    });
    expect(ran, '无主体 actor 被当成 owner 放行了 —— 空 userId 命中了 owner/等级查表').toBe(false);
    expect(out).toContain('error');
  });

  it('restrictedPolicy 白名单只免确认、不放宽授权：等级不够、授权身份是无主体的照样拒', async () => {
    // 白名单是 owner 给自动化开的免确认口。授权轴先裁决，等级不够就拒，白名单救不回来——
    // 否则 owner 配 allow:['tool:*'] 之后任何人（含被封禁到负等级的）都能调 dangerous 工具。
    const appConfig = { restrictedPolicy: { allow: ['tool:*'] } };
    const anon = await runTool('dangerous', { platform: 'onebot', userId: 'anon' }, { appConfig });
    expect(anon.ran, '白名单替等级不够的用户放行了').toBe(false);
    const selfInitiated = await runTool(
      'dangerous',
      { platform: 'webui', userId: 'console', actor: selfInitiatedActor('webui') },
      { appConfig },
    );
    expect(selfInitiated.ran, '白名单借物理发言者（owner）身份替无主体回合放行了').toBe(false);
    // 对照：同一配置下 owner 本人的 dangerous（session 档确认）被白名单免掉确认，照常执行
    const owner = await runTool('dangerous', { platform: 'webui', userId: 'console' }, { appConfig });
    expect(owner.ran).toBe(true);
    // always 档免不掉：没有审批服务即拒
    const always = await runTool(
      'dangerous',
      { platform: 'webui', userId: 'console' },
      { appConfig, confirm: 'always' },
    );
    expect(always.ran).toBe(false);
    expect(always.out).toContain('审批服务不在');
  });

  it('权限组：组里写 tool-group:probe 的 0 级成员能调 probe 组里门槛 1 的工具，别人照旧不能', async () => {
    const appConfig = { authorityGroups: { probers: ['tool-group:probe'] } };
    const member = await runTool(
      'sensitive',
      { platform: 'onebot', userId: 'm1' },
      { appConfig, memberOf: ['probers'] },
    );
    expect(member.ran, '守卫没把工具的分组交给权限服务，或权限服务没按所属组放行').toBe(true);
    const other = await runTool('sensitive', { platform: 'onebot', userId: 'm2' }, { appConfig });
    expect(other.ran).toBe(false);
  });
});
