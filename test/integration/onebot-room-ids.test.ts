import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import {
  aggregatePlatformConnections,
  getPlatformSelfIdentity,
  platform,
  resolvePlatformBySession,
} from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionHistory } from '../../packages/api-session-history/src/index.js';
import { type RoomAddress, sessionManager } from '../../packages/api-session-manager/src/index.js';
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
// QQ 的会话按会话记录收发：收到的消息与通知按平台、账号与聊天窗口找或建会话（会话管理的 openRoom），会话 id 是随机的；
// 出站、认领、取账号身份按会话记下的账号与窗口，只认根会话。两个账号在同一个群各一个会话；旧写法 id 的记录记齐了的，
// 入站找到的还是它、回复发到那个群。删了会话以后再来的消息另建一个会话；删除之前收到、还在准备的那条不交出。工具按会话
// 记录取当前会话的账号与群，按群号或 QQ 号找会话找不到时报错，平台动作按账号找实例。
// 每个在线账号对应一个进程内在 127.0.0.1 启动的假 OneBot 实现端，不连任何外部服务。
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

/** 假 OneBot 实现端：记下收到的 action；held 里的动作先不回，release 补回 */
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
  const held = new Set<string>();
  const waiting: Array<() => void> = [];
  let socket: WsSocket | undefined;
  let nextMessageId = 1;
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo?: string };
      if (!req.echo) return;
      actions.push({ action: req.action, params: req.params });
      const data = req.action === 'get_login_info' ? { user_id: selfId } : { message_id: nextMessageId++ };
      const answer = () => ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
      if (held.has(req.action)) waiting.push(answer);
      else answer();
    });
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    actions,
    hold: (action: string) => void held.add(action),
    release: () => {
      held.clear();
      for (const answer of waiting.splice(0)) answer();
    },
    /** 以这个账号的身份推一个事件给适配器 */
    push: (event: Record<string, unknown>) =>
      socket?.send(JSON.stringify({ self_id: Number(selfId), time: 0, ...event })),
  };
}

/** 账号 selfId 收到的一条群消息 */
const groupMessage = (groupId: number, text: string, messageId = 1) => ({
  post_type: 'message',
  message_type: 'group',
  sub_type: 'normal',
  user_id: 40001,
  group_id: groupId,
  message_id: messageId,
  message: [{ type: 'text', data: { text } }],
  raw_message: text,
  sender: { user_id: 40001, nickname: '<甲>' },
});

