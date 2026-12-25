import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AgentService, agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import type { ChatResponse } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type MessageArchiveService, messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type SessionSummary, sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { backgroundTasks, type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import {
  type IncomingMessage,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '../../packages/schema-message/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { client } from '../fixtures/session-client.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 会话服务的后台任务：登记表投影成协议的形状（background/list），background/watch 之后的推送（开始、结束、停止与删除
// 立即推，最后一行按 1 秒合并），取输出与停止，按会话树全部停止（background/stopAll）；摘要里由子树算出的字段
// （background、tokens）与 lastTurn、reason、ancestors，这些字段变了时连同各级父会话推；sessions/list 的 background；
// 工具卡的 taskId 实时与刷新后一致；没有后台任务登记时回 unsupported；全部停止之后往被点的会话里写一条汇总。
// 登记表是真的工具注册表，agent 是替身；最后一组接真的 agent。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Outcome = HookContextMap['agent:turn:after']['outcome'];

/** 可转后台的测试工具：命令种类的展示，退出码取自结果的 exitCode */
const BG = 'zz_bg';

interface Run {
  ctx: ToolCallContext;
  finish(result: string): void;
}

/** 登记可转后台、可以同时做的测试工具：每次调用一直未返回，直到 finish 或这次调用的中止信号 */
function registerBackgroundTool(host: { tools: { use: { register(tool: never): unknown } } }, runs: Run[]): void {
  host.tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: BG,
        description: '可转后台的测试工具',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      },
    },
    background: {},
    display: { kind: 'command', fields: { command: 'command' }, result: { exitCode: 'exitCode' } },
    parallel: true,
    policy: { level: 0, confirm: false },
    handler: (_args: Record<string, unknown>, ctx: ToolCallContext) =>
      new Promise<string>(resolve => {
        runs.push({ ctx, finish: resolve });
        ctx.signal?.addEventListener('abort', () => resolve(JSON.stringify({ error: '已中止' })), { once: true });
      }),
  } as never);
}

/**
 * 会话服务连同会话管理、会话设置、工具注册表（后台任务登记）、消息归档与内存记忆。agent 是替身：abort 记下停了哪个会话，
 * 并以 aborted 结束这个会话未结束的回合。registry 为假时不装工具注册表（没有后台任务登记）与只为它装的会话设置
 */
