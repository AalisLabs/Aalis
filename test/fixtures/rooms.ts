import { expect, vi } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway, windowKey } from '../../packages/api-gateway/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import { type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import {
  accessOf,
  type RoomAddress,
  type SessionInfo,
  type SessionManagerService,
  sessionKind,
  sessionManager,
} from '../../packages/api-session-manager/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { sessionAttachmentsOver } from './session-attachments.js';

// ════════════════════════════════════════════════════════════
// IM 房间的测试件。房间只由会话管理按地址找或建（openRoom）建档，会话 id 是随机的；按 id 建档（ensureSession）建不出房间。
// 用例经找或建开房间（与生产路径相同），或把记齐了来源字段的记录预置进会话表（升级前的房间就是这样，id 用旧写法）。
// 地址写成 `<平台>:<机器人账号>:<类型名>:<目标>` 的简写，预置的记录也拿它当 id，测试件按它拆出地址与消息上的字段。
// ════════════════════════════════════════════════════════════

/** 以插件实例提供一个平台适配器：解析结果里的实例 id 就是插件名 */
export const adapterPlugin = (name: string, adapter: Partial<PlatformAdapter>) =>
  definePlugin({
    name,
    uses: { provide },
    apply: ({ provide }) => {
      provide.use(platform, { getConnections: () => [], sendMessage: async () => {}, ...adapter } as never);
    },
  });

/** 地址的简写拆出的平台、机器人账号、类型名与目标 */
function parse(spec: string) {
  const [platform = '', selfId = '', sessionType = '', ...target] = spec.split(':');
  return { platform, selfId, sessionType, targetId: target.join(':') };
}

/** 地址的简写 `<平台>:<机器人账号>:<类型名>:<目标>` 拆出的房间地址 */
export function roomAddress(spec: string): RoomAddress {
  const { platform, selfId, sessionType, targetId } = parse(spec);
  return { platform, selfId, type: sessionType, targetId };
}

/** 房间 sessionId 出生平台的一条原生入站，地址按简写 spec：private 带对端账号与昵称，其余类型带群号与群名；name 缺省时不带名字 */
function nativeInbound(sessionId: string, spec: string, name?: string): IncomingMessage {
  const { platform, selfId, sessionType, targetId } = parse(spec);
  return {
    content: '<占位>',
    sessionId,
    platform,
    selfId,
    sessionType,
    ...(sessionType === 'private' ? { userId: targetId, nickname: name } : { groupId: targetId, groupName: name }),
  };
}

/**
 * 经会话管理按地址找或建房间，等建档落定（session:created、窗口的场所记录与所属实例），交回会话 id。给了名字时由一条出生
 * 平台的原生入站补上：private 取对端昵称，其余类型取群名（与入站补名同一条路）
 */
export async function openRoom(
  sm: Pick<SessionManagerService, 'openRoom' | 'recordInbound'>,
  spec: string,
  name?: string,
): Promise<string> {
  const { id } = sm.openRoom(roomAddress(spec));
  await sm.recordInbound(nativeInbound(id, spec, name));
  await new Promise<void>(resolve => setImmediate(resolve));
  return id;
}

/**
 * 会话表里预置的房间（旧写法 id）收到一条它出生平台的原生入站，经会话管理收录：记下所属实例，等它落定（只让出一次事件循环，
 * 不经定时器）
 */
export async function roomInbound(sm: Pick<SessionManagerService, 'recordInbound'>, sessionId: string): Promise<void> {
  await sm.recordInbound(nativeInbound(sessionId, sessionId));
  await new Promise<void>(resolve => setImmediate(resolve));
}

/** 会话管理里这个地址的房间的 id：没有时抛错 */
export function roomOf(sm: Pick<SessionManagerService, 'findRoom'>, spec: string): string {
  const room = sm.findRoom(roomAddress(spec));
  if (!room) throw new Error(`没有房间：${spec}`);
  return room.id;
}

/**
 * 会话表里一条房间记录，id 用旧写法（地址的简写），记齐了来源字段：与 OneBot 的声明相同（private 为一对一，其余类型为
 * 多方），供预置会话表。要固定 id 的用例预置它，不经找或建
 */
export function storedRoom(sessionId: string, name?: string): Record<string, unknown> {
  const { platform, selfId, sessionType, targetId } = parse(sessionId);
  return {
    id: sessionId,
    ...(name === undefined ? {} : { name }),
    children: [],
    status: 'waiting',
    createdAt: 0,
    updatedAt: 0,
    originPlatform: platform,
    originChat: { type: sessionType, multiParty: sessionType !== 'private', selfId, targetId },
  };
}

/**
 * session-manager 替身回的会话档：旧写法的房间 id（四段）带上建档时记下的出生平台与聊天窗口（与预置会话表的
 * {@link storedRoom} 相同），种类按父会话与出生平台推出，与参考实现同一口径
 */
