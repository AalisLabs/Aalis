import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import type { ReachService } from '../../packages/api-reach/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import sessionManager from '../../packages/plugin-session-manager/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import type { WorkflowRun } from '../../packages/plugin-subagent/src/workflow/spec.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { pageHost } from '../fixtures/page-host.js';
import { provideSchedulerAgent } from '../fixtures/scheduler.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { type SubagentHub, startSubagentHub } from '../fixtures/subagent.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { registerWorkflowDependencies } from '../fixtures/workflow.js';
import { deferred } from '../helpers/deferred.js';
import { holdStep } from '../helpers/hold-step.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 拆卸时在飞 run 必须真被取消：只清掉登记表的话，在飞 run 手里仍握着自己的取消信号，它会在已关闭的激活上执行完剩余节点，并把
// 结果写回旧的运行历史快照。拆卸还要等它收尾：被取消的 run 也要把终态写进运行历史，否则这笔写入落在拆卸返回之后，reload 时会盖掉
// 新实例的运行历史与 once 记录。既然拆卸要等，取消就得打断阻塞中的节点：一小时的 wait、等不来回复的 agent 节点会让拆卸一直等着，
// 同一 id 的新实例要等它落定才启动。停机与本插件停用、重载打断的 run 与节点记 interrupted，人取消的记 cancelled。开始关之后才定义完的工作流不得挂上触发器：没人再撤它，卸载后旧实例照样按时触发。
// 子代理插件的测试台（真的会话管理，工具、网关与存储的替身）；卸载与重启走 app.plugins 的公开面。
// ════════════════════════════════════════════════════════════

/** 首节点进入后卡住的时长：远长于拆卸本身，拆卸不等在飞 run 就会先于它返回 */
const GATE_MS = 300;
const RUNS = 'pluginData:/subagent/workflow-runs.json';
const CALLER = { sessionId: 'zz-caller', platform: 'webui', userId: 'console', people: [] };

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const tool = (name: string, handler: RegisteredTool['handler']): Omit<RegisteredTool, 'pluginName'> => ({
  definition: {
    type: 'function',
    function: { name, description: name, parameters: { type: 'object', properties: {} } },
  },
  handler,
  policy: { level: 0, confirm: false },
});

/** 写与删编排定义交的判定一律放行 */
const allowAll = { forCall: async () => ({ require: async () => ({ allowed: true }) }) } as unknown as ReachService;

async function boot(testTools: Array<Omit<RegisteredTool, 'pluginName'>> = [], reach = allowAll) {
  const hub = await startSubagentHub({ reach });
  apps.push(hub.app);
  const registry = hub.app.bind({ tools }).tools.use;
  for (const t of testTools) registry.register(t);
  const define = async (yaml: string, persist = false) => {
    const out = await hub.call('workflow_define', { yaml, persist }, CALLER);
    if (!out.ok) throw new Error(`没定义上：${out.error}`);
  };
  const run = (id: string): Promise<{ status: string; nodes: Array<{ id: string; status: string; error?: string }> }> =>
    hub.call('workflow_run', { id }, CALLER);
  /** 运行历史文件里这个编排的那条记录 */
  const recorded = (workflowId: string): WorkflowRun | undefined =>
    (JSON.parse(String(hub.files.get(RUNS) ?? '{"runs":[]}')) as { runs: WorkflowRun[] }).runs.find(
      r => r.workflowId === workflowId,
    );
  return { hub, define, run, recorded };
}

const manual = (id: string, ...nodes: string[]) =>
  [`id: ${id}`, 'trigger:', '  type: manual', 'nodes:', ...nodes].join('\n');
const toolNode = (id: string, name: string, deps?: string) =>
  [`  - id: ${id}`, '    type: tool', `    tool: ${name}`, ...(deps ? [`    deps: [${deps}]`] : [])].join('\n');

