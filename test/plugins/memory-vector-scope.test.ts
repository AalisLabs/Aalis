import { afterEach, describe, expect, it } from 'vitest';
import { type AuthorityService, authority } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { embedding } from '../../packages/api-embedding/src/index.js';
import { memory as memoryService } from '../../packages/api-memory/src/index.js';
import { ACCESS_UNKNOWN, type AccessVerdict, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type VectorSearchResult, vectorstore } from '../../packages/api-vectorstore/src/index.js';
import { App, logger, provide, services } from '../../packages/core/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { mkConfig, noFileStorage } from '../fixtures/authority.js';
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
// 跨会话召回（crossSessionRecall，可按会话设）：开着时被动召回与 memory_recall 里别的会话的命中逐条按取别的会话的规则判
// （被动召回只留被动的取法能取的，不看在不在范围内；memory_recall 留在范围内的，范围外的只在权限服务按工具的普通门槛放行时留），关着只召回本会话树（本会话、它的父会话与派出的子任务）。哪一层填错时按关着。
// 同用户加权只管排序：这一轮发言者说的或 @ 到他的命中按系数加权，不放宽能取的会话。
// 会话管理的替身按下面的表给判定：本会话树里的在范围内、被动的取法能取，别的照 VERDICTS，没列的判不出。
// ════════════════════════════════════════════════════════════

const BASE_TS = Date.UTC(2026, 0, 1, 12, 0, 0);
const CUR = 'onebot:10000:group:20001';
/** 群一派出的子任务 */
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
];

let stamp = BASE_TS;
const hit = (score: number, sessionId: string, content: string, userId?: string): VectorSearchResult => ({
  score,
  metadata: { sessionId, platform: 'onebot', timestamp: stamp++, content, ...(userId ? { userId } : {}) },
});

/** 各会话一条，分数按先后递减 */
const library = () => [
  hit(0.95, CUR, '<本群记忆>'),
  hit(0.94, TASK, '<子任务记忆>'),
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
  /** 权限服务；不给时没有权限服务，范围外的命中谁都不给 */
  authority?: AuthorityService;
}

async function setup(opts: SetupOptions = {}) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services });
  const assembly = app.bind({ contributions, logger });
  if (opts.window) await app.plugins.register(memoryInMemory);
  await app.plugins.register(sessionValuesPlugin(opts.sessions ?? {}, opts.platforms ?? {}));
  host.provide.use(embedding, { embed: async () => [0.1, 0.2, 0.3] });
  const all = opts.hits ?? library();
  const filters: Array<Record<string, unknown> | undefined> = [];
  host.provide.use(vectorstore, {
    async add(): Promise<void> {},
    async search(_q: number[], topK: number, filter?: Record<string, unknown>): Promise<VectorSearchResult[]> {
      filters.push(filter);
      const matches = Object.entries(filter ?? {});
      return all.filter(h => matches.every(([key, value]) => h.metadata[key] === value)).slice(0, topK);
    },
    async size(): Promise<number> {
      return all.length;
    },
    async clear(): Promise<void> {},
    async save(): Promise<void> {},
  });
  host.provide.use(sessionManager, {
    ...sessionTableManager(SESSIONS),
    canAccess: (current: string, target: string): AccessVerdict =>
      current === target || (TREE.has(current) && TREE.has(target))
        ? IN_RANGE
        : (VERDICTS[target] ?? { ok: false, reason: ACCESS_UNKNOWN }),
  });
  const { handlers: toolHandlers, service } = recordTools();
  host.provide.use(tools, service);
  if (opts.authority) host.provide.use(authority, opts.authority);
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

  /** 在这个会话里由 userId 调一次 memory_recall */
  async function recall(args: Record<string, unknown> = {}, sessionId = CUR, userId = '30002') {
    const out = JSON.parse(
      await toolHandlers.get('memory_recall')!(
        { query: '记忆', ...args },
        toolContext({ sessionId, platform: 'onebot', userId }),
      ),
    );
    return {
      scope: out.scope as string,
      texts: (out.results ?? []).map((r: { text: string }) => r.text).join('\n'),
    };
  }
  return { passive, recall, filters, memory, assembly };
}

