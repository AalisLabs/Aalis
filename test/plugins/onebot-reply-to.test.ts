import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import type { OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { accountsReady, untilDelivery as until, WebSocketServer } from '../fixtures/onebot-ws.js';
import { provideRooms } from '../fixtures/rooms.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 出站的回复引用（OutgoingMessage.replyTo）：onebot 只给第一条分条加引用段，v11 与 v12 各按自己的消息段写法；
// 没有 replyTo 的不加；她的回复（markup）正文里模型已经写了引用标记的，不再加第二个。投递结果带各分条的平台消息 id。
// 本地启动一个假的 OneBot 实现端记录发出的 action，发消息的 action 回一个递增的消息 id。
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const GROUP = `onebot:${SELF}:group:20001`;
const TWO_PIECES = '第一句足够长的一段话。第二句也足够长的一段话。';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 假实现端 + 开着分条（切点只有句号、不延迟）的 onebot 适配器；send 交出一条出站消息并等它投递完 */
async function boot(protocol: 'v11' | 'v12') {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(r => server.once('listening', r));
  cleanups.push(
    () =>
      new Promise<void>(r => {
        for (const c of server.clients) c.terminate();
        server.close(() => r());
      }),
  );
  const sendAction = protocol === 'v11' ? 'send_group_msg' : 'send_message';
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  let messageId = 100;
  server.on('connection', ws => {
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo?: string };
      actions.push({ action: req.action, params: req.params });
      const data = req.action === sendAction ? { message_id: ++messageId } : { user_id: SELF };
      if (req.echo) ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
    });
  });

  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  provideRooms(app);
  const host = app.bind({ provide, events });
  host.provide.use(storage, {} as never);
  host.provide.use(processService, {} as never);
  await app.plugins.register(memoryInMemoryPlugin, {});
  await registerNetwork(app);
  await app.plugins.register(onebotPlugin, {
    connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol, selfId: SELF }],
    splitMessage: { enabled: true, delayPerChar: 0, maxDelay: 0, patterns: ['。'] },
  });
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  await until(() => accountsReady(app));

  return {
    async send(msg: OutgoingMessage) {
      await host.events.use.emit('outbound:message', msg);
      const result = await msg.delivery;
      expect(result?.ok).toBe(true);
      return result;
    },
    /** 发出的各条消息的消息段 */
    sent: () =>
      actions
        .filter(a => a.action === sendAction)
        .map(a => a.params.message as Array<{ type: string; data: Record<string, unknown> }>),
  };
}

describe.each([
  ['v11' as const, { type: 'reply', data: { id: 12345 } }],
  ['v12' as const, { type: 'reply', data: { message_id: '12345' } }],
])('出站分条：%s', (protocol, reply) => {
  it('有 replyTo 时只给第一条分条加引用段', async () => {
    const t = await boot(protocol);
    await t.send({ sessionId: GROUP, content: TWO_PIECES, source: 'agent', markup: true, replyTo: '12345' });
    const sent = t.sent();
    expect(sent).toHaveLength(2);
    expect(sent[0][0]).toEqual(reply);
    expect(sent[1].some(segment => segment.type === 'reply')).toBe(false);
  });

  it('投递结果带各分条的平台消息 id，按发送顺序；不分条的正文只有一个', async () => {
    const t = await boot(protocol);
    expect(await t.send({ sessionId: GROUP, content: TWO_PIECES, source: 'agent', markup: true })).toEqual({
      ok: true,
      messageIds: ['101', '102'],
    });
    expect(await t.send({ sessionId: GROUP, content: TWO_PIECES, source: 'system' })).toEqual({
      ok: true,
      messageIds: ['103'],
    });
  });

  it('没有 replyTo 时都不加', async () => {
    const t = await boot(protocol);
    await t.send({ sessionId: GROUP, content: TWO_PIECES, source: 'agent', markup: true });
    expect(t.sent()).toHaveLength(2);
    expect(
      t
        .sent()
        .flat()
        .some(segment => segment.type === 'reply'),
    ).toBe(false);
  });
});
