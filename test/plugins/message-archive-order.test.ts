import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import archivePlugin from '../../packages/plugin-message-archive/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const room = 'session-00000001';
const msg = (content: string): IncomingMessage => ({ sessionId: room, platform: 'onebot', content });
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, events, memory, messageArchive });
  await app.plugins.register(memoryPlugin);
  const inner = host.services.use.get(memory) as MemoryService;
  let retired = false;
  host.provide.use(sessionManager, { isRetired: () => retired, getSession: () => undefined } as never);
  await app.plugins.register(archivePlugin);
  return {
    app,
    host,
    inner,
    archive: host.messageArchive.use,
    retire: async () => {
      retired = true;
      await host.events.use.emit('session:deleted', room);
      await inner.clearSession(room);
    },
    history: async () => (await inner.getFullHistory(room)).map(m => m.content),
  };
}

it.each(['getFullHistory', 'getMessagesBySessionRange'] as const)('等 %s 时会话被删除，历史应保持为空', async key => {
  const { host, inner, archive, retire, history } = await setup();
  const entered = deferred();
  const gate = deferred();
  host.provide.use(
    memory,
    wrapMemory(inner, {
      [key]: async (...args: [string, number, number]) => {
        entered.resolve();
        await gate.promise;
        return key === 'getFullHistory'
          ? inner.getFullHistory(args[0], args[1])
          : inner.getMessagesBySessionRange(...args);
      },
    }),
    { priority: 100 },
  );
  const done =
    key === 'getFullHistory'
      ? archive.recordArrival(msg('实时'))
      : archive.backfillIncoming!(room, [{ message: msg('补记'), at: 1000 }]);
  await entered.promise;
  await retire();
  gate.resolve();
  await done;
  expect(await history()).toEqual([]);
});

it('识别没新增描述，等待期间清掉原消息后不应再发已归档', async () => {
  const { inner, host, archive, history } = await setup();
  const gate = deferred();
  const archived: string[] = [];
  host.events.use.on(
    'inbound:message:archived',
    ({ archivedMessage }) => void archived.push(archivedMessage.content ?? ''),
  );
  host.provide.use(media, {
    processMessage: async () => {
      await gate.promise;
      return { total: 1, successCount: 0 };
    },
  } as never);
  await archive.archiveIncoming({ ...msg('已清掉'), attachments: [{ kind: 'file', data: '', name: 'a.txt' }] });
  await inner.clearSession(room);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(await history()).toEqual([]);
  expect(archived).toEqual([]);
});

it('入站定稿后清除历史，补记仍可占用原时间戳', async () => {
  const { inner, archive } = await setup();
  const incoming = msg('实时');
  await archive.recordArrival(incoming);
  await archive.archiveIncoming(incoming);
  await inner.clearSession(room);
  await archive.backfillIncoming!(room, [{ message: msg('补记'), at: incoming.recordedAt! }]);
  expect((await inner.getFullHistory(room)).map(m => m.timestamp)).toEqual([incoming.recordedAt]);
});

it.each(['本次激活', '重载存档后'])('%s 清掉历史再补记，仍避开待定稿的时间戳', async when => {
  const { app, inner, host, archive, history } = await setup();
  const old = msg('原消息');
  await archive.recordArrival(old);
  await inner.clearSession(room);
  if (when === '重载存档后') expect(await app.plugins.reload(archivePlugin.name)).toBe(true);
  await host.messageArchive.use.backfillIncoming!(room, [{ message: msg('补来的消息'), at: old.recordedAt! }]);
  await host.messageArchive.use.archiveIncoming(old, { turnId: 't1', entry: 'opened' });
  expect(await history()).toEqual(['原消息', '补来的消息']);
});

it.each([
  ['重载', async () => archivePlugin],
  [
    '换上新代码（模块另起一份）',
    async () => {
      const updated = '../../packages/plugin-message-archive/src/index.js?updated';
      return (await vi.importActual<{ default: typeof archivePlugin }>(updated)).default;
    },
  ],
])('一到就记下的在存档%s之后定了稿：那条消息被回收时，不放掉后来占着同一个时间戳的补记', async (_how, code) => {
  const { app, inner, host } = await setup();
  const gate = deferred();
  const started = deferred();
  // 消息只在这个函数里引用着：留在用例的帧上会被当成仍可达
  const settle = async () => {
    const incoming = msg('实时');
    await host.messageArchive.use.recordArrival(incoming);
    expect(await app.plugins.reload(archivePlugin.name, { definition: await code() })).toBe(true);
    await host.messageArchive.use.archiveIncoming(incoming);
    return incoming.recordedAt!;
  };
  const at = await settle();
  await inner.clearSession(room);
  host.provide.use(media, {
    processMessage: async (message: IncomingMessage) => {
      started.resolve();
      await gate.promise;
      message._attachmentDescriptions = ['<图片描述>'];
      return { total: 1, successCount: 1 };
    },
  } as never);
  await host.messageArchive.use.backfillIncoming!(room, [
    { message: { ...msg('补记'), attachments: [{ kind: 'image', data: 'data:/a.png' }] }, at },
  ]);
  await started.promise;
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  for (let i = 0; i < 3; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    gc();
  }
  await new Promise(resolve => setTimeout(resolve, 10));
  gate.resolve();
  await vi.waitFor(async () => {
    const [stored] = await inner.getFullHistory(room);
    expect(stored).toMatchObject({ timestamp: at, content: expect.stringContaining('<图片描述>') });
  });
});