describe('plugin-memory-vector：跨会话召回', () => {
  it('开着（默认）：被动召回逐条按取别的会话的规则判，只留被动的取法能取的（范围外的私聊照留），被动的取法不取的与判不出的不留', async () => {
    const { passive } = await setup();
    const text = await passive();
    for (const kept of ['<本群记忆>', '<子任务记忆>', '<别的群记忆>', '<私聊记忆>']) expect(text).toContain(kept);
    expect(text).not.toContain('<owner 会话记忆>');
    expect(text).not.toContain('<判不出记忆>');
  });

  it('开着：memory_recall 只给在范围内的，范围外的私聊对端本人来取也不给', async () => {
    const { recall } = await setup();
    const member = await recall({}, CUR, '30002');
    expect(member.scope).toBe('all');
    for (const kept of ['<本群记忆>', '<子任务记忆>', '<别的群记忆>']) expect(member.texts).toContain(kept);
    for (const dropped of ['<私聊记忆>', '<owner 会话记忆>', '<判不出记忆>']) {
      expect(member.texts).not.toContain(dropped);
    }
    expect((await recall({}, CUR, '30001')).texts).not.toContain('<私聊记忆>');
  });

  it('开着：所属权限组写 tool-group:memory 的成员与写 tool:memory_recall 的一样，memory_recall 范围外的也给', async () => {
    for (const entry of ['tool:memory_recall', 'tool-group:memory']) {
      const manager = new AuthorityManager(
        mkConfig({ authorityGroups: { g: [entry] } }),
        silentLogger(),
        noFileStorage,
        () => [],
      );
      manager.setUserGroups({ platform: 'onebot', userId: '30002' }, ['g']);
      const { recall } = await setup({ authority: manager });
      const texts = (await recall({}, CUR, '30002')).texts;
      for (const kept of ['<别的群记忆>', '<私聊记忆>', '<owner 会话记忆>']) expect(texts, entry).toContain(kept);
      expect(texts, entry).not.toContain('<判不出记忆>');
    }
  });

  it('关掉只召回本会话树：本会话、父会话与子任务的留，取用规则放行的别的会话也不留；memory_recall 传 all 也放不宽', async () => {
    const off = { crossSessionRecall: false };
    const { passive, recall } = await setup({ sessions: { [CUR]: off, [TASK]: off } });
    for (const sessionId of [CUR, TASK]) {
      const text = await passive(sessionId);
      expect(text, sessionId).toContain('<本群记忆>');
      expect(text, sessionId).toContain('<子任务记忆>');
      expect(text, sessionId).not.toContain('<别的群记忆>');
      expect(text, sessionId).not.toContain('<私聊记忆>');
    }
    for (const scope of [undefined, 'all', 'session']) {
      const out = await recall(scope ? { scope } : {}, CUR, '30001');
      expect(out.scope, `scope=${scope}`).toBe('session');
      // 本会话的出自只在本会话里找的那次检索，全库最近的那一批里的同一条不再收一遍
      expect(out.texts.split('<本群记忆>').length - 1, `scope=${scope}`).toBe(1);
      expect(out.texts, `scope=${scope}`).toContain('<子任务记忆>');
      expect(out.texts, `scope=${scope}`).not.toContain('<别的群记忆>');
      expect(out.texts, `scope=${scope}`).not.toContain('<私聊记忆>');
    }
  });

  it('关着时本会话的由存储只在本会话的向量里找，树里有别的会话时它们另从全库最近的里取；开着时不带 filter', async () => {
    const off = await setup({ sessions: { [CUR]: { crossSessionRecall: false } } });
    await off.passive();
    expect(off.filters).toEqual([{ sessionId: CUR }, undefined]);
    // 树里只有本会话：只找一次
    const lone = await setup({ sessions: { [OTHER]: { crossSessionRecall: false } } });
    await lone.passive(OTHER);
    expect(lone.filters).toEqual([{ sessionId: OTHER }]);
    const on = await setup();
    await on.passive();
    expect(on.filters).toEqual([undefined]);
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
    expect(atCur).toContain('<子任务记忆>');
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
    expect((await atSession.recall({ scope: 'all' })).scope).toBe('session');
    const atGlobal = await setup({ global: 'everything' });
    const text = await atGlobal.passive();
    expect(text).toContain('<子任务记忆>');
    expect(text).not.toContain('<别的群记忆>');
  });

  it('memory_recall 传 scope: session 时只在本会话树里找', async () => {
    const { recall } = await setup();
    const out = await recall({ scope: 'session' });
    expect(out.scope).toBe('session');
    expect(out.texts).toContain('<本群记忆>');
    expect(out.texts).toContain('<子任务记忆>');
    expect(out.texts).not.toContain('<别的群记忆>');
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
