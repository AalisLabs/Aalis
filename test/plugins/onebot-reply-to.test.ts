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
import { accountsReady, startOneBotServer, untilDelivery as until } from '../fixtures/onebot-ws.js';
import { provideRooms } from '../fixtures/rooms.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 出站的回复引用（OutgoingMessage.replyTo）：onebot 只给第一条分条加引用段，v11 与 v12 各按自己的消息段写法；
// 没有 replyTo 的不加；她的回复（markup）正文里模型已经写了引用标记的，不再加第二个。正文里写了几个引用标记的，一条消息只引用
// 一条，从第二个起各另起一条，没开分条的也一样。投递结果带各分条的平台消息 id。
// 本地启动一个假的 OneBot 实现端记录发出的 action，发消息的 action 回一个递增的消息 id。
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const GROUP = `onebot:${SELF}:group:20001`;
const TWO_PIECES = '第一句足够长的一段话。第二句也足够长的一段话。';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 假实现端 + 缺省开着分条（切点只有句号、不延迟）的 onebot 适配器；send 交出一条出站消息并等它投递完 */
async function boot(protocol: 'v11' | 'v12', split = true) {
  const server = await startOneBotServer(cleanups);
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
    splitMessage: { enabled: split, delayPerChar: 0, maxDelay: 0, patterns: ['。'] },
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

  it.each([true, false])('一条消息只引用一条：正文里的引用标记从第二个起各另起一条（分条开着：%s）', async split => {
    const t = await boot(protocol, split);
    const quote = (id: number) => ({ ...reply, data: protocol === 'v11' ? { id } : { message_id: String(id) } });
    const words = (text: string) => ({ type: 'text', data: { text } });
    const say = (content: string) => t.send({ sessionId: GROUP, content, source: 'agent', markup: true });
    await say("<reply id='501'/>可以\n<reply id=\"502\"/>不行<at id='30003'>丙</at>");
    const at = t.sent()[1].at(-1);
    expect(at?.type).toBe(protocol === 'v11' ? 'at' : 'mention');
    // 连着写的两个留离正文近的；标记前面有话的不拆；末尾只有标记的一条没有字，不发
    await say('<reply id="503"/><reply id="504"/>都行');
    await say('先说一句<reply id="505"/>再说<reply id="506"/>');
    expect(t.sent()).toEqual([
      [quote(501), words('可以')],
      [quote(502), words('不行'), at],
      [quote(504), words('都行')],
      [words('先说一句'), quote(505), words('再说')],
    ]);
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
