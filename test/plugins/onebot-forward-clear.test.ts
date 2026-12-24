import { afterEach, describe, expect, it, vi } from 'vitest';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import type { I18nService } from '../../packages/api-i18n/src/index.js';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import type { MediaService } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type ProcessService, processService } from '../../packages/api-process/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import { createForwardExpander, type ForwardConfig } from '../../packages/plugin-adapter-onebot/src/forward-expand.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { noForwardMedia } from '../fixtures/forward-store.js';
import { provideGateway } from '../fixtures/gateway.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { noNetwork } from '../fixtures/no-network.js';
import { provideRooms } from '../fixtures/rooms.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 合并转发原文（持久化命名空间 onebot:forward 与进程内缓存）是聊天内容，归入 context：
// 全局清理且类型为空或含 context 时清掉。会话级清理不动它（靠 7 天回收）。
// 条目记下收到这条转发的会话（工具取原文时按它们过取别的会话的规则）：别的会话再收到同一条时补上；不论展开没展开、获取成功与否都记
// （关掉展开的、获取失败的与嵌套在里面的只有会话）；持久化层里没记会话或记录损坏的条目读回时会话为空，取用判定判不出。
// 多实例共用同一命名空间、各有一份内存缓存：每个实例都清，回显合并成一条。回显是文字对象，按读者的语言显示。
// ════════════════════════════════════════════════════════════

const NS = 'onebot:forward';
const entry = (id: string, savedAt = Date.now()) => ({
  savedAt,
  fullText: `${id} 的原文`,
  count: 1,
  participants: ['甲'],
});

const logger = silentLogger();

const CFG: ForwardConfig = {
  enabled: true,
  maxDepth: 3,
  maxNodesPerLevel: 30,
  imageRecognitionConcurrency: 1,
  recognitionMaxItems: 0,
  summarize: false,
  summaryMaxChars: 500,
  summaryInputLimit: 0,
};

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function inMemory(): Promise<{ app: App; mem: MemoryService }> {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  provideGateway(app);
  provideRooms(app);
  await app.plugins.register(memoryInMemory);
  const mem = app.bind({ services }).services.use.get(memory);
  if (!mem) throw new Error('memory 服务未就绪');
  return { app, mem };
}

async function seed(mem: MemoryService, ids = ['F1', 'F2']): Promise<void> {
  for (const id of ids) await mem.saveMetadata(NS, id, entry(id));
  await mem.saveMetadata('user:profile', 'onebot:u1', { facts: [] });
}

describe('forward-expand: clearAll', () => {
  it('清空内存缓存与持久化层，返回持久化层删除的条数；其它命名空间不动', async () => {
    const { mem } = await inMemory();
    await seed(mem);
    const expander = createForwardExpander<null>({
      logger,
      memory: fixedRef(mem),
      media: fixedRef<MediaService>(undefined),
      llm: fixedRef<LLMModel>(undefined),
      i18n: fixedRef<I18nService>(undefined),
      storage: {} as StorageService,
      processService: fixedRef<ProcessService>(undefined),
      network: noNetwork,
      forwardCfg: CFG,
      attachmentMaxBytes: 1024,
      signal: new AbortController().signal,
      fileUrl: async () => '',
      sendAction: async () => null,
    });
    // 读回持久化条目会回填内存缓存
    expect(await expander.getOrLoadForward('F1')).toMatchObject({ fullText: 'F1 的原文' });

    expect(await expander.clearAll()).toBe(2);
    expect(await mem.listMetadata(NS)).toEqual([]);
    expect(await expander.getOrLoadForward('F1'), '内存缓存也已清空').toBeUndefined();
    expect(await mem.getMetadata('user:profile', 'onebot:u1')).toEqual({ facts: [] });
  });
});

