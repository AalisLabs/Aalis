import { afterEach, describe, expect, it } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, hostRestart, hostShutdown, provide } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userProfilePlugin from '../../packages/plugin-user-profile/src/index.js';
import userRelationPlugin, { RelationStore } from '../../packages/plugin-user-relation/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { observePerson } from '../fixtures/user-relation.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 作用到整个实例（停机、重启）或别的会话、跨会话共用的数据（清全部会话，关系图的清理、整理与改写，别人的档案）的指令只给
// owner，要不要确认照旧：2 级的群成员敲它们经权限守卫被拒、什么都不动；owner 照常能用。只删发指令的人自己数据的指令谁都能用。
// ════════════════════════════════════════════════════════════

const OWNER = { platform: 'onebot', userId: '<owner 的账号>' };
const MEMBER = { platform: 'onebot', userId: '30001' };
/** 0 级的群成员 */
const STRANGER = { platform: 'onebot', userId: '30003' };
const GROUP = 'onebot:10000:group:20001';
/** 别的会话：/clear all 会清到它 */
const OTHER = 'onebot:10000:private:30002';
const PROFILE_NS = 'user:profile';

/** 只给 owner 的指令：敲法、点路径名与声明的确认 */
const OWNER_ONLY = [
  { line: 'shutdown', name: 'shutdown', confirm: false },
  { line: 'restart', name: 'restart', confirm: false },
  { line: 'clear all', name: 'clear.all', confirm: true },
  { line: 'relation cleanup person onebot:30002', name: 'relation.cleanup.person', confirm: true },
  { line: 'relation cleanup event <事件>', name: 'relation.cleanup.event', confirm: true },
  { line: 'relation cleanup entity <实体>', name: 'relation.cleanup.entity', confirm: true },
  { line: 'relation cleanup orphans', name: 'relation.cleanup.orphans', confirm: true },
  { line: 'relation cleanup all', name: 'relation.cleanup.all', confirm: true },
  { line: 'relation consolidate', name: 'relation.consolidate', confirm: false },
  { line: 'relation rewrite-weights', name: 'relation.rewrite-weights', confirm: false },
  { line: 'relation event-duplicates', name: 'relation.event-duplicates', confirm: false },
  { line: 'relation compress', name: 'relation.compress', confirm: false },
  { line: 'relation maintain', name: 'relation.maintain', confirm: false },
  { line: 'profile forget onebot:30002 <事实>', name: 'profile.forget', confirm: true },
  { line: 'profile clear nuke', name: 'profile.clear.nuke', confirm: true },
];

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/**
 * 装上指令、权限、关系图与用户档案（不提取），宿主的关机与重启记下每次请求；MEMBER 是 2 级。run 以 who 的身份在群里执行一行指令，
 * 要确认的发出者本人按 confirmed 回（缺省回 y）
 */
async function boot() {
  const { app } = hostedApp({ owners: [OWNER] });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, commands, authority, memory });
  const requested: string[] = [];
  host.provide.use(storage, memoryStorage().service as never);
  host.provide.use(hostShutdown, { shutdown: () => void requested.push('shutdown') }, { exclusive: true });
  host.provide.use(hostRestart, { restart: async () => void requested.push('restart') }, { exclusive: true });
  const model = {
    id: 'model',
    contextLength: 8000,
    capabilities: ['chat'],
    chat: async () => ({ content: '{}' }),
  } as unknown as LLMModel;
  host.provide.use(llm, model, { entryId: 'stub/model' });
  await app.plugins.register(memoryInMemory);
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin);
  await app.plugins.register(authorityPlugin);
  await app.plugins.register(userRelationPlugin, {
    extractionEnabled: false,
    toolsEnabled: false,
    agentInjection: false,
  });
  await app.plugins.register(userProfilePlugin, { extractEveryNMessages: 0 });
  for (const plugin of [commandsPlugin, authorityPlugin, userRelationPlugin, userProfilePlugin]) {
    const state = app.plugins.getPlugin(plugin.name)?.state;
    if (state !== 'active') throw new Error(`${plugin.name} 未激活（state=${state}）`);
  }
  (host.authority.use as AuthorityManager).setUserLevel(MEMBER, 2);
  (host.authority.use as AuthorityManager).setUserLevel(STRANGER, 0);
  const service = host.commands.use;
  const run = async (who: typeof OWNER, line: string, confirmed = true) => {
    const parsed = (service as CommandRegistry).parseCommand(`/${line}`);
    if (!parsed) throw new Error(`不是指令：${line}`);
    return String(
      toSource(
        await (service as CommandRegistry).run(parsed.name, {
          sessionId: GROUP,
          platform: who.platform,
          userId: who.userId,
          people: [who],
          args: parsed.args,
          raw: parsed.raw,
          confirmIntent: async () => confirmed,
        }),
      ),
    );
  };
  return { run, requested, service, mem: host.memory.use };
}

