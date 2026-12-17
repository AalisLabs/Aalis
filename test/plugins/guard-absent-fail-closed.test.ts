import type { Logger } from '@aalis/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecutionGuardContext, Judgment, OperationPolicy } from '../../packages/api-authority/src/index.js';
import { type CommandPolicy, commands } from '../../packages/api-commands/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { ToolRegistry } from '../../packages/plugin-tools/src/tools.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { ref } from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// 没有执行守卫（未装 plugin-authority）时 tools / commands 两处同一口径 fail-closed：
// 等同人人都是默认等级、没人能确认。曾经整段跳过校验——门槛高于默认等级、要确认的能力零鉴权直接执行。
//   - 普通门槛高于默认等级（含只有 owner 与没写声明的）→ 拒绝并点名缺权限插件；范围内门槛不看（判定不在）
//   - 要确认（含没写声明的）→ 拒绝（没人能确认）
//   - 门槛不高于默认等级且不确认 → 照常执行；声明了 touches 的另看判定：有对这一轮的人在范围外的或要问的 → 拒绝（它们要人批）
// 注入守卫后一切交给守卫裁决，放行即执行；摘掉守卫（权限插件停用）退回 fail-closed。
// ════════════════════════════════════════════════════════════

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent } as unknown as Logger;

/** 被拒（守卫缺席）的情形：name → 声明（undefined 即没写） */
const DENIED: Record<string, CommandPolicy | undefined> = {
  'level-1': { level: 1, confirm: false },
  owner: { level: 'owner', confirm: false },
  'confirm-only': { level: 0, confirm: true },
  undeclared: undefined,
};
/** 工具另有一种：范围内门槛 0、普通门槛只有 owner 的，判定不在时按普通门槛 */
const DENIED_TOOLS: Record<string, OperationPolicy | undefined> = {
  ...DENIED,
  'owner-in-scope-0': { level: 'owner', inScope: 0, confirm: false },
};
/** 照常执行的情形 */
const ALLOWED: Record<string, CommandPolicy> = {
  'level-0': { level: 0, confirm: false },
};

function toolRegistry(): { registry: ToolRegistry; ran: string[] } {
  const registry = makeToolRegistry(silent);
  const ran: string[] = [];
  for (const [name, policy] of Object.entries({ ...DENIED_TOOLS, ...ALLOWED })) {
    registry.register(
      {
        ...(policy && { policy }),
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object', properties: {} } },
        },
        handler: async () => {
          ran.push(name);
          return 'ok';
        },
      },
      'test',
      'test',
    );
  }
  return { registry, ran };
}

function commandRegistry(): { registry: CommandRegistry; ran: string[] } {
  const registry = new CommandRegistry(silent, ref(), ref());
  const ran: string[] = [];
  for (const [name, policy] of Object.entries({ ...DENIED, ...ALLOWED })) {
    registry.command(name, name, policy && { policy }).action(async () => {
      ran.push(name);
      return 'ok';
    });
  }
  return { registry, ran };
}

const cmdInput = {
  sessionId: 's',
  platform: 'test',
  userId: 'u',
  people: [{ platform: 'test', userId: 'u' }],
  args: [],
  raw: '',
};

