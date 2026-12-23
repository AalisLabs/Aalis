import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkpoint, type RollbackScope } from '../../packages/api-checkpoint/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import todoListPlugin from '../../packages/plugin-todo-list/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fullCredential } from '../fixtures/reach.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 连对话一起回滚、撤销，做到一半时停机或停用交会话状态的插件：文件做完；对话与这一轮改过的会话状态（真的待办插件）要么都回去，
// 要么都不动、写明原因、之后接得着做。
// ════════════════════════════════════════════════════════════

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const each of cleanups.splice(0).reverse()) await each();
});

const FILES = 30;
const TODO = '@aalis/plugin-todo-list';

/**
 * 一轮：改 FILES 个文件（原样 → 改过）、改待办（之前 → 之后）、记一条消息。写过 at 个文件时先做 midway，做了的再记一条回复
 */
async function scene(midway?: (app: App) => unknown, at = FILES / 2) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-stop-')));
  const work = join(base, 'work');
  mkdirSync(work);
  const app = new App({ logger: silentLogger() });
  cleanups.push(
    () => rmSync(base, { recursive: true, force: true }),
    () => app.stop(),
  );
  await registerHubs(app);
  provideHostPaths(app, base);
  await app.plugins.register(storageLocalPlugin, {});
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(sessionSettingsPlugin, {});
  await app.plugins.register(checkpointPlugin, { coverage: 'all' });
  await app.plugins.register(todoListPlugin, {});
  await pluginsSettled(app);
  const {
    checkpoint: service,
    events: bus,
    hooks: hook,
    ...bound
  } = app.bind({ checkpoint, events, hooks, memory, storage, services });
  // 停机之后句柄取不到服务，记忆的内容照样看得到
  const store = bound.services.use.get(memory) as MemoryService;
  const view = bound.storage.use.local(fullCredential());
  /** 告知过删了的消息（向量记忆照它删） */
  const told: number[] = [];
  bus.use.on('memory:messages-deleted', ({ timestamps }) => void told.push(...timestamps));

  const todos = (title: string) => ({ items: [{ id: 1, title, status: 'not-started' }] });
  await store.saveMetadata('todo-list', 's', todos('之前'));
  const paths = Array.from({ length: FILES }, (_, i) => join(work, `f${i}`));
  for (const path of paths) writeFileSync(path, '原样');
  const inputs = [{ message: { platform: 'webui', content: '改', sessionId: 's' } }];
  await hook.use.run('agent:turn:before', { turnId: 't1', sessionId: 's', inputs } as never, async () => {
    await store.saveMessage('s', { role: 'user', content: '改', timestamp: Date.now(), metadata: { turnId: 't1' } });
    await store.saveMetadata('todo-list', 's', todos('之后'));
    for (const path of paths.slice(0, at)) await view.writeFile(path, '改过');
    if (midway) {
      await midway(app);
      await store.saveMessage('s', {
        role: 'assistant',
        content: '好',
        timestamp: Date.now(),
        metadata: { turnId: 't1' },
      });
    }
    for (const path of paths.slice(at)) await view.writeFile(path, '改过');
  });
  const cp = service.use;
  const credential = fullCredential();
  return {
    app,
    store,
    told,
    preview: (scope: RollbackScope) => cp.previewRange('s', 't1', scope),
    rollback: (scope: RollbackScope = 'code-and-chat') => cp.rollback('s', 't1', scope, credential),
    async rollbackRange(scope: RollbackScope = 'code-and-chat') {
      const { revision } = await cp.previewRange('s', 't1', scope);
      return cp.rollbackRange('s', 't1', scope, revision, credential);
    },
    undoRange: (rangeId: string) => cp.undoRange('s', rangeId, credential),
    /** 等到有文件写成了 text，还没写完 */
    async halfway(text: string) {
      const left = () => paths.filter(path => readFileSync(path, 'utf-8') !== text).length;
      while (left() === FILES) await new Promise(setImmediate);
      expect(left()).toBeGreaterThan(0);
    },
    /** 此刻各样东西的样子：文件的内容、待办、还有几条消息、恢复记录有几份 */
    async now() {
      const { items } = (await store.getMetadata('todo-list', 's')) as ReturnType<typeof todos>;
      return {
        files: [...new Set(paths.map(path => readFileSync(path, 'utf-8')))],
        todo: items[0].title,
        messages: (await store.getFullHistory('s', Infinity)).length,
        records: readdirSync(base, { recursive: true }).filter(name => String(name).includes('range-undo-')).length,
      };
    },
  };
}
type Scene = Awaited<ReturnType<typeof scene>>;

const CLOSING = '检查点正在关闭，对话没有回滚';
const GONE = '这个会话的摘要、待办这类状态没能写回：交这项状态的插件停用了';

