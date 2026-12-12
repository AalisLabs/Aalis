import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import { parseContentToSegments, withReply } from '../../packages/plugin-adapter-onebot/src/types.js';
import { OneBotV11 } from '../../packages/plugin-adapter-onebot/src/v11.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { provideRooms } from '../fixtures/rooms.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// v11 的 QQ 频道（实现端的扩展）：频道消息是 message_type guild、sub_type channel，频道、子频道、成员与消息的 id 都是字符串，
// 成员 id 超出 JavaScript 安全整数时照字符串原样用。适配器把它记成 channel 类型、窗口 id 是 `<频道>:<子频道>`；提及里的 id
// 是频道成员 id，按连上后经 get_guild_service_profile 取到的自己的成员 id 认出提及她的。发送走 send_guild_channel_msg，
// 实现端只收文字：提及写成「@名字」的文字，引用段不发；别的段原样交给实现端，由它拒。
// ════════════════════════════════════════════════════════════

type WsSocket = { on(event: 'message', cb: (raw: Buffer) => void): void; send(data: string): void; terminate(): void };
type WsServer = {
  on(event: 'connection', cb: (socket: WsSocket) => void): void;
  once(event: 'listening', cb: () => void): void;
  address(): AddressInfo;
  clients: Set<WsSocket>;
  close(cb: () => void): void;
};
const { WebSocketServer } = createRequire(
  new URL('../../packages/plugin-adapter-onebot/package.json', import.meta.url),
)('ws') as { WebSocketServer: new (opts: { host: string; port: number }) => WsServer };

const SELF = '10000';
/** 自己的频道成员 id：超出安全整数，按数字读会变 */
const SELF_TINY = '144115218677563300';
const GUILD = '49865416512345678';
const CHANNEL = '1234567';
const WINDOW = `${GUILD}:${CHANNEL}`;

/** 频道消息事件：发送者是成员 700「甲」 */
const channelEvent = (message: unknown[], seq = 5) => ({
  time: 0,
  post_type: 'message',
  message_type: 'guild',
  sub_type: 'channel',
  self_id: Number(SELF),
  guild_id: GUILD,
  channel_id: CHANNEL,
  user_id: '700',
  message_id: `${WINDOW}:${seq}`,
  message,
  sender: { user_id: '700', tiny_id: '700', nickname: '甲' },
});

describe('v11 频道消息的解析', () => {
  const v11 = new OneBotV11();

  it('记成 channel 类型，带频道与子频道 id、发送者的成员 id 与昵称、字符串消息 id 与引用的消息 id；提及自己的成员 id 标成自己', () => {
    const event = v11.parseMessageEvent(
      channelEvent([
        { type: 'reply', data: { id: `${WINDOW}:3` } },
        { type: 'at', data: { qq: SELF_TINY } },
        { type: 'text', data: { text: ' 看看' } },
        { type: 'at', data: { qq: '701' } },
      ]),
      SELF,
      new Map([['701', '乙']]),
      SELF_TINY,
    );
    expect(event).toMatchObject({
      selfId: SELF,
      detailType: 'channel',
      guildId: GUILD,
      channelId: CHANNEL,
      userId: '700',
      nickname: '甲',
      messageId: `${WINDOW}:5`,
      replyToMessageId: `${WINDOW}:3`,
      text: `<at self id="${SELF_TINY}">${SELF_TINY}</at> 看看<at id="701">乙</at>`,
    });
  });

  it('自己的成员 id 还没取到：提及照常写出，不标成自己；提及登录 QQ 号的也不标', () => {
    const event = v11.parseMessageEvent(
      channelEvent([
        { type: 'at', data: { qq: SELF_TINY } },
        { type: 'at', data: { qq: SELF } },
      ]),
      SELF,
    );
    expect(event?.text).toBe(`<at id="${SELF_TINY}">${SELF_TINY}</at><at id="${SELF}">${SELF}</at>`);
  });

  it('群消息照旧按登录 QQ 号认提及自己', () => {
    const event = v11.parseMessageEvent(
      {
        time: 0,
        post_type: 'message',
        message_type: 'group',
        self_id: Number(SELF),
        group_id: 20001,
        user_id: 30001,
        message: [{ type: 'at', data: { qq: SELF } }],
      },
      SELF,
      undefined,
      SELF_TINY,
    );
    expect(event?.text).toBe(`<at self id="${SELF}">${SELF}</at>`);
  });
});

