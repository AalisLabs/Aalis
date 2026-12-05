import { afterEach, describe, expect, it } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { type MemoryService, type MetadataOp, memory } from '../../packages/api-memory/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import userRelationPlugin from '../../packages/plugin-user-relation/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { ref } from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// user-relation 每次调用解析当前 memory 胜者。
//
// 偏好切换或更高优先级的提供者上线时，memory 换了胜者，user-relation 不会重启，
// 所以 store 不能存下某一刻的实例，否则之后的读写一直打到非胜者后端。
// ════════════════════════════════════════════════════════════

/** 只实现关系图用到的 metadata 面 */
class StubMemory {
  readonly data = new Map<string, Record<string, unknown>>();

  async saveMetadata(ns: string, key: string, data: Record<string, unknown>): Promise<void> {
    this.data.set(`${ns}/${key}`, data);
  }
  async getMetadata(ns: string, key: string): Promise<Record<string, unknown> | undefined> {
    return this.data.get(`${ns}/${key}`);
  }
  async listMetadata(ns: string) {
    return [...this.data]
      .filter(([k]) => k.startsWith(`${ns}/`))
      .map(([k, data]) => ({ key: k.slice(ns.length + 1), data, updatedAt: 0 }));
  }
  async deleteMetadata(ns: string, key: string): Promise<void> {
    this.data.delete(`${ns}/${key}`);
  }
  async commitMetadata(ops: readonly MetadataOp[]): Promise<void> {
    for (const op of ops) {
      if (op.op === 'put') this.data.set(`${op.namespace}/${op.key}`, op.data);
      else this.data.delete(`${op.namespace}/${op.key}`);
    }
  }
}

/** 关系图里的一个人，直写进替身 */
function seedPerson(m: StubMemory, userId: string): void {
  m.data.set(`user-relation/person:onebot:${userId}`, {
    id: `onebot:${userId}`,
    platform: 'onebot',
    userId,
    displayName: userId,
    firstSeenAt: 1,
    lastSeenAt: 1,
    lastMentionedAt: 1,
    mentionCount: 1,
  });
}

function memoryProvider(name: string, priority: number, instance: StubMemory) {
  return definePlugin({
    name,
    uses: { provide },
    apply(caps) {
      caps.provide.use(memory, instance as unknown as MemoryService, { priority });
    },
  });
}

const apps: App[] = [];

afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop();
});

describe('plugin-user-relation: memory 换胜者后读写跟随当前胜者', () => {
  it('偏好切到另一个提供者后，指令的读写落到新胜者，插件不重启', async () => {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    await registerHubs(app);
    const low = new StubMemory();
    const high = new StubMemory();
    for (const m of [low, high]) for (const userId of ['u1', 'u2']) seedPerson(m, userId);
    const silent = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
    const registry = new CommandRegistry(silent as never, ref(), ref());
    registry.setExecutionGuard(async () => ({ ok: true }));
    app.bind({ provide }).provide.use(commands, registry);
    await app.plugin(memoryProvider('mem-low', 0, low));
    await app.plugin(memoryProvider('mem-high', 10, high));
    // 会话设置是 user-relation 的必需依赖：替身不给任何会话层，按会话读到的就是插件配置里的值
    await app.plugin(sessionValuesPlugin({}));
    await app.plugin(userRelationPlugin, { enabled: true, extractionEnabled: false });
    expect(app.plugins.getPlugin(userRelationPlugin.name)?.state).toBe('active');

    const cleanup = (userId: string) =>
      registry.execute('relation.cleanup.person', {
        args: [`onebot:${userId}`],
        raw: `/relation cleanup person onebot:${userId}`,
        sessionId: 'zz-session',
        platform: 'test',
        userId: 'zz-user',
        people: [{ platform: 'test', userId: 'zz-user' }],
        sessionType: 'private',
      });
    // 插件重启会重新登记指令，处理函数随之换新：同一个处理函数即没有重启
    const handler = () => registry.get('relation.cleanup.person')?.handler;
    const before = handler();
    expect(before).toBeTypeOf('function');
    await cleanup('u1');

    const host = app.bind({ services });
    host.services.use.prefer(memory, 'mem-low');
    await pluginsSettled(app);
    expect(handler() === before, '换胜者不应重启 user-relation').toBe(true);

    await cleanup('u2');
    const persons = (m: StubMemory) => [...m.data.keys()].filter(k => k.includes('person'));
    expect({ low: persons(low), high: persons(high) }).toEqual({
      low: ['user-relation/person:onebot:u1'],
      high: ['user-relation/person:onebot:u2'],
    });
  });
});
