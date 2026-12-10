import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type VectorSearchResult, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, logger, provide } from '../../packages/core/src/index.js';
import { assemblePromptContributions } from '../../packages/plugin-agent/src/prompt-assembly.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { inputFromLastUser } from '../fixtures/turn-input.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 只召回本会话（跨会话召回关着，或 memory_recall 传 scope: session）时，检索把 { sessionId: 当前会话 } 作为 filter 交给存储，
// 由存储只在本会话的向量里找：别的会话的高分向量占满全库最近的那一批时，本会话的照样召回到。跨会话召回开着时不传 filter；
// 存储不认 filter 时仍只留本会话的。这里的会话不在会话表里，本会话树只有它自己。
// ════════════════════════════════════════════════════════════

const BASE_TS = Date.UTC(2026, 0, 1, 12, 0, 0);
const CUR = 'onebot:10000:group:20001';

type ToolHandler = (args: Record<string, unknown>, ctx: unknown) => Promise<string>;
type Filter = Record<string, unknown> | undefined;

/** 每条向量的时间戳各不相同：召回按会话与时间戳认条目 */
let stamp = BASE_TS;
const hit = (score: number, sessionId: string, content: string): VectorSearchResult => ({
  score,
  metadata: { sessionId, platform: 'onebot', timestamp: stamp++, content },
});

/** 100 条别的会话的高分向量，与本会话分数低一些的两条（分数降序） */
const library = () => [
  ...Array.from({ length: 100 }, (_, i) => hit(0.99 - i * 0.004, `onebot:other:${i}`, `别的会话${i}`)),
  hit(0.5, CUR, '本会话一'),
  hit(0.49, CUR, '本会话二'),
];

const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 起一个装了向量记忆的实例，crossSessionRecall 是插件配置里的跨会话召回。替身存储按分数降序交回，记下每次检索收到的 filter；
 * honorsFilter 为 false 时不认 filter，照旧交回全库最近的
 */
async function setup(crossSessionRecall: boolean, honorsFilter = true) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide });
  const assembly = app.bind({ contributions, logger });
  await app.plugins.register(sessionValuesPlugin({}));
  host.provide.use(embedding, {
    async embed(): Promise<number[]> {
      return [0.1, 0.2, 0.3];
    },
  });
  const all = library();
  const filters: Filter[] = [];
  host.provide.use(vectorstore, {
    async add(): Promise<void> {},
    async search(_q: number[], topK: number, filter?: Record<string, unknown>): Promise<VectorSearchResult[]> {
      filters.push(filter);
      const matches = Object.entries(honorsFilter ? (filter ?? {}) : {});
      return all.filter(h => matches.every(([key, value]) => h.metadata[key] === value)).slice(0, topK);
    },
    async size(): Promise<number> {
      return all.length;
    },
    async clear(): Promise<void> {},
    async save(): Promise<void> {},
  });
  // 会话管理在场，取用规则一律在范围内：别的会话的命中只由跨会话召回挡
  host.provide.use(sessionManager, sessionTableManager([]));
  const toolHandlers = new Map<string, ToolHandler>();
  host.provide.use(tools, {
    register: (tool: { definition: { function: { name: string } }; handler: ToolHandler }) => {
      toolHandlers.set(tool.definition.function.name, tool.handler);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  await app.plugins.register(memoryVector, {
    search: { topK: 2, timeWeight: 0, userPriorityBoost: 1, perItemMaxChars: 0, minScore: 0.1 },
    contextExpand: { window: 0, crossSession: true },
    indexing: { concurrency: 1, maxQueueSize: 10 },
    crossSessionRecall,
    recallRoles: 'all',
  });
  if (app.plugins.getPlugin(memoryVector.name)?.state !== 'active') throw new Error('plugin-memory-vector 未激活');
  /** 跑一次被动召回，返回注入块正文（没有注入时为空串） */
  async function passive(): Promise<string> {
    const messages: Message[] = [
      { role: 'system', content: '人设' },
      { role: 'user', content: '还记得吗' },
    ];
    await assemblePromptContributions(
      assembly,
      { messages, sessionId: CUR, platform: 'onebot' },
      inputFromLastUser(messages),
    );
    const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-vector'));
    return typeof block?.content === 'string' ? block.content : '';
  }
  /** 调 memory_recall，返回各条命中的正文 */
  async function recall(scope?: string): Promise<string> {
    const out = JSON.parse(
      await toolHandlers.get('memory_recall')!(
        { query: '记忆', topK: 2, ...(scope ? { scope } : {}) },
        toolContext({ sessionId: CUR, platform: 'onebot' }),
      ),
    );
    return (out.results ?? []).map((r: { text: string }) => r.text).join('\n');
  }
  return { filters, passive, recall };
}

describe('plugin-memory-vector：只召回本会话时由存储只在本会话的向量里找', () => {
  it('被动召回：别的会话的高分向量占满全库最近的那一批，本会话的两条照样召回到', async () => {
    const w = await setup(false);
    const text = await w.passive();
    expect(text).toContain('本会话一');
    expect(text).toContain('本会话二');
    expect(text).not.toContain('别的会话');
    expect(w.filters).toEqual([{ sessionId: CUR }]);
  });

  it('memory_recall 把范围收到本会话时同样', async () => {
    const w = await setup(true);
    const texts = await w.recall('session');
    expect(texts).toContain('本会话一');
    expect(texts).toContain('本会话二');
    expect(texts).not.toContain('别的会话');
    expect(w.filters).toEqual([{ sessionId: CUR }]);
  });

  it('跨会话召回开着：检索没有收到 filter', async () => {
    const w = await setup(true);
    await w.passive();
    await w.recall();
    expect(w.filters).toEqual([undefined, undefined]);
  });

  it('只召回本会话而存储不认 filter：召回结果里没有别的会话的内容', async () => {
    const w = await setup(false, false);
    expect(await w.passive()).toBe('');
    expect(await w.recall()).toBe('');
  });
});
