import { afterEach, expect, it } from 'vitest';
import { backgroundTasks, type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, hostConfig } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { defaultsFrom } from '../../packages/schema-config/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 后台任务的两项上限改了当场生效：工具注册表不重载，在跑的工具不中止，必需工具服务的插件不跟着重启；已经在等的照开始时的上限，
// 下一次调用用新的。
// ════════════════════════════════════════════════════════════

const SESSION = 'zz-live';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

it('改两项上限：在跑的照旧跑完，必需工具服务的插件不重启，下一次调用按新的名额与等待上限', async () => {
  const section = (background: { maxWaitSeconds: number; maxPerSession: number }) => ({
    ...defaultsFrom(toolsPlugin.configSchema),
    background,
  });
  const { app, store } = hostedApp({
    plugins: { [toolsPlugin.name]: section({ maxWaitSeconds: 600, maxPerSession: 2 }) },
  });
  apps.push(app);
  await registerHubs(app);
  provideGateway(app);
  await app.plugins.register(sessionValuesPlugin({}), {});
  await registerFromDoc(app, store, toolsPlugin);
  let starts = 0;
  const runs: { ctx: ToolCallContext; finish(): void }[] = [];
  // 声明可转后台的工具由一个必需工具服务的插件登记
  await app.plugins.register(
    definePlugin({
      name: 'zz-live-consumer',
      uses: { tools },
      apply: caps => {
        starts++;
        caps.tools.use.register({
          definition: {
            type: 'function',
            function: { name: 'zz_slow', description: 'zz', parameters: { type: 'object', properties: {} } },
          },
          background: {},
          policy: { level: 0, confirm: false },
          handler: (_args, ctx) =>
            new Promise((resolve, reject) => {
              runs.push({ ctx, finish: () => resolve('{"done":true}') });
              ctx.signal?.addEventListener('abort', () => reject(ctx.signal?.reason), { once: true });
            }),
        });
      },
    }),
    {},
  );
  const host = app.bind({ backgroundTasks, hostConfig, tools });
  let seq = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    seq++;
    const { content } = await host.tools.use.execute(
      name,
      args,
      toolRequest({
        sessionId: SESSION,
        platform: 'webui',
        userId: 'console',
        inbound: {},
        turnId: `zz-turn-${seq}`,
        callId: `zz-call-${seq}`,
      }),
    );
    return JSON.parse(content) as Record<string, unknown>;
  };
  const running = () => host.backgroundTasks.use.list().filter(task => task.status === 'running').length;

  const first = await call('zz_slow', { runInBackground: true });
  const waiting = call('zz_slow', { waitSeconds: 100 });
  expect(String((await call('zz_slow', { runInBackground: true })).error)).toContain('上限 2');

  const applied = await host.hostConfig.use.applyPluginConfig(
    toolsPlugin.name,
    section({ maxWaitSeconds: 1, maxPerSession: 3 }),
  );
  expect(applied).toMatchObject({ status: 'applied', changed: true, reloaded: false });
  expect(starts, '必需工具服务的插件没有重启').toBe(1);
  expect(
    runs.map(run => run.ctx.signal?.aborted),
    '在跑的没有中止',
  ).toEqual([false, false]);

  // 新的一次占到第三个名额，等满新的上限（1 秒）就转后台；background_wait 也只等 1 秒
  const [third, waited] = await Promise.all([
    call('zz_slow', { waitSeconds: 100 }),
    call('background_wait', { taskIds: [first.taskId], waitSeconds: 100 }),
  ]);
  expect(third.taskId).toBeTypeOf('string');
  expect(JSON.stringify(waited)).toContain('running');
  expect(running(), '改之前就在前台等的那一次照旧等着').toBe(2);
  expect(String((await call('zz_slow', { runInBackground: true })).error)).toContain('上限 3');

  runs[1].finish();
  expect(await waiting).toEqual({ done: true });
  // 声明是登记时写好的，不重新登记：上限的数值不写进去
  const described = JSON.stringify(host.tools.use.getDefinitions({ selection: { groups: ['*'], switches: {} } }));
  expect(described).toContain('background_wait');
  expect(described).not.toContain('600');
});
