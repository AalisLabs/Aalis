import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { getPlatformSelfIdentity, platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { provideRooms } from '../fixtures/rooms.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// v11 一条连接只对一个账号。实现端在同一条连接上换号（不断开重连）时，消息、在线心跳与取账号信息的应答报的账号会变：适配器记成
// 换号，旧号的昵称与频道成员 id 作废、按新号重取，往新号的窗口发得出去，旧号的窗口不再经这条连接发。0 是没登录、离线心跳报的账号
// 不算换号；换号之前发出、之后才回来的取账号信息与频道成员 id 不写。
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

interface Account {
  id: string;
  nickname: string;
  /** 频道成员 id：超出安全整数，照字符串用 */
  tiny: string;
}
const A: Account = { id: '10000', nickname: '甲号', tiny: '144115218677563300' };
const B: Account = { id: '20000', nickname: '乙号', tiny: '144115218677569999' };
const GUILD = '49865416512345678';
const CHANNEL = '1234567';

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

type Held = 'get_login_info' | 'get_guild_service_profile';

/**
 * 假实现端（缺省 v11，账号可以中途换，起初登录着 account，缺省 A）+ onebot 适配器，配置里写着 A（configured 为 false 时不写），
 * config 是另加的插件配置。取账号信息与频道成员 id 按收到
 * 请求时登录着的账号回，loginFails 打开时取账号信息回未登录；holdFirst 给了时那个动作的第一个请求先不回，release 才回（照收到时
 * 的账号）。boot 等到适配器发出 holdFirst 那个动作（缺省是取账号信息）才交回。group 与 channel 推一条这个账号收到的消息、等它
 * 入站：群消息要向实现端取群信息、等到回执才交出，之前推的事件到那时都已处理完。self 是适配器报的自身身份
 */
async function boot(
  opts: {
    holdFirst?: Held;
    protocol?: 'v11' | 'v12';
    account?: Account;
    configured?: false;
    config?: Record<string, unknown>;
  } = {},
) {
  const protocol = opts.protocol ?? 'v11';
  const selfInfo = protocol === 'v11' ? 'get_login_info' : 'get_self_info';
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
  let current = opts.account ?? A;
  let failLogin = false;
  let held: (() => void) | undefined;
  let holding = opts.holdFirst;
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  let seq = 100;
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo?: string };
      actions.push({ action: req.action, params: req.params });
      if (!req.echo) return;
      const account = current;
      const reply = (data: unknown) => ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
      const answer = () =>
        req.action === 'get_login_info' && failLogin
          ? ws.send(JSON.stringify({ status: 'failed', retcode: 100, data: null, echo: req.echo }))
          : req.action === 'get_login_info'
            ? reply({ user_id: Number(account.id), nickname: account.nickname })
            : req.action === 'get_self_info'
              ? reply({ user_id: account.id, user_name: account.nickname })
              : req.action === 'get_guild_service_profile'
                ? reply({ tiny_id: account.tiny })
                : reply({ message_id: ++seq });
      if (req.action === holding) {
        holding = undefined;
        held = answer;
        return;
      }
      answer();
    });
  });

  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  provideRooms(app);
  const host = app.bind({ provide, events, platform });
  host.provide.use(storage, {} as never);
  host.provide.use(processService, {} as never);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', (msg: IncomingMessage) => void inbound.push(msg));
  await app.plugins.register(memoryInMemoryPlugin, {});
  await registerNetwork(app);
  await app.plugins.register(onebotPlugin, {
    ...opts.config,
    connections: [
      {
        url: `ws://127.0.0.1:${server.address().port}`,
        protocol,
        ...(opts.configured === false ? {} : { selfId: A.id }),
      },
    ],
  });
  if (app.plugins.getPlugin(onebotPlugin.name)?.state !== 'active') throw new Error('onebot 适配器未激活');
  const first = opts.holdFirst ?? selfInfo;
  await until(() => socket !== undefined && actions.some(a => a.action === first));

  const push = async (event: Record<string, unknown>) => {
    const before = inbound.length;
    socket?.send(JSON.stringify(event));
    await until(() => inbound.length > before);
    return inbound[inbound.length - 1] as IncomingMessage;
  };
  const count = (action: string) => actions.filter(a => a.action === action).length;
  return {
    actions,
    count,
    /** 实现端那边换成这个账号登录：之后的应答按它回 */
    login(account: Account) {
      current = account;
    },
    loginFails(on: boolean) {
      failLogin = on;
    },
    release() {
      held?.();
      held = undefined;
    },
    self: () => getPlatformSelfIdentity(host.platform, 'onebot'),
    /** 原样推一个事件 */
    raw: (event: Record<string, unknown>) => socket?.send(JSON.stringify(event)),
    heartbeat: (selfId: string, online: boolean) =>
      socket?.send(
        JSON.stringify({
          time: 0,
          post_type: 'meta_event',
          meta_event_type: 'heartbeat',
          self_id: Number(selfId),
          status: { online, good: online },
        }),
      ),
    group: (selfId: string, groupId: number) =>
      push(
        protocol === 'v11'
          ? {
              time: 0,
              post_type: 'message',
              message_type: 'group',
              self_id: Number(selfId),
              group_id: groupId,
              user_id: 30001,
              message_id: ++seq,
              message: [{ type: 'text', data: { text: '在' } }],
            }
          : {
              id: `e${++seq}`,
              time: 0,
              type: 'message',
              detail_type: 'group',
              sub_type: '',
              self: { platform: 'qq', user_id: selfId },
              group_id: String(groupId),
              user_id: '30001',
              message_id: String(seq),
              message: [{ type: 'text', data: { text: '在' } }],
              alt_message: '在',
            },
      ),
    /** 频道消息：提及 tiny 这个成员 */
    channel: (selfId: string, tiny: string) =>
      push({
        time: 0,
        post_type: 'message',
        message_type: 'guild',
        sub_type: 'channel',
        self_id: Number(selfId),
        guild_id: GUILD,
        channel_id: CHANNEL,
        user_id: '700',
        message_id: `${GUILD}:${CHANNEL}:${++seq}`,
        message: [{ type: 'at', data: { qq: tiny } }],
        sender: { user_id: '700', tiny_id: '700', nickname: '甲' },
      }),
    async send(msg: OutgoingMessage) {
      await host.events.use.emit('outbound:message', msg);
      return msg.delivery;
    },
  };
}

