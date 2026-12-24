import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { checkpoint, type RollbackResult, type RollbackScope } from '../../packages/api-checkpoint/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatResponse, TransientError } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import memoryFilesPlugin from '../../packages/plugin-memory-files/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import todoListPlugin from '../../packages/plugin-todo-list/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fullCredential } from '../fixtures/reach.js';
import { callTool, StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 检查点在一轮途中停下过：那之后这一轮的工具改的文件、待办没有记下，回滚时写明；停机时连同这一轮一起停的，照常回滚。
// 回合由真的 agent 跑，会话历史由真的文件记忆存，停机之后再启动读得回。
// ════════════════════════════════════════════════════════════

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const each of cleanups.splice(0).reverse()) await each();
});

const CHECKPOINT = '@aalis/plugin-checkpoint';
const FILES = '这一轮途中检查点停用或重载过，那之后工具改的文件没有记下，没有回滚';
const STATES = '这一轮途中检查点停用或重载过，那之后改的待办这类状态没有记下，没有写回';

/** 工具做的事：改文件经本机文件视图写 */
interface Doing {
  app: App;
  write(name: string, text: string): Promise<unknown>;
  signal?: AbortSignal;
}
type Act = (doing: Doing) => unknown;

const todo = (title: string): ChatResponse =>
  callTool('manage_todo_list', { todoList: [{ id: 1, title, status: 'not-started' }] });
const act = (n: number): ChatResponse => callTool('act', { n }, `call-${n}`);

/**
 * base 是数据目录；acts 是模型叫 act 工具时做的，responses 是模型各次的回复，给的是错误的那次请求失败；session 是上次启动时建的会话，不给时
 * 新建一个
 */
async function start(
  base: string,
  acts: readonly Act[],
  responses: ReadonlyArray<ChatResponse | TransientError>,
  session?: string,
) {
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideHostPaths(app, base);
  const model = new StepModel((_, n) => {
    const response = responses[n - 1];
    if (response instanceof Error) throw response;
    return response;
  });
  for (const plugin of [
    storageLocalPlugin,
    toolsPlugin,
    memoryFilesPlugin,
    sessionManagerPlugin,
    sessionSettingsPlugin,
    messageArchivePlugin,
    stepModelPlugin(model),
    agentPlugin,
    todoListPlugin,
  ])
    await app.plugins.register(plugin, {});
  await app.plugins.register(checkpointPlugin, { coverage: 'all' });
  await pluginsSettled(app);
  const bound = app.bind({ agent, checkpoint, events, memory, sessionManager, storage, tools });
  const sessionId =
    session ?? (await bound.sessionManager.use.createSession({ title: '改文件' }, { createdFrom: 'webui' })).id;
  const view = bound.storage.use.local(fullCredential());
  bound.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'act', description: 'act', parameters: { type: 'object', properties: {} } },
    },
    policy: { level: 0, confirm: false },
    handler: async (args: Record<string, unknown>, ctx: ToolCallContext) => {
      const write = (name: string, text: string) => view.writeFile(join(work, name), text);
      await acts[args.n as number]({ app, write, signal: ctx.signal });
      return 'ok';
    },
  });
  const report = ({ ok, errors, conflicts }: RollbackResult) => ({
    ok,
    errors: toSource(errors).map(({ reason }) => reason),
    conflicts,
  });
  const turnId = async () => (await bound.checkpoint.use.turns(sessionId))[0].turnId;
  return {
    app,
    sessionId,
    model,
    agent: bound.agent.use,
    events: bound.events.use,
    read: (name: string) => readFileSync(join(work, name), 'utf-8'),
    turns: () => bound.checkpoint.use.turns(sessionId),
    turn: () => bound.agent.use.handleMessage({ content: '改', sessionId, platform: 'webui', userId: 'u' }),
    rollback: async (scope: RollbackScope = 'code') =>
      report(await bound.checkpoint.use.rollback(sessionId, await turnId(), scope, fullCredential())),
    preview: async (scope: RollbackScope) =>
      (await bound.checkpoint.use.previewRange(sessionId, await turnId(), scope)).complete,
    async rollbackRange(scope: RollbackScope) {
      const { revision } = await bound.checkpoint.use.previewRange(sessionId, await turnId(), scope);
      return report(
        await bound.checkpoint.use.rollbackRange(sessionId, await turnId(), scope, revision, fullCredential()),
      );
    },
    /** 此刻的待办，与会话里还有几条消息 */
    async now() {
      const saved = (await bound.memory.use.getMetadata('todo-list', sessionId)) as {
        items: { title: string }[];
      } | null;
      const { length } = await bound.memory.use.getFullHistory(sessionId, Infinity);
      return { todos: (saved?.items ?? []).map(({ title }) => title), messages: length };
    },
  };
}

