import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type VectorSearchResult, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, logger, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { inputFromLastUser } from '../fixtures/turn-input.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 召回先定下取得到哪些会话，一次把它们作为 filter 交给存储，由存储只在它们的向量里找：取不到的会话的高分向量占满全库最近的那一批
// 时，取得到的照样召回到，会话再多也只检索一次；存储不认 filter 时仍只留取得到的。只召回本会话树（跨会话召回关着、memory_recall
// 只写 current，或会话管理不在）时取得到的是树里的会话；会话不在会话表里或会话管理不在时，树里只有本会话。
// ════════════════════════════════════════════════════════════

const BASE_TS = Date.UTC(2026, 0, 1, 12, 0, 0);
const CUR = 'onebot:10000:group:20001';
/** 本会话派出的子会话，与子会话再派出的 */
const TASK = 'task-1';
const NESTED = 'task-1-1';
const TREE = [
  { id: CUR, children: [TASK] },
  { id: TASK, parentId: CUR, children: [NESTED] },
  { id: NESTED, parentId: TASK, children: [] },
];

/** library 里那 100 个别的会话 */
const OTHERS = Array.from({ length: 100 }, (_, i) => ({ id: `onebot:other:${i}` }));

type Filter = Record<string, unknown> | undefined;

/** 每条向量的时间戳各不相同：召回按会话与时间戳认条目 */
let stamp = BASE_TS;
const hit = (score: number, sessionId: string, content: string): VectorSearchResult => ({
  score,
  metadata: { sessionId, platform: 'onebot', timestamp: stamp++, content },
});

/** 100 条别的会话的高分向量，与 own 里分数低一些的几条（分数降序），缺省是本会话的两条 */
const library = (own = [hit(0.5, CUR, '本会话一'), hit(0.49, CUR, '本会话二')]) => [
  ...OTHERS.map(({ id }, i) => hit(0.99 - i * 0.004, id, `别的会话${i}`)),
  ...own,
];

interface SetupOptions {
  /** 会话表里的记录；null 时没有会话管理 */
  sessions?: readonly Record<string, unknown>[] | null;
  /** 其中取不到的：在范围外，被动的取法也不取 */
  outside?: readonly { id: string }[];
  /** 存储认不认 filter；不认时照旧交回全库最近的 */
  honorsFilter?: boolean;
  all?: VectorSearchResult[];
}

const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 起一个装了向量记忆的实例，crossSessionRecall 是插件配置里的跨会话召回。替身存储按分数降序交回，记下每次检索收到的 filter。
 * provideManager 发布会话管理（取用规则除 outside 里的一律在范围内：别的会话的命中只由跨会话召回挡），交回撤回
 */
async function setup(
  crossSessionRecall: boolean,
  { sessions = [], outside = [], honorsFilter = true, all = library() }: SetupOptions = {},
) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemory);
  const host = app.bind({ provide });
  const assembly = app.bind({ contributions, logger });
  await app.plugins.register(sessionValuesPlugin({}));
  host.provide.use(embedding, {
    async embed(): Promise<number[]> {
      return [0.1, 0.2, 0.3];
    },
  });
  const filters: Filter[] = [];
  host.provide.use(vectorstore, {
    async add(): Promise<void> {},
    async search(_q: number[], topK: number, filter?: Record<string, unknown>): Promise<VectorSearchResult[]> {
      filters.push(filter);
      const matches = Object.entries(honorsFilter ? (filter ?? {}) : {});
      return all.filter(h => matches.every(([key, value]) => [value].flat().includes(h.metadata[key]))).slice(0, topK);
    },
    async size(): Promise<number> {
      return all.length;
    },
    async clear(): Promise<void> {},
    async deleteByFilter() {
      return 0;
    },
    list: async () => [],
    async save(): Promise<void> {},
  });
  const provideManager = (table: readonly Record<string, unknown>[]) =>
    host.provide.use(sessionManager, {
      ...sessionTableManager(table),
      canAccess: (_current, target) => {
        const inside = !outside.some(({ id }) => id === target);
        return { ok: true, inRange: inside, passive: inside };
      },
    });
  if (sessions) provideManager(sessions);
  const { handlers: toolHandlers, service } = recordTools();
  host.provide.use(tools, service);
  await app.plugins.register(memoryVector, {
    search: { topK: 2, timeWeight: 0, userPriorityBoost: 1, perItemMaxChars: 0, minScore: 0.1 },
    contextExpand: { window: 0, crossSession: true },
    crossSessionRecall,
    recallRoles: 'all',
  });
  if (app.plugins.getPlugin(memoryVector.name)?.state !== 'active') throw new Error('plugin-memory-vector 未激活');
  /** 跑一次被动召回，返回注入块正文（没有注入时为空串）；context 是这一次请求里的上文 */
  async function passive(sessionId = CUR, context: Message[] = []): Promise<string> {
    const messages: Message[] = [
      { role: 'system', content: '人设' },
      ...context,
      { role: 'user', content: '还记得吗' },
    ];
    await assemblePromptContributions(
      assembly,
      { messages, sessionId, platform: 'onebot' },
      inputFromLastUser(messages),
    );
    const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-vector'));
    return typeof block?.content === 'string' ? block.content : '';
  }
  /** 调 memory_recall，返回回显的搜哪些会话与各条命中的正文，或错误 */
  async function recall(sessions?: string[], sessionId = CUR) {
    const out = JSON.parse(
      await toolHandlers.get('memory_recall')!(
        { query: '记忆', topK: 2, sessions },
        toolContext({ sessionId, platform: 'onebot' }),
      ),
    );
    return {
      sessions: out.sessions as string[] | undefined,
      error: out.error as string | undefined,
      texts: (out.results ?? []).map((r: { text: string }) => r.text).join('\n'),
    };
  }
  return { filters, passive, recall, provideManager };
}