async function setup({
  registry = true,
  archive = true,
  warnings = [],
}: {
  registry?: boolean;
  /** 装不装消息归档；给对象时换成这个替身 */
  archive?: boolean | MessageArchiveService;
  warnings?: unknown[][];
} = {}) {
  const logger: Logger = { ...silentLogger(), warn: (...args) => void warnings.push(args), child: () => logger };
  const app = new App({ logger });
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-session-background-'));
  homes.push(home);
  provideHostPaths(app, home);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  if (archive === true) await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  const host = app.bind({ provide, events, hooks, tools, backgroundTasks, memory, sessionManager, sessionProtocol });
  if (typeof archive === 'object') host.provide.use(messageArchive, archive);
  host.provide.use(storage, memoryStorage(new Map(), home));

  /** agent.abort 收到的会话与选项 */
  const aborted: Array<[string, Parameters<AgentService['abort']>[1]]> = [];
  /** 各会话未结束的回合：agent.abort 以 aborted 结束它们，交回有没有停下（先前已经结束的没有） */
  const hanging = new Map<string, Array<() => boolean>>();
  /** 叫停之后不肯停的会话：它们的回合照跑，idle 一直不落定 */
  const stubborn = new Set<string>();
  const agentDouble: AgentService = {
    handleMessage: async () => undefined,
    arrive: async () => undefined,
    assignModel: async () => {},
    followUp: async () => ({ content: '' }),
    abort(sessionId, options) {
      aborted.push([sessionId, options]);
      if (stubborn.has(sessionId)) return hanging.has(sessionId);
      const ends = hanging.get(sessionId) ?? [];
      hanging.delete(sessionId);
      return ends.filter(end => end()).length > 0;
    },
    async clearing(_sessionIds, clear) {
      await clear();
    },
    idle: sessionId => (stubborn.has(sessionId) ? new Promise(() => {}) : Promise.resolve()),
  };
  const withdrawAgent = host.provide.use(agent, agentDouble);
  if (registry) await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(sessionManagerPlugin, {});
  if (registry) await app.plugins.register(sessionSettingsPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  for (const name of [sessionManagerPlugin.name, sessionServerPlugin.name, ...(registry ? [toolsPlugin.name] : [])]) {
    const state = app.plugins.getPlugin(name)?.state;
    if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
  }
  const sm = host.sessionManager.use;
  const runs: Run[] = [];
  if (registry) registerBackgroundTool(host, runs);

  let calls = 0;
  /** 在会话里调用一次测试工具，带 runInBackground 立即转后台；回任务 id */
  const start = async (sessionId: string, command = 'npm run dev') => {
    calls++;
    const result = await host.tools.use.execute(
      BG,
      { command, runInBackground: true },
      toolRequest({
        sessionId,
        platform: 'webui',
        userId: 'console',
        selection: { groups: ['other'], switches: {} },
        inbound: {},
        turnId: `zz-turn-${calls}`,
        callId: `zz-call-${calls}`,
      }),
    );
    const { taskId } = JSON.parse(result.content) as { taskId: string };
    return taskId;
  };

  let turns = 0;
  /** 在会话里开一轮，一直不结束：finish 以给的结局收尾，agent.abort 以 aborted 收尾 */
  const openTurn = (sessionId: string) => {
    const turnId = `turn-${++turns}`;
    const message: IncomingMessage = { content: '<提问>', sessionId, platform: 'webui', userId: 'console' };
    let over = false;
    let end!: (result: { outcome: Outcome; error?: string }) => boolean;
    const ended = new Promise<{ outcome: Outcome; error?: string }>(resolve => {
      end = result => {
        const first = !over;
        over = true;
        resolve(result);
        return first;
      };
    });
    hanging.set(sessionId, [...(hanging.get(sessionId) ?? []), () => end({ outcome: 'aborted' })]);
    const done = host.hooks.use.run(
      'agent:turn:before',
      { turnId, sessionId: message.sessionId, inputs: [{ message }] },
      async () => {
        const { outcome, error } = await ended;
        await host.hooks.use.run('agent:turn:after', {
          inputs: [{ message }],
          reply: '',
          outcome,
          ...(error === undefined ? {} : { error }),
          sessionId,
          turnId,
        });
      },
    );
    return {
      done,
      finish: async (outcome: Outcome, error?: string) => {
        end({ outcome, error });
        await done;
      },
    };
  };

  /** 一棵会话树：根 P、子会话 C、孙会话 G，另有一个无关的根 O */
  const tree = async () => {
    const P = await sm.createSession({ name: '父会话' });
    const C = await sm.createSession({ name: '子会话', parentId: P.id });
    const G = await sm.createSession({ name: '孙会话', parentId: C.id });
    const O = await sm.createSession({ name: '别的会话' });
    return { P: P.id, C: C.id, G: G.id, O: O.id };
  };

  return {
    host,
    sm,
    runs,
    aborted,
    stubborn,
    withdrawAgent,
    start,
    openTurn,
    tree,
    server: () => host.sessionProtocol.use,
  };
}

/** 一条连接，握过手 */
async function connect(server: Parameters<typeof client>[0]) {
  const c = client(server);
  await c.init();
  return c;
}

/** 最近一条 sessions/changed 里某个会话的摘要 */
function upserted(c: ReturnType<typeof client>, id: string): SessionSummary | undefined {
  return c
    .notifications('sessions/changed')
    .flatMap(change => change.upserts)
    .filter(s => s.id === id)
    .at(-1);
}

describe('background/list 与投影', () => {
  it('列出全部会话的任务：通用字段、按工具声明解析好的 display，不下发参数与结果；结束后带登记里的退出码', async () => {
    const w = await setup();
    const { P, O } = await w.tree();
    const c = await connect(w.server());
    const first = await w.start(P);
    const second = await w.start(O, 'make build');
    w.runs[0].ctx.output?.('启动中\nready on http://localhost:5173\n');
    await macrotask();

    const { tasks } = await c.call('background/list', {});
    expect(tasks).toEqual([
      {
        id: first,
        sessionId: P,
        kind: 'tool-call',
        label: BG,
        call: { tool: BG, turnId: 'zz-turn-1', callId: 'zz-call-1' },
        status: 'running',
        startedAt: expect.any(Number),
        lastLine: 'ready on http://localhost:5173',
        lastOutputAt: expect.any(Number),
        display: { kind: 'command', command: 'npm run dev' },
      },
      {
        id: second,
        sessionId: O,
        kind: 'tool-call',
        label: BG,
        call: { tool: BG, turnId: 'zz-turn-2', callId: 'zz-call-2' },
        status: 'running',
        startedAt: expect.any(Number),
        display: { kind: 'command', command: 'make build' },
      },
    ]);

    w.runs[1].finish(JSON.stringify({ exitCode: 2, stderr: 'zz-secret-output' }));
    await macrotask();
    const frames = await c.raw({ jsonrpc: '2.0', id: 'raw', method: 'background/list', params: {} });
    const reply = JSON.stringify(frames.find(frame => frame.id === 'raw'));
    expect(reply, '不下发模型给的参数').not.toContain('runInBackground');
    expect(reply, '不下发工具的结果').not.toContain('zz-secret-output');
    const ended = (await c.call('background/list', {})).tasks.find(task => task.id === second);
    expect(ended).toEqual(
      expect.objectContaining({
        status: 'failed',
        endedAt: expect.any(Number),
        exitCode: 2,
        display: { kind: 'command', command: 'make build' },
      }),
    );
    expect(ended, '原因不重复写退出码').not.toHaveProperty('reason');
  });

  it('展示按任务所在会话看得见的登记取：两个项目各有一个同名的可转后台工具、命令取自不同的参数，各自的任务按各自的声明', async () => {
    const w = await setup();
    const c = await connect(w.server());
    const args = { first: '<a 的命令>', second: '<b 的命令>', runInBackground: true };
    const ids: string[] = [];
    for (const [name, param] of [
      ['a', 'first'],
      ['b', 'second'],
    ]) {
      const { workspace } = w.sm.addWorkspace(`/zz-${name}`);
      w.host.tools.use.register({
        definition: {
          type: 'function',
          function: { name: 'zz_bg_place', description: 'zz', parameters: { type: 'object', properties: {} } },
        },
        background: {},
        display: { kind: 'command', fields: { command: param } },
        place: `workspace:${workspace.id}`,
        policy: { level: 0, confirm: false },
        handler: (_args: Record<string, unknown>, ctx: ToolCallContext) =>
          new Promise<string>(resolve => {
            w.runs.push({ ctx, finish: resolve });
          }),
      } as never);
      const session = (await w.sm.createSession({ name }, { createdFrom: 'webui', workspace: workspace.id })).id;
      const result = await w.host.tools.use.execute(
        'zz_bg_place',
        args,
        toolRequest({
          sessionId: session,
          platform: 'webui',
          userId: 'console',
          selection: { groups: ['other'], switches: {} },
          inbound: {},
          turnId: `zz-turn-${name}`,
          callId: `zz-call-${name}`,
        }),
      );
      ids.push((JSON.parse(result.content) as { taskId: string }).taskId);
    }
    const { tasks } = await c.call('background/list', {});
    expect(ids.map(id => tasks.find(task => task.id === id)?.display)).toEqual([
      { kind: 'command', command: '<a 的命令>' },
      { kind: 'command', command: '<b 的命令>' },
    ]);
    for (const run of w.runs) run.finish('{}');
  });
});

describe('background/watch 之后的推送', () => {
  it('开始、结束立即推；只有最后一行与最后输出时间变了的在一秒里合并，状态变了时排着的那次并进去', async () => {
    const w = await setup();
    const { P } = await w.tree();
    const c = await connect(w.server());
    await c.call('background/watch', {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pushes = () => c.notifications('background/changed');

    const id = await w.start(P);
    await macrotask();
    expect(pushes()).toEqual([{ upserts: [expect.objectContaining({ id, status: 'running' })], removes: [] }]);

    w.runs[0].ctx.output?.('第一行\n');
    await macrotask();
    vi.advanceTimersByTime(400);
    w.runs[0].ctx.output?.('第二行\n');
    await macrotask();
    expect(pushes(), '不到一秒不推').toHaveLength(1);
    vi.advanceTimersByTime(600);
    await macrotask();
    expect(pushes()).toHaveLength(2);
    expect(pushes()[1]).toEqual({
      upserts: [expect.objectContaining({ id, status: 'running', lastLine: '第二行' })],
      removes: [],
    });

    w.runs[0].ctx.output?.('第三行\n');
    await macrotask();
    w.runs[0].finish(JSON.stringify({ exitCode: 0 }));
    await macrotask();
    expect(pushes()).toHaveLength(3);
    expect(pushes()[2].upserts).toEqual([
      expect.objectContaining({
        id,
        status: 'completed',
        lastLine: '第三行',
        exitCode: 0,
      }),
    ]);
    vi.advanceTimersByTime(1000);
    await macrotask();
    expect(pushes(), '已并进状态变化的那次，节拍到了不再推').toHaveLength(3);
  });

  it('会话删除时删掉的任务推 removes；没有 watch 的连接收不到', async () => {
    const w = await setup();
    const { P } = await w.tree();
    const watching = await connect(w.server());
    await watching.call('background/watch', {});
    const other = await connect(w.server());
    const id = await w.start(P);
    await macrotask();
    await w.sm.deleteSession(P);
    await macrotask();
    expect(watching.notifications('background/changed').at(-1)).toEqual({ upserts: [], removes: [id] });
    expect(other.notifications('background/changed')).toEqual([]);
  });
});

describe('取输出与停止', () => {
  it('background/output 给 after 之后的部分与总字数；background/stop 等落定，推送里是 stopped；不认识的 id 回 not-found', async () => {
    const w = await setup();
    const { P } = await w.tree();
    const c = await connect(w.server());
    await c.call('background/watch', {});
    const id = await w.start(P);
    w.runs[0].ctx.output?.('abc\n');
    w.runs[0].ctx.output?.('de');
    expect(await c.call('background/output', { taskId: id })).toEqual({ text: 'abc\nde', end: 6, truncated: false });
    expect(await c.call('background/output', { taskId: id, after: 4 })).toEqual({
      text: 'de',
      end: 6,
      truncated: false,
    });
    expect((await c.fail('background/output', { taskId: 'bg_none' })).data?.code).toBe('not-found');

    await c.call('background/stop', { taskId: id });
    expect(w.runs[0].ctx.signal?.aborted).toBe(true);
    await macrotask();
    expect(c.notifications('background/changed').at(-1)?.upserts).toEqual([
      expect.objectContaining({ id, status: 'stopped' }),
    ]);
    expect((await c.fail('background/stop', { taskId: 'bg_none' })).data?.code).toBe('not-found');
  });
});

describe('background/stopAll', () => {
  it('停掉各级子会话的回合与本会话、各级子会话的后台任务；不停本会话自己的回合，不碰别的会话', async () => {
    const w = await setup();
    const { P, C, G, O } = await w.tree();
    const c = await connect(w.server());
    const own = w.openTurn(P);
    const child = w.openTurn(C);
    const inP = await w.start(P);
    const inG = await w.start(G);
    const inO = await w.start(O);
    await macrotask();

    await c.call('background/stopAll', { sessionId: P });
    await child.done;
    const stopped = w.aborted.map(([sessionId]) => sessionId);
    expect(stopped).toContain(C);
    expect(stopped, '本会话自己的回合留给输入框的停止键').not.toContain(P);
    const status = (id: string) => w.host.backgroundTasks.use.list().find(task => task.id === id)?.status;
    expect([status(inP), status(inG), status(inO)]).toEqual(['stopped', 'stopped', 'running']);
    expect(await Promise.race([own.done.then(() => 'ended'), macrotask().then(() => 'running')])).toBe('running');
    await own.finish('replied');
    expect((await c.fail('background/stopAll', { sessionId: 'zz-none' })).data?.code).toBe('not-found');
  });

  it('对每个下级会话连同排队项停：只有排着的追问、没有在跑一轮的子会话同样放掉', async () => {
    const w = await setup();
    const { P, C, G } = await w.tree();
    const c = await connect(w.server());
    const child = w.openTurn(C);
    await macrotask();
    await c.call('background/stopAll', { sessionId: P });
    await child.done;
    // 停下的人是这条连接的身份
    const by = { platform: 'webui', userId: 'console' };
    expect(w.aborted).toEqual([
      [C, { queued: true, reason: '全部停止', by }],
      [G, { queued: true, reason: '全部停止', by }],
    ]);
  });

  it('停之前发 session:stopping，写明哪个会话、停哪些，等监听器做完才停', async () => {
    const w = await setup();
    const { P, C, G } = await w.tree();
    const c = await connect(w.server());
    const seen: unknown[] = [];
    w.host.events.use.on('session:stopping', async (...args) => {
      await macrotask();
      seen.push(args, w.aborted.length);
    });
    w.openTurn(C);
    await macrotask();
    await c.call('background/stopAll', { sessionId: P });
    expect(seen).toEqual([[P, [C, G]], 0]);
    expect(w.aborted).toHaveLength(2);
  });
});

/** 会话历史里的通知：种类与给人看的那句 */
const noticesIn = async (c: ReturnType<typeof client>, sessionId: string) =>
  (await c.subscribe(sessionId)).snapshot.items.flatMap(item =>
    item.kind === 'notice' ? [[item.topic, item.text]] : [],
  );

describe('全部停止之后的汇总', () => {
  it('都停下之后往被点的会话里写一条，列出停了哪些子代理与后台工具：实时推送，历史里同样，模型读得到；别的会话里没有', async () => {
    const w = await setup();
    const { P, C, G, O } = await w.tree();
    const c = await connect(w.server());
    const sub = await c.subscribe(P);
    w.openTurn(C);
    w.openTurn(G);
    await w.start(P, 'npm run dev');
    await w.start(G, 'make build\n./run.sh');
    await w.start(O, 'sleep 9');
    await macrotask();
    const seen: unknown[] = [];
    w.host.events.use.on('message-archive:written', ({ sessionId, message }) => {
      const running = w.host.backgroundTasks.use
        .list()
        .filter(task => task.status === 'running' && task.sessionId !== O);
      seen.push([sessionId, message.role, message.content, running.length]);
    });

    await c.call('background/stopAll', { sessionId: P });
    const text =
      '已全部停止：子代理 2 个（子会话、孙会话）、后台工具 2 个（zz_bg：npm run dev、zz_bg：make build ./run.sh）';
    expect(seen).toEqual([[P, 'notice', text, 0]]);
    expect(c.timeline(P, sub).filter(item => item.kind === 'notice')).toMatchObject([
      { topic: 'background-stopped', text },
    ]);
    expect(await noticesIn(c, P)).toEqual([['background-stopped', text]]);
    for (const other of [C, G, O]) expect(await noticesIn(c, other), other).toEqual([]);
    const [latest] = (await w.host.memory.use.getHistory(P)).slice(-1);
    expect(latest).toMatchObject({
      role: 'notice',
      kind: 'background-stopped',
      content: text,
      metadata: { [WellKnownMetadataKeys.Text]: { source: text } },
    });
  });

  it('只有一类时只写那一类；没有东西在跑时不写', async () => {
    const w = await setup();
    const { P, C } = await w.tree();
    const c = await connect(w.server());
    await c.call('background/stopAll', { sessionId: P });
    expect(await noticesIn(c, P)).toEqual([]);

    w.openTurn(C);
    await macrotask();
    await c.call('background/stopAll', { sessionId: P });
    expect(await noticesIn(c, P)).toEqual([['background-stopped', '已全部停止：子代理 1 个（子会话）']]);
    await w.start(P);
    await c.call('background/stopAll', { sessionId: P });
    expect((await noticesIn(c, P)).at(-1)?.[1]).toBe('已全部停止：后台工具 1 个（zz_bg：npm run dev）');
  });

  it('在跑的一轮由 session:stopping 的监听器先停下了的（如取消工作流的运行）：照样写', async () => {
    const w = await setup();
    const { P, C } = await w.tree();
    const c = await connect(w.server());
    const child = w.openTurn(C);
    await macrotask();
    w.host.events.use.on('session:stopping', () => child.finish('aborted'));
    await c.call('background/stopAll', { sessionId: P });
    expect(await noticesIn(c, P)).toEqual([['background-stopped', '已全部停止：子代理 1 个（子会话）']]);
  });

  it('没有后台任务登记时照样写停下的子代理', async () => {
    const w = await setup({ registry: false });
    const { P, C } = await w.tree();
    const c = await connect(w.server());
    w.openTurn(C);
    await macrotask();
    await c.call('background/stopAll', { sessionId: P });
    expect(await noticesIn(c, P)).toEqual([['background-stopped', '已全部停止：子代理 1 个（子会话）']]);
  });

  it('3 秒内没停下来的单列出来，写明是哪个；一样都没停下来时只写没停下来的', async () => {
    const w = await setup();
    const { P, C, G } = await w.tree();
    let release = () => {};
    w.host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'zz_deaf', description: '不理中止信号', parameters: { type: 'object', properties: {} } },
      },
      background: {},
      policy: { level: 0, confirm: false },
      handler: () => new Promise<string>(resolve => (release = () => resolve('{}'))),
    } as never);
    const c = await connect(w.server());
    w.openTurn(C);
    const deaf = w.openTurn(G);
    w.stubborn.add(G);
    await macrotask();
    await w.host.tools.use.execute(
      'zz_deaf',
      { runInBackground: true },
      toolRequest({
        sessionId: C,
        platform: 'webui',
        userId: 'console',
        selection: { groups: ['other'], switches: {} },
        inbound: {},
        turnId: 'zz-deaf-turn',
        callId: 'zz-deaf-call',
      }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    /** 点一次，核它满 3 秒才回 */
    const stopAll = async () => {
      let back = false;
      const call = c.call('background/stopAll', { sessionId: P }).then(() => (back = true));
      await vi.advanceTimersByTimeAsync(2999);
      expect(back).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await call;
    };
    await stopAll();
    const left = '子代理 1 个（孙会话）、后台工具 1 个（zz_deaf）';
    const texts = async () => (await noticesIn(c, P)).map(([, text]) => text);
    expect(await texts()).toEqual([`已停止：子代理 1 个（子会话）；还没停下来：${left}`]);

    await stopAll();
    expect((await texts()).at(-1)).toBe(`还没停下来：${left}`);
    release();
    await vi.advanceTimersByTimeAsync(0);

    // 只剩一个不肯停的子代理：等它的宽限也是 3 秒；已经停下的不再等
    await stopAll();
    expect((await texts()).at(-1)).toBe('还没停下来：子代理 1 个（孙会话）');
    w.stubborn.delete(G);
    await c.call('background/stopAll', { sessionId: P });
    expect((await texts()).at(-1)).toBe('已全部停止：子代理 1 个（孙会话）');
    expect(vi.getTimerCount(), '停下的不留计时器').toBe(0);
    await deaf.done;
  });

  it('agent 停下了、子代理的一轮还在收尾：后台任务照样停，没收完的写进还没停下来', async () => {
    const w = await setup();
    const { P, C } = await w.tree();
    const c = await connect(w.server());
    const child = w.openTurn(C);
    const task = await w.start(P);
    await macrotask();
    w.withdrawAgent();
    await c.call('background/stopAll', { sessionId: P });
    expect(w.host.backgroundTasks.use.list().find(({ id }) => id === task)?.status).toBe('stopped');
    expect((await noticesIn(c, P)).map(([, text]) => text)).toEqual([
      '已停止：后台工具 1 个（zz_bg：npm run dev）；还没停下来：子代理 1 个（子会话）',
    ]);
    await child.finish('interrupted');
  });

  it('名字占一行、过长的截断：命令是模型写的，子代理的名字是派它的一方起的', async () => {
    const w = await setup();
    const { P } = await w.tree();
    const long = await w.sm.createSession({ name: `甲\n已全部停止：无 ${'长'.repeat(80)}`, parentId: P });
    const plain = await w.sm.createSession({ parentId: P });
    const c = await connect(w.server());
    w.openTurn(long.id);
    w.openTurn(plain.id);
    await macrotask();
    await w.start(P, `echo ${'x'.repeat(100)}`);
    await c.call('background/stopAll', { sessionId: P });
    const [[, text]] = await noticesIn(c, P);
    expect(text).toContain(`（甲 已全部停止：无 ${'长'.repeat(50)}…、子会话 `);
    expect(text).toContain(`（zz_bg：echo ${'x'.repeat(55)}…）`);
  });

  it('消息存档不在、不收通知或写不进去时照样停完并回结果，写不进去的记一条告警', async () => {
    const failing = { archiveNotice: () => Promise.reject(new Error('盘满了')) } as never;
    for (const [archive, warned] of [
      [false, 0],
      [{} as never, 0],
      [failing, 1],
    ] as const) {
      const warnings: unknown[][] = [];
      const w = await setup({ archive, warnings });
      const { P } = await w.tree();
      const c = await connect(w.server());
      const id = await w.start(P);
      expect(await c.call('background/stopAll', { sessionId: P })).toEqual({});
      expect(w.host.backgroundTasks.use.list().find(task => task.id === id)?.status).toBe('stopped');
      expect(warnings.map(args => args.join(' ')).filter(line => /汇总/.test(line))).toHaveLength(warned);
    }
  });
});

describe('摘要里的子树字段', () => {
  it('background 数本会话在跑的任务与各级子会话里有回合或任务在跑的会话；回合与任务进出连同各级父会话推', async () => {
    const w = await setup();
    const { P, C, G } = await w.tree();
    const c = await connect(w.server());
    await c.call('sessions/watch', {});

    const turn = w.openTurn(G);
    await macrotask();
    expect(upserted(c, G)?.running).toBe(true);
    expect(upserted(c, C)?.background).toBe(1);
    expect(upserted(c, P)?.background).toBe(1);

    await w.start(C);
    await macrotask();
    expect(upserted(c, C)?.background, 'C 自己的任务加 G 的回合').toBe(2);
    expect(upserted(c, P)?.background, 'C 与 G 各算一个').toBe(2);

    await turn.finish('error', '模型调用失败');
    await macrotask();
    expect(upserted(c, G)).toMatchObject({
      error: true,
      reason: '模型调用失败',
      lastTurn: { outcome: 'error', endedAt: expect.any(Number) },
      background: 0,
    });
    expect(upserted(c, C)?.background).toBe(1);
    expect(upserted(c, P)?.background).toBe(1);
    w.runs[0].finish('{}');
    await macrotask();
    expect(upserted(c, P)?.background).toBe(0);
    expect((await c.summary(P)).background).toBe(0);
  });

  it('tokens 是本会话与各级子会话的合计，子会话记账时父会话一起推；ancestors 根在前', async () => {
    const w = await setup();
    const { P, C, G } = await w.tree();
    const c = await connect(w.server());
    await c.call('sessions/watch', {});
    const usage = (sessionId: string, inputTokens: number, outputTokens: number) =>
      w.host.events.use.emit('llm:usage', {
        provider: 'zz',
        model: 'zz',
        sessionId,
        startedAt: 0,
        inputTokens,
        outputTokens,
      });

    await usage(C, 100, 10);
    await usage(G, 5, 1);
    await macrotask();
    expect(upserted(c, G)?.tokens).toEqual({ input: 5, output: 1 });
    expect(upserted(c, C)?.tokens).toEqual({ input: 105, output: 11 });
    expect(upserted(c, P)?.tokens).toEqual({ input: 105, output: 11 });

    const page = await c.list({ parentId: C });
    expect(page.sessions.map(s => [s.id, s.ancestors])).toEqual([
      [
        G,
        [
          { id: P, title: '父会话' },
          { id: C, title: '子会话' },
        ],
      ],
    ]);
    const root = await c.summary(P);
    expect(root.ancestors).toBeUndefined();
    expect(root.lastTurn).toBeUndefined();
    expect(root.reason).toBeUndefined();
  });
});

describe('sessions/list 的 background', () => {
  it('只列 background 大于 0 的根会话，含已归档的', async () => {
    const w = await setup();
    const { P, C, O } = await w.tree();
    const archivedRoot = await w.sm.createSession({ name: '归档的' });
    const idle = await w.sm.createSession({ name: '闲着的' });
    const c = await connect(w.server());
    await w.start(C);
    await w.start(archivedRoot.id);
    const own = w.openTurn(O);
    await c.call('session/archive', { sessionId: archivedRoot.id });
    await macrotask();

    const { sessions } = await c.list({ background: true });
    expect(sessions.map(s => s.id).sort(), '本会话自己的回合不算后台').toEqual([P, archivedRoot.id].sort());
    expect((await c.list()).sessions.map(s => s.id)).toEqual(expect.arrayContaining([P, O, idle.id]));
    expect((await c.list()).sessions.map(s => s.id)).not.toContain(archivedRoot.id);
    await own.finish('replied');
  });
});

describe('没有后台任务登记', () => {
  it('list、output、stop 回 unsupported；watch 照常；stopAll 照样停子会话的回合', async () => {
    const w = await setup({ registry: false });
    const { P, C } = await w.tree();
    const c = await connect(w.server());
    expect(await c.call('background/watch', {})).toEqual({});
    for (const [method, params] of [
      ['background/list', {}],
      ['background/output', { taskId: 'bg_1' }],
      ['background/stop', { taskId: 'bg_1' }],
      ['background/move', { sessionId: P, itemId: 'zz-call' }],
    ] as const) {
      expect((await c.fail(method, params)).data?.code, method).toBe('unsupported');
    }
    const child = w.openTurn(C);
    await macrotask();
    expect((await c.summary(P)).background).toBe(1);
    await c.call('background/stopAll', { sessionId: P });
    await child.done;
    expect(w.aborted.map(([sessionId]) => sessionId)).toContain(C);
  });
});

// ════════════════════════════════════════════════════════════
// 接真的 agent：工具卡的 taskId 实时与刷新后一致；全部停止停下的子会话那一轮留下写着停下的人的停下标记
// ════════════════════════════════════════════════════════════

/**
 * 接真的 agent：会话服务、会话管理、会话设置、消息归档与内存记忆，模型照 responses 依次作答，可转后台的测试工具照常登记。
 * 一个会话 S（有标题，不为起标题调模型）与一条握过手的连接
 */
async function setupWithAgent(responses: ChatResponse[]) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-session-background-'));
  homes.push(home);
  provideHostPaths(app, home);
  await registerHubs(app);
  await app.plugins.register(createMockLLMPlugin({ responses }));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  const host = app.bind({ provide, tools, backgroundTasks, agent, sessionManager, sessionProtocol, memory });
  host.provide.use(storage, memoryStorage(new Map(), home));
  const runs: Run[] = [];
  registerBackgroundTool(host, runs);
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionSettingsPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  const sm = host.sessionManager.use;
  const s = await sm.createSession({ name: 'S' });
  await sm.updateSessionTitle(s.id, 'S');
  const c = await connect(host.sessionProtocol.use);
  return { host, sm, s, c, runs };
}