export function sessionInfoOf(id: string, parentId?: string): SessionInfo {
  const { originPlatform, originChat } =
    parentId === undefined && id.split(':').length >= 4
      ? storedRoom(id)
      : { originPlatform: undefined, originChat: undefined };
  const info = {
    id,
    name: id,
    parentId,
    children: [],
    status: 'active' as const,
    createdAt: 0,
    updatedAt: 0,
    ...(originPlatform === undefined
      ? {}
      : { originPlatform: originPlatform as string, originChat: originChat as SessionInfo['originChat'] }),
  };
  return { ...info, kind: sessionKind(info) };
}

/**
 * 把房间（旧写法 id → 名字）预置进记忆后端：会话表里的房间记录，与它们所在窗口的场所记录（同一窗口一条，显示名取
 * 先列的那个房间的名字，没有名字时为场所键，与房间建档时建的一样）。要在会话管理读表之前调用
 */
export async function seedRooms(
  memory: Pick<MemoryService, 'commitMetadata'>,
  rooms: Record<string, string | undefined>,
) {
  const windows = new Map<string, Record<string, unknown>>();
  for (const [id, name] of Object.entries(rooms)) {
    const { platform, sessionType, targetId } = parse(id);
    const key = windowKey({ platform, type: sessionType, targetId });
    if (!windows.has(key)) windows.set(key, { key, kind: 'window', name: name ?? key, createdAt: 0, updatedAt: 0 });
  }
  await memory.commitMetadata([
    ...Object.entries(rooms).map(([id, name]) => ({
      op: 'put' as const,
      namespace: 'sessions',
      key: id,
      data: storedRoom(id, name),
    })),
    ...[...windows].map(([key, data]) => ({ op: 'put' as const, namespace: 'places', key, data })),
  ]);
}

/**
 * 在房间里发指令、拿回执：执行守卫一律放行（/clear 要确认，没有权限插件的守卫时拒绝执行），等 /clear 挂上（指令经归属表挂上，
 * 比激活晚一拍，先发的会落到「没有 agent 服务」），收这个平台的出站。返回的函数发一条指令，等到它的回执交出
 */
export async function roomCommands(
  app: App,
  room: string,
  platform: string,
): Promise<(content: string) => Promise<OutgoingMessage['content']>> {
  const host = app.bind({ events, commands, gateway });
  host.commands.use.setExecutionGuard(async () => ({ ok: true }));
  await vi.waitFor(() => expect(host.commands.use.aliasesOf('clear')).not.toEqual([]));
  const sent: OutgoingMessage[] = [];
  host.events.use.on('outbound:message', message => {
    if (message.platform === platform) sent.push(message);
  });
  return async content => {
    const before = sent.length;
    void host.gateway.use.ingressMessage({ content, sessionId: room, platform, userId: 'zz-user' });
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    return sent[before].content;
  };
}

/**
 * 会话管理的替身，给只看平台适配器的用例：按地址找或建房间，房间的 id 用旧写法 `<平台>:<账号>:<类型名>:<目标>`（升级前的房间
 * 就是这种 id，记录里记齐了平台、账号与聊天窗口），记录同 {@link sessionInfoOf}：旧写法的 id 都当作已有的房间、一建即落定，
 * 用例里按群号写的会话 id 照旧可用。参考实现以随机 id 建档，见 onebot-room-ids.test.ts。取别的会话只放行同一会话（与会话管理
 * 不在时一样）；入站收录不做事、一律往下交，不删会话，代号一直是 0，没有删过的会话，没清过历史；
 * 列出的会话是空的
 */
export function roomsDouble(): Pick<
  SessionManagerService,
  | 'getSession'
  | 'listSessions'
  | 'findRoom'
  | 'openRoom'
  | 'roomSettled'
  | 'recordInbound'
  | 'generationOf'
  | 'isRetired'
  | 'betweenClears'
  | 'isClearing'
  | 'canAccess'
> {
  const room = ({ platform, selfId = '', type, targetId }: RoomAddress) =>
    sessionInfoOf(`${platform}:${selfId}:${type}:${targetId}`);
  return {
    getSession: id => (id.split(':').length >= 4 ? sessionInfoOf(id) : undefined),
    listSessions: () => [],
    findRoom: room,
    openRoom: room,
    roomSettled: async () => true,
    recordInbound: async () => true,
    generationOf: () => 0,
    isRetired: () => false,
    betweenClears: (_sessionId, step) => (typeof step === 'function' ? step() : step),
    isClearing: () => false,
    // 契约里会话管理不在时的退路
    canAccess: (current, target, action) =>
      accessOf({ present: false, use: undefined as never }, current, target, action),
  };
}

/**
 * 在根上登记 {@link roomsDouble} 与接在 store 上的会话附件服务（{@link sessionAttachmentsOver}）：QQ 适配器把这两个（会话管理
 * 插件提供）声明成必需。不给 store 时附件服务接在空的存储上，写附件会抛错，给不存附件的用例用。交回登记的替身
 */
export function provideRooms(app: App, store = {} as StorageService): ReturnType<typeof roomsDouble> {
  const rooms = roomsDouble();
  const { provide: root } = app.bind({ provide });
  root.use(sessionManager, rooms as never);
  root.use(sessionAttachments, sessionAttachmentsOver(store));
  return rooms;
}
