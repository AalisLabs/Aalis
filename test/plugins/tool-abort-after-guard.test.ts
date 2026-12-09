import { App } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 守卫（authority 的人工确认）可能等很久：期间回合被停下（停止键、禁言等）后，
// 用户稍后按下的 y 不该替一个已死的回合执行写操作——工具服务在守卫放行后再看一眼 signal。
// ════════════════════════════════════════════════════════════

async function setup() {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, {});
  let executed = 0;
  const host = app.bind({ tools: toolsService });
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'probe', description: '探针', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => {
      executed++;
      return 'done';
    },
  });
  if (!host.tools.present) throw new Error('tools 服务未注册');
  const tools = host.tools.use;
  return { app, tools, executed: () => executed };
}

describe('工具执行与回合中止信号', () => {
  it('守卫等待期间回合中止：守卫放行后也不执行，返回「回合已中止」', async () => {
    const { app, tools, executed } = await setup();
    try {
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      let seenSignal: AbortSignal | undefined;
      tools.setExecutionGuard(async g => {
        seenSignal = g.signal; // 守卫拿得到信号（等 owner 审批时据它撤销）
        await gate;
        return { ok: true }; // 放行（相当于审批迟到了）
      });
      const ac = new AbortController();
      const pending = tools.execute('probe', {}, toolRequest({ sessionId: 's', platform: 'cli', signal: ac.signal }));
      await new Promise(r => setTimeout(r, 0));
      ac.abort();
      release();
      const result = await pending;
      expect(seenSignal?.aborted, '回合中止时守卫拿到的信号随之断开').toBe(true);
      expect(JSON.parse(result.content).error).toContain('回合已中止');
      expect(executed()).toBe(0);
    } finally {
      await app.stop();
    }
  });

  it('未中止：守卫放行后照常执行', async () => {
    const { app, tools, executed } = await setup();
    try {
      tools.setExecutionGuard(async () => ({ ok: true }));
      const ac = new AbortController();
      const result = await tools.execute(
        'probe',
        {},
        toolRequest({ sessionId: 's', platform: 'cli', signal: ac.signal }),
      );
      expect(result.content).toBe('done');
      expect(executed()).toBe(1);
    } finally {
      await app.stop();
    }
  });
});