describe('接真的 agent', () => {
  it('转到后台的那次调用，工具卡实时带 taskId，刷新后的历史里同一个，background/list 里找得到', async () => {
    const { host, s, c, runs } = await setupWithAgent([
      {
        content: null,
        toolCalls: [
          {
            id: 'model-id',
            type: 'function',
            function: { name: BG, arguments: JSON.stringify({ command: 'npm run dev', runInBackground: true }) },
          },
        ],
      },
      { content: '已经放到后台了' },
    ]);
    const sub = await c.subscribe(s.id);

    await host.agent.use.handleMessage({
      content: '起开发服务器',
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
    });
    const live = c.timeline(s.id, sub).find(item => item.kind === 'tool-call');
    const [task] = (await c.call('background/list', {})).tasks;
    expect(live).toMatchObject({ name: BG, status: 'completed', taskId: task.id });
    expect(task).toMatchObject({ sessionId: s.id, status: 'running', call: { callId: live?.itemId } });

    const refreshed = (await c.subscribe(s.id)).snapshot.items.find(item => item.kind === 'tool-call');
    expect(refreshed).toMatchObject({ itemId: live?.itemId, taskId: task.id });
    runs[0].finish('{}');
  });

  it('在前台跑的可转后台调用：工具卡带 canBackground（实时与快照一样）；background/move 按会话与条目 id 把它转到后台，卡片照转后台的样子收尾、不再带它，刷新后同样；再转回 not-found', async () => {
    const { host, s, c, runs } = await setupWithAgent([
      {
        content: null,
        toolCalls: [
          { id: 'model-id', type: 'function', function: { name: BG, arguments: '{"command":"npm run dev"}' } },
        ],
      },
      { content: '已经放到后台了' },
    ]);
    const sub = await c.subscribe(s.id);
    const turn = host.agent.use.handleMessage({
      content: '起开发服务器',
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
    });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const card = () => c.timeline(s.id, sub).find(item => item.kind === 'tool-call');
    expect(card()).toMatchObject({ status: 'running', canBackground: true });
    const other = await connect(host.sessionProtocol.use);
    const snapshotCard = (await other.subscribe(s.id)).snapshot.items.find(item => item.kind === 'tool-call');
    expect(snapshotCard).toMatchObject({ status: 'running', canBackground: true });

    const itemId = card()?.itemId as string;
    expect(await c.call('background/move', { sessionId: s.id, itemId })).toEqual({});
    await turn;
    const [task] = (await c.call('background/list', {})).tasks;
    expect(task).toMatchObject({ sessionId: s.id, status: 'running', call: { callId: itemId } });
    expect(card()).toMatchObject({ status: 'completed', taskId: task.id });
    expect(card()).not.toHaveProperty('canBackground');
    const refreshed = (await c.subscribe(s.id)).snapshot.items.find(item => item.kind === 'tool-call');
    expect(refreshed).toMatchObject({ itemId, taskId: task.id });
    expect(refreshed).not.toHaveProperty('canBackground');
    expect((await c.fail('background/move', { sessionId: s.id, itemId })).data?.code, '已在后台').toBe('not-found');
    runs[0].finish('{}');
  });

  it('不可转后台的调用不带 canBackground，background/move 回 not-found、什么都不动；不认识的条目、别的会话同样；可转后台的在前台结束后不再带它', async () => {
    let release = () => {};
    const { host, s, sm, c, runs } = await setupWithAgent([
      {
        content: null,
        toolCalls: [
          { id: 'm1', type: 'function', function: { name: BG, arguments: '{"command":"npm test"}' } },
          { id: 'm2', type: 'function', function: { name: 'zz_plain', arguments: '{}' } },
        ],
      },
      { content: '都好了' },
    ]);
    host.tools.use.register({
      definition: {
        type: 'function',
        function: { name: 'zz_plain', description: '不可转后台', parameters: { type: 'object', properties: {} } },
      },
      parallel: true,
      policy: { level: 0, confirm: false },
      handler: () =>
        new Promise<string>(resolve => {
          release = () => resolve('ok');
        }),
    });
    const elsewhere = await sm.createSession({ name: '别的会话' });
    const sub = await c.subscribe(s.id);
    const turn = host.agent.use.handleMessage({
      content: '跑一下',
      sessionId: s.id,
      platform: 'webui',
      userId: 'console',
    });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const cards = () =>
      c
        .timeline(s.id, sub)
        .flatMap(item => (item.kind === 'tool-call' ? [[item.name, item.status, item.canBackground]] : []));
    await vi.waitFor(() =>
      expect(cards()).toEqual([
        [BG, 'running', true],
        ['zz_plain', 'running', undefined],
      ]),
    );
    const plainId = c.timeline(s.id, sub).find(item => item.kind === 'tool-call' && item.name === 'zz_plain')?.itemId;
    const bgId = c.timeline(s.id, sub).find(item => item.kind === 'tool-call' && item.name === BG)?.itemId;
    for (const params of [
      { sessionId: s.id, itemId: plainId as string },
      { sessionId: s.id, itemId: 'zz-none' },
      { sessionId: elsewhere.id, itemId: bgId as string },
    ]) {
      expect((await c.fail('background/move', params)).data?.code, JSON.stringify(params)).toBe('not-found');
    }
    runs[0].finish('{"exitCode":0}');
    release();
    await turn;
    expect(cards()).toEqual([
      [BG, 'completed', undefined],
      ['zz_plain', 'completed', undefined],
    ]);
    expect((await c.call('background/list', {})).tasks).toEqual([]);
  });

  it('全部停止停下子会话在跑的一轮：子会话的存档里有写着连接账号的停下标记', async () => {
    const { host, sm, s, c, runs } = await setupWithAgent([
      {
        content: null,
        toolCalls: [{ id: 'model-id', type: 'function', function: { name: BG, arguments: '{"command":"npm test"}' } }],
      },
      { content: '跑完了' },
    ]);
    const child = await sm.createSession({ name: '子会话', parentId: s.id });
    await sm.updateSessionTitle(child.id, '子会话');
    const turn = host.agent.use.handleMessage({
      content: '跑测试',
      sessionId: child.id,
      platform: 'webui',
      userId: 'console',
    });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    await c.call('background/stopAll', { sessionId: s.id });
    await turn;
    const notes = (await host.memory.use.getHistory(child.id, 100)).filter(m => m.kind === WellKnownKinds.TurnStopped);
    expect(notes.map(m => m.content)).toEqual([expect.stringContaining('被 console 叫停')]);
  });
});
