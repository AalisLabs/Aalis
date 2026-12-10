import { afterEach, describe, expect, it } from 'vitest';
import { type CommandArgv, commands as commandsService } from '../../packages/api-commands/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { MEMORY_BACKENDS } from '../fixtures/memory-backends.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// /memory copy <源> <目标>：把一个记忆服务的全部内容拷到另一个，门槛同 /clear all（只有 owner、要确认）。源与目标是
// memory.list() 列出的标识；没给、给错或两个相同时回执列出可选的。回执写源的条数与比对结果；目标不空时不拷、写目标里有多少；
// 拷贝出错时写原因。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const [, openSqlite] = MEMORY_BACKENDS.find(([name]) => name === 'sqlite') ?? [];

/** 以 name 登记一个记忆服务的插件 */
const provider = (name: string, mem: MemoryService) =>
  definePlugin({
    name,
    uses: { provide },
    apply({ provide }) {
      provide.use(memory, mem);
    },
  });

/** 装 plugin-commands 与两个 sqlite 记忆服务 mem-a、mem-b（可以换掉 mem-b） */
async function world(wrapB: (mem: MemoryService) => MemoryService = mem => mem) {
  if (!openSqlite) throw new Error('没有 sqlite');
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, commands: commandsService });
  host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
  const a = (await openSqlite()).mem;
  const b = (await openSqlite()).mem;
  await app.plugins.register(provider('mem-a', a));
  await app.plugins.register(provider('mem-b', wrapB(b)));
  await app.plugins.register(commandsPlugin, {});

  const find = (name: string) => host.commands.use.getAll().find(c => c.name === name);
  async function run(...args: unknown[]): Promise<string> {
    const cmd = find('memory.copy');
    if (!cmd?.handler) throw new Error('/memory copy 未注册');
    const argv: CommandArgv = {
      session: {
        sessionId: 's-cur',
        platform: 'webui',
        userId: 'owner',
        people: [{ platform: 'webui', userId: 'owner' }],
        raw: '/memory copy',
      },
      options: {},
    };
    return String(toSource(await cmd.handler(argv, ...args)));
  }
  return { app, a, b, find, run };
}

describe('/memory copy', () => {
  it('门槛同 /clear all：只有 owner、要确认', async () => {
    const { find } = await world();
    expect(find('memory.copy')?.policy).toEqual({ level: 'owner', confirm: true });
    expect(find('memory.copy')?.policy).toEqual(find('clear.all')?.policy);
  });

  it('没给、给错或两个相同时回执列出可选的，什么都不拷', async () => {
    const { a, b, run } = await world();
    await a.saveMessage('s', { role: 'user', content: 'x', timestamp: 1 });
    const pick = '要给出源与目标两个不同的记忆服务：/memory copy <源> <目标>。可选的：mem-a, mem-b';
    expect(await run()).toBe(pick);
    expect(await run('mem-a')).toBe(pick);
    expect(await run('mem-a', 'mem-a')).toBe(pick);
    expect(await run('mem-x', 'mem-b')).toBe('没有记忆服务 mem-x。可选的：mem-a, mem-b');
    expect(await run('mem-a', 'mem-y')).toBe('没有记忆服务 mem-y。可选的：mem-a, mem-b');
    expect(await b.listSessions()).toEqual([]);
  });

  it('没有在运行的记忆服务时回执写明没有可拷的', async () => {
    const { app, run } = await world();
    await app.plugins.unload('mem-a');
    await app.plugins.unload('mem-b');
    expect(await run('mem-a', 'mem-b')).toBe('没有在运行的记忆服务，没有可拷的。');
  });

  it('拷完回执写源的条数与比对结果；目标不空时不拷，写目标里有多少', async () => {
    const { a, b, run } = await world();
    await a.saveMessage('s', { role: 'user', content: 'x', timestamp: 1 });
    await a.saveMessage('s', { role: 'user', content: 'y', timestamp: 2 });
    await a.archiveSpan('s', { count: 1, keep: [] });
    await a.saveMetadata('ns', 'k', { v: 1 });

    expect(await run('mem-a', 'mem-b')).toBe(
      [
        '已把 mem-a 拷到 mem-b。源里有 1 个会话、2 条消息（其中归档的 1 条）、1 个命名空间的 1 条元数据。',
        '比对：两边一样。',
      ].join('\n'),
    );
    expect(await b.readEntries('s', { limit: 10 })).toEqual(await a.readEntries('s', { limit: 10 }));

    expect(await run('mem-a', 'mem-b')).toBe('目标 mem-b 不是空的：有 1 个会话、1 个元数据命名空间，没有拷。');
  });

  it('比对不一样时点名第一处不一样的会话或命名空间', async () => {
    const flipped = await world(mem =>
      wrapMemory(mem, {
        appendEntries: (sessionId: string, entries: Parameters<MemoryService['appendEntries']>[1]) =>
          mem.appendEntries(
            sessionId,
            entries.map(e => ({ ...e, archived: !e.archived })),
          ),
      }),
    );
    await flipped.a.saveMessage('s', { role: 'user', content: 'x', timestamp: 1 });
    expect((await flipped.run('mem-a', 'mem-b')).split('\n')[1]).toBe(
      '比对：两边不一样，第一处在会话 s。拷贝途中源有新写入时也会这样。',
    );

    const retimed = await world(mem =>
      wrapMemory(mem, {
        commitMetadata: (ops: Parameters<MemoryService['commitMetadata']>[0]) =>
          mem.commitMetadata(ops.map(op => (op.op === 'put' ? { ...op, updatedAt: 1 } : op))),
      }),
    );
    await retimed.a.saveMetadata('ns', 'k', {});
    expect((await retimed.run('mem-a', 'mem-b')).split('\n')[1]).toBe(
      '比对：两边不一样，第一处在元数据命名空间 ns。拷贝途中源有新写入时也会这样。',
    );
  });

  it('源里读不出的元数据另起一行写明没有拷', async () => {
    const { a, run } = await world();
    await a.saveMetadata('ns', 'k', {});
    // 让源的 listMetadata 跳过一条，如同它读不出
    await a.saveMetadata('ns', 'bad', {});
    const listMetadata = a.listMetadata.bind(a);
    a.listMetadata = async namespace => (await listMetadata(namespace)).filter(entry => entry.key !== 'bad');
    expect(await run('mem-a', 'mem-b')).toBe(
      [
        '已把 mem-a 拷到 mem-b。源里有 0 个会话、0 条消息（其中归档的 0 条）、1 个命名空间的 2 条元数据。',
        '其中 1 条元数据读不出（数据损坏或不是对象），没有拷。',
        '比对：两边一样。',
      ].join('\n'),
    );
  });

  it('拷贝出错时写原因，目标里已写进的留着', async () => {
    const { a, b, run } = await world(mem =>
      wrapMemory(mem, {
        commitMetadata: async () => {
          throw new Error('磁盘满了');
        },
      }),
    );
    await a.saveMessage('s', { role: 'user', content: 'x', timestamp: 1 });
    await a.saveMetadata('ns', 'k', {});
    expect(await run('mem-a', 'mem-b')).toBe('拷贝失败：磁盘满了。目标里已写进的留着。');
    expect(await b.listSessions()).toEqual(['s']);
  });
});