describe('tools：没有守卫时 fail-closed', () => {
  it('需要更高等级或需要确认的工具被拒，提示缺权限插件；handler 不执行', async () => {
    const { registry, ran } = toolRegistry();
    for (const name of Object.keys(DENIED_TOOLS)) {
      const out = await registry.execute(name, {}, toolRequest({ sessionId: 's' }));
      expect(JSON.parse(out.content).error, name).toContain('@aalis/plugin-authority');
    }
    expect(ran).toEqual([]);
  });

  it('默认等级可用且无需确认的工具照常执行', async () => {
    const { registry, ran } = toolRegistry();
    for (const name of Object.keys(ALLOWED)) {
      expect((await registry.execute(name, {}, toolRequest({ sessionId: 's' }))).content, name).toBe('ok');
    }
    expect(ran).toEqual(Object.keys(ALLOWED));
  });

  it('注入守卫后由守卫裁决：放行即执行，每次调用都过守卫', async () => {
    const { registry, ran } = toolRegistry();
    const seen: ExecutionGuardContext[] = [];
    registry.setExecutionGuard(async ctx => {
      seen.push(ctx);
      return { ok: true };
    });
    for (const name of Object.keys(DENIED_TOOLS)) {
      expect((await registry.execute(name, {}, toolRequest({ sessionId: 's' }))).content, name).toBe('ok');
    }
    expect(ran).toEqual(Object.keys(DENIED_TOOLS));
    expect(seen.map(c => c.name)).toEqual(Object.keys(DENIED_TOOLS));
  });

  it('摘掉守卫后退回 fail-closed', async () => {
    const { registry, ran } = toolRegistry();
    registry.setExecutionGuard(async () => ({ ok: true }));
    registry.setExecutionGuard(undefined);
    const out = await registry.execute('level-1', {}, toolRequest({ sessionId: 's' }));
    expect(JSON.parse(out.content).error).toContain('@aalis/plugin-authority');
    expect(ran).toEqual([]);
  });

  it('声明了 touches 的工具：处理函数之前不判，取用判定按同一口径判（门槛高于默认等级的拒绝，范围内门槛不看），判定里有拒的照它拒，回合里的调用也一样', async () => {
    const registry = makeToolRegistry(silent);
    const inRange: Judgment[] = [{ ok: true, inRange: true }];
    for (const [name, policy, take] of [
      ['take-open', { level: 0, confirm: false }, inRange],
      ['take-owner', { level: 'owner', inScope: 0, confirm: false }, inRange],
      ['take-unknown', { level: 0, confirm: false }, [{ ok: false, reason: '<判不出来历>' }]],
    ] as const) {
      registry.register(
        {
          policy,
          touches: ['session:read'],
          definition: {
            type: 'function',
            function: { name, description: name, parameters: { type: 'object', properties: {} } },
          },
          handler: async (_args, ctx) => {
            const verdict = await ctx.approveFor(take);
            return verdict.ok ? 'taken' : `refused: ${String(verdict.reason)}`;
          },
        },
        'test',
        'test',
      );
    }
    const inTurn = toolRequest({ sessionId: 's', inbound: {}, turnId: 't1', callId: 'c1' });
    expect((await registry.execute('take-open', {}, inTurn)).content).toBe('taken');
    expect((await registry.execute('take-owner', {}, inTurn)).content).toMatch(/^refused: .*@aalis\/plugin-authority/);
    expect((await registry.execute('take-unknown', {}, inTurn)).content).toBe('refused: <判不出来历>');
  });

  it('声明了 touches 的工具：判定里有对这一轮的人在范围外的或要问的，人人可用、不确认的也拒（它们要人批，没人能批），提示缺权限插件；都在范围内的照常执行', async () => {
    const registry = makeToolRegistry(silent);
    const me = { platform: 'test', userId: 'u' };
    const cases: Array<[string, Judgment[]]> = [
      [
        'take-out',
        [
          { ok: true, inRange: true },
          { ok: true, inRange: false },
        ],
      ],
      ['take-ask', [{ ok: true, inRange: true, ask: '<碰受保护的路径>' }]],
      ['take-others', [{ ok: true, inRange: true, holders: [{ platform: 'test', userId: 'other' }] }]],
      ['take-in', [{ ok: true, inRange: true }]],
      ['take-held', [{ ok: true, inRange: false, holders: [me] }]],
    ];
    for (const [name, take] of cases) {
      registry.register(
        {
          policy: { level: 0, inScope: 0, confirm: false },
          touches: ['session:operate'],
          definition: {
            type: 'function',
            function: { name, description: name, parameters: { type: 'object', properties: {} } },
          },
          handler: async (_args, ctx) => {
            const verdict = await ctx.approveFor(take);
            return verdict.ok ? 'taken' : `refused: ${String(verdict.reason)}`;
          },
        },
        'test',
        'test',
      );
    }
    const inTurn = toolRequest({ sessionId: 's', ...me, inbound: {}, turnId: 't1', callId: 'c1' });
    for (const name of ['take-out', 'take-ask', 'take-others']) {
      expect((await registry.execute(name, {}, inTurn)).content, name).toMatch(/^refused: .*@aalis\/plugin-authority/);
    }
    for (const name of ['take-in', 'take-held']) {
      expect((await registry.execute(name, {}, inTurn)).content, name).toBe('taken');
    }
  });
});