const INTERRUPTED = '应用停止或本插件停用、重载时被打断';

describe('拆卸取消在飞 run', () => {
  it('unload 取消在飞 run 并等它收尾：返回时 run 的 interrupted 终态已落盘，下游节点 skipped', async () => {
    const entered = deferred();
    let downstreamRuns = 0;
    const { hub, define, run, recorded } = await boot([
      // 进入后卡 GATE_MS，不理会中止信号
      tool('zz_gate', async () => {
        entered.resolve();
        await new Promise(r => setTimeout(r, GATE_MS));
        return 'gate-ok';
      }),
      tool('zz_downstream', async () => {
        downstreamRuns++;
        return 'downstream-ok';
      }),
    ]);
    await define(manual('zz-dispose', toolNode('a', 'zz_gate'), toolNode('b', 'zz_downstream', 'a')));

    const running = run('zz-dispose');
    await entered.promise;

    await hub.app.plugins.unload(subagent.name);
    expect(recorded('zz-dispose')?.status, '拆卸返回前终态已落盘').toBe('interrupted');
    const out = await running;
    expect(downstreamRuns, '拆卸后不应再调度新节点').toBe(0);
    expect(out.nodes.find(n => n.id === 'b')?.status).toBe('skipped');
    expect(out).toMatchObject({ ok: false, status: 'interrupted', error: INTERRUPTED });
  });

  const blocking: Array<[string, string]> = [
    ['wait', ['  - id: a', '    type: wait', '    seconds: 3600'].join('\n')],
    // 指令开的那一轮迟迟不结束：只能等满 timeoutSeconds
    [
      'agent',
      ['  - id: a', '    type: agent', '    instruction: <等不来的回复>', '    timeoutSeconds: 3600'].join('\n'),
    ],
    // 工具只在中止信号断开时返回
    ['tool', toolNode('a', 'zz_until_abort')],
  ];

  it.each(blocking)('%s 节点阻塞中被 reload：等待被打断，新实例照常上线', async (type, node) => {
    const entered = deferred();
    const { hub, define, run, recorded } = await boot([
      tool('zz_until_abort', (_args, ctx) => {
        entered.resolve();
        return new Promise(resolve => ctx.signal?.addEventListener('abort', () => resolve('{"error":"aborted"}')));
      }),
    ]);
    await define(manual('zz-block', node), true);
    const running = run('zz-block');
    // 节点已进入阻塞：tool 节点是工具被调用，agent 节点是指令送到网关，wait 节点是运行记进历史之后再让出一轮
    if (type === 'tool') await entered.promise;
    else if (type === 'agent') await hub.pending();
    else await expect.poll(() => recorded('zz-block')?.status).toBe('running');

    expect(await hub.app.plugins.reload(subagent.name)).toBe(true);
    expect(hub.app.plugins.getPlugin(subagent.name)?.state).toBe('active');
    expect(recorded('zz-block')?.status).toBe('interrupted');
    const { runs } = await hub.call('workflow_get_runs', {}, CALLER);
    expect(runs, '新实例读得回这次运行').toMatchObject([{ workflowId: 'zz-block', status: 'interrupted' }]);
    expect(await running).toMatchObject({
      status: 'interrupted',
      error: INTERRUPTED,
      nodes: [{ status: 'interrupted', error: INTERRUPTED }],
    });
  });

  // 真的工具注册表：停机的同一拍撤回工具、中止它在跑的调用，等本插件的 workflow_run 落定之后才轮到本插件清理
  it('停机时节点的工具同一拍撤回登记、先失败：运行与节点照样记被打断，不记失败', async () => {
    const base = mkdtempSync(join(tmpdir(), 'aalis-wf-stop-'));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const dir = join(base, 'self', 'subagent', 'workflows');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'zz-stop.yaml'),
      manual('zz-stop', toolNode('a', 'zz_withdrawn'), toolNode('b', 'zz_withdrawn', 'a')),
    );
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const pages = pageHost();
    onTestFinished(pages.dispose);
    await registerHubs(app);
    await registerWorkflowDependencies(app, pages, base);
    const host = app.bind({ provide, tools });
    host.provide.use(memory, fakeMemory({}) as never);
    provideSchedulerAgent(host.provide.use);
    provideGateway(app);
    await app.plugins.register(sessionManager);
    await app.plugins.register(subagent, {});
    const entered = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'zz-owner',
        uses: { tools },
        apply(caps) {
          caps.tools.use.register(
            tool('zz_withdrawn', (_args, ctx) => {
              entered.resolve();
              return new Promise(resolve =>
                ctx.signal?.addEventListener('abort', () => resolve('{"error":"工具已撤回登记"}')),
              );
            }),
          );
        },
      }),
    );
    host.tools.use.setExecutionGuard(async () => ({ ok: true }));
    const running = host.tools.use.execute('workflow_run', { id: 'zz-stop' }, toolRequest(CALLER));
    await entered.promise;
    await app.stop();
    await running;
    const saved = readFileSync(join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json'), 'utf-8');
    expect(toSource((JSON.parse(saved) as { runs: WorkflowRun[] }).runs)).toMatchObject([
      {
        status: 'interrupted',
        error: INTERRUPTED,
        nodes: [{ status: 'interrupted', error: INTERRUPTED }, { status: 'skipped' }],
      },
    ]);
  });

  it('先有节点失败、同批的还在跑时停机：运行记被打断，原因写先失败的那个节点', async () => {
    const { hub, define, run, recorded } = await boot([tool('zz_fail', async () => '{"error":"<出错>"}')]);
    await define(manual('zz-mixed', toolNode('a', 'zz_fail'), '  - {id: b, type: wait, seconds: 3600}'));
    const running = run('zz-mixed');
    await expect.poll(() => recorded('zz-mixed')?.nodes[0].status).toBe('failed');
    await hub.app.plugins.unload(subagent.name);
    expect(await running).toMatchObject({
      status: 'interrupted',
      error: expect.stringContaining('节点 "a" 失败'),
      nodes: [{ status: 'failed' }, { status: 'interrupted' }],
    });
  });

  it('once 的触发记录写着时开始关：写成之后这次运行照常记下、当场按被打断收尾，拆卸不等它跑完', async () => {
    const { hub, define, recorded } = await boot();
    const release = hub.holdWrites();
    const runAt = new Date(Date.now() - 60_000).toISOString();
    await define(
      [
        'id: zz-once-closing',
        'trigger:',
        '  type: once',
        `  runAt: '${runAt}'`,
        'nodes:',
        '  - id: a',
        '    type: wait',
        '    seconds: 3600',
      ].join('\n'),
    );
    await new Promise(r => setTimeout(r, 20)); // 补触发的定时器走过，记录停在写上
    const unloading = hub.app.plugins.unload(subagent.name);
    if (!unloading) throw new Error('卸载被拒');
    await new Promise(r => setTimeout(r, 20));
    release();
    const settled = await Promise.race([
      unloading.then(() => 'unloaded'),
      new Promise(r => setTimeout(() => r('still waiting'), 2000)),
    ]);
    expect(settled, '拆卸在等一个没被取消的运行').toBe('unloaded');
    expect(recorded('zz-once-closing')?.status).toBe('interrupted');
  });

  it('开始关之后才定义完的工作流不挂触发器：卸载之后旧实例不再触发', async () => {
    const judging = deferred();
    const verdict = deferred();
    const entered = deferred();
    const disposing = deferred();
    let release!: () => void;
    // 第一次判定（定义 zz-hold）照常放行；第二次（定义 zz-late）停在判定上，等拆卸开始
    let judged = 0;
    const gatedReach = {
      forCall: async () => ({
        require: async () => {
          if (judged++ === 1) {
            judging.resolve();
            await verdict.promise;
          }
          return { allowed: true };
        },
      }),
    } as unknown as ReachService;
    const { hub, define, run, recorded } = await boot(
      [
        // 收到中止后不立即返回：拆卸停在等它收尾的那一段
        tool('zz_hold', (_args, ctx) => {
          entered.resolve();
          return new Promise(resolve =>
            ctx.signal?.addEventListener('abort', () => {
              release = () => resolve('released');
              disposing.resolve();
            }),
          );
        }),
      ],
      gatedReach,
    );
    await define(manual('zz-hold', toolNode('a', 'zz_hold')));
    const held = run('zz-hold');
    await entered.promise;

    // 已过期的 once 挂上的话排 0ms，下一轮定时器就触发
    const late = [
      'id: zz-late',
      'trigger:',
      '  type: once',
      `  runAt: '${new Date(Date.now() - 1000).toISOString()}'`,
      'nodes:',
      '  - id: a',
      '    type: wait',
      '    seconds: 0',
    ].join('\n');
    const defining = define(late);
    await judging.promise;
    const unloading = hub.app.plugins.unload(subagent.name);
    await disposing.promise;
    verdict.resolve();
    await defining;
    release();
    await unloading;
    await held;
    await new Promise(r => setTimeout(r, 0));

    expect(recorded('zz-late'), '卸载后旧实例按触发器跑了工作流').toBeUndefined();
    expect(JSON.parse(String(hub.files.get(RUNS))).onceFired, '卸载后旧实例写了 once 记录').toEqual({});
  });
});