describe('forward-expand: 条目记下收到它的会话', () => {
  const P = 'onebot:1:private:2';
  const G = 'onebot:1:group:3';
  const onlyReceipts = (entry: unknown) => expect(entry).to.have.keys('sessionIds').and.property('sessionIds');
  const expanderOn = (
    mem: MemoryService,
    forwardCfg = CFG,
    sendAction: (state: null, action: string, params: Record<string, unknown>) => Promise<unknown> = async () => ({
      messages: [{ type: 'node', data: { nickname: '甲', content: '在' } }],
    }),
    media?: Partial<MediaService>,
    create = createForwardExpander,
  ) =>
    create<null>({
      logger,
      memory: fixedRef(mem),
      media: fixedRef(media as MediaService | undefined),
      llm: fixedRef<LLMModel>(undefined),
      i18n: fixedRef<I18nService>(undefined),
      storage: {} as StorageService,
      processService: fixedRef<ProcessService>(undefined),
      network: noNetwork,
      forwardCfg,
      attachmentMaxBytes: 1024,
      signal: new AbortController().signal,
      fileUrl: async () => '',
      sendAction,
    });

  it('共用记忆的实例交替收件，持久化保留所有收件会话和各自的图片描述', async () => {
    const { mem } = await inMemory();
    const media: Partial<MediaService> = {
      recognitionTimeoutMs: 1000,
      describeImage: async (_, opts) => `图述 ${opts?.sessionId}`,
    };
    const first = expanderOn(mem, CFG, undefined, media);
    const second = expanderOn(mem, CFG, undefined, media);
    const content = [{ type: 'image', data: { url: 'data:image/png;base64,YWJj' } }];
    const forward = [{ type: 'forward', data: { id: 'f', content: [{ nickname: '甲', content }] } }];
    const third = 'onebot:1:group:4';
    for (const [session, expander] of Object.entries({ [P]: first, [G]: second, [third]: first })) {
      await expander.expandForwards(null, forward, session, noForwardMedia);
      await expander.settled();
    }
    const saved = await expanderOn(mem).getOrLoadForward('f');
    expect(saved?.sessionIds).to.have.members([P, G, third]);
    for (const session of [P, G, third]) expect(saved?.views?.[session].fullText).toContain(`图述 ${session}`);
    expect((await first.getOrLoadForward('f'))?.views?.[G].fullText).toContain(`图述 ${G}`);
    const withoutMedia = expanderOn(mem);
    const [chat] = await withoutMedia.expandForwards(null, forward, 'other', noForwardMedia);
    expect(chat.facts?.text).toBe('1. 甲(账号未知): [图片]');
    await withoutMedia.settled();
  });

  it.each([
    ['两个实例', async () => ({ createForwardExpander })],
    [
      '更新适配器时一个已换上新代码（模块另起一份）、一个还在收尾，两个实例',
      () =>
        vi.importActual<{ createForwardExpander: typeof createForwardExpander }>(
          '../../packages/plugin-adapter-onebot/src/forward-expand.js?updated',
        ),
    ],
  ])('%s同时登记未展开的同一转发，两处收件都写进记忆', async (_how, code) => {
    const { mem } = await inMemory();
    const { createForwardExpander: other } = await code();
    await Promise.all(
      [
        { session: P, create: createForwardExpander },
        { session: G, create: other },
      ].map(async ({ session, create }) => {
        const expander = expanderOn(mem, { ...CFG, enabled: false }, undefined, undefined, create);
        await expander.expandForwards(null, [{ type: 'forward', data: { id: 'f' } }], session, noForwardMedia);
        await expander.settled();
      }),
    );
    expect((await expanderOn(mem).getOrLoadForward('f'))?.sessionIds).to.have.members([P, G]);
  });

  it('全局清理前读到的原文在清理后才返回，读者拿不到，内存与记忆也不回填', async () => {
    const { mem } = await inMemory();
    await seed(mem, ['f']);
    const expander = expanderOn(mem);
    const read = mem.getMetadata.bind(mem);
    const entered = deferred();
    const release = deferred();
    vi.spyOn(mem, 'getMetadata').mockImplementationOnce(async (...args) => {
      const row = await read(...args);
      entered.resolve();
      await release.promise;
      return row;
    });
    const reading = expander.getOrLoadForward('f');
    await entered.promise;
    await expander.clearAll();
    release.resolve();
    expect(await reading).toBeUndefined();
    await expander.settled();
    expect(await mem.getMetadata(NS, 'f')).toBeUndefined();
    expect(await expander.getOrLoadForward('f')).toBeUndefined();
  });

  it('清理前发起的展开晚于清理返回，不交出原文，也不重新登记会话', async () => {
    const { mem } = await inMemory();
    const started = deferred();
    const gate = deferred();
    const expander = expanderOn(mem, CFG, async () => {
      started.resolve();
      await gate.promise;
      return { messages: [{ content: '清理前' }] };
    });
    const reading = expander.expandForwards(null, [{ type: 'forward', data: { id: 'f' } }], P, noForwardMedia);
    await started.promise;
    await expander.clearAll();
    gate.resolve();
    expect(await reading).toEqual([{ id: 'f', content: '<forward id="f">[合并转发消息]</forward>' }]);
    await expander.settled();
    expect(await mem.getMetadata(NS, 'f')).toBeUndefined();
    expect(await expander.getOrLoadForward('f')).toBeUndefined();
  });

  it('清理过程中读取的旧条目不能留在清理后的缓存里', async () => {
    const { mem } = await inMemory();
    await seed(mem, ['f']);
    const expander = expanderOn(mem);
    const commit = vi.spyOn(mem, 'commitMetadata');
    const clearing = expander.clearAll();
    const reading = expander.getOrLoadForward('f');
    await Promise.all([clearing, reading, expander.clearAll()]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(await expander.getOrLoadForward('f')).toBeUndefined();
  });

  it.each([false, true])('读取已知内层时全局清理，不再向平台取外层或重新登记内层（跨会话 %s）', async other => {
    const { mem } = await inMemory();
    const send = vi.fn(async () => ({ messages: [] }));
    const expander = expanderOn(mem, CFG, send);
    const outer = { ...entry('outer'), nested: ['inner'] };
    await mem.saveMetadata(
      NS,
      'outer',
      other ? { savedAt: Date.now(), sessionIds: [P, G], views: { [G]: outer } } : { ...outer, sessionIds: [P] },
    );
    await expander.getOrLoadForward('outer');
    const entered = deferred();
    const release = deferred();
    vi.spyOn(mem, 'getMetadata').mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return entry('inner');
    });
    const reading = expander.expandForwards(null, [{ type: 'forward', data: { id: 'outer' } }], P, noForwardMedia);
    await entered.promise;
    await expander.clearAll();
    release.resolve();
    expect(await reading).toEqual([{ id: 'outer', content: '<forward id="outer">[合并转发消息]</forward>' }]);
    await expander.settled();
    expect(await mem.listMetadata(NS)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(await expander.getOrLoadForward('inner')).toBeUndefined();
  });

  it('八天后重收转发从本次收件起算，回收和重载后只保留本次的正文与会话', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { mem } = await inMemory();
    const expander = expanderOn(mem);
    const forward = (content: string) => [{ type: 'forward', data: { id: 'f', content: [{ content }] } }];
    await expander.expandForwards(null, forward('第一份'), P, noForwardMedia);
    await expander.expandForwards(null, forward('第一份'), G, noForwardMedia);
    await expander.settled();
    vi.setSystemTime(Date.now() + 8 * 86400000);
    await expander.expandForwards(null, forward('第二份'), P, noForwardMedia);
    await expander.settled();
    expect(await expanderOn(mem).getOrLoadForward('f')).toMatchObject({
      fullText: expect.stringContaining('第二份'),
      sessionIds: [P],
    });
  });

  it('回收读到过期条目后同一转发重新送达，回收不能抹去新收件', async () => {
    const { mem } = await inMemory();
    const updatedAt = Date.now() - 8 * 86400000;
    await mem.commitMetadata([{ op: 'put', namespace: NS, key: 'f', data: entry('f', updatedAt), updatedAt }]);
    const scanned = deferred();
    const release = deferred();
    const list = mem.listMetadata.bind(mem);
    vi.spyOn(mem, 'listMetadata').mockImplementationOnce(async namespace => {
      const rows = await list(namespace);
      scanned.resolve();
      await release.promise;
      return rows;
    });
    const expander = expanderOn(mem, { ...CFG, enabled: false });
    const receive = (id: string) =>
      expander.expandForwards(null, [{ type: 'forward', data: { id } }], P, noForwardMedia);
    await receive('g');
    await scanned.promise;
    await receive('f');
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    await expander.settled();
    expect(await expanderOn(mem).getOrLoadForward('f')).toEqual({ sessionIds: [P] });
  });

  it('保留期最后一毫秒读回的转发在下一毫秒失效，内存缓存不延长保留期', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { mem } = await inMemory();
    const now = Date.now();
    const updatedAt = now - 7 * 86400000;
    await mem.commitMetadata([{ op: 'put', namespace: NS, key: 'f', data: entry('f', updatedAt), updatedAt }]);
    const expander = expanderOn(mem);
    expect((await expander.getOrLoadForward('f'))?.fullText).toBe('f 的原文');
    vi.setSystemTime(now + 1);
    expect(await expander.getOrLoadForward('f')).toBeUndefined();
  });

  it('过期的原文读不到，下一次写入回收它，七天内的条目保留', async () => {
    const { mem } = await inMemory();
    const savedAt = Date.now() - 8 * 86400000;
    await mem.commitMetadata([{ op: 'put', namespace: NS, key: 'f', data: entry('f', savedAt), updatedAt: savedAt }]);
    await seed(mem, ['recent']);
    const expander = expanderOn(mem);
    expect(await expander.getOrLoadForward('f')).toBeUndefined();
    await expander.settled();
    expect((await mem.listMetadata(NS)).find(row => row.key === 'f')?.updatedAt).toBe(savedAt);
    await expander.expandForwards(null, [{ type: 'forward', data: { id: 'new' } }], P, noForwardMedia);
    await expander.settled();
    expect((await mem.listMetadata(NS)).map(row => row.key).sort()).toEqual(['new', 'recent']);
  });

  it('记忆里只有收件记录时，新会话收到转发仍展开正文，保留两个会话的记录', async () => {
    const { mem } = await inMemory();
    await mem.saveMetadata(NS, 'f', { sessionIds: [P], savedAt: Date.now() });
    const expander = expanderOn(mem);
    const [chat] = await expander.expandForwards(null, [{ type: 'forward', data: { id: 'f' } }], G, noForwardMedia);
    expect(chat.facts?.text).toBe('1. 甲(账号未知): 在');
    await expander.settled();
    const saved = await mem.getMetadata(NS, 'f');
    expect(saved?.fullText).toBe(chat.facts?.text);
    expect(saved?.sessionIds).to.have.members([P, G]);
  });

  it('从记忆读回后同一会话再次收到已展开的转发，复用正文且不重复登记', async () => {
    const { mem } = await inMemory();
    const updatedAt = Date.now() - 86400000;
    const data = { ...entry('f', updatedAt), sessionIds: [P] };
    await mem.commitMetadata([{ op: 'put', namespace: NS, key: 'f', data, updatedAt }]);
    const expander = expanderOn(mem);
    const [chat] = await expander.expandForwards(null, [{ type: 'forward', data: { id: 'f' } }], P, noForwardMedia);
    await expander.settled();
    expect(chat.content).toContain('f 的原文');
    expect(await mem.listMetadata(NS)).toEqual([{ key: 'f', data, updatedAt }]);
  });

  it('读取转发期间另一会话完成登记，等待读取的一方也能取得最新收件记录', async () => {
    const { mem } = await inMemory();
    const saved = { sessionIds: [P], savedAt: Date.now() };
    await mem.saveMetadata(NS, 'F-read', saved);
    const gate = deferred<typeof saved>();
    vi.spyOn(mem, 'getMetadata').mockReturnValueOnce(gate.promise);
    const expander = expanderOn(mem);
    const reading = expander.getOrLoadForward('F-read');
    await expander.expandForwards(null, [{ type: 'forward', data: { id: 'F-read' } }], G, noForwardMedia);
    gate.resolve(saved);
    expect((await reading)?.sessionIds).toEqual([P, G]);
    await expander.settled();
  });

  it('清空转发时等同一条转发排队的写入结束，清空后不能再读到', async () => {
    const { mem } = await inMemory();
    const gate = deferred();
    const save = mem.saveMetadata.bind(mem);
    vi.spyOn(mem, 'saveMetadata').mockImplementationOnce(async (...args) => {
      await gate.promise;
      return save(...args);
    });
    const expander = expanderOn(mem);
    const forward = [{ type: 'forward', data: { id: 'F-clear' } }];
    await expander.expandForwards(null, forward, P, noForwardMedia);
    await expander.expandForwards(null, forward, G, noForwardMedia);
    const clearing = expander.clearAll();
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await Promise.all([clearing, expander.settled()]);
    expect(await mem.listMetadata(NS)).toEqual([]);
    expect(await expander.getOrLoadForward('F-clear')).toBeUndefined();
  });

  it('展开时记下收到它的会话；别的会话再收到同一条时补上并写进持久化层，同一会话不重复记', async () => {
    const { mem } = await inMemory();
    const expander = expanderOn(mem);
    const forward = [{ type: 'forward', data: { id: 'F-s' } }];
    await expander.expandForwards(null, forward, P, noForwardMedia);
    expect((await expander.getOrLoadForward('F-s'))?.sessionIds).toEqual([P]);
    await expander.expandForwards(null, forward, G, noForwardMedia);
    await expander.expandForwards(null, forward, G, noForwardMedia);
    expect((await expander.getOrLoadForward('F-s'))?.sessionIds).to.have.members([P, G]);
    await new Promise(resolve => setImmediate(resolve));
    expect((await mem.getMetadata(NS, 'F-s'))?.sessionIds).to.have.members([P, G]);
  });

  it('关掉展开或顶层获取失败只记收件，按编号查询能看到另一实例的登记', async () => {
    const { mem } = await inMemory();
    const off = expanderOn(mem, { ...CFG, enabled: false });
    const forward = [{ type: 'forward', data: { id: 'F-off' } }];
    await off.expandForwards(null, forward, P, noForwardMedia);
    await off.settled();
    const other = expanderOn(mem, { ...CFG, enabled: false });
    await other.expandForwards(null, forward, G, noForwardMedia);
    await other.settled();
    onlyReceipts(await off.getOrLoadForward('F-off')).to.have.members([P, G]);
    const failing = expanderOn(mem, CFG, async () => {
      throw new Error('<占位原话>');
    });
    await failing.expandForwards(null, [{ type: 'forward', data: { id: 'F-fail' } }], P, noForwardMedia);
    expect(await failing.getOrLoadForward('F-fail')).toEqual({ sessionIds: [P] });
    expect((await expanderOn(mem).getOrLoadForward('F-off'))?.sessionIds).to.have.members([P, G]);
    expect(await expanderOn(mem).getOrLoadForward('F-fail'), '新实例从持久化层读回').toEqual({ sessionIds: [P] });
  });

  it('嵌套在里面的转发（含超过深度没展开的）：同样记下收到它的会话；别的会话再收到外层时一并补上', async () => {
    const { mem } = await inMemory();
    const node = (content: unknown) => ({ type: 'node', data: { nickname: '甲', content } });
    const expander = expanderOn(mem, { ...CFG, maxDepth: 1 });
    const leaf = { type: 'forward', data: { id: 'F-leaf' } };
    const inner = { type: 'forward', data: { id: 'F-inner', content: [node([leaf])] } };
    const bare = { type: 'forward', data: { id: 'F-bare' } };
    const forward = [{ type: 'forward', data: { id: 'F-outer', content: [node([inner, bare])] } }];
    await expander.expandForwards(null, forward, P, noForwardMedia);
    expect((await expander.getOrLoadForward('F-outer'))?.fullText).toContain('F-inner 已超过深度上限');
    expect(await expander.getOrLoadForward('F-bare')).toEqual({ sessionIds: [P] });
    expect(await expander.getOrLoadForward('F-inner')).toEqual({ sessionIds: [P] });
    expect(await expander.getOrLoadForward('F-leaf')).toEqual({ sessionIds: [P] });
    await expander.expandForwards(null, forward, G, noForwardMedia);
    onlyReceipts(await expander.getOrLoadForward('F-inner')).to.have.members([P, G]);
    onlyReceipts(await expander.getOrLoadForward('F-leaf')).to.have.members([P, G]);
  });

  it('转发保存时间无效时，不能据此判定会话收到过它', async () => {
    const { mem } = await inMemory();
    await mem.saveMetadata(NS, 'bad', { sessionIds: [P], savedAt: '以后' });
    expect(await expanderOn(mem).getOrLoadForward('bad')).toBeUndefined();
  });

  it('持久化层里没记会话或记录损坏的条目：读回时会话为空', async () => {
    const { mem } = await inMemory();
    await seed(mem, ['F1']);
    await mem.saveMetadata(NS, 'F2', { ...entry('F2'), sessionIds: [P, 3] });
    await mem.saveMetadata(NS, 'F3', { sessionIds: [3], savedAt: Date.now() });
    const expander = expanderOn(mem);
    expect(await expander.getOrLoadForward('F1')).toMatchObject({ fullText: 'F1 的原文', sessionIds: [] });
    expect((await expander.getOrLoadForward('F2'))?.sessionIds).toEqual([P]);
    expect(await expander.getOrLoadForward('F3')).toBeUndefined();
  });
});

