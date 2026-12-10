import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import {
  type VectorSearchResult,
  type VectorStoreService,
  vectorstore,
} from '../../packages/api-vectorstore/src/index.js';
import { App, logger, provide } from '../../packages/core/src/index.js';
import { assemblePromptContributions } from '../../packages/plugin-agent/src/prompt-assembly.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { inputFromLastUser } from '../fixtures/turn-input.js';

// ════════════════════════════════════════════════════════════
// 向量只能与同一 embedding 模型算出的向量比较。换成同维度的另一模型后，
// 新旧向量混在一起检索，召回悄悄变差。memory-vector 写入时记下提供者的
// modelId，检索时只留同模型的向量；本版之前的存量向量不带 modelId，
// 按记忆元数据里的存量标记（memory-vector / legacy-model）认定模型。
// ════════════════════════════════════════════════════════════

const BASE_TS = Date.UTC(2026, 0, 1, 12, 0, 0);
const FIXED_VEC = [0.1, 0.2, 0.3];
const MARKER = 'memory-vector|legacy-model';

type ToolHandler = (args: Record<string, unknown>, ctx: unknown) => Promise<string>;

function makeEmbedder(modelId: string | undefined): EmbeddingService {
  return {
    ...(modelId ? { modelId } : {}),
    async embed(): Promise<number[]> {
      return FIXED_VEC;
    },
  };
}

function hit(content: string, modelId?: string, offset = 0): VectorSearchResult {
  return {
    score: 0.9,
    metadata: { sessionId: 's-old', timestamp: BASE_TS + offset, content, ...(modelId ? { modelId } : {}) },
  };
}

/**
 * 只实现元数据读写删与 clearAll 的记忆替身；clearAll 按契约只清消息，替身不存消息，故不动元数据（按范围读回空）。
 * `readFailures` 次读取先抛错，`saveFails` 时写入一律抛错，`deleteFails` 时删除一律抛错。计数与出错只对存量标记：收录进度的起点
 * 已记过（启动时只读一次），收录进度照常读写
 */
function makeMetaMemory(
  opts: {
    seed?: Record<string, Record<string, unknown>>;
    readFailures?: number;
    saveFails?: boolean;
    deleteFails?: boolean;
  } = {},
) {
  const meta = new Map<string, Record<string, unknown>>(
    Object.entries({ 'memory-vector|progress-floor': { at: 0 }, ...opts.seed }),
  );
  const calls = { get: 0, save: 0, del: 0 };
  let failuresLeft = opts.readFailures ?? 0;
  const progress = (namespace: string, key: string) => `${namespace}|${key}` !== MARKER;
  const service = {
    async getMessagesBySessionRange(): Promise<Message[]> {
      return [];
    },
    async listMetadata(namespace: string) {
      return [...meta]
        .filter(([k]) => k.startsWith(`${namespace}|`))
        .map(([k, data]) => ({ key: k.slice(namespace.length + 1), data, updatedAt: 0 }));
    },
    async getMetadata(namespace: string, key: string): Promise<Record<string, unknown> | undefined> {
      if (progress(namespace, key)) return meta.get(`${namespace}|${key}`);
      calls.get++;
      if (failuresLeft > 0) {
        failuresLeft--;
        throw new Error('元数据读取失败');
      }
      return meta.get(`${namespace}|${key}`);
    },
    async saveMetadata(namespace: string, key: string, data: Record<string, unknown>): Promise<void> {
      if (progress(namespace, key)) return void meta.set(`${namespace}|${key}`, data);
      calls.save++;
      if (opts.saveFails) throw new Error('元数据写入失败');
      meta.set(`${namespace}|${key}`, data);
    },
    async deleteMetadata(namespace: string, key: string): Promise<void> {
      calls.del++;
      if (opts.deleteFails) throw new Error('元数据删除失败');
      meta.delete(`${namespace}|${key}`);
    },
    async clearAll(): Promise<void> {},
  } as unknown as MemoryService;
  /** 再让接下来 n 次读取抛错 */
  const failReads = (n: number) => {
    failuresLeft = n;
  };
  return { service, meta, calls, failReads };
}

