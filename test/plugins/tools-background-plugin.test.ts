import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type { SessionInfo } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import {
  backgroundTasks,
  type RegisteredTool,
  type ToolCallContext,
  type ToolExecutionResult,
  tools,
} from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, lifecycle, provide, services } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideEvents, registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// plugin-tools 的转后台接线：配置的两项上限、backgroundTasks 服务、会话名下的事的登记、会话删除事件与应用停机、
// 停用时落成 interrupted 并写进插件数据、停用之后不再接可转后台的调用、storage 晚于本插件上线时照样读回、走开又回来时补写。
// 执行器本身的规则见 tools-background.test.ts，重启读回见 test/integration/background-restart.test.ts。
// ════════════════════════════════════════════════════════════

const SESSION = 'zz-6b-plugin-session';
/** 测试工具的权限声明：人人可调、不要确认 */
const OPEN = { level: 0, confirm: false } as const;
const FILE = 'pluginData:/tools/background-tasks.json';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

/** 内存存储：按完整的存储地址存 */
function pluginDataStorage(files = new Map<string, string>()): StorageService {
  return {
    async readFile(uri: string) {
      const text = files.get(uri);
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return text;
    },
    async writeFile(uri: string, data: string | Buffer) {
      files.set(uri, String(data));
    },
  } as unknown as StorageService;
}

interface Run {
  ctx: ToolCallContext;
  finish(result?: string): void;
}

/** hubs 为 true 时装事件、钩子与贡献点三个枢纽插件，否则宿主根直接提供事件总线 */
async function start(config: Record<string, unknown> = {}, opts: { storage?: StorageService; hubs?: boolean } = {}) {
  const { app, store } = hostedApp({ plugins: { [toolsPlugin.name]: config } });
  if (opts.hubs) await registerHubs(app);
  else provideEvents(app);
  provideGateway(app);
  apps.push(app);
  const host = app.bind({ provide, events, tools, backgroundTasks, contributions });
  if (opts.storage) host.provide.use(storage, opts.storage);
  // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await registerFromDoc(app, store, toolsPlugin);
  const runs: Run[] = [];
  const tool: Omit<RegisteredTool, 'pluginName'> = {
    definition: {
      type: 'function',
      function: { name: 'zz_slow', description: 'zz', parameters: { type: 'object', properties: {} } },
    },
    background: {},
    policy: OPEN,
    // 随信号停下（处理函数的约定）：撤回登记要等它落定
    handler: (_args, ctx) =>
      new Promise((resolve, reject) => {
        runs.push({ ctx, finish: (result = 'zz-done') => resolve(result) });
        ctx.signal?.addEventListener('abort', () => reject(ctx.signal?.reason), { once: true });
      }),
  };
  host.tools.use.register(tool);
  const notices: IncomingMessage[] = [];
  host.events.use.on('inbound:message', message => {
    notices.push(message);
  });
  let seq = 0;
  const run = async (args: Record<string, unknown>) => {
    seq++;
    const result: ToolExecutionResult = await host.tools.use.execute(
      'zz_slow',
      args,
      toolRequest({
        sessionId: SESSION,
        platform: 'webui',
        userId: 'console',
        selection: { groups: ['other'], switches: {} },
        inbound: {},
        turnId: `zz-turn-${seq}`,
        callId: `zz-call-${seq}`,
      }),
    );
    return JSON.parse(result.content) as Record<string, unknown>;
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));
  return { app, host, runs, notices, run, settle, tasks: () => host.backgroundTasks.use };
}

