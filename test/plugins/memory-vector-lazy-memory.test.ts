import { describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type EmbeddingService, embedding } from '../../packages/api-embedding/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import {
  type VectorSearchResult,
  type VectorStoreService,
  vectorstore,
} from '../../packages/api-vectorstore/src/index.js';
import { App, logger, provide } from '../../packages/core/src/index.js';
import type { PromptAssemblyCaps } from '../../packages/plugin-agent/src/prompt-assembly.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { inputFromLastUser } from '../fixtures/turn-input.js';

// ════════════════════════════════════════════════════════════
// memory 是 memory-vector 的 optional 依赖，provider 重载不级联 reload 本插件。
// apply 时缓存裸引用会让扩窗：
//   1. provider 晚于本插件注册时一直当作没有 memory；
//   2. provider reload 后仍读已失效的旧实例。
// 这里把两种形态都钉成常驻用例。
// ════════════════════════════════════════════════════════════

const BASE_TS = Date.UTC(2026, 0, 1, 12, 0, 0);
const FIXED_VEC = [0.1, 0.2, 0.3];

function makeEmbedder(): EmbeddingService {
  return {
    async embed(): Promise<number[]> {
      return FIXED_VEC;
    },
  };
}

function makeStore(hits: VectorSearchResult[]): VectorStoreService {
  return {
    async add(): Promise<void> {},
    async search(_q: number[], topK: number): Promise<VectorSearchResult[]> {
      return hits.slice(0, topK);
    },
    async size(): Promise<number> {
      return hits.length;
    },
    async clear(): Promise<void> {},
    async save(): Promise<void> {},
  };
}

/** 只实现扩窗要用的 getMessagesBySessionRange 的假 memory */
function makeRangeMemory(messages: Message[]): MemoryService {
  return {
    async getMessagesBySessionRange(_sid: string, from: number, to: number): Promise<Message[]> {
      return messages.filter(m => (m.timestamp ?? 0) >= from && (m.timestamp ?? 0) <= to);
    },
  } as unknown as MemoryService;
}

/** 日志的 warn 记在 warns 里 */
async function setup(opts: { memory?: MemoryService } = {}) {
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'warn') warns.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  await registerHubs(app);
  // 宿主侧的根绑定：既用来摆桩服务，也是下面组装 agent:prompt 贡献要的那两样能力
  const host = app.bind({ provide, contributions, logger });
  host.provide.use(embedding, makeEmbedder());
  const memoryHandle = opts.memory ? host.provide.use(memory, opts.memory) : undefined;
  host.provide.use(
    vectorstore,
    makeStore([{ score: 0.9, metadata: { sessionId: 's-old', timestamp: BASE_TS, content: '命中本身' } }]),
  );
  host.provide.use(tools, { register: () => () => {}, registerGroup: () => () => {} } as never);
  // 命中出自别的会话：会话管理在场，取用规则一律在范围内
  host.provide.use(sessionManager, sessionTableManager([]));
  // 会话设置是 memory-vector 的必需依赖：替身不给任何会话层，按会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(memoryVector, {
    search: { topK: 5, timeWeight: 0, userPriorityBoost: 1, perItemMaxChars: 0, minScore: 0 },
    contextExpand: { window: 2, crossSession: true },
    indexing: { concurrency: 1, maxQueueSize: 10 },
    recallRoles: 'all',
  });
  return { app, host, memoryHandle, warns };
}

function baseMessages(): Message[] {
  return [
    { role: 'system', content: '人设' },
    { role: 'user', content: '还记得我上次说的吗' },
  ];
}

async function injectedText(caps: PromptAssemblyCaps): Promise<string> {
  const messages = baseMessages();
  await assemblePromptContributions(caps, { messages, sessionId: 's-cur' }, inputFromLastUser(messages));
  const block = messages.find(m => String(m.metadata?.injector ?? '').endsWith('/memory-vector'));
  return String(block?.content ?? '');
}

describe('plugin-memory-vector: memory 惰查', () => {
  it('memory 不在：召回照给命中本身，不扩窗，也不告警', async () => {
    const { app, host, warns } = await setup();

    expect(await injectedText(host)).toContain('命中本身');
    expect(warns).toEqual([]);
    await app.stop();
  });

  it('memory provider 晚于本插件注册：扩窗立即可用（能力在调用点现算）', async () => {
    const { app, host } = await setup();
    host.provide.use(
      memory,
      makeRangeMemory([
        { role: 'user', content: '命中本身', timestamp: BASE_TS },
        { role: 'user', content: '后注册的邻居', timestamp: BASE_TS + 1000 },
      ]),
    );

    expect(await injectedText(host)).toContain('后注册的邻居');
    await app.stop();
  });

  it('memory provider 换实例（reload）后：扩窗读新实例，不落在已失效的旧引用上', async () => {
    // 旧 provider 在 apply 时就在场（apply 期快照会正好命中它）
    const { app, host, memoryHandle } = await setup({
      memory: makeRangeMemory([
        { role: 'user', content: '命中本身', timestamp: BASE_TS },
        { role: 'user', content: '旧实例的邻居', timestamp: BASE_TS + 1000 },
      ]),
    });
    expect(await injectedText(host)).toContain('旧实例的邻居');

    // reload：撤掉旧 provider，换上新实例
    memoryHandle?.();
    await new Promise(r => setTimeout(r, 0));
    host.provide.use(
      memory,
      makeRangeMemory([
        { role: 'user', content: '命中本身', timestamp: BASE_TS },
        { role: 'user', content: '新实例的邻居', timestamp: BASE_TS + 1000 },
      ]),
    );
    await new Promise(r => setTimeout(r, 0));

    const text = await injectedText(host);
    expect(text).toContain('新实例的邻居');
    expect(text).not.toContain('旧实例的邻居');
    await app.stop();
  });
});