const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(opts: {
  modelId?: string;
  embedder?: EmbeddingService;
  hits?: VectorSearchResult[];
  memory?: MemoryService;
}) {
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(e => {
    if (e.level === 'warn') warns.push(e.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, contributions, logger, hooks });
  const offEmbedding = host.provide.use(embedding, opts.embedder ?? makeEmbedder(opts.modelId));
  if (opts.memory) host.provide.use(memory, opts.memory);
  // 召回的命中出自别的会话：会话管理在场，取用规则一律在范围内。启动补收列出的会话为空，补收的会话与会话管理不在时相同
  host.provide.use(sessionManager, { ...sessionTableManager([]), listSessions: () => [] });

  const hits = opts.hits ?? [];
  const added: Array<Record<string, unknown>> = [];
  const store: VectorStoreService = {
    async add(_vector: number[], metadata: Record<string, unknown>): Promise<void> {
      added.push(metadata);
    },
    async search(_q: number[], topK: number): Promise<VectorSearchResult[]> {
      return hits.slice(0, topK);
    },
    async size(): Promise<number> {
      return hits.length;
    },
    async clear(): Promise<void> {},
    async save(): Promise<void> {},
    // 支持按条件删除：启动时能补收，不记「不补收」的告警
    async deleteByFilter(): Promise<number> {
      return 0;
    },
  };
  host.provide.use(vectorstore, store);

  const toolHandlers = new Map<string, ToolHandler>();
  host.provide.use(tools, {
    register: (tool: { definition: { function: { name: string } }; handler: ToolHandler }) => {
      toolHandlers.set(tool.definition.function.name, tool.handler);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  // 会话设置是 memory-vector 的必需依赖：替身不给任何会话层，按会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}));

  await app.plugins.register(memoryVector, {
    search: { topK: 5, timeWeight: 0, userPriorityBoost: 1, perItemMaxChars: 0, minScore: 0 },
    contextExpand: { window: 0, crossSession: true },
    indexing: { concurrency: 1, maxQueueSize: 10 },
    recallRoles: 'all',
  });
  if (app.plugins.getPlugin('@aalis/plugin-memory-vector')?.state !== 'active')
    throw new Error('plugin-memory-vector 未激活');

  /** 被动注入的检索块正文 */
  async function injected(): Promise<string> {
    const messages: Message[] = [
      { role: 'system', content: '人设' },
      { role: 'user', content: '还记得我上次说的吗' },
    ];
    await assemblePromptContributions(host, { messages, sessionId: 's-cur' }, inputFromLastUser(messages));
    const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-vector'));
    return String(block?.content ?? '');
  }

  /** memory_recall 返回的命中文本 */
  async function recalled(): Promise<string> {
    const out = JSON.parse(
      await toolHandlers.get('memory_recall')!({ query: '记忆' }, toolContext({ sessionId: 's-cur' })),
    );
    return (out.results ?? []).map((r: { text: string }) => r.text).join('\n');
  }

  return { app, host, offEmbedding, added, warns, injected, recalled };
}

/** 照 /clear 的调度驱动 memory:clear：默认动作在全部中间件放行后执行，全局且含 context 时调 clearAll */
async function runClear(
  host: Awaited<ReturnType<typeof setup>>['host'],
  mem: MemoryService,
  scope: 'session' | 'all',
  types?: string[],
) {
  const data: HookContextMap['memory:clear'] = { scope, types, sessionId: 's-cur', results: [] };
  const completed = await host.hooks.use.run('memory:clear', data, async () => {
    if (scope === 'all' && (!types || types.includes('context'))) {
      await mem.clearAll();
      data.results.push({ source: 'memory', success: true, message: '所有消息历史和归档已清空' });
    }
  });
  return { completed, results: data.results };
}

describe('plugin-memory-vector: embedding 模型标识', () => {
  it('索引：新写入的 user 与 assistant 向量都带提供者的 modelId；提供者未声明时不带该键', async () => {
    for (const modelId of ['test:A', undefined]) {
      const { host, added } = await setup({ modelId });
      const emitLoose = host.events.use.emit.bind(host.events.use) as (event: string, data: unknown) => Promise<void>;
      await emitLoose('inbound:message:archived', {
        sessionId: 's1',
        incoming: { content: '对方的话', sessionId: 's1', platform: 'onebot', userId: 'u1' },
        archivedMessage: { role: 'user', content: '对方的话', timestamp: BASE_TS },
      });
      await emitLoose('assistant:message:archived', {
        sessionId: 's1',
        message: { role: 'assistant', content: '我自己的回复', timestamp: BASE_TS + 1 },
      });
      for (let i = 0; i < 50 && added.length < 2; i++) await new Promise(r => setTimeout(r, 20));
      expect(added.map(m => m.role)).toEqual(['user', 'assistant']);
      if (modelId) {
        expect(added.map(m => m.modelId)).toEqual([modelId, modelId]);
      } else {
        expect(added.some(m => 'modelId' in m)).toBe(false);
      }
    }
  });

  it('算向量途中同一个 id 换了新实例：记下的 modelId 出自算这条向量的那一家', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let entered!: () => void;
    const started = new Promise<void>(r => (entered = r));
    const slow: EmbeddingService = {
      modelId: 'test:A',
      async embed() {
        entered();
        await gate;
        return FIXED_VEC;
      },
    };
    const { host, offEmbedding, added } = await setup({ embedder: slow });
    const emitLoose = host.events.use.emit.bind(host.events.use) as (event: string, data: unknown) => Promise<void>;
    await emitLoose('inbound:message:archived', {
      sessionId: 's1',
      incoming: { content: '对方的话', sessionId: 's1', platform: 'onebot', userId: 'u1' },
      archivedMessage: { role: 'user', content: '对方的话', timestamp: BASE_TS },
    });
    await started;
    offEmbedding();
    host.provide.use(embedding, makeEmbedder('test:B'));
    release();
    for (let i = 0; i < 50 && added.length < 1; i++) await new Promise(r => setTimeout(r, 20));
    expect(added.map(m => m.modelId)).toEqual(['test:A']);
  });

  it('首次运行：无存量标记时记下当前模型，存量向量在模型未变时照常召回', async () => {
    const mem = makeMetaMemory();
    const { injected, recalled, warns } = await setup({
      modelId: 'test:A',
      memory: mem.service,
      hits: [hit('存量记忆'), hit('新记忆', 'test:A', 1)],
    });

    const block = await injected();
    expect(block).toContain('存量记忆');
    expect(block).toContain('新记忆');
    expect(mem.meta.get(MARKER)).toEqual({ modelId: 'test:A' });

    const texts = await recalled();
    expect(texts).toContain('存量记忆');
    expect(texts).toContain('新记忆');
    expect(mem.calls.save, '标记只写一次，写入后缓存').toBe(1);
    expect(warns).toEqual([]);
  });

  it('换模型：存量向量与其它模型的向量都不再召回，同模型向量照常召回；告警恰好一次', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    const { injected, recalled, warns } = await setup({
      modelId: 'test:B',
      memory: mem.service,
      hits: [
        hit('存量记忆'),
        hit('旧模型记忆', 'test:A', 1),
        hit('第三模型记忆', 'test:C', 2),
        hit('新模型记忆', 'test:B', 3),
      ],
    });

    for (const text of [await injected(), await recalled(), await injected()]) {
      expect(text).toContain('新模型记忆');
      expect(text).not.toContain('存量记忆');
      expect(text).not.toContain('旧模型记忆');
      expect(text).not.toContain('第三模型记忆');
    }
    expect(mem.meta.get(MARKER), '已有标记不被当前模型覆盖').toEqual({ modelId: 'test:A' });

    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('test:B');
    expect(warns[0]).toContain('test:A');
    expect(warns[0]).toContain('test:C');
    expect(warns[0]).toContain('清空向量库');
  });

  it('标记读取抛错：不写标记，存量向量照常召回；每次检索都重试读取，连续失败只告警一次', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } }, readFailures: 2 });
    const { injected, warns } = await setup({
      modelId: 'test:B',
      memory: mem.service,
      hits: [hit('存量记忆'), hit('新模型记忆', 'test:B', 1)],
    });

    for (const text of [await injected(), await injected()]) {
      expect(text).toContain('存量记忆');
      expect(text).toContain('新模型记忆');
    }
    expect(mem.calls.get, '每次检索都重试读取').toBe(2);
    expect(mem.calls.save).toBe(0);
    expect(warns, '同一段连续失败只告警一次').toHaveLength(1);
    expect(warns[0]).toContain('模型标记');

    // 读取恢复后采用标记：存量向量出自 test:A，与当前 test:B 不可比较
    const third = await injected();
    expect(mem.calls.get).toBe(3);
    expect(third).toContain('新模型记忆');
    expect(third).not.toContain('存量记忆');
  });

  it('运行中途换提供者：两条检索路径都按新提供者的 modelId 过滤；换到的模型再告警一次', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    const { host, injected, recalled, warns } = await setup({
      modelId: 'test:B',
      memory: mem.service,
      hits: [hit('存量记忆'), hit('乙模型记忆', 'test:B', 1), hit('丙模型记忆', 'test:C', 2)],
    });

    for (const text of [await injected(), await recalled()]) {
      expect(text).toContain('乙模型记忆');
      expect(text).not.toContain('丙模型记忆');
    }
    expect(warns).toHaveLength(1);

    // 更高优先级的提供者接手，之后算查询向量的是 test:C。
    // 同一上下文有意再登记一个提供者，显式 entryId 让它与前一条各有各的条目 id
    host.provide.use(embedding, makeEmbedder('test:C'), { priority: 10, entryId: 'root/zz-embed-c' });
    for (const text of [await injected(), await recalled(), await injected()]) {
      expect(text).toContain('丙模型记忆');
      expect(text).not.toContain('乙模型记忆');
      expect(text).not.toContain('存量记忆');
    }
    expect(warns, '告警按当前模型去重：换到 test:C 再告警一次，之后不重复').toHaveLength(2);
    expect(warns[1]).toContain('test:C');
    expect(warns[1]).toContain('test:B');
  });

  it('memory 不在：存量向量照常召回（与改前相同）；memory 晚到后在调用点采用其中的标记', async () => {
    const { host, injected, warns } = await setup({
      modelId: 'test:B',
      hits: [hit('存量记忆'), hit('新模型记忆', 'test:B', 1)],
    });

    const before = await injected();
    expect(before).toContain('存量记忆');
    expect(before).toContain('新模型记忆');
    expect(warns).toEqual([]);

    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    host.provide.use(memory, mem.service);
    const after = await injected();
    expect(after).toContain('新模型记忆');
    expect(after).not.toContain('存量记忆');
  });

  it('提供者未声明 modelId：不按模型过滤，也不读写存量标记', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    const { injected, warns } = await setup({
      memory: mem.service,
      hits: [hit('存量记忆'), hit('甲模型记忆', 'test:A', 1), hit('乙模型记忆', 'test:B', 2)],
    });

    const block = await injected();
    expect(block).toContain('存量记忆');
    expect(block).toContain('甲模型记忆');
    expect(block).toContain('乙模型记忆');
    expect(mem.calls).toEqual({ get: 0, save: 0, del: 0 });
    expect(warns).toEqual([]);
  });

  it('只全局清空消息历史：不读写存量标记，标记保留，重启后存量向量仍按原模型排除', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    const hits = [hit('存量记忆'), hit('新模型记忆', 'test:B', 1)];
    const first = await setup({ modelId: 'test:B', memory: mem.service, hits });

    const { completed, results } = await runClear(first.host, mem.service, 'all', ['context']);
    expect(completed).toBe(true);
    expect(results.map(r => r.source)).toEqual(['memory']);
    expect(mem.calls).toEqual({ get: 0, save: 0, del: 0 });
    expect(mem.meta.get(MARKER)).toEqual({ modelId: 'test:A' });

    // 重启：新运行不带缓存，按记忆元数据里的标记认定存量向量
    await first.app.stop();
    const second = await setup({ modelId: 'test:B', memory: mem.service, hits });
    const block = await second.injected();
    expect(block).toContain('新模型记忆');
    expect(block).not.toContain('存量记忆');
    expect(mem.meta.get(MARKER)).toEqual({ modelId: 'test:A' });
  });

  it('不清向量库或只按会话清：不读写存量标记；全局清向量库时删除标记，与是否声明 modelId 无关', async () => {
    const cases: Array<{ modelId?: string; scope: 'session' | 'all'; types?: string[]; dropped: boolean }> = [
      { modelId: 'test:B', scope: 'all', types: ['context', 'vector'], dropped: true },
      { modelId: 'test:B', scope: 'all', dropped: true },
      { scope: 'all', types: ['vector'], dropped: true },
      { modelId: 'test:B', scope: 'session', dropped: false },
      { modelId: 'test:B', scope: 'session', types: ['vector'], dropped: false },
      { scope: 'all', types: ['context'], dropped: false },
    ];
    for (const c of cases) {
      const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
      const { host } = await setup({ modelId: c.modelId, memory: mem.service });
      await runClear(host, mem.service, c.scope, c.types);
      expect(mem.calls, JSON.stringify(c)).toEqual({ get: 0, save: 0, del: c.dropped ? 1 : 0 });
      expect(mem.meta.has(MARKER), JSON.stringify(c)).toBe(!c.dropped);
    }
  });

  it('全局清空向量库：删掉存量标记并复位缓存，之后按届时的模型重新记下', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    // 替身的检索结果不随清空变化，借此观察缓存是否复位
    const { host, injected } = await setup({
      modelId: 'test:B',
      memory: mem.service,
      hits: [hit('存量记忆'), hit('新模型记忆', 'test:B', 1)],
    });
    expect(await injected(), '清空前标记为 test:A 且已缓存').not.toContain('存量记忆');

    const { completed, results } = await runClear(host, mem.service, 'all', ['vector']);
    expect(completed).toBe(true);
    expect(toSource(results)).toEqual([
      { source: 'vector', type: 'vector', success: true, message: '所有向量记忆已清空' },
    ]);
    expect(mem.meta.has(MARKER)).toBe(false);

    const after = await injected();
    expect(mem.calls.get, '缓存已复位，重新读取').toBe(2);
    expect(mem.meta.get(MARKER)).toEqual({ modelId: 'test:B' });
    expect(after).toContain('存量记忆');
  });

  it('全局清空向量库后重新开始计失败段：之后的读取失败再告警一次', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:B' } }, readFailures: 1 });
    const { host, injected, warns } = await setup({ modelId: 'test:B', memory: mem.service, hits: [hit('存量记忆')] });
    await injected();
    await injected();
    expect(warns, '第一段失败告警一次，随后读取成功').toHaveLength(1);

    await runClear(host, mem.service, 'all', ['vector']);
    mem.failReads(2);
    await injected();
    await injected();
    expect(warns, '清空后的新一段失败再告警一次').toHaveLength(2);
    expect(warns[1]).toContain('模型标记');
  });

  it('标记删除失败：只记一条 warn，清空照常报成功', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } }, deleteFails: true });
    const { host, warns } = await setup({ modelId: 'test:B', memory: mem.service });

    const { completed, results } = await runClear(host, mem.service, 'all', ['vector']);
    expect(completed).toBe(true);
    expect(toSource(results)).toEqual([
      { source: 'vector', type: 'vector', success: true, message: '所有向量记忆已清空' },
    ]);
    expect(mem.calls.del).toBe(1);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('删除存量向量的模型标记失败');
  });

  // 标记的读写与全局清空的删除在 mongodb 等异步后端上会交错：清空时在途的读写须先落定再删，
  // 否则读到的旧标记在删除之后进缓存、写入在删除之后落库。放行阻塞的操作前先发起清空，
  // 清空要等它落定，反过来就是测试自己等自己
  it('清空时标记读取在途：读到的旧标记不在清空之后进缓存，之后按当时的模型重新记下', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    const { host, injected } = await setup({
      modelId: 'test:B',
      memory: mem.service,
      hits: [hit('存量记忆'), hit('新模型记忆', 'test:B', 1)],
    });
    const hold = holdFirst(mem.service, 'getMetadata');
    const searching = injected();
    await hold.entered;
    const clearing = runClear(host, mem.service, 'all', ['vector']);
    await new Promise<void>(r => setTimeout(r, 10));
    hold.release();
    await clearing;
    await searching;

    expect(mem.meta.has(MARKER)).toBe(false);
    expect(await injected(), '清空后仍按清空前的旧标记排除存量向量').toContain('存量记忆');
    expect(mem.meta.get(MARKER)).toEqual({ modelId: 'test:B' });
  });

  it('清空时标记写入在途：清空之后不留下这次写入的标记', async () => {
    const mem = makeMetaMemory();
    const { host, injected } = await setup({ modelId: 'test:B', memory: mem.service, hits: [hit('存量记忆')] });
    const hold = holdFirst(mem.service, 'saveMetadata');
    const searching = injected();
    await hold.entered;
    const clearing = runClear(host, mem.service, 'all', ['vector']);
    await new Promise<void>(r => setTimeout(r, 10));
    hold.release();
    await clearing;
    await searching;

    expect(mem.meta.has(MARKER), '清空后留下了在途写入的标记').toBe(false);
  });

  it('并发的首次检索：排在后面的直接用前一次读到的标记，只读一次', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    const { injected } = await setup({
      modelId: 'test:B',
      memory: mem.service,
      hits: [hit('存量记忆'), hit('新模型记忆', 'test:B', 1)],
    });
    const hold = holdFirst(mem.service, 'getMetadata');
    const first = injected();
    await hold.entered;
    const second = injected();
    await new Promise<void>(r => setTimeout(r, 10));
    hold.release();
    for (const text of await Promise.all([first, second])) expect(text).not.toContain('存量记忆');
    expect(mem.calls.get).toBe(1);
  });

  // 拒绝值是无法转成字符串的 null 原型对象时，告警照常记下：此前拼告警文案时 String() 抛 TypeError，
  // 告警丢失、这次检索失败，而「已告警」标志已置上，之后同一段失败也不再告警
  it('标记读取以 null 原型对象拒绝：照常告警一次，本次按当前模型对待，之后照常读取标记', async () => {
    const mem = makeMetaMemory({ seed: { [MARKER]: { modelId: 'test:A' } } });
    const { injected, warns } = await setup({
      modelId: 'test:B',
      memory: mem.service,
      hits: [hit('存量记忆'), hit('新模型记忆', 'test:B', 1)],
    });
    const target = mem.service as unknown as { getMetadata: () => Promise<unknown> };
    const original = target.getMetadata;
    target.getMetadata = async () => {
      target.getMetadata = original;
      throw Object.create(null);
    };
    const first = await injected();
    expect(first).toContain('存量记忆');
    expect(first).toContain('新模型记忆');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('读写存量向量的模型标记失败');

    const after = await injected();
    expect(mem.calls.get, '之后的检索照常读取标记').toBe(1);
    expect(after).toContain('新模型记忆');
    expect(after).not.toContain('存量记忆');
  });
});

/**
 * 阻塞记忆替身的下一次元数据读或写：读在取到结果之后阻塞（响应晚到），写在落库之前阻塞（落库晚到）。
 * entered 在阻塞时兑现，release 后继续
 */
function holdFirst(service: MemoryService, method: 'getMetadata' | 'saveMetadata') {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>(r => (enter = r));
  const target = service as unknown as Record<typeof method, (...args: unknown[]) => Promise<unknown>>;
  const original = target[method].bind(service);
  target[method] = async (...args: unknown[]) => {
    target[method] = original;
    const read = method === 'getMetadata' ? await original(...args) : undefined;
    enter();
    await gate;
    return method === 'getMetadata' ? read : original(...args);
  };
  return { entered, release };
}
