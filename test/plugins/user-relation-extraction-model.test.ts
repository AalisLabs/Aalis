import { afterEach, describe, expect, it, vi } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userRelationPlugin, { RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { ref } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 关系图的提取模型（extractionModel）：provider 与 model 两项都填了才按它取，只填一项按没填处理，取 llm 服务按本插件偏好、
// 全局偏好与优先级挑的那一个，与其余模型字段一致；不按半个引用去挑那个提供者的第一个模型。
// 整理模型（consolidationModel）只填一项时，淘汰前的自动整理与 /relation consolidate 用同一个模型。
// ════════════════════════════════════════════════════════════

const SESSION = 'onebot:10000:group:20001';
const EMPTY = JSON.stringify({ persons: [], events: [], entities: [] });

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 两家提供者：p-low/a（优先级低）与 p-high/b（优先级高，没指定时挑它）。跑一轮提取，返回被调的模型 */
async function extractWith(extractionModel: Record<string, unknown>): Promise<string[]> {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, memory });
  const called: string[] = [];
  const model = (id: string) =>
    ({
      id,
      contextLength: 8000,
      capabilities: ['chat'],
      chat: async () => {
        called.push(id);
        return { content: EMPTY };
      },
    }) as never;
  host.provide.use(llm, model('a'), { entryId: 'p-low/a', priority: 0 });
  host.provide.use(llm, model('b'), { entryId: 'p-high/b', priority: 10 });
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(userRelationPlugin, {
    extractionEnabled: true,
    triggerEveryNMessages: 2,
    agentInjection: false,
    toolsEnabled: false,
    commandsEnabled: false,
    extractionModel,
  });
  expect(app.plugins.getPlugin(userRelationPlugin.name)?.state).toBe('active');
  for (const timestamp of [1, 2]) {
    const archivedMessage = { role: 'user' as const, content: '<原文>', timestamp };
    await host.memory.use.saveMessage(SESSION, {
      ...archivedMessage,
      metadata: { messageId: String(timestamp), userId: 'u1', platform: 'onebot' },
    });
    await host.events.use.emit('inbound:message:archived', {
      sessionId: SESSION,
      incoming: { content: '<原文>', sessionId: SESSION, platform: 'onebot', userId: 'u1' },
      archivedMessage,
    });
    if (timestamp === 1) {
      await new Promise(resolve => setImmediate(resolve));
      expect(called).toHaveLength(0);
    }
  }
  await vi.waitFor(() => expect(called).toHaveLength(1));
  return called;
}

describe('plugin-user-relation：提取模型', () => {
  it('收满配置的两条消息才提取，模型两项都填时按它取', async () => {
    expect(await extractWith({ provider: 'p-low', model: 'a' })).toEqual(['a']);
  });

  it('只填 provider 或只填 model 时按没填处理：取服务挑的那一个', async () => {
    expect(await extractWith({ provider: 'p-low' })).toEqual(['b']);
    expect(await extractWith({ model: 'a' })).toEqual(['b']);
  });
});

const SPEAKER = JSON.stringify({ persons: [{ platform: 'onebot', userId: 'u1', displayName: '甲' }] });

describe('plugin-user-relation：只填一半的整理模型', () => {
  /**
   * 同上的两家提供者；图里放两个同名实体，整理时拿它们去问模型（实体消歧）。auto 为真时开提取、实体上限 1，收满两条消息提取后
   * 超了配额、淘汰前自动整理；否则发一次 `/relation consolidate --auto-link`。返回收到实体消歧的模型
   */
  async function consolidateWith(auto: boolean): Promise<string[]> {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, events, memory });
    const asked: string[] = [];
    const model = (id: string) =>
      ({
        id,
        contextLength: 8000,
        capabilities: ['chat'],
        chat: async (request: ChatModelRequest) => {
          // 提取回一位发言人：空批次不接着清理
          if (!String(request.messages[0]?.content).includes('实体消歧')) return { content: SPEAKER };
          asked.push(id);
          return { content: '{"verdict": "different", "reason": "不同对象"}' };
        },
      }) as never;
    host.provide.use(llm, model('a'), { entryId: 'p-low/a', priority: 0 });
    host.provide.use(llm, model('b'), { entryId: 'p-high/b', priority: 10 });
    const registry = new CommandRegistry(silentLogger(), ref(), ref());
    registry.setExecutionGuard(async () => ({ ok: true }));
    host.provide.use(commands, registry);
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(userRelationPlugin, {
      extractionEnabled: auto,
      triggerEveryNMessages: 2,
      agentInjection: false,
      toolsEnabled: false,
      commandsEnabled: !auto,
      consolidationModel: { provider: 'p-low' },
      consolidationAutoLink: true,
      consolidationSkipLowScorePairs: false,
      maxPersons: 0,
      maxEvents: 0,
      maxEntities: 1,
      maxEdges: 0,
      evictHysteresisPct: 0,
    });
    expect(app.plugins.getPlugin(userRelationPlugin.name)?.state).toBe('active');
    const store = new RelationStore(host.memory, silentLogger());
    for (const id of ['zz-entity-0', 'zz-entity-1']) {
      await store.upsertEntity({
        id,
        entityKind: 'work',
        name: '三角洲行动',
        aliases: [],
        firstSeenAt: 1,
        lastReinforcedAt: 1,
        lastMentionedAt: 1,
        mentionCount: 1,
        weight: 0.5,
        evidence: [],
      });
    }
    if (!auto) {
      await registry.execute('relation.consolidate', {
        args: ['--auto-link'],
        raw: '/relation consolidate --auto-link',
        sessionId: SESSION,
        platform: 'onebot',
        userId: 'u1',
        people: [{ platform: 'onebot', userId: 'u1' }],
      });
      return asked;
    }
    for (const timestamp of [1, 2]) {
      const archivedMessage = { role: 'user' as const, content: '<原文>', timestamp };
      await host.memory.use.saveMessage(SESSION, {
        ...archivedMessage,
        metadata: { messageId: String(timestamp), userId: 'u1', platform: 'onebot' },
      });
      await host.events.use.emit('inbound:message:archived', {
        sessionId: SESSION,
        incoming: { content: '<原文>', sessionId: SESSION, platform: 'onebot', userId: 'u1' },
        archivedMessage,
      });
    }
    await vi.waitFor(() => expect(asked).not.toHaveLength(0));
    return asked;
  }

  it('只填 provider：淘汰前的自动整理与 /relation consolidate 都用那个提供者的模型', async () => {
    expect(await consolidateWith(true), '自动整理').toEqual(['a']);
    expect(await consolidateWith(false), '指令').toEqual(['a']);
  });
});
