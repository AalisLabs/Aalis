import { describe, expect, it } from 'vitest';
import { type Events, events } from '../../packages/api-events/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory as memoryService } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// inbound:message:archived 上的 witness 路径是 interactionCount / lastInteractionAt
// 的唯一写点。它曾被 relationIncrementWitness > 0 设门：把「旁观加分」关掉的配置
// 连带关掉计数与时戳 → relationScore 只升不降（衰减基准恒为空）、互动次数恒 0、
// 最近互动排序全 0。计数与加分必须解耦。
// ════════════════════════════════════════════════════════════

const PROFILE_NS = 'user:profile';

async function setup(config: Record<string, unknown>) {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({ provide, events, memory: memoryService });
  host.provide.use(llm, { chat: async () => ({ content: '' }) } as never);
  await app.plugins.register(memoryInMemory, {});
  if (!host.memory.present) throw new Error('memory 服务未就绪');
  const memory: MemoryService | undefined = host.memory.use;
  await app.plugins.register(userProfile, { extractEveryNMessages: 0, ...config });
  return { app, events: host.events, memory };
}

async function inbound(events: Events, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    await events.emit('inbound:message:archived', {
      sessionId: 'onebot:g1',
      incoming: { userId: 'u1', platform: 'onebot', nickname: '小明' },
    } as never);
  }
  await new Promise<void>(r => setTimeout(r, 20));
}

describe('plugin-user-profile: 旁观计数与旁观加分解耦', () => {
  it('relationIncrementWitness=0：不加分，但互动次数与最近互动时戳照记', async () => {
    const { app, events, memory } = await setup({ relationIncrementWitness: 0 });
    await inbound(events.use, 3);

    const profile = await memory.getMetadata(PROFILE_NS, 'onebot:u1');
    expect(profile, '档案应被写出（计数写点必须落）').toBeTruthy();
    expect(profile?.interactionCount, '互动次数不该恒 0').toBe(3);
    expect(Number(profile?.lastInteractionAt ?? 0), '最近互动时戳不该为 0').toBeGreaterThan(0);
    expect(Number(profile?.relationScore ?? -1), '增量为 0 时确实不加分').toBe(0);
    await app.stop();
  });

  it('relationIncrementWitness>0：照旧加分且计数递增', async () => {
    const { app, events, memory } = await setup({ relationIncrementWitness: 0.1 });
    await inbound(events.use, 2);

    const profile = await memory.getMetadata(PROFILE_NS, 'onebot:u1');
    expect(profile?.interactionCount).toBe(2);
    expect(Number(profile?.relationScore ?? 0)).toBeCloseTo(0.2, 5);
    await app.stop();
  });
});

describe('plugin-user-profile: 一句话只计一次', () => {
  it('一到就记下的那一条被清掉、进一轮的时候另记一条：入站已归档只在补成最终的样子时发一次，旁观计数只算一次', async () => {
    const { app, memory } = await setup({ relationIncrementWitness: 0 });
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    const archive = app.bind({ messageArchive }).messageArchive.use;
    const incoming: IncomingMessage = {
      sessionId: 'onebot:g1',
      platform: 'onebot',
      userId: 'u1',
      nickname: '小明',
      content: '<一句>',
    };
    await archive.recordArrival(incoming);
    await memory.clearSession('onebot:g1');
    await archive.archiveIncoming(incoming, { turnId: 't1', entry: 'opened' });
    await new Promise<void>(r => setTimeout(r, 20));

    const profile = await memory.getMetadata(PROFILE_NS, 'onebot:u1');
    expect(profile?.interactionCount).toBe(1);
    await app.stop();
  });
});
