import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { flowControl } from '../../packages/api-flow-control/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { media, type SessionAttachmentsService, sessionAttachments } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import {
  aggregatePlatformConnections,
  getPlatformAdapters,
  getPlatformSelfIdentity,
  platform,
  resolvePlatformBySession,
} from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionHistory } from '../../packages/api-session-history/src/index.js';
import { type RoomAddress, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { A, B, until, useFakeOnebot } from '../fixtures/fake-onebot.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { accountsReady } from '../fixtures/onebot-ws.js';
import { roomsDouble, storedRoom } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { recordingLogger } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// QQ 的会话按会话记录收发：收到的消息与通知按平台、账号与聊天窗口找或建会话（会话管理的 openRoom），会话 id 是随机的；
// 新会话的记录落了盘才往里存附件、入档、交出，写不进后端的这一件放掉；会话管理不建会话时这一件放掉、记一条告警。
// 出站、认领、取账号身份按会话记下的账号与窗口，只认根会话。两个账号在同一个群各一个会话；旧写法 id 的记录记齐了的，
// 入站找到的还是它、回复发到那个群。删了会话以后再来的消息另建一个会话；删除之前收到、还在准备的那条不交出、存下的附件删掉
// （附件写到一半时删除等它写完再清），通知不入档；删除之前她发的消息在另建的会话里照样撤得回。消息里与引用的消息里的合并转发
// 存下的图算这条消息的附件：随它删掉，还在路上时清理不删。交接附件时出错的这一件不交出，存下的附件随之后的清理删掉。缺群号或
// 对端账号的撤回通知不建会话。账号在群里的禁言按群记：那里的会话删掉、另建之后照样解得掉、不记两条，另建的会话交出第一条
// 消息时流控已知禁言，前面还有没交出的也不等；会话管理建不了会话时禁言、解禁照样记下，流控里禁着的会话照样解；流控里留着
// 重启之前的禁言、这里没记着的，解禁时照样解；群里来消息时按实现端报的禁言时间恢复禁言，每个群查一次，账号重连之后再查。工具按会话记录
// 取当前会话的账号与群（只认 OneBot 的群会话），按群号或 QQ 号找会话找不到时报错；上传文件按记下的窗口类型。
// 每个在线账号对应一个进程内在 127.0.0.1 启动的假 OneBot 实现端，不连任何外部服务。
// ════════════════════════════════════════════════════════════

/** 存下的附件里第一份 PNG（元信息是同名加 .json，说明是 README.txt） */
const storedPng = (written: readonly string[]) => written.find(uri => uri.endsWith('.png'));

/** 一张 PNG 的文件头 */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);

const { cleanups, fakeImplementation } = useFakeOnebot();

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

/** 内存里的存储：holdWrites 之后的写入先不落，releaseWrites 放行；writes 记下开始写的地址，written 记下写完的 */
function gatedStorage() {
  const files: MemoryFiles = new Map();
  const inner = memoryStorage(files);
  const writes: string[] = [];
  const written: string[] = [];
  let gate: Promise<void> | undefined;
  let open = () => {};
  const storage = {
    ...inner,
    async writeFile(uri: string, data: string | Buffer) {
      writes.push(uri);
      await gate;
      await inner.writeFile(uri, data);
      written.push(uri);
    },
  };
  return {
    storage,
    files,
    writes,
    written,
    holdWrites: () => {
      gate = new Promise<void>(resolve => {
        open = resolve;
      });
    },
    releaseWrites: () => {
      gate = undefined;
      open();
    },
  };
}

/** 流控的替身：muted 记下各会话禁言到什么时候 */
function flowControlDouble() {
  const muted = new Map<string, number>();
  const isMuted = (sessionId: string) => (muted.get(sessionId) ?? 0) > Date.now();
  const service = {
    isMuted,
    isCoolingDown: () => false,
    isRateLimited: () => false,
    setMuted: (sessionId: string, durationSec: number) => {
      if (durationSec > 0) muted.set(sessionId, Date.now() + durationSec * 1000);
      else muted.delete(sessionId);
    },
  };
  return { muted, isMuted, service };
}

/**
 * 两个 OneBot 实例（a 带账号 111，b 带账号 222），会话管理（stored 预置会话表，mem 是它的记忆后端）、tool-onebot、存档与流控的
 * 替身（muted 记下流控里各会话禁言到什么时候）；存储在内存里，写入可以先挡住；warns 收告警
 */
