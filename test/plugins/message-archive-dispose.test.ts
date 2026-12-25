import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import type { OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 消息归档停用时，清理等本插件自己发起的后台写（送达之后记出站、她发的网址图片补描述）落定：已经开始的写入写完，
// 停用落定之后不再有写入。记忆后端的指定写入卡在一道闸上，用例
// 放行；order 记下写入开始、写完与停用落定的先后。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const URL = 'https://example.invalid/cat.png';

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

async function boot(gated: 'saveMessage' | 'replaceMessageAt' | 'getMessagesBySessionRange') {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks });
  await app.plugins.register(memoryInMemoryPlugin);
  host.provide.use(media, {
    describeImage: async () => '一只橘猫',
  } as never);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  // 记忆后端的这一种操作第一次卡在闸上
  const order: string[] = [];
  const gate = deferred<void>();
  let reached = false;
  const provider = app.bind({ services }).services.use.get(memory) as unknown as Record<
    typeof gated,
    (...args: unknown[]) => Promise<unknown>
  >;
  const write = provider[gated].bind(provider);
  vi.spyOn(provider, gated).mockImplementation((async (...args: unknown[]) => {
    order.push('写入开始');
    if (!reached) {
      reached = true;
      await gate.promise;
    }
    const result = await write(...args);
    order.push('写完');
    return result;
  }) as never);
  /** 停用：写入到了闸上再放行，停用落定时记下 */
  const disableWhileGated = async () => {
    await vi.waitFor(() => expect(reached).toBe(true));
    const disabled = accepted(app.plugins.disable(messageArchivePlugin.name)).then(() => {
      order.push('停用落定');
    });
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await disabled;
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  return { app, host, order, disableWhileGated };
}

const delivered = (): OutgoingMessage => ({
  sessionId: ROOM,
  platform: 'onebot',
  content: '',
  source: 'agent',
  attachments: [{ kind: 'image', data: URL, ref: URL }],
});

describe('消息归档停用时等在途的后台写', () => {
  it('送达之后记出站的写入途中停用：停用等写完才落定，之后不再有写入', async () => {
    const t = await boot('saveMessage');
    await t.host.events.use.emit('outbound:delivered', delivered());
    await t.disableWhileGated();
    expect(t.order).toContain('写完');
    expect(t.order.at(-1)).toBe('停用落定');
  });

  it('补描述已开始写回时停用，停用等写完才落定，之后不再有写入', async () => {
    const t = await boot('replaceMessageAt');
    await t.host.events.use.emit('outbound:delivered', delivered());
    await t.disableWhileGated();
    expect(t.order).toContain('写完');
    expect(t.order.at(-1)).toBe('停用落定');
  });
});

it.each([false, true])('停用存档等已认领的子会话出站写完全部附件，正文写入失败为 %s', async fails => {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  const host = app.bind({ provide, events, memory, services });
  if (fails) vi.spyOn(host.services.use.get(memory)!, 'saveMessage').mockRejectedValueOnce(new Error('正文写入失败'));
  host.provide.use(sessionManager, sessionTableManager([{ id: ROOM, parentId: 'parent' }]));
  await app.plugins.register(messageArchivePlugin);
  const gate = deferred();
  host.events.use.on('message-archive:written', () => gate.promise);
  const msg: OutgoingMessage = {
    sessionId: ROOM,
    platform: 'onebot',
    source: 'system',
    content: '正文',
    attachments: ['a.txt', 'b.txt'].map(name => ({ kind: 'file', data: `attachments:/s/${name}`, name })),
  };
  await host.events.use.emit('outbound:message', msg);
  const history = () => host.memory.use.getFullHistory(ROOM);
  await vi.waitFor(async () => expect(await history()).toHaveLength(1));
  const stopped = accepted(app.plugins.disable(messageArchivePlugin.name)).then(history);
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const files = ['[文件: a.txt | ref:attachments:/s/a.txt]', '[文件: b.txt | ref:attachments:/s/b.txt]'];
  expect((await stopped).map(row => row.content)).toEqual(fails ? files : ['正文', ...files]);
  expect(await msg.delivery).toMatchObject({ ok: !fails });
});

it('停用存档等已认领的子会话出站通知完再落定，照样算送达', async () => {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  const host = app.bind({ provide, events });
  host.provide.use(sessionManager, sessionTableManager([{ id: ROOM, parentId: 'parent' }]));
  await app.plugins.register(messageArchivePlugin);
  const [heard, gate] = [deferred(), deferred()];
  host.events.use.on('assistant:message:archived', () => {
    heard.resolve();
    return gate.promise;
  });
  const msg: OutgoingMessage = {
    sessionId: ROOM,
    platform: 'onebot',
    source: 'agent',
    content: '',
    attachments: [{ kind: 'file', data: 'attachments:/s/a.txt', name: 'a.txt' }],
  };
  await host.events.use.emit('outbound:message', msg);
  await heard.promise;
  let stopped = false;
  const disabled = accepted(app.plugins.disable(messageArchivePlugin.name)).then(() => {
    stopped = true;
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(stopped).toBe(false);
  gate.resolve();
  await disabled;
  expect(await msg.delivery).toMatchObject({ ok: true });
});
