import { afterEach, describe, expect, it } from 'vitest';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, lifecycle } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 普通（不可转后台的）工具调用随这条登记撤回中止：所属插件停用时，处理函数收到的信号随之断开，中止原因写明「工具 X 已撤回
// 登记」，回执是这句话，不是裸的 AbortError；处理函数收到信号断开后照常交回结果的（做了一半的副作用照实交回做了哪些），
// 回执原样是它，不换成中止的报错。处理函数是替身，一直不回，只在收到的信号断开时落定。
// 所属插件停下时先等它在跑的处理函数落定（信号已断），再进它的清理：清理拆掉的资源，处理函数收尾时还在用。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 起工具插件与一个只登记 zz_tool 的插件（清理时调 onDispose，background 时登记成可转后台的）：交回经执行器调它、在对话回合里
 * 调它并当场转后台、停用它所属插件的办法
 */
async function withTool(
  handler: RegisteredTool['handler'],
  { onDispose, background }: { onDispose?: () => void; background?: boolean } = {},
) {
  const { app } = hostedApp();
  provideEvents(app);
  apps.push(app);
  const host = app.bind({ tools });
  // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(toolsPlugin, {});
  const owner = definePlugin({
    name: 'zz-tool-owner',
    uses: { tools, lifecycle },
    apply({ tools, lifecycle }) {
      if (onDispose) lifecycle.use.onDispose(onDispose);
      tools.use.register({
        definition: {
          type: 'function',
          function: { name: 'zz_tool', description: 'zz', parameters: { type: 'object', properties: {} } },
        },
        handler,
        policy: { level: 0, confirm: false },
        ...(background ? { background: {} } : {}),
      });
    },
  });
  await app.plugins.register(owner, {});
  return {
    execute: () => host.tools.use.execute('zz_tool', {}, toolRequest({ sessionId: 'zz-session' })),
    runInBackground: () =>
      host.tools.use.execute(
        'zz_tool',
        { runInBackground: true },
        toolRequest({ sessionId: 'zz-session', inbound: {}, turnId: 'zz-turn', callId: 'zz-call' }),
      ),
    disable: () => app.plugins.disable(owner.name),
  };
}

describe('普通工具调用随撤回登记中止', () => {
  it('处理函数在跑、所属插件停用：它收到的信号已断，回执写明撤回登记', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const { execute, disable } = await withTool(
      (_args, ctx) =>
        new Promise<string>((_, reject) => {
          signals.push(ctx.signal);
          ctx.signal?.addEventListener('abort', () => reject(ctx.signal?.reason), { once: true });
        }),
    );

    const pending = execute();
    await expect.poll(() => signals.length).toBe(1);
    await disable();
    expect(signals[0]?.aborted).toBe(true);
    expect(JSON.parse((await pending).content)).toEqual({ error: '工具 zz_tool 已撤回登记' });
  });

  it('处理函数收到信号断开后照常交回结果：回执原样是它', async () => {
    let started = false;
    const { execute, disable } = await withTool(
      (_args, ctx) =>
        new Promise<string>(resolve => {
          started = true;
          ctx.signal?.addEventListener('abort', () => resolve('zz-做了一半'), { once: true });
        }),
    );

    const pending = execute();
    await expect.poll(() => started).toBe(true);
    await disable();
    expect((await pending).content).toBe('zz-做了一半');
  });
});

describe('所属插件停下时先等它在跑的处理函数落定，再进它的清理', () => {
  /** 处理函数替身：信号断开后再过 50 毫秒才落定，落定与清理按先后记进 order */
  function settlesLate(order: string[]) {
    let started = false;
    const handler: RegisteredTool['handler'] = (_args, ctx) =>
      new Promise<string>(resolve => {
        started = true;
        ctx.signal?.addEventListener(
          'abort',
          () =>
            setTimeout(() => {
              order.push('处理函数落定');
              resolve('zz-收尾');
            }, 50),
          { once: true },
        );
      });
    return { handler, started: () => started, onDispose: () => void order.push('清理') };
  }

  it('普通调用', async () => {
    const order: string[] = [];
    const { handler, started, onDispose } = settlesLate(order);
    const { execute, disable } = await withTool(handler, { onDispose });

    const pending = execute();
    await expect.poll(started).toBe(true);
    await disable();
    expect(order).toEqual(['处理函数落定', '清理']);
    expect((await pending).content).toBe('zz-收尾');
  });

  it('转到后台的调用', async () => {
    const order: string[] = [];
    const { handler, started, onDispose } = settlesLate(order);
    const { runInBackground, disable } = await withTool(handler, { onDispose, background: true });

    expect(JSON.parse((await runInBackground()).content)).toMatchObject({ status: 'running' });
    await expect.poll(started).toBe(true);
    await disable();
    expect(order).toEqual(['处理函数落定', '清理']);
  });
});