async function world(stored: Record<string, Record<string, unknown>> = {}) {
  const servers = new Map<string, Awaited<ReturnType<typeof fakeImplementation>>>();
  const connect = async (self: string) => {
    const server = await fakeImplementation(self);
    servers.set(self, server);
    return { url: server.url, protocol: 'v11', selfId: self };
  };
  const warns: string[] = [];
  const app = new App({ logger: recordingLogger(warns) });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, platform, sessionManager });
  const store = gatedStorage();
  host.provide.use(storage, store.storage as never);
  host.provide.use(processService, {} as never);
  const mem = fakeMemory(stored);
  host.provide.use(memory, mem as never);
  const notices: Array<{ sessionId: string; noticeType: string; userId?: string }> = [];
  host.provide.use(messageArchive, {
    archiveNotice: async (notice: { sessionId: string; noticeType: string; userId?: string }) => {
      notices.push(notice);
      return null;
    },
    saveMessage: async () => {},
    findByMessageId: async () => undefined,
  } as never);
  // 读历史的替身：能不能读由它按会话管理的规则判，这里只看工具找没找到会话
  host.provide.use(sessionHistory, { getHistory: async () => ({ messages: [] }) } as never);
  const { muted, isMuted, service: flow } = flowControlDouble();
  host.provide.use(flowControl, flow);
  const handlers = new Map<string, RegisteredTool['handler']>();
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      handlers.set(tool.definition.function.name, tool.handler);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  const inbound: IncomingMessage[] = [];
  /** 每条交给网关的入站交出时，它的会话记录在不在后端里、流控里它的会话在不在禁言 */
  const filed: boolean[] = [];
  const mutedAt: boolean[] = [];
  host.events.use.on('inbound:message', message => {
    inbound.push(message);
    filed.push(mem.meta.has(message.sessionId));
    mutedAt.push(isMuted(message.sessionId));
  });

  const [a, b] = [await connect('111'), await connect('222')];
  await registerNetwork(app);
  await Promise.all([
    app.plugins.register(onebotPlugin, { connections: [a] }, A),
    app.plugins.register(onebotPlugin, { connections: [b] }, B),
    app.plugins.register(sessionManagerPlugin),
    app.plugins.register(toolOnebot),
  ]);
  await pluginsSettled(app);
  for (const id of [A, B, sessionManagerPlugin.name, toolOnebot.name]) {
    if (app.plugins.getPlugin(id)?.state !== 'active') throw new Error(`${id} 未激活`);
  }
  await until(
    () => aggregatePlatformConnections(host.platform).filter(c => c.detail?.accountConfirmed).length === 2,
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
  const send = async (sessionId: string, content: string, attachments?: OutgoingMessage['attachments']) => {
    const message: OutgoingMessage = { content, sessionId, platform: 'onebot', source: 'agent', attachments };
    await host.events.use.emit('outbound:message', message);
    return message.delivery;
  };
  /** 等交给网关的第 n 条入站（从 1 数） */
  const nth = async (n: number) => {
    await until(() => inbound.length >= n, `第 ${n} 条入站`);
    return inbound[n - 1];
  };
  return { app, host, server, sm, tool, send, nth, inbound, filed, mutedAt, muted, notices, mem, store, warns };
}

/**
 * 一个 OneBot 实例（账号 111）配会话管理的替身 rooms（用例可以换掉它的找或建）、接在存储上的会话附件服务与流控的替身
 * （muted；交出时流控里它的会话在不在禁言记在 mutedAt）；inbound 收交给网关的入站，warns 收告警，selfMutes 列出适配器记着的
 * 自禁言（账号/群号）
 */