describe('作用到整个实例或别的会话的指令只给 owner', () => {
  it('声明：名单里每条的门槛都是只有 owner，确认照原样', async () => {
    const { service } = await boot();
    for (const { name, confirm } of OWNER_ONLY) {
      expect(service.getAll().find(c => c.name === name)?.policy, name).toEqual({ level: 'owner', confirm });
    }
  });

  it.each(OWNER_ONLY)('2 级成员敲 $line：经权限守卫被拒，点名只限 owner', async ({ line, name }) => {
    const { run, requested } = await boot();
    expect(await run(MEMBER, line)).toBe(`权限不足：「command:${name}」只限 owner`);
    expect(requested).toEqual([]);
  });

  it('/shutdown、/restart：2 级成员敲的不请宿主，owner 敲的照常请', async () => {
    const { run, requested } = await boot();
    await run(MEMBER, 'shutdown');
    await run(MEMBER, 'restart');
    expect(requested).toEqual([]);
    await run(OWNER, 'shutdown');
    await run(OWNER, 'restart');
    expect(requested).toEqual(['shutdown', 'restart']);
  });

  it('/clear all：2 级成员敲的不动别的会话的历史，owner 确认后清掉', async () => {
    const { run, mem } = await boot();
    await mem.saveMessage(OTHER, { role: 'user', content: '<别的会话里的话>', timestamp: 1 });
    await run(MEMBER, 'clear all');
    expect(await mem.countHistory(OTHER)).toBe(1);
    await run(OWNER, 'clear all');
    expect(await mem.countHistory(OTHER)).toBe(0);
  });

  it('/relation cleanup all：2 级成员敲的与 owner 没确认的关系图不变，owner 确认后清空', async () => {
    const { run, mem } = await boot();
    // 每次另起一份，读到的是库里的
    const stored = () => new RelationStore(fixedRef(mem), silentLogger());
    await observePerson(stored(), 'onebot', '30002', '<名字>');
    await run(MEMBER, 'relation cleanup all');
    expect(await run(OWNER, 'relation cleanup all', false)).toBe(
      '操作已取消：/relation cleanup all 没有得到发出者确认',
    );
    expect((await stored().loadAll()).persons).toHaveLength(1);
    await run(OWNER, 'relation cleanup all');
    expect((await stored().loadAll()).persons).toHaveLength(0);
  });

  it('/profile clear nuke：2 级成员敲的档案都在，owner 确认后清空', async () => {
    const { run, mem } = await boot();
    await mem.saveMetadata(PROFILE_NS, 'onebot:30002', { facts: [], updatedAt: 1 });
    await run(MEMBER, 'profile clear nuke');
    expect(await mem.listMetadataKeys(PROFILE_NS)).toEqual(['onebot:30002']);
    await run(OWNER, 'profile clear nuke');
    expect(await mem.listMetadataKeys(PROFILE_NS)).toEqual([]);
  });
});

describe('只删发指令的人自己数据的指令谁都能用', () => {
  it('声明：/profile clear 与 /relation forget-me 都是 0 级、不确认', async () => {
    const { service } = await boot();
    expect(service.getAll().find(c => c.name === 'profile.clear')?.policy).toEqual({ level: 0, confirm: false });
    expect(service.getAll().find(c => c.name === 'relation.forget-me')?.policy).toEqual({ level: 0, confirm: false });
  });

  it('/profile clear：0 级成员删掉自己的档案，别人的不动', async () => {
    const { run, mem } = await boot();
    await mem.saveMetadata(PROFILE_NS, 'onebot:30003', { facts: [], updatedAt: 1 });
    await mem.saveMetadata(PROFILE_NS, 'onebot:30002', { facts: [], updatedAt: 1 });
    await run(STRANGER, 'profile clear');
    expect(await mem.listMetadataKeys(PROFILE_NS)).toEqual(['onebot:30002']);
  });
});