describe('v11 频道消息的发送', () => {
  const build = (content: string, replyTo?: string) =>
    new OneBotV11().buildSendMessage({
      detailType: 'channel',
      targetId: WINDOW,
      segments: withReply(parseContentToSegments(content), replyTo),
    });

  it('走 send_guild_channel_msg，频道与子频道 id 照字符串给；提及写成「@名字」，没写名字的写 id；引用段不发', () => {
    expect(build('<at id="701">乙</at> 好的，<at>702</at>', `${WINDOW}:3`)).toEqual({
      action: 'send_guild_channel_msg',
      params: {
        guild_id: GUILD,
        channel_id: CHANNEL,
        message: [
          { type: 'text', data: { text: '@乙' } },
          { type: 'text', data: { text: ' 好的，' } },
          { type: 'text', data: { text: '@702' } },
        ],
      },
    });
  });

  it('图片这类段原样交给实现端', () => {
    expect(build('看<image url="https://example.com/a.png"/>').params.message).toEqual([
      { type: 'text', data: { text: '看' } },
      { type: 'image', data: { file: 'https://example.com/a.png' } },
    ]);
  });
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise(r => setTimeout(r, 10));
  }
}

/** get_guild_service_profile 的应答：对象照回，unsupported 回不支持（1404），loggedOut 回未登录（100） */
type Profile = Record<string, unknown> | 'unsupported' | 'loggedOut';

/**
 * 假实现端 + onebot 适配器（缺省 v11）。opts.profile 可以中途改；适配器取自己的账号信息排在取频道成员 id 之后，boot 等到前者就说明
 * 后者已经落定。profiles 是收到的取频道成员 id 的请求数；heartbeat 推一条这个账号的心跳；settle 推一条群消息、等它入站：它要向
 * 实现端取群信息、等到回执才交出，之前推的事件到那时都已处理完
 */
async function boot(opts: { profile: Profile; protocol?: 'v11' | 'v12' }) {
  const protocol = opts.protocol ?? 'v11';
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(r => server.once('listening', r));
  cleanups.push(
    () =>
      new Promise<void>(r => {
        for (const c of server.clients) c.terminate();
        server.close(() => r());
      }),
  );
  let socket: WsSocket | undefined;
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  let seq = 100;
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo?: string };
      actions.push({ action: req.action, params: req.params });
      if (!req.echo) return;
      const reply = (body: Record<string, unknown>) => ws.send(JSON.stringify({ ...body, echo: req.echo }));
      if (req.action === 'get_guild_service_profile') {
        const { profile } = opts;
        if (profile === 'unsupported') return reply({ status: 'failed', retcode: 1404, data: null });
        if (profile === 'loggedOut') return reply({ status: 'failed', retcode: 100, data: null });
        return reply({ status: 'ok', retcode: 0, data: profile });
      }
      const data =
        req.action === 'send_guild_channel_msg'
          ? { message_id: `${WINDOW}:${++seq}` }
          : { user_id: SELF, nickname: '她' };
      reply({ status: 'ok', retcode: 0, data });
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
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', (msg: IncomingMessage) => void inbound.push(msg));
  await app.plugins.register(memoryInMemoryPlugin, {});
  await registerNetwork(app);
  await app.plugins.register(onebotPlugin, {
    connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol, selfId: SELF }],
  });
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  const selfInfo = protocol === 'v11' ? 'get_login_info' : 'get_self_info';
  await until(() => socket !== undefined && actions.some(a => a.action === selfInfo));

  const push = async (event: Record<string, unknown>) => {
    const before = inbound.length;
    socket?.send(JSON.stringify(event));
    await until(() => inbound.length > before);
    return inbound[inbound.length - 1] as IncomingMessage;
  };
  return {
    actions,
    push,
    profiles: () => actions.filter(a => a.action === 'get_guild_service_profile').length,
    heartbeat: (online: boolean) =>
      socket?.send(
        JSON.stringify({
          time: 0,
          post_type: 'meta_event',
          meta_event_type: 'heartbeat',
          self_id: Number(SELF),
          status: { online, good: online },
        }),
      ),
    settle: () =>
      push({
        time: 0,
        post_type: 'message',
        message_type: 'group',
        self_id: Number(SELF),
        group_id: 20001,
        user_id: 30001,
        message: [{ type: 'text', data: { text: '在' } }],
      }),
    async send(msg: OutgoingMessage) {
      await host.events.use.emit('outbound:message', msg);
      return msg.delivery;
    },
  };
}

