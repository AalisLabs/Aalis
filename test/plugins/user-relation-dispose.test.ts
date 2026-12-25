import { afterEach, describe, expect, it, vi } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type ChatModelRequest, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userRelationPlugin, { RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import type { EntityNode } from '../../packages/plugin-user-relation/src/types.js';
import { DefaultLogger, LogHub, summarizeError } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { ref } from '../fixtures/service-ref.js';
import { getEntity, putEntity } from '../fixtures/user-relation.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 关系图插件停用时，已经开始的写入写完，停用落定之后不再有写入。模型替身一直不回，信号断开时提取恰在这时回来，别的按中止原因落定。
// ════════════════════════════════════════════════════════════

/** 提取的答复：一个人、一件事与人到事的一条边（没有边引用的人不写） */
const EXTRACTION = JSON.stringify({
  persons: [{ platform: 'onebot', userId: 'u1', displayName: '甲' }],
  events: [{ refKey: 'e1', title: '讨论直播计划', category: 'discussion', evidence: { messageIds: ['m1'] } }],
  personEventEdges: [
    {
      personPlatform: 'onebot',
      personUserId: 'u1',
      eventRefKey: 'e1',
      role: 'initiator',
      evidence: { messageIds: ['m1'] },
    },
  ],
});

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

/** 存储的第一次提交卡在闸上；order 记下每次提交的开始与写完 */
function gateCommits(mem: MemoryService, order: string[]) {
  const gate = deferred<void>();
  let gated = false;
  const commit = mem.commitMetadata.bind(mem);
  vi.spyOn(mem, 'commitMetadata').mockImplementation(async ops => {
    order.push('写入开始');
    if (!gated) {
      gated = true;
      await gate.promise;
    }
    await commit(ops);
    order.push('写完');
  });
  return { gate, reached: () => gated };
}

async function boot(config: Record<string, unknown>) {
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'warn') warns.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, memory });
  const calls: ChatModelRequest[] = [];
  const model = {
    id: 'model',
    contextLength: 8000,
    capabilities: ['chat'],
    chat: (request: ChatModelRequest) => {
      calls.push(request);
      const { signal } = request;
      if (signal?.aborted) return Promise.reject(signal.reason);
      return new Promise((resolve, _reject) =>
        signal?.addEventListener('abort', () => resolve({ content: EXTRACTION }), { once: true }),
      );
    },
  } as unknown as LLMModel;
  host.provide.use(llm, model, { entryId: 'zz/model' });
  const registry = new CommandRegistry(silentLogger(), ref(), ref());
  registry.setExecutionGuard(async () => ({ ok: true }));
  host.provide.use(commands, registry);
  await app.plugins.register(memoryInMemory);
  const mem = app.bind({ services }).services.use.get(memory)!;
  await app.plugins.register(userRelationPlugin, config);
  if (app.plugins.getPlugin(userRelationPlugin.name)?.state !== 'active')
    throw new Error(`关系图插件没有激活：${summarizeError(app.plugins.getPlugin(userRelationPlugin.name)?.failure)}`);
  return { app, host, calls, registry, warns, mem, store: () => new RelationStore(host.memory, silentLogger()) };
}

/** 停用，落定时记下 */
function disable(app: App, order: string[]) {
  return accepted(app.plugins.disable(userRelationPlugin.name)).then(() => {
    order.push('停用落定');
  });
}

/** 一个没有任何边的实体：淘汰与孤儿清理会删它 */
function entityNode(id: string, name: string, entityKind: EntityNode['entityKind'] = 'thing'): EntityNode {
  const now = Date.now();
  return {
    id,
    entityKind,
    name,
    aliases: [],
    firstSeenAt: now,
    lastReinforcedAt: now,
    lastMentionedAt: now,
    mentionCount: 1,
    weight: 0.5,
    evidence: [],
  };
}

/** 群里来一句话，已经存档 */
async function say(host: Awaited<ReturnType<typeof boot>>['host'], i: number) {
  const said = {
    role: 'user' as const,
    content: `<第${i}句>`,
    timestamp: i,
    metadata: { messageId: `m${i}`, userId: 'u1', nickname: '甲', platform: 'onebot' },
  };
  await host.memory.use.saveMessage('zz-session', said);
  await host.events.use.emit('inbound:message:archived', {
    sessionId: 'zz-session',
    incoming: { userId: 'u1', platform: 'onebot' } as IncomingMessage,
    archivedMessage: said,
  });
}

describe('关系图插件停用时', () => {
  it('手动回写途中停用：停用等写完，重新启用并清空后实体不再出现', async () => {
    const { app, store, registry, mem } = await boot({ extractionEnabled: false, weightDecayHalfLifeDays: 180 });
    await putEntity(store(), { ...entityNode('topic', '话题'), lastReinforcedAt: Date.now() - 180 * 86400000 });
    const order: string[] = [];
    const { gate, reached } = gateCommits(mem, order);
    const run = (name: string) =>
      registry.run(name, {
        args: [],
        raw: `/${name}`,
        sessionId: 's',
        platform: 'p',
        userId: 'u',
        people: [{ platform: 'p', userId: 'u' }],
        sessionType: 'private',
      });
    const writing = run('relation.rewrite-weights');
    await vi.waitFor(() => expect(reached()).toBe(true));
    const disabled = disable(app, order);
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await disabled;
    await writing;
    expect(order).toEqual(['写入开始', '写完', '停用落定']);
    expect((await getEntity(store(), 'topic'))?.weight).toBeCloseTo(0.25);
    await app.plugins.enable(userRelationPlugin.name);
    await run('relation.cleanup.all');
    expect(await getEntity(store(), 'topic')).toBeUndefined();
  });

  it('提取的模型调用途中停用、停用前又满了一批：模型这时回来的不写，不补跑、不淘汰、不告警', async () => {
    const { app, host, calls, store, warns, mem } = await boot({
      triggerEveryNMessages: 1,
      commandsEnabled: false,
      maxEntities: 1,
    });
    for (let i = 0; i < 3; i++) await putEntity(store(), entityNode(`zz-entity-${i}`, `实体${i}`));
    await say(host, 1);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await say(host, 2);
    const commit = vi.spyOn(mem, 'commitMetadata');
    await app.plugins.disable(userRelationPlugin.name);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls).toHaveLength(1);
    expect(commit).not.toHaveBeenCalled();
    expect(warns).toEqual([]);
  });
});