describe('plugin-adapter-onebot: 参与 memory:clear', () => {
  /** 两个实例共用一个 memory；不配连接，只验证清理中间件 */
  async function world() {
    const { app, mem } = await inMemory();
    const host = app.bind({ provide, hooks });
    host.provide.use(storage, {} as never);
    host.provide.use(processService, {} as never);
    await registerNetwork(app);
    await app.plugins.register(onebot, { connections: [] });
    await app.plugins.register(onebot, { connections: [] }, `${onebot.name}:b`);
    for (const id of [onebot.name, `${onebot.name}:b`]) expect(app.plugins.getPlugin(id)?.state, id).toBe('active');
    /** 先存入 ids 这几条转发原文再清；回显按 language 渲染 */
    async function clear(scope: 'session' | 'all', types?: string[], { ids = ['F1', 'F2'], language = 'zh-CN' } = {}) {
      await seed(mem, ids);
      const data: HookContextMap['memory:clear'] = { scope, types, sessionId: 'onebot:1:group:2', results: [] };
      await host.hooks.use.run('memory:clear', data, async () => {});
      return data.results
        .filter(r => r.source === 'onebot-forward')
        .map(r => ({ ...r, message: renderIn(r.message, language) }));
    }
    return { mem, clear };
  }

  it('全局且类型为空或含 context：两个实例都清，回显只有一条', async () => {
    for (const types of [undefined, ['context'], ['vector', 'context']]) {
      const { mem, clear } = await world();
      const list = vi.spyOn(mem, 'listMetadata');
      expect(await clear('all', types), JSON.stringify(types)).toEqual([
        { source: 'onebot-forward', success: true, message: '合并转发原文已清空（2 条）' },
      ]);
      expect(
        list.mock.calls.filter(([ns]) => ns === NS),
        '每个实例各清一次',
      ).toHaveLength(2);
      expect(await mem.listMetadata(NS)).toEqual([]);
      expect(await mem.getMetadata('user:profile', 'onebot:u1')).toEqual({ facts: [] });
    }
  });

  it('前一实例失败、后一实例成功：回显改写为成功', async () => {
    const { mem, clear } = await world();
    vi.spyOn(mem, 'commitMetadata').mockRejectedValueOnce(new Error('瞬时故障'));
    expect(await clear('all')).toEqual([
      { source: 'onebot-forward', success: true, message: '合并转发原文已清空（2 条）' },
    ]);
    expect(await mem.listMetadata(NS)).toEqual([]);
  });

  it('两个实例都失败：回显一条失败', async () => {
    const { mem, clear } = await world();
    vi.spyOn(mem, 'commitMetadata').mockRejectedValue(new Error('后端故障'));
    expect(await clear('all')).toEqual([
      { source: 'onebot-forward', success: false, message: '合并转发原文清空失败：后端故障' },
    ]);
  });

  it('回显按读者的语言：清空 1 条、2 条与清空失败', async () => {
    const { mem, clear } = await world();
    const lines: unknown[] = [];
    for (const ids of [['F1'], ['F1', 'F2']]) {
      lines.push(...(await clear('all', undefined, { ids, language: 'en' })).map(r => r.message));
    }
    vi.spyOn(mem, 'commitMetadata').mockRejectedValue(new Error('后端故障'));
    lines.push(...(await clear('all', undefined, { language: 'en' })).map(r => r.message));
    expect(lines).toEqual([
      'Cleared the original text of merged forwards (1 entry)',
      'Cleared the original text of merged forwards (2 entries)',
      'Failed to clear the original text of merged forwards: 后端故障',
    ]);
  });

  it('会话级或不含 context 的类型：不动转发原文', async () => {
    const cases: Array<{ scope: 'session' | 'all'; types?: string[] }> = [
      { scope: 'session' },
      { scope: 'session', types: ['context'] },
      { scope: 'all', types: ['image'] },
    ];
    for (const c of cases) {
      const { mem, clear } = await world();
      expect(await clear(c.scope, c.types), JSON.stringify(c)).toEqual([]);
      expect((await mem.listMetadata(NS)).map(e => e.key).sort(), JSON.stringify(c)).toEqual(['F1', 'F2']);
    }
  });
});
