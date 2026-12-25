import { afterEach, describe, expect, it } from 'vitest';
import type { BoundCommands } from '../../packages/api-commands/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { registerRelationCommands } from '../../packages/plugin-user-relation/src/commands.js';
import { RelationService, RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { ref } from '../fixtures/service-ref.js';
import { observePerson } from '../fixtures/user-relation.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 人物 id 是身份键 `<平台>:<账号>`，账号可以含冒号：按 id 指人的 /relation 指令按第一个冒号拆出平台与账号
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 关系图服务（内存记忆）与登记了 /relation 指令的指令表；调用方的权限一律放行 */
async function setup() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await app.plugins.register(memoryInMemory);
  const service = new RelationService(new RelationStore(app.bind({ memory }).memory, silentLogger()), silentLogger());
  const registry = new CommandRegistry(silentLogger(), ref(), ref());
  registry.setExecutionGuard(async () => ({ ok: true }));
  const commands = {
    command: (name: string, description?: string, meta?: object) =>
      registry.command(name, description, { ...meta, pluginName: 'relation' }),
  } as unknown as BoundCommands;
  registerRelationCommands({ commands, gateway: ref(), llm: ref(), logger: silentLogger() } as never, service, {
    eviction: {} as import('../../packages/plugin-user-relation/src/utils.js').EvictionConfig,
    consolidateAutoLink: false,
    consolidateSkipLowScorePairs: false,
    consolidateLowScoreThreshold: 0,
  });
  const run = (name: string, args: string[]) =>
    registry
      .run(name, {
        args,
        raw: `/${name.replaceAll('.', ' ')} ${args.join(' ')}`,
        sessionId: 'zz-session',
        platform: 'test',
        userId: 'zz-user',
        people: [{ platform: 'test', userId: 'zz-user' }],
        sessionType: 'private',
      })
      .then(toSource);
  return { service, run };
}

describe('plugin-user-relation：账号里带冒号的人', () => {
  it('/relation cleanup person 删的是这个人，不是账号只取到第二个冒号之前的另一个人', async () => {
    const { service, run } = await setup();
    await observePerson(service, 'zz-chat', '@<账号>:<服务器>', '<甲>');
    await observePerson(service, 'zz-chat', '@<账号>', '<乙>');
    await run('relation.cleanup.person', ['zz-chat:@<账号>:<服务器>']);
    expect((await service.loadAll()).persons.map(p => p.id)).toEqual(['zz-chat:@<账号>']);
  });
});
