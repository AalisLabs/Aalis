import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { authority, hashedName } from '../../packages/api-authority/src/index.js';
import { type CommandService, commands } from '../../packages/api-commands/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { definePlugin, provide, services } from '../../packages/core/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { mkConfig, noFileStorage } from '../fixtures/authority.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 不带 alias 的 authorize 问的是「这个名字」：这个名字此刻登记着的每一条各按自己的 alias 判（带 hash 的覆盖、组条目、禁用规则与
// 不带 hash 的写法），全部过了才算过。权限页写的都是带 hash 的写法，范围外记录的裁决与工作流节点送进已有会话前的判定不带 alias，
// 照这样判才认得到页上的改动。下面的调用照搬 memory-vector 与 subagent 工作流里的写法。
// ════════════════════════════════════════════════════════════

const onebot = (id: string) => ({ platform: 'onebot', userId: id });
const recallAlias = `tool:${hashedName('memory_recall', '@aalis/plugin-memory-vector')}`;
const sendAlias = `tool:${hashedName('session_send', '@aalis/plugin-subagent')}`;

/** 登记表：能力串（不带 hash 的写法）→ 此刻登记着的各条的带 hash 的写法 */
const registered =
  (table: Record<string, string[]>) =>
  (capability: string): readonly string[] =>
    table[capability] ?? [];

const manager = (config: Record<string, unknown>, table: Record<string, string[]>) =>
  new AuthorityManager(mkConfig(config), silentLogger(), noFileStorage, registered(table));

describe('只有一条登记：与带上它的 alias 判的相同，页上的改动生效', () => {
  const recall = { 'tool:memory_recall': [recallAlias] };
  const send = { 'tool:session_send': [sendAlias] };

  it('页上把 memory_recall 的普通门槛调到 1：范围外记录的裁决按 1 级', () => {
    const m = manager({ authorityOverrides: { [recallAlias]: { level: 1 } } }, recall);
    m.setUserLevel(onebot('u1'), 1);
    expect(m.authorize([onebot('u1')], { capability: 'tool:memory_recall', level: 'owner' })).toBeNull();
    expect(m.authorize([onebot('u0')], { capability: 'tool:memory_recall', level: 'owner' })).not.toBeNull();
  });

  it('组里放行带 hash 的 memory_recall：组成员的范围外记录同样交', () => {
    const m = manager({ authorityGroups: { g: [recallAlias] } }, recall);
    m.setUserGroups(onebot('u1'), ['g']);
    expect(m.authorize([onebot('u1')], { capability: 'tool:memory_recall', level: 'owner' })).toBeNull();
  });

  it('页上把 session_send 的普通门槛调到 2：工作流节点按改过的门槛判', () => {
    const m = manager({ authorityOverrides: { [sendAlias]: { level: 2 } } }, send);
    m.setUserLevel(onebot('u2'), 2);
    expect(
      m.authorize([onebot('u2')], { capability: 'tool:session_send', level: 'owner', toolGroups: ['subagent'] }),
    ).toBeNull();
  });

  it('禁用规则写带 hash 的 session_send：owner 也拒，拒绝语写命中的写法', () => {
    const m = manager({ owners: [onebot('boss')], deniedCapabilities: [sendAlias] }, send);
    const refused = m.authorize([onebot('boss')], {
      capability: 'tool:session_send',
      level: 'owner',
      toolGroups: ['subagent'],
    });
    expect(toSource(refused)).toContain(sendAlias);
  });
});