const reply = (sessionId: string): OutgoingMessage => ({ sessionId, content: '在', source: 'agent' });

describe('v11 同一条连接上换号', () => {
  it('在线心跳报了别的账号：取新号的昵称与频道成员 id；往新号的群发得出去，提及按新号的成员 id 认；旧号的窗口不再经这条连接发', async () => {
    const t = await boot();
    await until(() => t.self()?.nickname === A.nickname);
    const old = await t.group(A.id, 20001);

    t.login(B);
    t.heartbeat(B.id, true);
    await until(() => t.self()?.nickname === B.nickname);
    expect(t.self()).toEqual({ platform: 'onebot', selfId: B.id, nickname: B.nickname });

    const msg = await t.group(B.id, 20002);
    expect(await t.send(reply(msg.sessionId))).toMatchObject({ ok: true });
    expect(t.actions.filter(a => a.action === 'send_group_msg').map(a => a.params.group_id)).toEqual([20002]);
    await until(() => t.count('get_guild_service_profile') === 2);
    expect((await t.channel(B.id, B.tiny)).content).toContain(`<at self id="${B.tiny}">`);
    expect((await t.channel(B.id, A.tiny)).content).not.toContain('<at self');

    expect((await t.send(reply(old.sessionId)))?.ok).not.toBe(true);
    expect(t.actions.filter(a => a.action === 'send_group_msg')).toHaveLength(1);
    // 连上时与换号之后各取一次，换号那次心跳不再另取
    expect([t.count('get_login_info'), t.count('get_guild_service_profile')]).toEqual([2, 2]);
  });

  it('分条发送途中换了号：剩下的几条不再经这条连接发', async () => {
    const t = await boot({
      config: { splitMessage: { enabled: true, delayPerChar: 100, maxDelay: 5000, patterns: ['。'] } },
    });
    await until(() => t.self()?.nickname === A.nickname);
    const msg = await t.group(A.id, 20001);
    const content = '第一句足够长的一段话。第二句也足够长的一段话。';
    const sending = t.send({ sessionId: msg.sessionId, content, source: 'agent', markup: true });
    await until(() => t.count('send_group_msg') === 1);
    t.login(B);
    t.heartbeat(B.id, true);
    await until(() => t.self()?.nickname === B.nickname);
    expect((await sending)?.ok).not.toBe(true);
    expect(t.count('send_group_msg')).toBe(1);
  });

  it('0、没带账号与离线心跳报的不算换号；消息报了别的账号算', async () => {
    const t = await boot();
    await until(() => t.self()?.nickname === A.nickname);
    const asked = t.count('get_login_info');
    t.heartbeat('0', true);
    t.heartbeat(B.id, false);
    t.raw({ time: 0, post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: true, good: true } });
    await t.group(A.id, 20001);
    expect(t.self()).toEqual({ platform: 'onebot', selfId: A.id, nickname: A.nickname });
    expect(t.count('get_login_info')).toBe(asked);

    t.login(B);
    await t.group(B.id, 20002);
    await until(() => t.self()?.nickname === B.nickname);
    expect(t.self()?.selfId).toBe(B.id);
  });

  it('换号之前发出的取账号信息晚到：不改回旧号，昵称照旧是新号的', async () => {
    const t = await boot({ holdFirst: 'get_login_info' });
    t.login(B);
    t.heartbeat(B.id, true);
    await until(() => t.self()?.nickname === B.nickname);
    t.release();
    await t.group(B.id, 20002);
    expect(t.self()).toEqual({ platform: 'onebot', selfId: B.id, nickname: B.nickname });
  });

  it('换号之前发出的取频道成员 id 晚到：提及照旧按新号的成员 id 认', async () => {
    const t = await boot({ holdFirst: 'get_guild_service_profile' });
    t.login(B);
    t.heartbeat(B.id, true);
    await until(() => t.self()?.nickname === B.nickname);
    t.release();
    await t.group(B.id, 20002);
    expect((await t.channel(B.id, B.tiny)).content).toContain(`<at self id="${B.tiny}">`);
    expect((await t.channel(B.id, A.tiny)).content).not.toContain('<at self');
    // 换号之前那一轮不再接着取账号信息
    expect(t.count('get_login_info')).toBe(1);
  });

  it('消息报了换号、新号的账号信息还取不到：新号的在线心跳到来时再取', async () => {
    const t = await boot();
    t.heartbeat(A.id, true);
    await until(() => t.self()?.nickname === A.nickname);
    t.loginFails(true);
    t.login(B);
    await t.group(B.id, 20002);
    await until(() => t.count('get_login_info') === 2);
    await t.group(B.id, 20002);
    expect(t.self()).toEqual({ platform: 'onebot', selfId: B.id, nickname: undefined });
    t.loginFails(false);
    t.heartbeat(B.id, true);
    await until(() => t.self()?.nickname === B.nickname);
  });

  it('配置里没写账号：取账号信息的应答记下它，不当成换号再取一遍', async () => {
    const t = await boot({ configured: false });
    await until(() => t.self()?.nickname === A.nickname);
    await t.group(A.id, 20001);
    expect(t.self()?.selfId).toBe(A.id);
    expect([t.count('get_login_info'), t.count('get_guild_service_profile')]).toEqual([1, 1]);
  });

  it('配置里没写账号、账号信息还没取到：连接事件报的账号照样记下', async () => {
    const t = await boot({ configured: false, holdFirst: 'get_login_info' });
    t.raw({
      time: 0,
      post_type: 'meta_event',
      meta_event_type: 'lifecycle',
      sub_type: 'connect',
      self_id: Number(A.id),
    });
    await until(() => t.self()?.selfId === A.id);
  });

  it('配置里写的账号与实现端登录的不同：按实现端报的记', async () => {
    const t = await boot({ account: B });
    await until(() => t.self()?.nickname === B.nickname);
    expect(t.self()?.selfId).toBe(B.id);
  });
});

describe('v12 一条连接可以带几个账号', () => {
  it('消息报了别的账号不算换号', async () => {
    const t = await boot({ protocol: 'v12' });
    await until(() => t.self()?.nickname === A.nickname);
    await t.group(B.id, 20002);
    await t.group(A.id, 20001);
    expect(t.self()).toEqual({ platform: 'onebot', selfId: A.id, nickname: A.nickname });
    expect(t.count('get_self_info')).toBe(1);
  });

  it('取账号信息的应答报的账号与配置的不同：按应答记', async () => {
    const t = await boot({ protocol: 'v12', account: B });
    await until(() => t.self()?.nickname === B.nickname);
    expect(t.self()?.selfId).toBe(B.id);
  });
});
