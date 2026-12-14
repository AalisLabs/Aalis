import { afterEach, describe, expect, it } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import type { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';

// ════════════════════════════════════════════════════════════
// 权限管理只有 owner（防自授）：/level、/perm 的处理函数自己核这一轮的人全是 owner。指令的门槛能被权限组（`command:*` 之类的
// 放行条目）与门槛覆盖放开，守卫因此放行的组员与等级够的人到了处理函数这里照样被拒，等级与组都不动。
// ════════════════════════════════════════════════════════════

const OWNER = { platform: 'onebot', userId: '99999' };
const MEMBER = { platform: 'onebot', userId: '30000' };
const L1 = { platform: 'onebot', userId: '30001' };
const GROUP = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** MEMBER 属于放行全部指令的 helpers 组，L1 是 1 级；owner 把 /level 的门槛覆盖调到 1 级 */
async function boot() {
  const { app } = hostedApp({
    owners: [OWNER],
    authorityGroups: { helpers: ['command:*'], admins: ['tool:*'] },
    authorityOverrides: { 'command:level': { level: 1 } },
  });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, commands, authority });
  host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
  const users = {
    version: 5,
    users: { [`onebot:${MEMBER.userId}`]: { groups: ['helpers'] }, 'onebot:30001': { level: 1 } },
  };
  host.provide.use(storage, memoryStorage({ 'data:/users.json': JSON.stringify(users) }).service as never);
  await app.plugins.register(commandsPlugin, {});
  await app.plugins.register(authorityPlugin, {});
  const registry = host.commands.use as CommandRegistry;
  const manager = host.authority.use as AuthorityManager;
  /** people 在群里敲一行指令，回复取原文 */
  const run = async (people: Array<typeof OWNER>, line: string) => {
    const parsed = registry.parseCommand(`/${line}`);
    if (!parsed) throw new Error(`不是指令：${line}`);
    const [who] = people;
    const reply = await registry.run(parsed.name, {
      sessionId: GROUP,
      platform: who.platform,
      userId: who.userId,
      people,
      args: parsed.args,
      raw: parsed.raw,
    });
    return String(toSource(reply));
  };
  const record = (userId: string) => manager.listUsers().find(u => u.userId === userId);
  return { run, record };
}

describe('/level、/perm 只有这一轮的人全是 owner 才改', () => {
  it('组员（组放行 command:*）敲 /level 给自己设 100 级、敲 /perm 把自己加进 admins：都拒，等级与组不动', async () => {
    const { run, record } = await boot();
    expect(await run([MEMBER], 'level onebot:30000 100')).toBe('权限不足："command:level" 只限 owner');
    expect(await run([MEMBER], 'perm onebot:30000 helpers admins')).toBe('权限不足："command:perm" 只限 owner');
    expect(record(MEMBER.userId)).toMatchObject({ level: 0, groups: ['helpers'] });
  });

  it('门槛覆盖把 /level 调到 1 级：1 级的人敲 /level 照样拒；owner 与别人同轮敲 /level、/perm 也拒', async () => {
    const { run, record } = await boot();
    expect(await run([L1], 'level onebot:30001 9')).toBe('权限不足："command:level" 只限 owner');
    expect(await run([OWNER, MEMBER], 'level onebot:30000 -1')).toBe('权限不足："command:level" 只限 owner');
    expect(await run([OWNER, MEMBER], 'perm onebot:30000 admins')).toBe('权限不足："command:perm" 只限 owner');
    expect(record(L1.userId)?.level).toBe(1);
    expect(record(MEMBER.userId)).toMatchObject({ level: 0, groups: ['helpers'] });
  });

  it('owner 敲的照常改', async () => {
    const { run, record } = await boot();
    expect(await run([OWNER], 'level onebot:30001 -1')).toBe('已把 onebot:30001 的等级设为 -1');
    expect(await run([OWNER], 'perm onebot:30000 admins')).toBe('已设 onebot:30000 的权限组：admins');
    expect(record(L1.userId)?.level).toBe(-1);
    expect(record(MEMBER.userId)?.groups).toEqual(['admins']);
  });
});
