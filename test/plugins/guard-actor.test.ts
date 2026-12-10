import { describe, expect, it, vi } from 'vitest';
import type { ExecutionGuardContext } from '../../packages/api-authority/src/index.js';
import { commands as commandsService } from '../../packages/api-commands/src/index.js';
import { events as eventsService } from '../../packages/api-events/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import authority from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideEvents, registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 守卫上下文的这一轮的人（tools、commands → guard → authority）：
//   1. plugin-tools 把这次调用那一轮的人原样交给守卫，platform 保持会话值（审批的发起类别等按会话平台判）；
//   2. plugin-commands 把聊天里敲的指令按 peopleOf 取这一轮的人交给守卫：是发出者本人，没有账号的是空名单；platform 与 userId
//      照消息原样；
//   3. plugin-authority 的等级裁决按这一轮的人：物理发言者匿名、名单是 owner 的能执行门槛 1 的工具；空名单按 0 级，不能，也不出卡。
// ════════════════════════════════════════════════════════════

describe('守卫上下文的这一轮的人', () => {
  it('plugin-tools 把这一轮的人交给守卫，platform 保持会话值', async () => {
    const app = new App({ logger: silentLogger() });
    provideEvents(app);
    // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
    await app.plugins.register(sessionValuesPlugin({}), {});
    await app.plugins.register(toolsPlugin, {});
    const { tools } = app.bind({ tools: toolsService });
    let seen: ExecutionGuardContext | undefined;
    tools.use.setExecutionGuard(async g => {
      seen = g;
      return { ok: true };
    });
    tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'probe_g', description: '探针', parameters: { type: 'object', properties: {} } },
      },
      handler: async () => 'ok',
    });
    const people = [{ platform: 'webui', userId: 'console' }];
    await tools.use.execute('probe_g', {}, { sessionId: 's1', platform: 'onebot', people });
    await app.stop();
    expect(seen?.people).toEqual(people);
    expect(seen?.platform, '审批的发起类别等按会话平台判，不得被这一轮的人覆盖').toBe('onebot');
  });

  it('plugin-commands：聊天里敲的指令，这一轮的人是发出者本人，没有账号的是空名单', async () => {
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    await app.plugins.register(gatewayPlugin);
    await app.plugins.register(commandsPlugin);
    const { commands, events } = app.bind({ commands: commandsService, events: eventsService });
    const seen: ExecutionGuardContext[] = [];
    commands.use.setExecutionGuard(async g => {
      seen.push(g);
      return { ok: true };
    });
    commands.use.command('probe', '探针').action(async () => 'ok');
    const message = { content: '/probe', sessionId: 's1', platform: 'onebot' };
    await events.use.emit('inbound:message', { ...message, userId: '30001' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await events.use.emit('inbound:message', message);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await app.stop();
    expect(seen.map(g => [g.people, g.platform, g.userId])).toEqual([
      [[{ platform: 'onebot', userId: '30001' }], 'onebot', '30001'],
      [[], 'onebot', undefined],
    ]);
  });

  it('等级裁决按这一轮的人：物理发言者匿名、名单是 owner 的可执行门槛 1 的工具；空名单按 0 级，不能，也不出卡', async () => {
    const run = async (people: Array<{ platform: string; userId: string }>): Promise<[boolean, string]> => {
      // authority 裁决要读配置文档（owners 等），宿主经 host-config 提供
      const { app } = hostedApp();
      provideEvents(app);
      app.bind({ provide }).provide.use(storage, memoryStorage().service as never);
      await app.plugins.register(sessionValuesPlugin({}), {});
      await app.plugins.register(toolsPlugin, {});
      await app.plugins.register(authority, {});
      let ran = false;
      const { tools } = app.bind({ tools: toolsService });
      tools.use.register({
        policy: { level: 1, confirm: false },
        definition: {
          type: 'function',
          function: { name: 'probe_s', description: '探针', parameters: { type: 'object', properties: {} } },
        },
        handler: async () => {
          ran = true;
          return 'ok';
        },
      });
      const { content } = await tools.use.execute(
        'probe_s',
        {},
        { sessionId: 's1', platform: 'onebot', people, inbound: {} },
      );
      await app.stop();
      return [ran, content];
    };
    // webui:console 是 authority-manager 硬编码的 owner 快速通道（本机控制台）
    expect((await run([{ platform: 'webui', userId: 'console' }]))[0], '名单是 owner 应放行').toBe(true);
    const [ran, content] = await run([]);
    expect(ran, '空名单应被挡').toBe(false);
    expect(content).toContain('需等级 1（当前 0）');
    expect(content).toContain('这一轮不是人亲手发起的，出不了审批卡');
  });
});