async function withRoomsDouble() {
  const server = await fakeImplementation('111');
  const warns: string[] = [];
  const app = new App({ logger: recordingLogger(warns) });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  const host = app.bind({ provide, events, platform });
  const store = gatedStorage().storage as never;
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  host.provide.use(processService, {} as never);
  host.provide.use(memory, fakeMemory() as never);
  const rooms = roomsDouble();
  host.provide.use(sessionManager, rooms as never);
  const { muted, isMuted, service: flow } = flowControlDouble();
  host.provide.use(flowControl, flow);
  const inbound: IncomingMessage[] = [];
  const mutedAt: boolean[] = [];
  host.events.use.on('inbound:message', message => {
    inbound.push(message);
    mutedAt.push(isMuted(message.sessionId));
  });
  await registerNetwork(app);
  await app.plugins.register(onebotPlugin, { connections: [{ url: server.url, protocol: 'v11', selfId: '111' }] });
  await until(() => aggregatePlatformConnections(host.platform).some(c => c.detail?.accountConfirmed), '账号连上');
  const selfMutes = () =>
    getPlatformAdapters(host.platform).flatMap(adapter =>
      (adapter as unknown as { getSelfMutes(): Array<{ selfId: string; groupId: string }> })
        .getSelfMutes()
        .map(mute => `${mute.selfId}/${mute.groupId}`),
    );
  return { server, rooms, warns, inbound, mutedAt, muted, selfMutes };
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

describe('新会话的记录落了盘才往里写', () => {
  it('第一条交出时，后端里已有这个会话的记录（不等落盘的防抖）', async () => {
    const { server, nth, filed } = await world();
    server('111').push(groupMessage(50001, '<第一条>', 1));
    await nth(1);
    expect(filed).toEqual([true]);
  });

  it('会话记录写不进后端：这一件不交出、通知不入档，会话撤回、记告警；写得进了，同一个群的下一件另建会话照常交出', async () => {
    const { server, sm, nth, inbound, notices, mem, warns } = await world();
    const commit = mem.commitMetadata;
    let failing = true;
    mem.commitMetadata = async ops => {
      if (failing) throw new Error('<写盘失败>');
      return commit(ops);
    };
    server('111').push(groupMessage(50001, '<写不进>', 1));
    server('111').push({
      post_type: 'notice',
      notice_type: 'group_increase',
      sub_type: 'approve',
      group_id: 50003,
      user_id: 40009,
      operator_id: 0,
    });
    await until(() => warns.filter(w => w.includes('撤回') && w.includes('<写盘失败>')).length === 2, '两个会话都撤回');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(inbound).toEqual([]);
    expect(notices).toEqual([]);
    expect(sm().listSessions()).toEqual([]);

    failing = false;
    server('111').push(groupMessage(50001, '<写得进>', 2));
    const after = await nth(1);
    expect(after.content).toContain('<写得进>');
    expect(mem.meta.has(after.sessionId)).toBe(true);
    expect(
      sm()
        .listSessions()
        .map(session => session.id),
    ).toEqual([after.sessionId]);
  });

  it('会话管理不建会话（会话表没读出来，找或建抛错）：这一件放掉，记一条告警', async () => {
    const { server, rooms, warns, inbound } = await withRoomsDouble();
    vi.spyOn(rooms, 'openRoom').mockImplementation(() => {
      throw new Error('<会话表没读出来>');
    });
    server.push(groupMessage(50001, '<没有会话可落>'));
    await until(() => warns.some(w => w.includes('<会话表没读出来>')), '记一条告警');
    expect(inbound).toEqual([]);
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

  it('删除之前她在这个群发的消息：在另建的会话里照样撤得回，撤回过的不再撤（发出记录按账号与窗口记，不按会话）', async () => {
    const { server, sm, nth, send, tool } = await world();
    server('111').push(groupMessage(50001, '<删之前>', 1));
    const before = (await nth(1)).sessionId;
    server('111').reply('send_group_msg', { message_id: 777 });
    expect(await send(before, '发错的一句')).toMatchObject({ ok: true });
    await sm().deleteSession(before);
    server('111').push(groupMessage(50001, '<删之后>', 2));
    const after = (await nth(2)).sessionId;

    expect(await tool('onebot_recall_self')({}, after)).toBe('已撤回机器人发送的 1 条消息：「发错的一句」');
    expect(server('111').actions.filter(({ action }) => action === 'delete_msg')).toEqual([
      { action: 'delete_msg', params: { message_id: 777 } },
    ]);
    await expect(Promise.resolve(tool('onebot_recall_self')({}, after)), '撤回过的从记录里去掉').rejects.toThrow(
      '没有可撤回的记录',
    );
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

  it('准备期间会话被删、附件写到一半：删除等它写完再清，这一件不交出，存下的附件删掉', async () => {
    const { server, sm, nth, inbound, store } = await world();
    server('111').push(groupMessage(50001, '<先到>', 1));
    const before = (await nth(1)).sessionId;
    // 附件的写入先不落：删除开始时它还在写
    store.holdWrites();
    server('111').push({
      ...groupMessage(50001, '', 2),
      message: [{ type: 'image', data: { file: 'a.png', url: `data:image/png;base64,${PNG.toString('base64')}` } }],
    });
    await until(() => store.writes.length === 1, '附件开始写');
    const deleting = sm().deleteSession(before);
    store.releaseWrites();
    await deleting;
    await until(() => storedPng(store.written) !== undefined, '附件写下');
    const uri = storedPng(store.written) ?? '';
    await until(() => !store.files.has(uri), '附件删掉');
    server('111').push(groupMessage(50001, '<删之后>', 3));
    expect((await nth(2)).content).toContain('<删之后>');
    expect(inbound).toHaveLength(2);
  });

  it('准备期间会话被删的通知：不入档；之后的通知落在另建的会话里照常入档', async () => {
    const { server, sm, nth, notices } = await world();
    server('111').push(groupMessage(50001, '<先到>', 1));
    const before = (await nth(1)).sessionId;
    // 取入群者昵称先不回：通知停在入档之前的准备里
    server('111').hold('get_group_member_info');
    const joined = (userId: number) => ({
      post_type: 'notice',
      notice_type: 'group_increase',
      sub_type: 'approve',
      group_id: 50001,
      user_id: userId,
      operator_id: 0,
    });
    server('111').push(joined(40009));
    await until(
      () => server('111').actions.some(a => a.action === 'get_group_member_info' && a.params.user_id === 40009),
      '通知在取昵称',
    );
    await sm().deleteSession(before);
    server('111').release();
    server('111').push(joined(40010));
    await until(() => notices.some(n => n.userId === '40010'), '之后的通知入档');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(notices.map(n => n.userId)).toEqual(['40010']);
    expect(notices[0].sessionId).not.toBe(before);
    expect(notices[0].sessionId).toBe(sm().findRoom(group('111', '50001'))?.id);
  });
});

describe('合并转发里存下的图算这条消息的附件', () => {
  /** 带着合并转发 F1 的群消息的段：消息里直接带着，或引用一条带着它的消息 */
  const carrying: Record<string, unknown[]> = {
    合并转发: [{ type: 'forward', data: { id: 'F1' } }],
    引用的消息里的合并转发: [
      { type: 'reply', data: { id: 9 } },
      { type: 'text', data: { text: '<引用>' } },
    ],
  };

  /** world 加上识图（转发里的图先存下再识别，holdRecognition 之后的识别先不回）；实现端回转发 F1 与带着它的被引用的消息 */
  async function forwardWorld() {
    const w = await world();
    let recognition = Promise.resolve();
    let release = () => {};
    w.host.provide.use(media, {
      recognitionTimeoutMs: 60_000,
      describeImage: async () => {
        await recognition;
        return '<图述>';
      },
    } as never);
    const node = {
      nickname: '<丙>',
      user_id: 40003,
      content: [{ type: 'image', data: { url: `data:image/png;base64,${PNG.toString('base64')}` } }],
    };
    w.server('111').reply('get_forward_msg', { messages: [{ type: 'node', data: node }] });
    w.server('111').reply('get_msg', { message: carrying.合并转发, user_id: 40002, sender: { nickname: '<乙>' } });
    const holdRecognition = () => {
      recognition = new Promise<void>(resolve => {
        release = resolve;
      });
    };
    // 用例中途失败时也放行：停机要等排着的这一件交完
    cleanups.push(async () => release());
    return { ...w, holdRecognition, releaseRecognition: () => release() };
  }

  it.each(
    Object.entries(carrying),
  )('准备期间会话被删、%s里的图在删除的清理之后才存下：这一件不交出，存下的图删掉', async (_, segments) => {
    const { server, sm, nth, inbound, store } = await forwardWorld();
    server('111').push(groupMessage(50001, '<先到>', 1));
    const before = (await nth(1)).sessionId;
    // 取转发先不回：删除的清理跑在转发里的图存下之前
    server('111').hold('get_forward_msg');
    server('111').push({ ...groupMessage(50001, '', 2), message: segments });
    await until(() => server('111').actions.some(a => a.action === 'get_forward_msg'), '在取转发');
    await sm().deleteSession(before);
    server('111').release();
    await until(() => storedPng(store.written) !== undefined, '转发里的图写下');
    const uri = storedPng(store.written) ?? '';
    await until(() => !store.files.has(uri), '转发里的图删掉');
    server('111').push(groupMessage(50001, '<删之后>', 3));
    expect((await nth(2)).content).toContain('<删之后>');
    expect(inbound).toHaveLength(2);
  });

  it('这条消息交接完之前清这个会话的图片不删转发里存下的图，交接完了照常删', async () => {
    const { app, server, nth, store, holdRecognition, releaseRecognition } = await forwardWorld();
    server('111').push(groupMessage(50001, '<先到>', 1));
    const room = (await nth(1)).sessionId;
    // 识别先不回：这条消息存下转发里的图之后停在交出之前的准备里
    holdRecognition();
    server('111').push({ ...groupMessage(50001, '', 2), message: carrying.合并转发 });
    await until(() => storedPng(store.written) !== undefined, '转发里的图写下');
    const uri = storedPng(store.written) ?? '';
    const clear = () =>
      app
        .bind({ hooks })
        .hooks.use.run(
          'memory:clear',
          { scope: 'session', sessionId: room, types: ['image'], results: [] },
          async () => {},
        );
    await clear();
    expect(store.files.has(uri), '还在准备').toBe(true);
    releaseRecognition();
    const message = await nth(2);
    expect(message.forwards?.[0]?.content).toContain('<图述>');
    message.handedOver = Date.now();
    await clear();
    expect(store.files.has(uri), '交接完了').toBe(false);
  });
});

describe('交出之前出错', () => {
  it('交接附件时抛错：这一件不交出，已存下的附件不再算在路上，清这个会话的图片时删掉', async () => {
    const { app, host, server, nth, store, warns, inbound } = await world();
    server('111').push(groupMessage(50001, '<先到>', 1));
    const room = (await nth(1)).sessionId;
    // 另提供一个优先的会话附件服务：交接抛错，别的照转给会话管理插件提供的那一份
    const inner = app
      .bind({ sessionAttachments })
      .sessionAttachments.list()
      .find(p => p.id === sessionManagerPlugin.name)!.use;
    const failing: SessionAttachmentsService = {
      ...inner,
      receive(sessionId, origin) {
        const receipt = inner.receive(sessionId, origin);
        return {
          store: file => receipt.store(file),
          dropped: () => receipt.dropped(),
          handOver: async () => {
            throw new Error('<交接出错>');
          },
        };
      },
    };
    host.provide.use(sessionAttachments, failing, { priority: 10 });
    server('111').push({
      ...groupMessage(50001, '', 2),
      message: [{ type: 'image', data: { file: 'a.png', url: `data:image/png;base64,${PNG.toString('base64')}` } }],
    });
    await until(() => warns.some(w => w.includes('<交接出错>')), '这一件出错');
    expect(inbound).toHaveLength(1);
    const uri = storedPng(store.written) ?? '';
    expect(store.files.has(uri)).toBe(true);
    await app
      .bind({ hooks })
      .hooks.use.run(
        'memory:clear',
        { scope: 'session', sessionId: room, types: ['image'], results: [] },
        async () => {},
      );
    expect(store.files.has(uri)).toBe(false);
  });
});

describe('账号在群里被禁言：记录跟着群走，不跟着会话', () => {
  /** 账号 111 在群 50001 里被禁言 600 秒、被解禁的通知 */
  const ban = {
    post_type: 'notice',
    notice_type: 'group_ban',
    sub_type: 'ban',
    group_id: 50001,
    user_id: 111,
    duration: 600,
  };
  const lift = { ...ban, sub_type: 'lift_ban', duration: 0 };
  /** 列出的自禁言：账号/群号 */
  const listed = async (tool: (name: string) => (args: Record<string, unknown>, sessionId: string) => unknown) =>
    (
      JSON.parse(String(await tool('onebot_list_self_mutes')({}, 'zz-any'))) as {
        mutes: Array<{ selfId: string; groupId: string }>;
      }
    ).mutes.map(m => `${m.selfId}/${m.groupId}`);

  it('群里来消息时按实现端报的禁言时间恢复禁言：每个群查一次，账号重连之后下一条再查', async () => {
    const { host, server, nth, tool, muted } = await world();
    const recoveries = () =>
      server('111').actions.filter(a => a.action === 'get_group_member_info' && a.params.no_cache === true).length;
    server('111').reply('get_group_member_info', { shut_up_timestamp: 0 });
    server('111').push(groupMessage(50001, '<一>', 1));
    const room = (await nth(1)).sessionId;
    await until(() => recoveries() === 1, '查禁言');
    server('111').push(groupMessage(50001, '<二>', 2));
    await nth(2);
    expect(recoveries(), '每个群查一次').toBe(1);

    server('111').reply('get_group_member_info', { shut_up_timestamp: Math.floor(Date.now() / 1000) + 600 });
    server('111').drop();
    await until(() => server('111').connections() === 2, '账号重连', 10_000);
    await until(
      () => aggregatePlatformConnections(host.platform).filter(c => c.detail?.accountConfirmed).length === 2,
      '重连上',
    );
    await new Promise(resolve => setTimeout(resolve, 50));
    server('111').push(groupMessage(50001, '<三>', 3));
    await until(async () => (await listed(tool)).length === 1, '恢复禁言');
    expect(recoveries()).toBe(2);
    expect(muted.has(room)).toBe(true);
  });

  it('会话删掉之后解禁：解禁通知落在另建的会话里，这个群的禁言记录照样清掉', async () => {
    const { server, sm, nth, tool, notices } = await world();
    server('111').push(groupMessage(50001, '<删之前>', 1));
    const before = (await nth(1)).sessionId;
    server('111').push(ban);
    await until(async () => (await listed(tool)).length === 1, '禁言记下');
    await sm().deleteSession(before);
    server('111').push(lift);
    await until(() => notices.some(n => n.noticeType === 'group_ban' && n.sessionId !== before), '解禁通知入档');
    expect(await listed(tool)).toEqual([]);
  });

  it('会话删掉之后：另建的会话交出第一条消息时流控已知禁言；之后再被禁言一次，这个群还是一条记录；解禁后流控里也解了', async () => {
    const { server, sm, nth, tool, mutedAt, muted, notices } = await world();
    server('111').push(groupMessage(50001, '<删之前>', 1));
    const before = (await nth(1)).sessionId;
    server('111').push(ban);
    await until(() => muted.has(before), '流控记下禁言');
    await sm().deleteSession(before);
    server('111').push(groupMessage(50001, '<删之后>', 2));
    const after = (await nth(2)).sessionId;
    expect(after).not.toBe(before);
    expect(mutedAt, '交出第一条消息时流控已知禁言').toEqual([false, true]);

    server('111').push(ban);
    await until(() => notices.some(n => n.noticeType === 'group_ban' && n.sessionId === after), '再被禁言的通知入档');
    expect(await listed(tool)).toEqual(['111/50001']);
    server('111').push(lift);
    await until(async () => (await listed(tool)).length === 0, '解禁');
    expect(muted.has(after)).toBe(false);
  });

  it('会话管理建不了会话（会话表没读出来）时又被禁言、再解禁：这个群的禁言记录照样清掉，流控里禁着的会话也解了', async () => {
    const { server, rooms, warns, muted, selfMutes } = await withRoomsDouble();
    server.push(ban);
    await until(() => muted.size === 1, '流控记下禁言');
    vi.spyOn(rooms, 'openRoom').mockImplementation(() => {
      throw new Error('<会话表没读出来>');
    });
    server.push(ban);
    server.push(lift);
    await until(() => warns.filter(w => w.includes('<会话表没读出来>')).length === 2, '两件都放掉、记告警');
    expect(selfMutes()).toEqual([]);
    expect(muted.size).toBe(0);
  });

  it('被禁言时这个群前面还有没交出的：流控当场知道禁言，不等前面的交出', async () => {
    const { server, rooms, muted } = await withRoomsDouble();
    let settle = (_: boolean) => {};
    const settling = vi.spyOn(rooms, 'roomSettled').mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          settle = resolve;
        }),
    );
    server.push(groupMessage(50001, '<还在准备>'));
    await until(() => settling.mock.calls.length === 1, '前面那条在等落定');
    server.push(ban);
    await until(() => muted.size === 1, '流控记下禁言');
    settle(true);
  });

  it('会话管理建不了会话（会话表没读出来）时被禁言：这个群的禁言照样记下，之后这个群交出第一条消息时流控已知禁言', async () => {
    const { server, rooms, warns, inbound, mutedAt, selfMutes } = await withRoomsDouble();
    const opening = vi.spyOn(rooms, 'openRoom').mockImplementation(() => {
      throw new Error('<会话表没读出来>');
    });
    server.push(ban);
    await until(() => warns.some(w => w.includes('<会话表没读出来>')), '这一件放掉、记告警');
    expect(selfMutes()).toEqual(['111/50001']);
    opening.mockRestore();
    server.push(groupMessage(50001, '<读出来之后>'));
    await until(() => inbound.length === 1, '交出');
    expect(mutedAt).toEqual([true]);
  });

  it('流控里留着重启之前的禁言、这里没记着：解禁通知照样把这个群的会话解了', async () => {
    const { server, nth, muted, notices } = await world();
    server('111').push(groupMessage(50001, '<一>', 1));
    const room = (await nth(1)).sessionId;
    muted.set(room, Date.now() + 600_000);
    server('111').push(lift);
    await until(() => notices.some(n => n.noticeType === 'group_ban'), '解禁通知入档');
    expect(muted.has(room)).toBe(false);
  });
});

describe('缺字段的撤回通知', () => {
  it('群撤回缺群号、私聊撤回缺对端账号：不建会话、不入档', async () => {
    const { server, sm, notices } = await world();
    server('111').push({
      post_type: 'notice',
      notice_type: 'group_recall',
      user_id: 40001,
      operator_id: 40001,
      message_id: 7,
    });
    server('111').push({ post_type: 'notice', notice_type: 'friend_recall', message_id: 8 });
    // 之后一条齐全的通知入档：前两条已处理过
    server('111').push({
      post_type: 'notice',
      notice_type: 'group_increase',
      sub_type: 'approve',
      group_id: 50003,
      user_id: 40009,
      operator_id: 0,
    });
    await until(() => notices.some(n => n.noticeType === 'group_increase'), '齐全的通知入档');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(notices.map(n => n.noticeType)).toEqual(['group_increase']);
    expect(
      sm()
        .listSessions()
        .map(session => session.id),
    ).toEqual([sm().findRoom(group('111', '50003'))?.id]);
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

  it('另一个平台的适配器接着同一个 QQ 账号：那里的房间 onebot 不认领，群工具也不把它当成当前群', async () => {
    const { app, host, server, sm, tool } = await world();
    await app.plugins.register(
      definePlugin({
        name: 'zz-other-adapter',
        uses: { provide },
        apply: ({ provide }) => {
          provide.use(platform, {
            platform: 'zz-other',
            sessionTypes: [{ name: 'group', multiParty: true }],
            getConnections: () => [],
            sendMessage: async () => {},
            canHandle: () => false,
          } as never);
        },
      }),
    );
    const { id } = sm().openRoom({ platform: 'zz-other', selfId: '111', type: 'group', targetId: '50001' });
    expect(await sm().roomSettled(id)).toBe(true);
    expect(await resolvePlatformBySession(host.platform, id)).toBeUndefined();
    await expect(Promise.resolve(tool('onebot_get_group_info')({ self_id: '111' }, id))).rejects.toThrow(
      '未提供 group_id',
    );
    expect(server('111').actions.map(a => a.action)).not.toContain('get_group_info');
  });

  it('私聊会话里不给 group_id 调群工具：报不在群会话里，不把对方的 QQ 号当群号', async () => {
    const { server, nth, tool } = await world();
    server('111').push({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      user_id: 30001,
      message_id: 1,
      message: [{ type: 'text', data: { text: '<私聊>' } }],
      raw_message: '<私聊>',
      sender: { user_id: 30001, nickname: '<乙>' },
    });
    const room = (await nth(1)).sessionId;
    await expect(Promise.resolve(tool('onebot_get_group_info')({}, room))).rejects.toThrow('未提供 group_id');
    expect(server('111').actions.map(a => a.action)).not.toContain('get_group_info');
  });

  it('上传文件按会话记下的窗口类型：频道的会话报这种会话类型不支持文件，不当成群传', async () => {
    const { app, server, sm, send } = await world();
    await until(() => accountsReady(app), '实现端确认账号');
    const { id } = sm().openRoom({ platform: 'onebot', selfId: '111', type: 'channel', targetId: '40001:50001' });
    expect(await sm().roomSettled(id)).toBe(true);
    const delivery = await send(id, '', [{ kind: 'file', data: 'data:text/plain;base64,AA==', name: 'a.txt' }]);
    expect(delivery?.ok === false && toSource(delivery.error)).toContain('不支持文件附件');
    expect(server('111').actions.map(a => a.action)).not.toContain('upload_group_file');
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
});