/** a、b 是原样的两个文件 */
function home(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-cut-')));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, 'work'));
  for (const name of ['a', 'b']) writeFileSync(join(base, 'work', name), '原样');
  return base;
}

const writes =
  (name: string): Act =>
  ({ write }) =>
    write(name, '改过');
const disable: Act = ({ app }) => app.plugins.disable(CHECKPOINT);
const enable: Act = ({ app }) => app.plugins.enable(CHECKPOINT);
const reload: Act = ({ app }) => app.plugins.reload(CHECKPOINT);
/** 从市场更新检查点：它的模块另起一份，换进同一个宿主 */
const update: Act = async ({ app }) => {
  const service = '../../packages/plugin-checkpoint/src/service.js';
  vi.doMock(service, () => vi.importActual(`${service}?updated`));
  const { default: definition } = await vi.importActual<{ default: typeof checkpointPlugin }>(
    '../../packages/plugin-checkpoint/src/index.js?updated',
  );
  vi.doUnmock(service);
  expect(definition, '确是另一份').not.toBe(checkpointPlugin);
  expect(await app.plugins.reload(CHECKPOINT, { definition })).toBe(true);
};
const both =
  (...steps: Act[]): Act =>
  async doing => {
    for (const step of steps) await step(doing);
  };
const said: ChatResponse = { content: '好了' };
const offline = new TransientError({ i18n: 'test', key: 'offline', source: '断网' });
const fine = { ok: true, errors: [], conflicts: [] };

describe('检查点在一轮途中停下，这一轮接着改了文件：回滚写明没记下的，记下的照样回去', () => {
  it.each<[string, Act[]]>([
    ['停用之后才改，这一轮结束了再启用', [writes('a'), disable, writes('b')]],
    ['重载的空档里改，启用之后没再改', [writes('a'), both(disable, writes('b'), enable)]],
    ['重载之后改', [writes('a'), reload, writes('b')]],
    ['从市场更新、原地换上新代码之后改', [writes('a'), update, writes('b')]],
    ['停下时正在跑的工具接着改', [both(writes('a'), disable, writes('b'))]],
  ])('%s', async (_what, acts) => {
    const run = await start(home(), acts, [...acts.map((_, n) => act(n)), said]);
    await run.turn();
    await run.app.plugins.enable(CHECKPOINT);
    expect([await run.preview('code'), await run.preview('code-and-chat')]).toEqual([false, false]);
    expect(await run.rollback('code-and-chat')).toEqual({ ok: false, errors: [FILES], conflicts: [] });
    expect([run.read('a'), run.read('b'), (await run.now()).messages]).toEqual(['原样', '改过', 0]);
  });

  it('停下时正在跑的工具接着改，做完时这一轮被停下了', async () => {
    let run: Awaited<ReturnType<typeof start>>;
    const stop: Act = async () => void run.agent.abort(run.sessionId);
    run = await start(home(), [both(writes('a'), reload, writes('b'), stop)], [act(0), said]);
    await run.turn();
    expect(await run.rollback()).toEqual({ ok: false, errors: [FILES], conflicts: [] });
  });

  it('停下时正在跑的工具接着改完了，接着模型请求断了', async () => {
    const run = await start(home(), [both(writes('a'), reload, writes('b'))], [act(0), offline]);
    await run.turn();
    expect([await run.preview('code'), await run.preview('code-and-chat')]).toEqual([false, false]);
    expect(await run.rollback()).toEqual({ ok: false, errors: [FILES], conflicts: [] });
    expect([run.read('a'), run.read('b')]).toEqual(['原样', '改过']);
  });

  it('停下时正在跑的工具接着改完了，下一次调模型时停机', async () => {
    const base = home();
    const before = await start(base, [both(writes('a'), reload, writes('b'))], [act(0), said]);
    const { entered } = before.model.hold(2);
    const turn = before.turn();
    await entered;
    await before.app.stop();
    await turn;
    const run = await start(base, [], [], before.sessionId);
    expect(await run.preview('code')).toBe(false);
    expect(await run.rollback()).toEqual({ ok: false, errors: [FILES], conflicts: [] });
  });

  it('停下之前还没改过文件：列成改过文件的一轮', async () => {
    const run = await start(home(), [reload, writes('b')], [act(0), act(1), said]);
    await run.turn();
    expect(await run.turns()).toEqual([{ turnId: expect.any(String), files: true, chat: true, undo: false }]);
  });

  it.each([
    ['重载', reload],
    ['从市场更新', update],
  ])('停下之前还没改过文件，停下时正在跑的工具接着改（%s）：列出来的变了之后，checkpoint:changed 发过', async (_what, stop) => {
    /** 每次通知时列出来的 */
    const listed: Array<Promise<boolean[]>> = [];
    /** 工具做完之前来的通知都列过了 */
    const seen: Act = async () => void (await Promise.all(listed));
    const run = await start(home(), [both(stop, writes('b'), seen)], [act(0), said]);
    run.events.on('checkpoint:changed', () => {
      listed.push(run.turns().then(turns => turns.map(({ files }) => files)));
    });
    await run.turn();
    await vi.waitFor(async () => expect(await listed.at(-1)).toEqual([true]));
  });
});