describe('工作流页的取消运行', () => {
  function mountPage(hub: SubagentHub) {
    const { service, act, dispose } = pageHost();
    onTestFinished(dispose);
    hub.host.provide.use(webuiServer, service);
    return async (rowKey?: string) => expect((await act('workflows', 'cancelRun', { rowKey })).status).toBe(200);
  }

  it('取消内层编排后即使工具正常返回，外层调用节点也失败，依赖节点跳过', async () => {
    const gate = holdStep();
    const { hub, define, run, recorded } = await boot([
      tool('zz_check', async () => {
        await gate.wait();
        return '检查完成';
      }),
    ]);
    const cancel = mountPage(hub);
    const next = '  - {id: next, type: wait, seconds: 0, deps: [first]}';
    await define(manual('inner', toolNode('first', 'zz_check'), next));
    await define(manual('outer', '  - {id: first, type: tool, tool: workflow_run, args: {id: inner}}', next));
    const running = run('outer');
    await gate.entered;
    try {
      const { runs } = await hub.call('workflow_get_runs', { id: 'inner' }, CALLER);
      await cancel(runs[0].runId);
    } finally {
      gate.release();
    }
    expect(await running).toMatchObject({
      ok: false,
      status: 'failed',
      error: expect.stringContaining('first'),
      nodes: [{ status: 'failed', error: expect.stringContaining('运行已取消') }, { status: 'skipped' }],
    });
    expect(recorded('inner')).toMatchObject({
      status: 'cancelled',
      nodes: [{ status: 'success' }, { status: 'skipped' }],
    });
  });

  it('打断阻塞中的 wait 节点：run 当即记 cancelled，节点记失败', async () => {
    const { hub, define, run, recorded } = await boot();
    const cancel = mountPage(hub);
    await define(manual('zz-wait', ['  - id: a', '    type: wait', '    seconds: 3600'].join('\n')));
    const running = run('zz-wait');
    await expect.poll(() => recorded('zz-wait')?.status).toBe('running');
    await cancel(recorded('zz-wait')?.runId);
    const out = await running;
    expect(out).toMatchObject({ ok: false, status: 'cancelled', error: expect.stringContaining('节点 "a" 失败') });
    expect(out.nodes[0]).toMatchObject({ status: 'failed', error: '运行已取消' });
  });
});