/** 两个 OneBot 实例（a 带账号 111，b 带账号 222），会话管理（stored 预置会话表）、tool-onebot 与存档的替身 */
async function world(stored: Record<string, Record<string, unknown>> = {}) {
  const servers = new Map<string, Awaited<ReturnType<typeof fakeImplementation>>>();
  const connect = async (self: string) => {
    const server = await fakeImplementation(self);
    servers.set(self, server);
    return { url: server.url, protocol: 'v11', selfId: self };
  };
  const app = new App({ logLevel: 'error' });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, platform, sessionManager });
  host.provide.use(storage, { listRoots: () => [] } as never);
  host.provide.use(processService, {} as never);
  host.provide.use(memory, fakeMemory(stored) as never);
  const notices: Array<{ sessionId: string; noticeType: string }> = [];
  host.provide.use(messageArchive, {
    archiveNotice: async (notice: { sessionId: string; noticeType: string }) => {
      notices.push(notice);
      return null;
    },
    saveMessage: async () => {},
    findByMessageId: async () => undefined,
  } as never);
  // 读历史的替身：能不能读由它按会话管理的规则判，这里只看工具找没找到会话
  host.provide.use(sessionHistory, { getHistory: async () => ({ messages: [] }) } as never);
  const handlers = new Map<string, RegisteredTool['handler']>();
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', message => void inbound.push(message));

  const [a, b] = [await connect('111'), await connect('222')];
  await Promise.all([
    app.plugin(onebotPlugin, { connections: [a] }, A),
    app.plugin(onebotPlugin, { connections: [b] }, B),
    app.plugin(sessionManagerPlugin),
    app.plugin(toolOnebot),
  ]);
  await pluginsSettled(app);
  for (const id of [A, B, sessionManagerPlugin.name, toolOnebot.name]) {
    if (app.plugins.getPlugin(id)?.state !== 'active') throw new Error(`${id} 未激活`);
  }
  await until(
    () => aggregatePlatformConnections(host.platform).filter(c => c.status === 'online').length === 2,
    '两个账号都连上',
  );
  const server = (self: string) => servers.get(self)!;
  const sm = () => host.sessionManager.use;
  const tool = (name: string) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具 ${name} 未注册`);
    return (args: Record<string, unknown>, sessionId: string) =>
      handler(args, toolContext({ sessionId, platform: 'onebot' }));
  };
  /** 发一条出站、等它的投递结果 */
  const send = async (sessionId: string, content: string) => {
    const message = { content, sessionId, platform: 'onebot', source: 'agent' as const };
    await host.events.use.emit('outbound:message', message);
    return (message as { delivery?: Promise<{ ok: boolean }> }).delivery;
  };
  /** 等交给网关的第 n 条入站（从 1 数） */
  const nth = async (n: number) => {
    await until(() => inbound.length >= n, `第 ${n} 条入站`);
    return inbound[n - 1];
  };
  return { app, host, server, sm, tool, send, nth, inbound, notices };
}

const group = (selfId: string, targetId: string): RoomAddress => ({
  platform: 'onebot',
  selfId,
  type: 'group',
  targetId,
});

describe('入站与通知按地址找或建会话', () => {
  it('群消息：会话 id 是随机的，记录里记下平台、账号与群；同一个群的下一条落在同一个会话', async () => {
    const { server, sm, nth } = await world();
    server('111').push(groupMessage(50001, '<第一条>', 1));
    const first = await nth(1);
    expect(first.sessionId).toMatch(/^session-[0-9a-f]{8}$/);
    expect(sm().getSession(first.sessionId)).toMatchObject({
      originPlatform: 'onebot',
      originChat: { type: 'group', multiParty: true, selfId: '111', targetId: '50001' },
    });
    server('111').push(groupMessage(50001, '<第二条>', 2));
    expect((await nth(2)).sessionId).toBe(first.sessionId);
  });

  it('同一个群两条消息同时到：只建一个会话', async () => {
    const { server, sm, nth } = await world();
    server('111').push(groupMessage(50001, '<一>', 1));
    server('111').push(groupMessage(50001, '<二>', 2));
    const [one, two] = [await nth(1), await nth(2)];
    expect(two.sessionId).toBe(one.sessionId);
    expect(sm().listSessions()).toHaveLength(1);
  });

  it('两个账号进同一个群：各一个会话，场所相同', async () => {
    const { server, sm, nth } = await world();
    server('111').push(groupMessage(50001, '<给 111>', 1));
    const one = await nth(1);
    server('222').push(groupMessage(50001, '<给 222>', 2));
    const two = await nth(2);
    expect(two.sessionId).not.toBe(one.sessionId);
    expect(sm().findRoom(group('222', '50001'))?.id).toBe(two.sessionId);
    expect(sm().placeOf(two.sessionId)).toEqual(sm().placeOf(one.sessionId));
  });

  it('只有通知、还没聊过天的群：照样找或建会话再入档；好友申请给申请人的私聊建会话', async () => {
    const { server, sm, notices, nth } = await world();
    server('111').push({
      post_type: 'notice',
      notice_type: 'group_increase',
      sub_type: 'approve',
      group_id: 50003,
      user_id: 40009,
      operator_id: 0,
    });
    await until(() => notices.length === 1, '通知入档');
    const room = sm().findRoom(group('111', '50003'));
    expect(room).toBeDefined();
    expect(notices[0].sessionId).toBe(room?.id);

    server('111').push({ post_type: 'request', request_type: 'friend', user_id: 30001, flag: 'f1', comment: '' });
    const request = await nth(1);
    expect(request.source).toBe('onebot-request');
    expect(request.sessionId).toBe(
      sm().findRoom({ platform: 'onebot', selfId: '111', type: 'private', targetId: '30001' })?.id,
    );
  });
});

describe('旧会话与出站', () => {
  it('旧写法 id 的记录记齐了：入站拿到的还是它，回复发到那个群', async () => {
    const LEGACY = 'onebot:111:group:20001';
    const { server, nth, send } = await world({ [LEGACY]: storedRoom(LEGACY, '<旧群>') });
    server('111').push(groupMessage(20001, '<老群的消息>'));
    expect((await nth(1)).sessionId).toBe(LEGACY);
    expect(await send(LEGACY, '<回复>')).toMatchObject({ ok: true });
    expect(server('111').actions).toContainEqual({
      action: 'send_group_msg',
      params: expect.objectContaining({ group_id: 20001 }),
    });
  });

  it('出站与认领按会话记录：发到记下的账号与群；不在表里的会话不认领；账号身份取记下的账号', async () => {
    const { host, server, nth, send } = await world();
    server('222').push(groupMessage(50001, '<消息>'));
    const room = (await nth(1)).sessionId;
    expect((await resolvePlatformBySession(host.platform, room))?.id).toBe(B);
    expect(getPlatformSelfIdentity(host.platform, 'onebot', room)?.selfId).toBe('222');
    expect(await send(room, '<回复>')).toMatchObject({ ok: true });
    expect(server('222').actions).toContainEqual({
      action: 'send_group_msg',
      params: expect.objectContaining({ group_id: 50001 }),
    });
    expect(server('111').actions.map(a => a.action)).not.toContain('send_group_msg');

    expect(await resolvePlatformBySession(host.platform, 'onebot:222:group:50001')).toBeUndefined();
  });
});

describe('删了会话以后', () => {
  it('再来的消息另建一个会话，回复发到这个群', async () => {
    const { server, sm, nth, send } = await world();
    server('111').push(groupMessage(50001, '<删之前>', 1));
    const before = (await nth(1)).sessionId;
    await sm().deleteSession(before);
    server('111').push(groupMessage(50001, '<删之后>', 2));
    const after = (await nth(2)).sessionId;
    expect(after).not.toBe(before);
    expect(sm().findRoom(group('111', '50001'))?.id).toBe(after);
    expect(await send(after, '<回复>')).toMatchObject({ ok: true });
  });

  it('删除之前收到、还在准备的那条：不交出；之后收到的落在新会话里', async () => {
    const { server, sm, nth, inbound } = await world();
    server('111').push(groupMessage(50001, '<先到>', 1));
    const before = (await nth(1)).sessionId;
    // 群名的查询先不回：这条消息停在交出之前的准备里
    server('111').hold('get_group_info');
    server('111').push(groupMessage(50001, '<准备中>', 2));
    await until(() => server('111').actions.filter(a => a.action === 'get_group_info').length === 2, '第二条在查群名');
    await sm().deleteSession(before);
    server('111').release();
    server('111').push(groupMessage(50001, '<删之后>', 3));
    const after = await nth(2);
    expect(after.content).toContain('<删之后>');
    expect(after.sessionId).not.toBe(before);
    expect(inbound.map(m => m.content).join()).not.toContain('<准备中>');
  });
});

describe('工具按会话记录与账号', () => {
  it('当前会话按记录取账号与群：在随机 id 的群会话里查群信息，发到这个群与它的账号', async () => {
    const { server, nth, tool } = await world();
    server('222').push(groupMessage(50001, '<消息>'));
    const room = (await nth(1)).sessionId;
    await tool('onebot_get_group_info')({}, room);
    expect(server('222').actions).toContainEqual({
      action: 'get_group_info',
      params: expect.objectContaining({ group_id: 50001 }),
    });
  });

  it('按群号或 QQ 号找会话：有就回它的 id；还没有会话时报错、不建', async () => {
    const { server, sm, nth, tool } = await world();
    server('111').push(groupMessage(50001, '<消息>'));
    const room = (await nth(1)).sessionId;
    const resolved = JSON.parse(
      String(await tool('onebot_resolve_session_id')({ target_type: 'group', target_id: '50001' }, room)),
    );
    expect(resolved.sessionId).toBe(room);

    const count = sm().listSessions().length;
    const missing = /还没有会话/;
    await expect(
      Promise.resolve(tool('onebot_resolve_session_id')({ target_type: 'group', target_id: '50009' }, room)),
    ).rejects.toThrow(missing);
    await expect(
      Promise.resolve(tool('onebot_get_session_history')({ target_type: 'private', target_id: '30009' }, room)),
    ).rejects.toThrow(missing);
    await expect(Promise.resolve(tool('onebot_recall_self')({ group_id: '50009' }, room))).rejects.toThrow(missing);
    expect(sm().listSessions(), '找不到时不建会话').toHaveLength(count);
  });

  it('平台动作按账号找实例：写明的 self_id 发到它所在的实例；没有实例认得的账号报错列出各实例的账号', async () => {
    const { server, nth, tool } = await world();
    server('111').push(groupMessage(50001, '<消息>'));
    const room = (await nth(1)).sessionId;
    await tool('onebot_get_group_list')({ self_id: '222' }, room);
    expect(server('222').actions.map(a => a.action)).toContain('get_group_list');
    expect(server('111').actions.map(a => a.action)).not.toContain('get_group_list');

    const error = await Promise.resolve(tool('onebot_get_group_list')({ self_id: '999' }, room)).then(
      () => undefined,
      (err: Error) => err.message,
    );
    expect(error).toContain('999');
    expect(error).toContain(`${A}: 111(online)`);
    expect(error).toContain(`${B}: 222(online)`);
  });
});
