import { afterEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { memory as memoryService } from '../../packages/api-memory/src/index.js';
import { ACCESS_UNKNOWN, type AccessVerdict, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type VectorSearchResult, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, logger, provide, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { turnInput } from '../fixtures/turn-input.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 跨会话召回（crossSessionRecall，可按会话设）：开着时被动召回只在按取别的会话的规则判、被动的取法能取的会话里找，不看在不在
// 范围内；memory_recall 搜参数 sessions 写明的，不写按能读到的，点名的各会话的判定交给守卫。关着只召回本会话树（本会话、
// 它的父会话与派出的子会话），点别的会话回错误。找哪些会话在查询向量算好之后按那一刻的会话表与规则定。哪一层填错时按关着。
// 同用户加权只管排序：这一轮发言者说的或 @ 到他的命中按系数加权，不放宽能取的会话。
// 会话管理的替身按下面的表给判定：本会话树里的在范围内、被动的取法能取，别的照 VERDICTS，没列的判不出。
// ════════════════════════════════════════════════════════════

const BASE_TS = Date.UTC(2026, 0, 1, 12, 0, 0);
const CUR = 'onebot:10000:group:20001';
/** 群一派出的子会话 */
const TASK = 'task-20001-1';
const OTHER = 'onebot:10000:group:20002';
const PRIV = 'onebot:10000:private:30001';
const WEB = 'webui-console-1';
/** 判不出来历的会话 */
const LOST = 'onebot:10000:group:20009';
const TREE = new Set([CUR, TASK]);

const IN_RANGE: AccessVerdict = { ok: true, inRange: true, passive: true };
const VERDICTS: Record<string, AccessVerdict> = {
  [OTHER]: IN_RANGE,
  [PRIV]: { ok: true, inRange: false, passive: true },
  [WEB]: { ok: true, inRange: false, passive: false },
};

const SESSIONS = [
  { ...storedRoom(CUR), children: [TASK] },
  { id: TASK, parentId: CUR, children: [], status: 'waiting', createdAt: 0, updatedAt: 0 },
  storedRoom(OTHER),
  storedRoom(PRIV),
  { id: WEB, createdFrom: 'webui', children: [], status: 'waiting', createdAt: 0, updatedAt: 0 },
];

let stamp = BASE_TS;
const hit = (score: number, sessionId: string, content: string, userId?: string): VectorSearchResult => ({
  score,
  metadata: { sessionId, platform: 'onebot', timestamp: stamp++, content, ...(userId ? { userId } : {}) },
});

/** 各会话一条，分数按先后递减 */
const library = () => [
  hit(0.95, CUR, '<本群记忆>'),
  hit(0.94, TASK, '<子会话记忆>'),
  hit(0.93, OTHER, '<别的群记忆>'),
  hit(0.92, PRIV, '<私聊记忆>'),
  hit(0.91, WEB, '<owner 会话记忆>'),
  hit(0.9, LOST, '<判不出记忆>'),
];

const apps: App[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

interface SetupOptions {
  /** 插件配置里的 crossSessionRecall（全局层）；不给时取作者默认 */
  global?: unknown;
  /** 会话设置的替身按会话 id 交的本会话层的值 */
  sessions?: Record<string, Record<string, unknown>>;
  /** 会话设置的替身按入口平台交的平台档的值 */
  platforms?: Record<string, Record<string, unknown>>;
  hits?: VectorSearchResult[];
  search?: Record<string, unknown>;
  /** 装上记忆后端并按这个窗口扩展上下文 */
  window?: number;
  /** 算查询向量途中，这个会话从会话表里删掉，或移出范围 */
  whileEmbedding?: { removed?: string; narrowed?: string };
}

async function setup(opts: SetupOptions = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services });
  const assembly = app.bind({ contributions, logger });
  if (opts.window) await app.plugins.register(memoryInMemory);
  await app.plugins.register(sessionValuesPlugin(opts.sessions ?? {}, opts.platforms ?? {}));
  let listed = SESSIONS;
  let verdicts = VERDICTS;
  host.provide.use(embedding, {
    embed: async () => {
      const { removed, narrowed } = opts.whileEmbedding ?? {};
      listed = listed.filter(({ id }) => id !== removed);
      if (narrowed) verdicts = { ...verdicts, [narrowed]: VERDICTS[WEB] };
      return [0.1, 0.2, 0.3];
    },
  });
  const all = opts.hits ?? library();
  const filters: Array<Record<string, unknown> | undefined> = [];
  host.provide.use(vectorstore, {
    async add(): Promise<void> {},
    async search(_q: number[], topK: number, filter?: Record<string, unknown>): Promise<VectorSearchResult[]> {
      filters.push(filter);
      const matches = Object.entries(filter ?? {});
      return all.filter(h => matches.every(([key, value]) => [value].flat().includes(h.metadata[key]))).slice(0, topK);
    },
    async list() {
      return [];
    },
    async size(): Promise<number> {
      return all.length;
    },
    async clear(): Promise<void> {},
    async deleteByFilter() {
      return 0;
    },
    async save(): Promise<void> {},
  });
  host.provide.use(sessionManager, {
    ...sessionTableManager(SESSIONS),
    listSessions: () => listed as never,
    canAccess: (current: string, target: string): AccessVerdict =>
      current === target || (TREE.has(current) && TREE.has(target))
        ? IN_RANGE
        : (verdicts[target] ?? { ok: false, reason: ACCESS_UNKNOWN }),
  });
  const { handlers: toolHandlers, service } = recordTools();
  host.provide.use(tools, service);
  await app.plugins.register(memoryVector, {
    search: { topK: 10, timeWeight: 0, userPriorityBoost: 1, perItemMaxChars: 0, minScore: 0, ...opts.search },
    contextExpand: { window: opts.window ?? 0, crossSession: true },
    indexing: { concurrency: 1, maxQueueSize: 10 },
    recallRoles: 'all',
    ...(opts.global === undefined ? {} : { crossSessionRecall: opts.global }),
  });
  // required 依赖缺席时插件停在 pending 且不报错，「不注入」类断言会恒真
  if (app.plugins.getPlugin(memoryVector.name)?.state !== 'active') throw new Error('plugin-memory-vector 未激活');
  const memory = opts.window ? host.services.use.get(memoryService) : undefined;

  /** 在这个会话里跑一次被动召回（这一轮的发言者是 speaker，入口平台是 platform），返回注入块正文（没有注入时为空串） */
  async function passive(sessionId = CUR, speaker?: string, platform = 'onebot'): Promise<string> {
    const messages: Message[] = [
      { role: 'system', content: '人设' },
      { role: 'user', content: '还记得吗' },
    ];
    await assemblePromptContributions(assembly, { messages, sessionId, platform }, [
      turnInput({ sessionId, ...(speaker ? { userId: speaker } : {}) }, messages[1]),
    ]);
    const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-vector'));
    return typeof block?.content === 'string' ? block.content : '';
  }

  /** 在这个会话里由 userId 调一次 memory_recall，judged 是交给取用判定的 */
  async function recall(args: Record<string, unknown> = {}, sessionId = CUR, userId = '30002') {
    const ctx = toolContext({ sessionId, platform: 'onebot', userId });
    const judged: Array<readonly Judgment[]> = [];
    const approveFor: typeof ctx.approveFor = take => {
      judged.push(take);
      return ctx.approveFor(take);
    };
    const out = JSON.parse(
      await toolHandlers.get('memory_recall')!({ query: '记忆', ...args }, { ...ctx, approveFor }),
    );
    return {
      sessions: out.sessions as string[],
      error: out.error as string | undefined,
      texts: (out.results ?? []).map((r: { text: string }) => r.text).join('\n'),
      /** 命中的正文，按字典序 */
      hits: (out.results ?? []).map((r: { text: string }) => r.text.replace(/^\[.*?\] /, '')).sort(),
      judged,
    };
  }
  return { passive, recall, filters, memory, assembly };
}

describe('plugin-memory-vector：跨会话召回', () => {
  it('开着（默认）：被动召回按取别的会话的规则判，只留被动的取法能取的（范围外的私聊照留），被动的取法不取的与判不出的不留', async () => {
    const { passive } = await setup();
    const text = await passive();
    for (const kept of ['<本群记忆>', '<子会话记忆>', '<别的群记忆>', '<私聊记忆>']) expect(text).toContain(kept);
    expect(text).not.toContain('<owner 会话记忆>');
    expect(text).not.toContain('<判不出记忆>');
  });

  it('开着：memory_recall 不写 sessions 只给在范围内的，范围外的私聊对端本人来取也不给', async () => {
    const { recall } = await setup();
    const member = await recall({}, CUR, '30002');
    expect(member.sessions).toEqual(['auto']);
    expect(member.judged).toEqual([[]]);
    for (const kept of ['<本群记忆>', '<子会话记忆>', '<别的群记忆>']) expect(member.texts).toContain(kept);
    for (const dropped of ['<私聊记忆>', '<owner 会话记忆>', '<判不出记忆>']) {
      expect(member.texts).not.toContain(dropped);
    }
    expect((await recall({}, CUR, '30001')).texts).not.toContain('<私聊记忆>');
  });

  it('开着：点名的会话只搜它们，判定逐个交出；搜全部的交一项范围外的判定，判不出来历的照样不给', async () => {
    const { recall, filters } = await setup();
    const one = await recall({ sessions: [PRIV] });
    expect(one.hits).toEqual(['<私聊记忆>']);
    expect(one.judged).toEqual([[VERDICTS[PRIV]]]);
    expect(filters.splice(0)).toEqual([{ sessionId: [PRIV] }]);

    const type = await recall({ sessions: ['onebot:private'] });
    expect([type.hits, type.judged]).toEqual([one.hits, one.judged]);

    const more = await recall({ sessions: ['auto', PRIV, OTHER] });
    expect(more.hits).toEqual(['<本群记忆>', '<子会话记忆>', '<别的群记忆>', '<私聊记忆>'].sort());
    expect(more.judged).toEqual([[VERDICTS[PRIV], VERDICTS[OTHER]]]);

    const all = await recall({ sessions: ['*'] });
    for (const kept of ['<别的群记忆>', '<私聊记忆>', '<owner 会话记忆>']) expect(all.texts).toContain(kept);
    expect(all.texts).not.toContain('<判不出记忆>');
    expect(all.judged).toEqual([[{ ok: true, inRange: false, passive: false }]]);
  });

  it('关掉只召回本会话树：本会话、父会话与子会话的留，取用规则放行的别的会话也不留；memory_recall 点别的会话回错误，不搜', async () => {
    const off = { crossSessionRecall: false };
    const { passive, recall } = await setup({ sessions: { [CUR]: off, [TASK]: off } });
    for (const sessionId of [CUR, TASK]) {
      const text = await passive(sessionId);
      expect(text, sessionId).toContain('<本群记忆>');
      expect(text, sessionId).toContain('<子会话记忆>');
      expect(text, sessionId).not.toContain('<别的群记忆>');
      expect(text, sessionId).not.toContain('<私聊记忆>');
    }
    for (const sessions of [undefined, [], ['current']]) {
      const out = await recall({ sessions }, CUR, '30001');
      expect(out.sessions).toEqual(['current']);
      expect(out.hits).toEqual(['<子会话记忆>', '<本群记忆>'].sort());
    }
    for (const sessions of [['auto'], ['*'], [OTHER], ['current', PRIV]]) {
      const out = await recall({ sessions }, CUR, '30001');
      expect(out.error, sessions.join()).toContain('跨会话召回关着');
      expect(out.judged, sessions.join()).toEqual([]);
    }
  });

  it('由存储只在取得到的会话的向量里找：关着时是本会话树，开着时是取用规则放行的', async () => {
    const off = await setup({ sessions: { [CUR]: { crossSessionRecall: false } } });
    await off.passive();
    expect(off.filters).toEqual([{ sessionId: [CUR, TASK] }]);
    const lone = await setup({ sessions: { [OTHER]: { crossSessionRecall: false } } });
    await lone.passive(OTHER);
    expect(lone.filters).toEqual([{ sessionId: [OTHER] }]);
    const on = await setup();
    await on.passive();
    expect(on.filters).toEqual([{ sessionId: expect.arrayContaining([CUR, TASK, OTHER, PRIV]) }]);
    expect(on.filters[0]?.sessionId).toHaveLength(4);
  });

  it.each([
    ['被动召回', '删掉', { removed: OTHER }],
    ['被动召回', '移出范围', { narrowed: OTHER }],
    ['memory_recall', '删掉', { removed: OTHER }],
    ['memory_recall', '移出范围', { narrowed: OTHER }],
  ])('%s：算查询向量途中%s的会话不搜', async (way, _change, whileEmbedding) => {
    const { passive, recall, filters } = await setup({ whileEmbedding });
    const text = way === '被动召回' ? await passive() : (await recall()).texts;
    expect(text).toContain('<本群记忆>');
    expect(text).not.toContain('<别的群记忆>');
    expect(filters).toHaveLength(1);
  });

  it('不在会话里的一轮（没有会话 id）不召回', async () => {
    const { filters, assembly } = await setup();
    const messages: Message[] = [{ role: 'user', content: '还记得吗' }];
    await assemblePromptContributions(assembly, { messages, platform: 'onebot' }, [turnInput({}, messages[0])]);
    expect(messages.some(m => String(m.metadata?.injector ?? '').endsWith('/memory-vector'))).toBe(false);
    expect(filters).toEqual([]);
  });

  it('插件配置是全局层：插件配置关着时只召回本会话树，某个会话打开时照规则召回', async () => {
    const { passive } = await setup({ global: false, sessions: { [OTHER]: { crossSessionRecall: true } } });
    const atCur = await passive(CUR);
    expect(atCur).toContain('<子会话记忆>');
    expect(atCur).not.toContain('<别的群记忆>');
    const atOther = await passive(OTHER);
    expect(atOther).toContain('<私聊记忆>');
    expect(atOther).not.toContain('<owner 会话记忆>');
  });

  it('按这一轮的入口平台取平台档', async () => {
    const { passive } = await setup({ platforms: { webui: { crossSessionRecall: false } } });
    expect(await passive(CUR, undefined, 'webui')).not.toContain('<别的群记忆>');
    expect(await passive(CUR, undefined, 'onebot')).toContain('<别的群记忆>');
  });

  it('填错时按关着：会话层或插件配置里的坏值都只召回本会话树', async () => {
    const atSession = await setup({ sessions: { [CUR]: { crossSessionRecall: 'yes' } } });
    expect(await atSession.passive()).not.toContain('<别的群记忆>');
    expect((await atSession.recall()).sessions).toEqual(['current']);
    const atGlobal = await setup({ global: 'everything' });
    const text = await atGlobal.passive();
    expect(text).toContain('<子会话记忆>');
    expect(text).not.toContain('<别的群记忆>');
  });

  it('memory_recall 只写 current 时只在本会话树里找，不交判定', async () => {
    const { recall } = await setup();
    const out = await recall({ sessions: ['current'] });
    expect(out.sessions).toEqual(['current']);
    expect(out.hits).toEqual(['<子会话记忆>', '<本群记忆>'].sort());
    expect(out.judged).toEqual([[]]);
  });

  it('同用户只管排序：这一轮发言者说的命中按系数排前，取不到的会话里他说的照样不召回', async () => {
    const hits = [
      hit(0.9, OTHER, '<别人的高分记忆>', 'u9'),
      hit(0.6, WEB, '<甲在范围外说的>', 'u1'),
      hit(0.5, OTHER, '<甲说的>', 'u1'),
      hit(0.4, OTHER, '<乙说的>', 'u2'),
    ];
    const { passive, recall } = await setup({ hits, search: { topK: 2, userPriorityBoost: 10 } });
    const text = await passive(CUR, 'u1');
    expect(text).toContain('<甲说的>');
    expect(text).toContain('<别人的高分记忆>');
    expect(text).not.toContain('<甲在范围外说的>');
    const out = await recall({ topK: 2 }, CUR, 'u1');
    expect(out.texts.indexOf('<甲说的>')).toBeGreaterThanOrEqual(0);
    expect(out.texts.indexOf('<甲说的>')).toBeLessThan(out.texts.indexOf('<别人的高分记忆>'));
    expect(out.texts).not.toContain('<甲在范围外说的>');
  });

  it('跨会话也扩展只扩放行了的命中所在的会话：取不到的会话不带出它的邻居', async () => {
    const hits = [hit(0.9, OTHER, '<别的群命中>'), hit(0.8, WEB, '<owner 会话命中>')];
    const { passive, memory } = await setup({ hits, window: 1 });
    if (!memory) throw new Error('memory 服务未就绪');
    for (const h of hits) {
      const sid = h.metadata.sessionId as string;
      const ts = h.metadata.timestamp as number;
      await memory.saveMessage(sid, { role: 'user', content: `<${sid} 的邻居>`, timestamp: ts - 1 });
      await memory.saveMessage(sid, { role: 'user', content: h.metadata.content as string, timestamp: ts });
    }
    const text = await passive();
    expect(text).toContain(`<${OTHER} 的邻居>`);
    expect(text).not.toContain(`<${WEB} 的邻居>`);
    expect(text).not.toContain('<owner 会话命中>');
  });
});