describe.each<[string, keyof Pick<Scene, 'rollback' | 'rollbackRange'>, number]>([
  ['一轮的', 'rollback', 0],
  ['到会话末尾的', 'rollbackRange', 1],
])('文件与对话一起回滚，%s', (_name, method, records) => {
  it('不停：文件、待办、对话都回到这一轮之前', async () => {
    const { now, told, ...on } = await scene();
    expect((await on[method]()).ok).toBe(true);
    expect(await now()).toEqual({ files: ['原样'], todo: '之前', messages: 0, records });
    expect(told).toHaveLength(1);
  });

  it('写文件写到一半停机：文件写完，对话与待办都留着，写明原因', async () => {
    const { app, halfway, now, told, ...on } = await scene();
    const back = on[method]();
    await halfway('原样');
    await app.stop();
    const result = await back;
    expect([result.ok, toSource(result.errors)]).toEqual([false, [{ path: '', reason: CLOSING }]]);
    expect(await now()).toEqual({ files: ['原样'], todo: '之后', messages: 1, records });
    expect(told).toEqual([]);
  });

  it('写文件写到一半停用待办：文件写完，对话与待办都留着，写明原因；启用之后只回对话照样回得去', async () => {
    const { app, halfway, now, ...on } = await scene();
    const back = on[method]();
    await halfway('原样');
    await app.plugins.disable(TODO);
    const result = await back;
    expect(result.ok).toBe(false);
    expect(toSource(result.errors).map(({ reason }) => reason)).toEqual([expect.stringContaining(GONE)]);
    expect(await now()).toEqual({ files: ['原样'], todo: '之后', messages: 1, records });

    await app.plugins.enable(TODO);
    expect((await on[method]('chat')).ok).toBe(true);
    expect(await now()).toMatchObject({ files: ['原样'], todo: '之前', messages: 0 });
  });
});

describe('撤销到会话末尾的回滚', () => {
  it('写文件写到一半停机：对话与待办先放回去了，文件写完', async () => {
    const { app, rollbackRange, undoRange, halfway, now } = await scene();
    const { rangeId } = await rollbackRange();
    const undoing = undoRange(rangeId!);
    await halfway('改过');
    await app.stop();
    expect(await undoing).toMatchObject({ ok: true, errors: [] });
    expect(await now()).toEqual({ files: ['改过'], todo: '之后', messages: 1, records: 0 });
  });

  it('放回对话时停用了待办：报错，文件不动，恢复记录留着；启用之后再撤销，全回去', async () => {
    const { app, store, rollbackRange, undoRange, now } = await scene();
    const { rangeId } = await rollbackRange();
    const { saveMessage } = store;
    vi.spyOn(store, 'saveMessage').mockImplementationOnce(async (...args) => {
      await app.plugins.disable(TODO);
      return saveMessage.apply(store, args);
    });
    const { errors } = await undoRange(rangeId!);
    expect(toSource(errors)).toEqual([{ path: '', reason: GONE }]);
    expect(await now()).toEqual({ files: ['原样'], todo: '之前', messages: 1, records: 1 });

    await app.plugins.enable(TODO);
    expect(await undoRange(rangeId!)).toMatchObject({ ok: true, errors: [] });
    expect(await now()).toEqual({ files: ['改过'], todo: '之后', messages: 1, records: 0 });
  });
});

describe('一轮途中检查点重载过', () => {
  const reload = (app: App) => app.plugins.reload('@aalis/plugin-checkpoint');
  const MISSED = '这一轮途中检查点重载过，那之后改的文件没有记下，没有回滚';

  it('之后又改过文件的：记下的回去，没记下的写明；对话连重载之后的回复一起删', async () => {
    const { rollback, now } = await scene(reload);
    const { ok, errors } = await rollback();
    expect([ok, toSource(errors)]).toEqual([false, [{ path: '', reason: MISSED }]]);
    expect(await now()).toMatchObject({ files: ['原样', '改过'], todo: '之前', messages: 0 });
  });

  it('之后又改过文件的：回滚到会话末尾时，带文件的预览就说不能执行，只回对话照常', async () => {
    const { preview, rollbackRange, now } = await scene(reload);
    expect([(await preview('code')).complete, (await preview('code-and-chat')).complete]).toEqual([false, false]);
    expect((await rollbackRange('chat')).ok).toBe(true);
    expect(await now()).toMatchObject({ files: ['改过'], messages: 0 });
  });

  it('之后没再改文件的：照常回滚', async () => {
    const { preview, rollback, now } = await scene(reload, FILES);
    expect((await preview('code')).complete).toBe(true);
    expect((await rollback()).ok).toBe(true);
    expect(await now()).toMatchObject({ files: ['原样'], todo: '之前', messages: 0 });
  });
});