describe('v11 频道：连上之后', () => {
  it('取自己的频道成员 id，频道消息里提及它的标成自己；消息记成频道窗口，往这个窗口发的走 send_guild_channel_msg，投递结果带字符串消息 id', async () => {
    const t = await boot({ profile: { tiny_id: SELF_TINY } });
    const msg = await t.push(
      channelEvent([
        { type: 'at', data: { qq: SELF_TINY } },
        { type: 'text', data: { text: ' 在吗' } },
      ]),
    );
    expect(msg).toMatchObject({ sessionType: 'channel', groupId: WINDOW, userId: '700', messageId: `${WINDOW}:5` });
    expect(msg.content).toContain(`<at self id="${SELF_TINY}">`);

    expect(
      await t.send({ sessionId: msg.sessionId, content: '<at id="700">甲</at> 在', source: 'agent', markup: true }),
    ).toEqual({ ok: true, messageIds: [`${WINDOW}:101`] });
    expect(t.actions.filter(a => a.action === 'send_guild_channel_msg').map(a => a.params)).toEqual([
      {
        guild_id: GUILD,
        channel_id: CHANNEL,
        message: [
          { type: 'text', data: { text: '@甲' } },
          { type: 'text', data: { text: ' 在' } },
        ],
      },
    ]);
  });

  it('没取到（实现端回未登录、应答里没有 id）：同一条连接上心跳转为在线时再取；取到之后不再取', async () => {
    const opts: { profile: Profile } = { profile: 'loggedOut' };
    const t = await boot(opts);
    expect(t.profiles()).toBe(1);
    opts.profile = {};
    t.heartbeat(true);
    await until(() => t.profiles() === 2);
    await t.settle();
    opts.profile = { tiny_id: SELF_TINY };
    t.heartbeat(false);
    t.heartbeat(true);
    await until(() => t.profiles() === 3);
    await t.settle();
    t.heartbeat(false);
    t.heartbeat(true);
    await t.settle();
    expect(t.profiles()).toBe(3);
    const msg = await t.push(channelEvent([{ type: 'at', data: { qq: SELF_TINY } }]));
    expect(msg.content).toContain(`<at self id="${SELF_TINY}">`);
  });

  it('实现端不支持取频道成员 id：这条连接上不再取；频道消息照收，提及不标成自己', async () => {
    const t = await boot({ profile: 'unsupported' });
    t.heartbeat(true);
    await t.settle();
    expect(t.profiles()).toBe(1);
    const msg = await t.push(channelEvent([{ type: 'at', data: { qq: SELF_TINY } }]));
    expect(msg.sessionType).toBe('channel');
    expect(msg.content).toBe(`<at id="${SELF_TINY}">${SELF_TINY}</at>`);
  });

  it('v12 不取频道成员 id', async () => {
    const t = await boot({ profile: { tiny_id: SELF_TINY }, protocol: 'v12' });
    expect(t.profiles()).toBe(0);
  });
});