describe('检查点停下之后这一轮没再叫工具：照常回滚，不多报一句', () => {
  it('停用时在写最后的回复', async () => {
    const run = await start(home(), [writes('a')], [act(0), said]);
    const { entered, release } = run.model.hold(2);
    const turn = run.turn();
    await entered;
    await run.app.plugins.reload(CHECKPOINT);
    release();
    await turn;
    expect(await run.preview('code-and-chat')).toBe(true);
    expect(await run.rollback('code-and-chat')).toEqual(fine);
    expect(run.read('a')).toBe('原样');
  });

  it.each([
    '在调模型',
    '有工具在跑',
  ])('停机打断的一轮，那时%s：再启动之后单独回滚、回滚到会话末尾都照常', async when => {
    for (const how of ['rollback', 'rollbackRange'] as const) {
      const base = home();
      const entered = deferred<void>();
      /** 等到被中止 */
      const waits: Act = async ({ signal }) => {
        entered.resolve();
        await new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }));
      };
      const before = await start(base, [writes('a'), waits], [act(0), act(1), said]);
      const held = when === '在调模型' ? before.model.hold(2).entered : entered.promise;
      const turn = before.turn();
      await held;
      await before.app.stop();
      await turn;

      const run = await start(base, [], [], before.sessionId);
      expect(run.read('a')).toBe('改过');
      expect(await run.preview('code-and-chat')).toBe(true);
      expect(await run[how]('code-and-chat')).toEqual(fine);
      expect(run.read('a')).toBe('原样');
    }
  });
});

describe('检查点在一轮途中停下过，连对话一起回滚', () => {
  it('那之后改了待办：对话删掉，写明待办没有写回', async () => {
    const run = await start(home(), [reload], [todo('甲'), act(0), todo('乙'), said]);
    await run.turn();
    expect(await run.rollback('chat')).toEqual({ ok: false, errors: [STATES], conflicts: [] });
    expect(await run.now()).toEqual({ todos: ['乙'], messages: 0 });
  });

  it('那之后没再改待办：写回这一轮之前的', async () => {
    const run = await start(home(), [reload, writes('b')], [todo('甲'), act(0), act(1), said]);
    await run.turn();
    expect((await run.now()).todos).toEqual(['甲']);
    expect(await run.rollback('chat')).toEqual(fine);
    expect(await run.now()).toEqual({ todos: [], messages: 0 });
  });

  it('那之后改了待办，回滚到会话末尾：这一轮之前的记下了，照样写回', async () => {
    const run = await start(home(), [reload], [todo('甲'), act(0), todo('乙'), said]);
    await run.turn();
    expect(await run.rollbackRange('chat')).toEqual(fine);
    expect(await run.now()).toEqual({ todos: [], messages: 0 });
  });
});