describe('plugin-tools 的转后台接线', () => {
  it('提供 backgroundTasks；配置的每会话上限生效', async () => {
    const w = await start({ background: { maxPerSession: 1 } });
    const first = await w.run({ runInBackground: true });
    expect(
      w
        .tasks()
        .list()
        .map(t => t.id),
    ).toEqual([first.taskId]);
    const refused = await w.run({ runInBackground: true });
    expect(String(refused.error)).toContain('上限 1');
    expect(w.runs).toHaveLength(1);
  });

  it('前台最多等待超出计时器能表示的范围时不认，回落默认值', async () => {
    const w = await start({ background: { maxWaitSeconds: 9_999_999 } });
    // 认了的话计时器按 1 毫秒算，这次调用当场就转到后台
    const call = w.run({ waitSeconds: 9_999_999 });
    await w.settle();
    expect(w.tasks().list()).toEqual([]);
    w.runs[0].finish('{"done":true}');
    expect(await call).toEqual({ done: true });
  });

  it('会话删除事件只删掉登记、不中止（叫停在删除之前，经会话名下的事）；归档（会话更新为 archived）不停', async () => {
    const w = await start();
    await w.run({ runInBackground: true });
    await w.host.events.use.emit('session:updated', { id: SESSION, status: 'archived' } as SessionInfo);
    expect(
      w
        .tasks()
        .list()
        .map(t => t.status),
    ).toEqual(['running']);
    expect(w.runs[0].ctx.signal?.aborted).toBe(false);
    await w.host.events.use.emit('session:deleted', SESSION);
    expect(w.runs[0].ctx.signal?.aborted).toBe(false);
    expect(w.tasks().list()).toEqual([]);
  });

  it('登记会话名下的后台任务：count 数给的会话里在跑的，stop 中止并等落定、落成 stopped', async () => {
    const w = await start({}, { hubs: true });
    await w.run({ runInBackground: true });
    const found = w.host.contributions.use
      .collect('session:holdings')
      .find(handle => handle.key.startsWith(`${toolsPlugin.name}/`));
    if (!found) throw new Error('工具插件没有登记 session:holdings');
    const holding = found.spec;
    expect(toSource(holding.label)).toBe('后台任务');
    expect(holding.count([SESSION])).toBe(1);
    expect(holding.count(['zz-none'])).toBe(0);
    await holding.stop([SESSION]);
    expect(w.runs[0].ctx.signal?.aborted).toBe(true);
    expect(
      w
        .tasks()
        .list()
        .map(t => t.status),
    ).toEqual(['stopped']);
    expect(w.notices).toEqual([]);
  });

  it('正常结束通知发起它的会话；停机途中、工具注册表还没开始关时结束的照常通知', async () => {
    const w = await start();
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let reached!: () => void;
    const disposing = new Promise<void>(resolve => (reached = resolve));
    // required 工具注册表的插件：停机时工具注册表等它关完才开始关，它卡在清理里的这段时间工具注册表还没开始关
    await w.app.plugins.register(
      definePlugin({
        name: 'zz-tool-user',
        uses: { lifecycle, tools },
        apply: caps =>
          void caps.lifecycle.use.onDispose(() => {
            reached();
            return held;
          }),
      }),
    );
    await w.run({ runInBackground: true });
    await w.run({ runInBackground: true });
    w.runs[0].finish();
    await w.settle();
    expect(w.notices).toHaveLength(1);
    const stopping = w.app.stop();
    await disposing;
    w.runs[1].finish();
    await w.settle();
    expect(
      w
        .tasks()
        .list()
        .map(task => task.status),
    ).toEqual(['completed', 'completed']);
    expect(w.notices).toHaveLength(2);
    release();
    await stopping;
  });

  // 经门面登记的工具在执行器开始关时随撤回中止，原因是工具撤回登记
  it('应用停机时在跑的落成 interrupted 并写进插件数据', async () => {
    const files = new Map<string, string>();
    const w = await start({}, { storage: pluginDataStorage(files) });
    await w.run({ runInBackground: true });
    await w.app.stop();
    const saved = JSON.parse(files.get(FILE) ?? '{}') as { tasks: Array<Record<string, unknown>> };
    expect(saved.tasks.map(t => [t.status, t.reason])).toEqual([
      ['interrupted', expect.objectContaining({ source: '工具 zz_slow 已撤回登记' })],
    ]);
  });

  it('停用时在跑的落成 interrupted 并写进插件数据', async () => {
    const files = new Map<string, string>();
    const w = await start({}, { storage: pluginDataStorage(files) });
    await w.run({ runInBackground: true });
    await w.run({ runInBackground: true });
    w.runs[1].finish();
    await w.settle();
    await w.app.plugins.unload(toolsPlugin.name);
    const saved = JSON.parse(files.get(FILE) ?? '{}') as { tasks: Array<Record<string, unknown>> };
    expect(saved.tasks.map(t => [t.status, t.reason])).toEqual([
      ['interrupted', expect.objectContaining({ source: '工具 zz_slow 已撤回登记' })],
      ['completed', undefined],
    ]);
  });

  it('直接登记在执行器上的工具不随撤回中止：停用时在跑的由本插件的清理落成 interrupted 并写进插件数据', async () => {
    const files = new Map<string, string>();
    const w = await start({}, { storage: pluginDataStorage(files) });
    const registry = w.app.bind({ services }).services.use.get(tools);
    if (!registry) throw new Error('执行器未提供');
    registry.register(
      {
        definition: {
          type: 'function',
          function: { name: 'zz_kept', description: 'zz', parameters: { type: 'object', properties: {} } },
        },
        background: {},
        policy: OPEN,
        handler: () => new Promise(() => {}),
      },
      'zz-test',
      'zz-test',
    );
    await registry.execute(
      'zz_kept',
      { runInBackground: true },
      toolRequest({
        sessionId: SESSION,
        platform: 'webui',
        userId: 'console',
        selection: { groups: ['other'], switches: {} },
        inbound: {},
        turnId: 'zz-turn-kept',
        callId: 'zz-call-kept',
      }),
    );
    await w.app.plugins.unload(toolsPlugin.name);
    const saved = JSON.parse(files.get(FILE) ?? '{}') as { tasks: Array<Record<string, unknown>> };
    expect(saved.tasks.map(t => [t.label, t.status, t.reason])).toEqual([
      ['zz_kept', 'interrupted', expect.objectContaining({ source: '应用停止或工具注册表停用时还在跑' })],
    ]);
  });

  // 执行器开始关之后，之前直接取到执行器对象的调用方仍调得进来：直接登记在执行器上的工具不随撤回摘掉，停用之后仍查得到
  it('停用之后拿着旧执行器调可转后台的工具：不执行，回正在停用', async () => {
    const w = await start();
    const registry = w.app.bind({ services }).services.use.get(tools);
    if (!registry) throw new Error('执行器未提供');
    const ran: string[] = [];
    registry.register(
      {
        definition: {
          type: 'function',
          function: { name: 'zz_kept', description: 'zz', parameters: { type: 'object', properties: {} } },
        },
        background: {},
        policy: OPEN,
        handler: async () => {
          ran.push('zz_kept');
          return 'zz-done';
        },
      },
      'zz-test',
      'zz-test',
    );
    await w.app.plugins.unload(toolsPlugin.name);
    const result = await registry.execute(
      'zz_kept',
      {},
      toolRequest({
        sessionId: SESSION,
        platform: 'webui',
        userId: 'console',
        selection: { groups: ['other'], switches: {} },
        inbound: {},
      }),
    );
    expect(JSON.parse(result.content)).toEqual({ error: expect.stringContaining('停用') });
    expect(ran).toEqual([]);
  });

  it('storage 晚于 plugin-tools 上线时照样读回', async () => {
    const files = new Map<string, string>([
      [
        FILE,
        JSON.stringify({
          tasks: [
            {
              id: 'bg_late_1',
              sessionId: SESSION,
              kind: 'tool-call',
              label: 'zz_slow',
              call: { tool: 'zz_slow', args: {}, turnId: 't', callId: 'c' },
              status: 'completed',
              startedAt: 1,
              endedAt: 2,
            },
          ],
        }),
      ],
    ]);
    const w = await start();
    expect(w.tasks().list()).toEqual([]);
    w.host.provide.use(storage, pluginDataStorage(files));
    await w.settle();
    expect(
      w
        .tasks()
        .list()
        .map(t => t.id),
    ).toEqual(['bg_late_1']);
  });

  it('storage 走开又回来：这之间结束的任务回来就写进登记', async () => {
    const files = new Map<string, string>();
    const data = pluginDataStorage(files);
    const w = await start();
    const withdraw = w.host.provide.use(storage, data);
    await w.settle();
    await w.run({ runInBackground: true });
    await w.settle();
    const saved = () =>
      (JSON.parse(files.get(FILE) ?? '{}') as { tasks: Array<Record<string, unknown>> }).tasks.map(t => t.status);
    expect(saved()).toEqual(['running']);
    withdraw();
    w.runs[0].finish();
    await w.settle();
    expect(saved()).toEqual(['running']);
    w.host.provide.use(storage, data);
    await w.settle();
    expect(saved()).toEqual(['completed']);
  });
});