describe('plugin-memory-vector：由存储只在取得到的会话的向量里找', () => {
  it('被动召回：别的会话的高分向量占满全库最近的那一批，本会话的两条照样召回到', async () => {
    const w = await setup(false);
    const text = await w.passive();
    expect(text).toContain('本会话一');
    expect(text).toContain('本会话二');
    expect(text).not.toContain('别的会话');
    expect(w.filters).toEqual([{ sessionId: [CUR] }]);
  });

  it('被动召回：上文里已有的占满检索出的那一批，本会话里不在上文的照样召回到', async () => {
    const context = Array.from({ length: 30 }, (_, i) => hit(0.9 - i * 0.01, CUR, `上文${i}`));
    const w = await setup(false, { all: library([...context, hit(0.5, CUR, '本会话一'), hit(0.49, CUR, '本会话二')]) });
    const text = await w.passive(
      CUR,
      context.map(({ metadata }) => ({
        role: 'user',
        content: metadata.content as string,
        timestamp: metadata.timestamp as number,
      })),
    );
    expect(text).toContain('本会话一');
    expect(text).toContain('本会话二');
    expect(text).not.toContain('上文');
  });

  it('memory_recall 点名的会话同样，只在它的向量里找', async () => {
    const w = await setup(true);
    for (const sessions of [['current'], [CUR]]) {
      const { texts } = await w.recall(sessions);
      expect(texts).toContain('本会话一');
      expect(texts).toContain('本会话二');
      expect(texts).not.toContain('别的会话');
      expect(w.filters.splice(0)).toEqual([{ sessionId: [CUR] }]);
    }
    const { error } = await w.recall(['onebot:other:999']);
    expect(error).toContain('onebot:other:999');
    expect(w.filters).toEqual([]);
  });

  it('跨会话召回开着：取不到的会话占满全库最近的那一批，取得到的照样召回到', async () => {
    const all = library([hit(0.5, CUR, '<本会话>'), hit(0.49, TASK, '<别处>')]);
    const w = await setup(true, { sessions: [{ id: CUR }, ...OTHERS, { id: TASK }], outside: OTHERS, all });
    for (const text of [await w.passive(), (await w.recall()).texts]) {
      expect(text).toContain('<本会话>');
      expect(text).toContain('<别处>');
      expect(text).not.toContain('别的会话');
    }
  });

  it('点名很多会话：合起来只检索一次', async () => {
    const w = await setup(true, { sessions: [{ id: CUR }, ...OTHERS] });
    const { texts } = await w.recall(OTHERS.map(({ id }) => id));
    expect(texts).toContain('别的会话0');
    expect(w.filters).toEqual([{ sessionId: OTHERS.map(({ id }) => id) }]);
  });

  it('只召回本会话而存储不认 filter：召回结果里没有别的会话的内容', async () => {
    const w = await setup(false, { honorsFilter: false });
    expect(await w.passive()).toBe('');
    expect((await w.recall()).texts).toBe('');
  });

  it('会话管理不在、跨会话召回开着：同样只在本会话的向量里找，memory_recall 点别的会话回错误', async () => {
    const w = await setup(true, { sessions: null });
    const text = await w.passive();
    expect(text).toContain('本会话一');
    expect(text).toContain('本会话二');
    expect(text).not.toContain('别的会话');
    const { sessions, texts } = await w.recall();
    expect(sessions).toEqual(['current']);
    expect(texts).toContain('本会话一');
    expect(texts).toContain('本会话二');
    expect(texts).not.toContain('别的会话');
    expect((await w.recall(['*'])).error).toContain('跨会话召回关着');
    expect(w.filters).toEqual(Array(2).fill({ sessionId: [CUR] }));
  });

  it('会话管理上线、下线之后按那一刻在不在取范围', async () => {
    const w = await setup(true, { sessions: null });
    const seen = async () => {
      w.filters.length = 0;
      const text = await w.passive();
      const { sessions } = await w.recall();
      return { sessions, others: text.includes('别的会话'), filters: [...w.filters] };
    };
    const own = { sessions: ['current'], others: false, filters: Array(2).fill({ sessionId: [CUR] }) };
    const every = [CUR, ...OTHERS.map(({ id }) => id)];
    const all = { sessions: ['auto'], others: true, filters: Array(2).fill({ sessionId: every }) };
    expect(await seen()).toEqual(own);
    const withdraw = w.provideManager(OTHERS);
    expect(await seen()).toEqual(all);
    withdraw();
    expect(await seen()).toEqual(own);
    w.provideManager(OTHERS);
    expect(await seen()).toEqual(all);
  });

  it('树里的父会话与各级子会话：别的会话的高分向量占满全库最近的那一批，照样召回到，合起来只找一次', async () => {
    const all = library([hit(0.5, CUR, '<本会话>'), hit(0.49, TASK, '<子会话>'), hit(0.48, NESTED, '<孙会话>')]);
    for (const sessionId of [CUR, TASK, NESTED]) {
      // topK 是 2：三条里终分最高的两条
      const w = await setup(false, { sessions: TREE, all });
      const text = await w.passive(sessionId);
      const { texts } = await w.recall(undefined, sessionId);
      for (const recalled of [text, texts]) {
        expect(recalled, sessionId).toContain('<本会话>');
        expect(recalled, sessionId).toContain('<子会话>');
        expect(recalled, sessionId).not.toContain('别的会话');
      }
      const searched = w.filters.map(filter => [...(filter?.sessionId as string[])].sort());
      expect(searched, sessionId).toEqual(Array(2).fill([CUR, TASK, NESTED].sort()));
    }
    const lone = await setup(false, { sessions: TREE, all: library([hit(0.48, NESTED, '<孙会话>')]) });
    expect(await lone.passive()).toContain('<孙会话>');
  });

  it('树里各会话的命中合在一起按终分排，不按会话的先后', async () => {
    const all = library([hit(0.5, NESTED, '<孙会话>'), hit(0.49, TASK, '<子会话>'), hit(0.48, CUR, '<本会话>')]);
    const w = await setup(false, { sessions: TREE, all });
    const { texts } = await w.recall();
    expect(texts.indexOf('<孙会话>')).toBeGreaterThanOrEqual(0);
    expect(texts.indexOf('<孙会话>')).toBeLessThan(texts.indexOf('<子会话>'));
    expect(texts).not.toContain('<本会话>');
  });

  it('存储不认 filter 而树里有几个会话：各条命中只给一遍', async () => {
    const all = [hit(0.9, CUR, '<本会话>'), hit(0.8, TASK, '<子会话>'), hit(0.7, 'onebot:other:1', '别的会话')];
    const w = await setup(false, { sessions: TREE, honorsFilter: false, all });
    const { texts } = await w.recall();
    expect(texts.split('<本会话>').length - 1).toBe(1);
    expect(texts.split('<子会话>').length - 1).toBe(1);
    expect(texts).not.toContain('别的会话');
  });
});