describe('commands：没有守卫时 fail-closed（与 tools 同口径）', () => {
  it('需要更高等级或需要确认的指令被拒，提示缺权限插件；handler 不执行', async () => {
    const { registry, ran } = commandRegistry();
    for (const name of Object.keys(DENIED)) {
      expect(toSource(await registry.run(name, cmdInput)), name).toContain('@aalis/plugin-authority');
    }
    expect(ran).toEqual([]);
  });

  it('默认等级可用且无需确认的指令照常执行', async () => {
    const { registry, ran } = commandRegistry();
    for (const name of Object.keys(ALLOWED)) {
      expect(toSource(await registry.run(name, cmdInput)), name).toBe('ok');
    }
    expect(ran).toEqual(Object.keys(ALLOWED));
  });

  it('门槛 2 的父分组下写了 0 级的子指令按整条路径取严：同样被拒', async () => {
    const registry = new CommandRegistry(silent, ref(), ref());
    let ran = false;
    registry.command('admin', '管理', { policy: { level: 2, confirm: false } });
    registry.command('admin.ping', 'ping', { policy: { level: 0, confirm: false } }).action(async () => {
      ran = true;
      return 'pong';
    });
    expect(toSource(await registry.run('admin', { ...cmdInput, args: ['ping'] }))).toContain('@aalis/plugin-authority');
    expect(ran).toBe(false);
  });

  it('注入守卫后由守卫裁决：放行即执行', async () => {
    const { registry, ran } = commandRegistry();
    registry.setExecutionGuard(async () => ({ ok: true }));
    for (const name of Object.keys(DENIED)) {
      expect(toSource(await registry.run(name, cmdInput)), name).toBe('ok');
    }
    expect(ran).toEqual(Object.keys(DENIED));
  });

  it('摘掉守卫后退回 fail-closed', async () => {
    const { registry, ran } = commandRegistry();
    registry.setExecutionGuard(async () => ({ ok: true }));
    registry.setExecutionGuard(undefined);
    expect(toSource(await registry.run('level-1', cmdInput))).toContain('@aalis/plugin-authority');
    expect(ran).toEqual([]);
  });
});

describe('停用权限插件：它注入 tools 与 commands 的守卫随之摘掉', () => {
  const apps: App[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop();
  });

  it('owner 停用前能用门槛 2 的工具与指令，停用后两处都按 fail-closed 拒绝', async () => {
    const { app } = hostedApp();
    apps.push(app);
    await registerHubs(app);
    app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
    // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
    for (const plugin of [gatewayPlugin, sessionValuesPlugin({}), toolsPlugin, commandsPlugin, authorityPlugin]) {
      await app.plugins.register(plugin);
    }
    const host = app.bind({ tools, commands });
    host.tools.use.register({
      policy: { level: 2, confirm: false },
      definition: {
        type: 'function',
        function: { name: 'restricted', description: '受限', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => 'ok',
    });
    host.commands.use.command('restricted', '受限', { policy: { level: 2, confirm: false } }).action(async () => 'ok');
    const owner = { sessionId: 'webui:s1', platform: 'webui', userId: 'console' };
    const callTool = async () => (await host.tools.use.execute('restricted', {}, toolRequest(owner))).content;
    const runCommand = () =>
      (host.commands.use as CommandRegistry)
        .run('restricted', {
          ...owner,
          people: [{ platform: 'webui', userId: 'console' }],
          args: [],
          raw: '',
        })
        .then(toSource);
    expect(await callTool()).toBe('ok');
    expect(await runCommand()).toBe('ok');

    await app.plugins.disable(authorityPlugin.name);
    expect(JSON.parse(await callTool()).error).toContain('@aalis/plugin-authority');
    expect(await runCommand()).toContain('@aalis/plugin-authority');
  });
});
