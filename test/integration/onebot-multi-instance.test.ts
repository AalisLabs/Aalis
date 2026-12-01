import { createRequire } from 'node:module';
import { type AddressInfo, createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import {
  aggregatePlatformConnections,
  callPlatformAction,
  getPlatformSelfIdentity,
  platform,
  resolvePlatformBySession,
  sendPlatformMessage,
  sessionTypesOf,
} from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 一个 OneBot 插件装成两个实例、各带自己的机器人账号时，按会话记下的账号找到所属实例：
// 平台动作与消息发到那个实例的连接，会话管理按它给房间记下所属实例（会话列表据此分组），
// tool-onebot 的动作（当前会话记下的账号与显式 self_id）也发到账号所在的实例；不在 OneBot 会话里又不写 self_id 时，只有一个
// 已知账号才用它，多个账号时报错列出账号。会话表里预置几条旧写法 id 的房间记录（记齐了平台、账号与聊天窗口），用例按这些 id 写。
// 每个在线账号对应一个进程内在 127.0.0.1 启动的假 OneBot 实现端；「配置里写明、还没连上」的账号
// 连向一个已关闭的端口。不连任何外部服务。
// ════════════════════════════════════════════════════════════

/** 用到的 ws 服务端面（ws 是 onebot 包的依赖，test/ 解析不到它的类型） */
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

const A = `${onebotPlugin.name}:a`;
const B = `${onebotPlugin.name}:b`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error(`等待超时: ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}

/** 假 OneBot 实现端：记下收到的 action，一律回成功；发消息类回一个 message_id，供「撤回自己发的消息」 */
async function fakeImplementation(selfId: string) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(r => server.once('listening', r));
  cleanups.push(
    () =>
      new Promise<void>(r => {
        for (const c of server.clients) c.terminate();
        server.close(() => r());
      }),
  );
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  let socket: WsSocket | undefined;
  let nextMessageId = 1;
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo?: string };
      if (!req.echo) return;
      actions.push({ action: req.action, params: req.params });
      const data = req.action === 'get_login_info' ? { user_id: selfId } : { message_id: nextMessageId++ };
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
    });
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    actions,
    /** 以这个账号的身份推一个事件给适配器 */
    push: (event: Record<string, unknown>) =>
      socket?.send(JSON.stringify({ self_id: Number(selfId), time: 0, ...event })),
  };
}

/** 一个已关闭的本地端口：连上去立即被拒，连接停在未上线 */
async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(r => server.close(() => r()));
  return `ws://127.0.0.1:${port}`;
}

type Account = { self: string; online: boolean };

/** 会话表里预置的房间（旧写法 id） */
const ROOMS = [
  'onebot:111:group:1',
  'onebot:222:group:1',
  'onebot:333:private:1',
  'onebot:111:group:5',
  'onebot:222:group:5',
];

/** 按给定账号装两个 OneBot 实例（a、b）、会话管理与 tool-onebot；在线账号全部连上后返回 */
async function world(accounts: { a: Account[]; b: Account[] }) {
  const servers = new Map<string, Awaited<ReturnType<typeof fakeImplementation>>>();
  const connections = async (list: Account[]) =>
    Promise.all(
      list.map(async ({ self, online }) => {
        if (!online) return { url: await closedPortUrl(), protocol: 'v11', selfId: self };
        const server = await fakeImplementation(self);
        servers.set(self, server);
        return { url: server.url, protocol: 'v11', selfId: self };
      }),
    );

  const app = new App({ logLevel: 'error' });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, platform, sessionManager });
  host.provide.use(storage, { listRoots: () => [] } as never);
  host.provide.use(processService, {} as never);
  host.provide.use(memory, fakeMemory(Object.fromEntries(ROOMS.map(id => [id, storedRoom(id)]))) as never);
  const handlers = new Map<string, RegisteredTool['handler']>();
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);

  // 连接先备好，四个插件在同一个同步段里连着登记
  const connectionsA = await connections(accounts.a);
  const connectionsB = await connections(accounts.b);
  await Promise.all([
    app.plugin(onebotPlugin, { connections: connectionsA }, A),
    app.plugin(onebotPlugin, { connections: connectionsB }, B),
    app.plugin(sessionManagerPlugin),
    app.plugin(toolOnebot),
  ]);
  await pluginsSettled(app);
  for (const id of [A, B, sessionManagerPlugin.name, toolOnebot.name]) {
    if (app.plugins.getPlugin(id)?.state !== 'active') throw new Error(`${id} 未激活`);
  }
  const onlineCount = [...accounts.a, ...accounts.b].filter(a => a.online).length;
  await until(
    () => aggregatePlatformConnections(host.platform).filter(c => c.status === 'online').length === onlineCount,
    '在线账号全部连上',
  );

  const server = (self: string) => {
    const s = servers.get(self);
    if (!s) throw new Error(`账号 ${self} 没有假实现端`);
    return s;
  };
  /** 某个账号的实现端收到过的 action 名 */
  const actionsOf = (self: string) => server(self).actions.map(a => a.action);
  const tool = (name: string) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具 ${name} 未注册`);
    return (args: Record<string, unknown>, sessionId: string) =>
      handler(args, toolContext({ sessionId, platform: 'onebot' }));
  };
  return { host, server, actionsOf, tool, sm: () => host.sessionManager.use };
}

/** 两个实例：a 带一个在线账号，b 带一个在线账号和一个配置里写明、还没连上的账号 */
const TWO_INSTANCES = {
  a: [{ self: '111', online: true }],
  b: [
    { self: '222', online: true },
    { self: '333', online: false },
  ],
};

describe('OneBot 多实例：会话按账号路由到所属实例', () => {
  it('解析结果带出所属实例；配置里写明、连接还没上来的账号也认', async () => {
    const { host } = await world(TWO_INSTANCES);

    const owner = async (sessionId: string) => (await resolvePlatformBySession(host.platform, sessionId))?.id;
    expect(await owner('onebot:111:group:1')).toBe(A);
    expect(await owner('onebot:222:group:1')).toBe(B);
    expect(await owner('onebot:333:private:1'), '配置里写明的账号，连接没上来也归 b').toBe(B);
  });

  it('平台动作与消息发到账号所在实例的连接', async () => {
    const { host, actionsOf } = await world(TWO_INSTANCES);

    await callPlatformAction(host.platform, 'onebot:222:group:5', 'get_group_info', { group_id: 5 });
    await sendPlatformMessage(host.platform, 'onebot:222:group:5', '<文本>');

    expect(actionsOf('222')).toEqual(expect.arrayContaining(['get_group_info', 'send_group_msg']));
    expect(actionsOf('111')).not.toContain('get_group_info');
    expect(actionsOf('111')).not.toContain('send_group_msg');
  });

  it('认不出的账号：报错列出各实例已知的账号与连接状态', async () => {
    const { host } = await world(TWO_INSTANCES);

    const error = await callPlatformAction(host.platform, 'onebot:999:group:5', 'get_group_info', {}).then(
      () => undefined,
      (err: Error) => err.message,
    );

    expect(error).toContain('onebot:999:group:5');
    expect(error).toContain(`${A}: 111(online)`);
    expect(error).toMatch(new RegExp(`${B}: 222\\(online\\)、333\\((offline|connecting)\\)`));
  });

  it('机器人自身身份取账号所在实例的', async () => {
    const { host } = await world(TWO_INSTANCES);

    expect(getPlatformSelfIdentity(host.platform, 'onebot', 'onebot:222:group:5')?.selfId).toBe('222');
    expect(getPlatformSelfIdentity(host.platform, 'onebot', 'onebot:111:group:5')?.selfId).toBe('111');
  });

  it('不给会话时，只有恰好一个账号的实例回答身份：带两个账号的 b 不回；给了认不出的会话时都不回', async () => {
    const { host } = await world(TWO_INSTANCES);
    const identity = (id: string, sessionId?: string) =>
      host.platform
        .list()
        .find(entry => entry.id === id)
        ?.use.getSelfIdentity?.(sessionId);

    expect(identity(A)?.selfId).toBe('111');
    expect(identity(B)).toBeUndefined();
    expect(identity(A, 'webui:console')).toBeUndefined();
  });
});

describe('收到消息时找或建的房间：所属实例与来源字段', () => {
  it('群与私聊各记下出生平台、平台类型、多方标记、机器人账号与目标，以及所属实例；临时会话的私聊带群号，目标仍是对端', async () => {
    const { server, sm } = await world(TWO_INSTANCES);

    server('222').push({
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      user_id: 40001,
      group_id: 50001,
      message_id: 1,
      message: [{ type: 'text', data: { text: '<群消息>' } }],
      raw_message: '<群消息>',
      sender: { user_id: 40001, nickname: '<甲>' },
    });
    server('111').push({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'group',
      user_id: 40002,
      group_id: 50002,
      message_id: 2,
      message: [{ type: 'text', data: { text: '<临时会话>' } }],
      raw_message: '<临时会话>',
      sender: { user_id: 40002, nickname: '<乙>' },
    });

    const group = { platform: 'onebot', selfId: '222', type: 'group', targetId: '50001' };
    const dm = { platform: 'onebot', selfId: '111', type: 'private', targetId: '40002' };
    const recorded = (address: typeof group) => sm().findRoom(address)?.originInstance !== undefined;
    await until(() => recorded(group), 'b 的群房间收录');
    await until(() => recorded(dm), 'a 的私聊房间收录');
    expect(sm().findRoom(group)).toMatchObject({
      originInstance: B,
      originPlatform: 'onebot',
      originChat: { type: 'group', multiParty: true, selfId: '222', targetId: '50001' },
    });
    expect(sm().findRoom(dm)).toMatchObject({
      originInstance: A,
      originPlatform: 'onebot',
      originChat: { type: 'private', multiParty: false, selfId: '111', targetId: '40002' },
    });
  });

  it('适配器声明 group、private 与 channel 三个类型（显示名见 onebot-platform-hint.test.ts）', async () => {
    const { host } = await world(TWO_INSTANCES);

    for (const entry of host.platform.list()) {
      expect(sessionTypesOf(entry.use), entry.id).toMatchObject([
        { name: 'group', multiParty: true },
        { name: 'private', multiParty: false },
        { name: 'channel', multiParty: true },
      ]);
    }
  });
});

describe('tool-onebot：动作发到账号所在的实例', () => {
  it('显式 self_id 按账号路由，不看当前会话记下的账号', async () => {
    const { actionsOf, tool } = await world(TWO_INSTANCES);

    await tool('onebot_get_group_list')({ self_id: '222' }, 'onebot:111:group:5');
    expect(actionsOf('222')).toContain('get_group_list');
    expect(actionsOf('111')).not.toContain('get_group_list');
  });

  it('不在 OneBot 会话里、不写 self_id、有两个已知账号（一个离线）：报错列出两个账号，哪个实例都不发', async () => {
    const { actionsOf, tool } = await world({
      a: [{ self: '333', online: false }],
      b: [{ self: '222', online: true }],
    });

    const error = await Promise.resolve(tool('onebot_get_group_list')({}, 'session-abcd1234')).then(
      () => undefined,
      (err: Error) => err.message,
    );

    expect(error).toContain('self_id');
    expect(error).toContain('333(');
    expect(error).toContain('222(online)');
    expect(actionsOf('222')).not.toContain('get_group_list');
  });

  it('不在 OneBot 会话里、不写 self_id、只有一个已知账号：发给它', async () => {
    const { actionsOf, tool } = await world({ a: [{ self: '111', online: true }], b: [] });

    await tool('onebot_get_group_list')({}, 'session-abcd1234');

    expect(actionsOf('111')).toContain('get_group_list');
  });

  it('撤回自己发的消息：找的是发出这条消息的实例', async () => {
    const { host, actionsOf, tool } = await world(TWO_INSTANCES);
    await sendPlatformMessage(host.platform, 'onebot:222:group:5', '<文本>');

    const result = await tool('onebot_recall_self')({}, 'onebot:222:group:5');

    expect(result).toContain('已撤回');
    expect(actionsOf('222')).toContain('delete_msg');
  });

  it('自身禁言列表汇总各实例', async () => {
    const { server, tool } = await world(TWO_INSTANCES);
    const ban = (self: string, groupId: number) =>
      server(self).push({
        post_type: 'notice',
        notice_type: 'group_ban',
        sub_type: 'ban',
        user_id: Number(self),
        group_id: groupId,
        operator_id: 9,
        duration: 600,
      });
    ban('111', 6);
    ban('222', 5);

    const listed = async () =>
      (
        JSON.parse(String(await tool('onebot_list_self_mutes')({}, 'session-abcd1234'))) as {
          mutes: Array<{ selfId: string; groupId: string }>;
        }
      ).mutes.map(m => `${m.selfId}/${m.groupId}`);
    let mutes: string[] = [];
    await until(async () => {
      mutes = await listed();
      return mutes.length === 2;
    }, '两个实例的禁言都到达');

    expect(mutes.sort()).toEqual(['111/6', '222/5']);
  });

  it('同一实例的两个账号各收到同一人的好友申请与入群邀请：各按收到它的账号处理，互不覆盖', async () => {
    const { host, server, tool, sm } = await world({
      a: [
        { self: '111', online: true },
        { self: '222', online: true },
      ],
      b: [],
    });
    const requests: IncomingMessage[] = [];
    host.events.use.on('inbound:message', msg => void (msg.source === 'onebot-request' && requests.push(msg)));
    for (const self of ['111', '222']) {
      server(self).push({ post_type: 'request', request_type: 'friend', user_id: 30001, flag: `friend-${self}` });
      server(self).push({
        post_type: 'request',
        request_type: 'group',
        sub_type: 'invite',
        user_id: 30001,
        group_id: 5,
        flag: `invite-${self}`,
      });
    }
    await until(() => requests.length === 4, '四条申请到达');

    const flagOf = (self: string, action: string) =>
      server(self).actions.find(a => a.action === action && a.params.flag !== undefined)?.params.flag;
    for (const self of ['111', '222']) {
      const sessionId =
        sm().findRoom({ platform: 'onebot', selfId: self, type: 'private', targetId: '30001' })?.id ?? '';
      await tool('onebot_handle_friend_request')({ user_id: '30001', approve: true }, sessionId);
      await tool('onebot_handle_group_invite')({ user_id: '30001', group_id: '5', approve: true }, sessionId);
      expect(flagOf(self, 'set_friend_add_request')).toBe(`friend-${self}`);
      expect(flagOf(self, 'set_group_add_request')).toBe(`invite-${self}`);
    }
  });

  it('好友申请交给收到它的实例处理', async () => {
    const { server, actionsOf, tool, sm } = await world(TWO_INSTANCES);
    server('222').push({ post_type: 'request', request_type: 'friend', user_id: 30001, flag: 'f1', comment: '' });

    let result = '';
    await until(async () => {
      try {
        const room = sm().findRoom({ platform: 'onebot', selfId: '222', type: 'private', targetId: '30001' });
        if (!room) return false; // 申请还没到达：会话还没建
        result = String(await tool('onebot_handle_friend_request')({ user_id: '30001', approve: true }, room.id));
        return true;
      } catch {
        return false; // 申请还没到达：报「未找到」
      }
    }, '申请到达后处理');

    expect(result).toContain('已同意');
    expect(actionsOf('222')).toContain('set_friend_add_request');
  });
});