describe('同名几条登记：每条各自判，全部过了才算过', () => {
  const A = 'tool:same_aaaaaaaa';
  const B = 'tool:same_bbbbbbbb';
  const both = { 'tool:same': [A, B] };
  const request = { capability: 'tool:same', level: 1 };

  it('只收紧其中一条：不带 alias 的不过，按那一条的门槛回；带 alias 的只看那一条', () => {
    const m = manager({ authorityOverrides: { [B]: { level: 3 } } }, both);
    m.setUserLevel(onebot('u1'), 1);
    expect(toSource(m.authorize([onebot('u1')], request))).toContain('需等级 3');
    expect(m.authorize([onebot('u1')], { ...request, alias: A })).toBeNull();
    expect(m.authorize([onebot('u1')], { ...request, alias: B })).not.toBeNull();
  });

  it('只调低其中一条：不带 alias 的照另一条的门槛判', () => {
    const m = manager({ authorityOverrides: { [A]: { level: 0 } } }, both);
    expect(m.authorize([onebot('u0')], request)).not.toBeNull();
    expect(m.authorize([onebot('u0')], { ...request, alias: A })).toBeNull();
  });

  it('组只放行其中一条、禁用规则只写其中一条：不带 alias 的都不过', () => {
    const granted = manager({ authorityGroups: { g: [A] } }, both);
    granted.setUserGroups(onebot('u0'), ['g']);
    expect(granted.authorize([onebot('u0')], request)).not.toBeNull();
    expect(granted.authorize([onebot('u0')], { ...request, alias: A })).toBeNull();

    const denied = manager({ deniedCapabilities: [B] }, both);
    denied.setUserLevel(onebot('u1'), 1);
    expect(toSource(denied.authorize([onebot('u1')], request))).toContain(B);
    expect(denied.authorize([onebot('u1')], { ...request, alias: A })).toBeNull();
  });

  it('不带 hash 的写法照样管每一条', () => {
    const m = manager({ authorityOverrides: { 'tool:same': { level: 0 } } }, both);
    expect(m.authorize([onebot('u0')], request)).toBeNull();
  });
});

describe('这个名字此刻没有登记：只按不带 hash 的写法判', () => {
  it('带 hash 的覆盖不算，不带 hash 的覆盖照算', () => {
    const m = manager({ authorityOverrides: { [recallAlias]: { level: 0 } } }, {});
    expect(m.authorize([onebot('u0')], { capability: 'tool:memory_recall', level: 'owner' })).not.toBeNull();
    const plain = manager({ authorityOverrides: { 'tool:memory_recall': { level: 0 } } }, {});
    expect(plain.authorize([onebot('u0')], { capability: 'tool:memory_recall', level: 'owner' })).toBeNull();
  });
});

describe('装上真插件：这个名字登记着的 alias 向工具服务与指令服务按名字取', () => {
  it('同名的工具与指令各有一条被收紧时不带 alias 的不过；判的时候不取全部登记的清单', async () => {
    const OPEN = { level: 0, confirm: false } as const;
    const { app } = hostedApp({
      authorityOverrides: {
        [`tool:${hashedName('same', '@zz/b')}`]: { level: 3 },
        [`command:${hashedName('grp.same', '@zz/b')}`]: { level: 3 },
      },
    });
    onTestFinished(() => app.stop());
    await registerHubs(app);
    const host = app.bind({ provide, services, authority, commands });
    host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
    host.provide.use(storage, memoryStorage().service as never);
    // 工具服务直接给注册表（插件之外构造），省掉它要的会话设置与会话管理
    const registry = makeToolRegistry(silentLogger());
    host.provide.use(tools, registry);
    await app.plugins.register(commandsPlugin, {});
    await app.plugins.register(authorityPlugin, {});
    for (const name of ['@zz/a', '@zz/b']) {
      registry.register(
        {
          policy: OPEN,
          definition: {
            type: 'function',
            function: { name: 'same', description: '', parameters: { type: 'object', properties: {} } },
          },
          handler: async () => '',
        },
        name,
        name,
      );
      await app.plugins.register(
        definePlugin({
          name,
          uses: { commands },
          apply(caps) {
            caps.commands.use.command('grp.same', '', { policy: OPEN }).action(() => '');
          },
        }),
        {},
      );
    }
    const listTools = vi.spyOn(registry, 'getAll');
    const listCommands = vi.spyOn(host.services.use.get(commands) as CommandService, 'getAll');
    const m = host.authority.use as AuthorityManager;
    m.setUserLevel(onebot('u1'), 1);
    expect(toSource(m.authorize([onebot('u1')], { capability: 'tool:same', level: 0 }))).toContain('需等级 3');
    expect(toSource(m.authorize([onebot('u1')], { capability: 'command:grp.same', level: 0 }))).toContain('需等级 3');
    expect(m.authorize([onebot('u1')], { capability: 'setting:zz/k', level: 1 })).toBeNull();
    expect(listTools).not.toHaveBeenCalled();
    expect(listCommands).not.toHaveBeenCalled();
  });
});