it('补记识别在途时换了记忆提供者，不能按相同时间戳改另一家的历史', async () => {
  const a = await setup();
  const b = await setup();
  const gate = deferred();
  const started = deferred();
  a.host.provide.use(media, {
    processMessage: async (message: IncomingMessage) => {
      started.resolve();
      await gate.promise;
      message._attachmentDescriptions = ['图片描述'];
      return { total: 1, successCount: 1 };
    },
  } as never);
  await b.inner.saveMessage(room, { role: 'user', timestamp: 1000, content: '乙的旧消息' });
  await a.archive.backfillIncoming!(room, [
    { message: { ...msg('甲的图片'), attachments: [{ kind: 'image', data: 'data:/a.png' }] }, at: 1000 },
  ]);
  await started.promise;
  a.host.provide.use(memory, b.inner, { priority: 100 });
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(await b.history()).toEqual(['乙的旧消息']);
  expect(await a.history()).toEqual(['甲的图片\n[图片 | ref:data:/a.png] 图片描述']);
});

it('存档停用后不等无视信号的识别，也不采纳过期描述', async () => {
  const a = await setup();
  const gate = deferred<string>();
  const started = deferred<AbortSignal>();
  const rewrites: string[] = [];
  a.host.provide.use(
    memory,
    wrapMemory(a.inner, {
      replaceMessageAt: async (...args: Parameters<MemoryService['replaceMessageAt']>) => {
        rewrites.push(args[2]);
        return a.inner.replaceMessageAt(...args);
      },
    }),
    { priority: 100 },
  );
  a.host.provide.use(media, {
    describeImage: async (_url: string, opts: { signal: AbortSignal }) => {
      started.resolve(opts.signal);
      return gate.promise;
    },
  } as never);
  await a.archive.recordOutbound({
    sessionId: room,
    platform: 'onebot',
    content: '',
    source: 'agent',
    attachments: [{ kind: 'image', data: 'https://example.invalid/a.png' }],
  });
  const signal = await started.promise;
  let stopped = false;
  const done = apps
    .pop()!
    .stop()
    .then(() => {
      stopped = true;
    });
  await new Promise(resolve => setTimeout(resolve, 50));
  const before = { stopped, aborted: signal.aborted };
  gate.resolve('迟来的描述');
  await done;
  expect({ ...before, rewrites }).toEqual({ stopped: true, aborted: true, rewrites: [] });
});

it('部分补记失败后，没有排入识别的条目不再占住时间戳', async () => {
  const { host, archive, inner } = await setup();
  const off = host.provide.use(
    memory,
    wrapMemory(inner, {
      saveMessage: async (...[session, row]: Parameters<MemoryService['saveMessage']>) => {
        if (row.timestamp === 1001) throw new Error('写入失败');
        return inner.saveMessage(session, row);
      },
    }),
    { priority: 100 },
  );
  const image = { ...msg('图片'), attachments: [{ kind: 'image' as const, data: 'data:/a.png' }] };
  await expect(
    archive.backfillIncoming!(room, [
      { message: image, at: 1000 },
      { message: msg('另一条'), at: 1001 },
    ]),
  ).rejects.toThrow('写入失败');
  off();
  await inner.clearSession(room);
  await archive.backfillIncoming!(room, [{ message: msg('补记'), at: 1000 }]);
  expect((await inner.getFullHistory(room)).map(row => row.timestamp)).toEqual([1000]);
});

it.each(['原位定稿', '清空后原位补记'])('%s和补描述都用到达时的记忆提供者', async mode => {
  const a = await setup();
  const b = await setup();
  const gate = deferred();
  a.host.provide.use(media, {
    processMessage: async (message: IncomingMessage) => {
      await gate.promise;
      message._attachmentDescriptions = ['花'];
      return { total: 1, successCount: 1 };
    },
  } as never);
  const incoming = msg('到达');
  incoming.attachments = [{ kind: 'image', data: 'data:/flower.png' }];
  await a.archive.recordArrival(incoming);
  const timestamp = incoming.recordedAt;
  if (mode === '清空后原位补记') await a.inner.clearSession(room);
  await b.inner.saveMessage(room, { timestamp, role: 'assistant', content: '乙' });
  a.host.provide.use(memory, b.inner, { priority: 100 });
  try {
    await a.archive.archiveIncoming({ ...incoming, content: '定稿' }, { turnId: 't1', entry: 'opened' });
    expect(await b.history()).toEqual(['乙']);
    expect(await a.history()).toEqual(['定稿\n[图片 | ref:data:/flower.png]']);
  } finally {
    gate.resolve();
  }
  await new Promise(resolve => setImmediate(resolve));
  expect(await b.history()).toEqual(['乙']);
  expect(await a.inner.getFullHistory(room)).toMatchObject([
    { content: '定稿\n[图片 | ref:data:/flower.png] 花', timestamp },
  ]);
});

it('到达时的记忆提供者撤回后，定稿报错，不在同名的新登记里补写', async () => {
  const a = await setup();
  const b = await setup();
  const off = a.host.provide.use(memory, b.inner, { priority: 100 });
  const incoming = msg('到达');
  await a.archive.recordArrival(incoming);
  off();
  a.host.provide.use(memory, a.inner, { priority: 100 });
  await expect(a.archive.archiveIncoming({ ...incoming, content: '定稿' })).rejects.toMatchObject({
    name: 'ServiceUnavailableError',
  });
  expect(await a.history()).toEqual([]);
  expect(await b.history()).toEqual(['到达']);
});
