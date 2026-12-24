// ============================================================
// 每个房间收到过哪些
//
// 历史里没有的不都是漏收的：执行过的指令本来就不进历史，回滚掉的话从历史里删了。补存档靠这里落盘的一条认出它们：从最新往旧取，
// 取到它就停，它与更早的都是收到过的。它与历史存在同一个记忆后端里，清空历史、删会话时随之去掉；本插件停用着时清空的留着，补存档
// 另按会话记录上清空的时刻停。
//
// - 点：一个时刻，发送时间比它早的都有了着落。从最新往旧取，取到它就停。
// - 点那一秒起有了着落的逐条记着，取到就跳过。
//
// 房间接上了（见 createLastReceived 的 caughtUp）时，点往前挪到连续有着落的最后一条；没接上时不动：点过了缺口，缺口就再也补不上了。没接上
// 的与有没能记下的就是还有缺口，又有一条有了着落时排它补一次（见 refill）。盘上没有记录的，头一次读到时定下点：历史里不是这次收到的
// 入站里最新的一条，没有时是这次收到的头一条。
//
// 它与历史存在同一个记忆后端里，删会话时去掉；清空历史的留着，收到过什么与历史清没清无关，补存档另按会话记录上清空的时刻停。
// ============================================================

import { isDeepStrictEqual } from 'node:util';
import { type MemoryService, type MetadataOp, recentBefore } from '@aalis/api-memory';
import type { SessionInfo } from '@aalis/api-session-manager';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '@aalis/schema-message';

/** 存在记忆元数据的这个命名空间里，键是会话 id */
const RECEIVED_METADATA_NS = 'onebot:received';
/** 有变化之后隔多久写一次：各房间的一起写 */
const SAVE_DELAY = 5000;
/**
 * 一个房间至多逐条记着这么多，满了丢最旧的、点挪过去。缺口一直补不成（如取历史一直失败、存档一直不在），或前面一条一直没处理完时才会记得多：
 * 补的时候要翻过它们，每次写盘也写它们
 */
export const RECEIVED_MAX = 1000;
/** 从历史里定点时往前让出这么多：历史里是本机记下的时刻，平台的发送时间只到秒，两边的钟也会差几秒 */
const CLOCK_SLACK = 10_000;

/** 一条消息：平台的消息号与发送时间（毫秒） */
export interface Received {
  readonly id: string;
  readonly at: number;
}

/** 点那一秒起收到的一条，或补进历史的一条 */
interface Arrival extends Received {
  /** 有了着落，消息上看不出的（影子归档、开轮时才记下的、补进的、清空历史之前收到的）记在这里 */
  landed?: boolean;
  /** 在准备交出，或派发了、所在的一轮还没完（开轮时还会归档） */
  busy?: boolean;
  /** 交给网关的那一条，处理到哪一步由各环节写在它上面。不在准备、又没有它的，是准备时出错没交出去 */
  message?: Pick<IncomingMessage, 'recordedAt' | 'handedOver' | 'takenAsCommand'>;
}

/** 有了着落、还在处理，或没能记下（处理完了却没有着落，等着补） */
export function stateOf({ landed, busy, message }: Arrival): 'landed' | 'open' | 'missed' {
  if (landed || message?.recordedAt !== undefined || message?.takenAsCommand) return 'landed';
  return busy || (message && message.handedOver === undefined) ? 'open' : 'missed';
}

/** 发送时间比 at 早的都有了着落。id 是有了着落的一条（at 那一秒里的，或历史里最新的），取到它就能停，不必再取到更早的 */
interface Point {
  readonly id?: string;
  readonly at: number;
  /** 补到一半时说过更早的没有补上了：接上之前不再因为满了说一次（点会接着挪，越过历史里的那条通知，靠它认不出说过） */
  readonly told?: true;
}

interface Room {
  /** 按收到的先后，键是消息号 */
  readonly arrivals: Map<string, Arrival>;
  /** 还没读过盘上的，或还定不下来时没有 */
  point?: Point;
  /** 盘上的那一份：点，与逐条记着的 */
  saved?: Point & { readonly landed: readonly Received[] };
}
/** 各房间（会话 id）的，由宿主记着、跨重载的同一份 */
export type LastRooms = Map<string, Room>;

/** 入站记录记下的消息 id，别的记录（她的话、工具调用与结果、通知）没有 */
export function inboundId(m: Message): string | undefined {
  const id = m.role === 'user' ? m.metadata?.[WellKnownMetadataKeys.MessageId] : undefined;
  return id == null ? undefined : String(id);
}

interface LastReceived {
  /** 收到了一条，这时算在准备交出（busy）；交给网关时由调用方把那一条写到交回的 message 上、去掉 busy */
  received(sessionId: string, message: Received): Arrival;
  /** 要补的房间，点读好了的；没有点的（没收到过，也没有历史）认不出从哪接，交回 undefined。读不出时抛错 */
  read(sessionId: string): Promise<(Room & { point: Point }) | undefined>;
  /** 挪各房间的点，变了的一次写下，等写完。平时有变化之后隔 {@link SAVE_DELAY} 写；到时还有没处理完的，再隔同样久接着写 */
  save(): Promise<unknown>;
  /** 去掉一个会话的，不给时去掉全部；在写的先写完，不会写回来 */
  forget(sessionId?: string): Promise<unknown>;
}

/**
 * session 取会话记录，建档还没落盘的没有。caughtUp 交回房间此刻接没接上：这次连上之后补过一遍（或连上之后才有的），之后没断过。
 * refill 排一个房间补一次：写它那一份时（又有一条有了着落）它还有缺口就调。signal 在插件开始停用时断开
 */
export function createLastReceived({
  rooms,
  memory,
  logger,
  session,
  caughtUp,
  refill,
  signal,
}: {
  rooms: LastRooms;
  memory: { readonly use: MemoryService };
  logger: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
  session: (sessionId: string) => SessionInfo | undefined;
  caughtUp: (session: SessionInfo) => boolean;
  refill: (session: SessionInfo) => void;
  signal: AbortSignal;
}): LastReceived {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 写与去掉排成一队 */
  let writing: Promise<unknown> = Promise.resolve();

  const roomOf = (sessionId: string): Room => {
    const room = rooms.get(sessionId) ?? { arrivals: new Map() };
    rooms.set(sessionId, room);
    return room;
  };

  /** 头一次用到时读盘上的，没有记录的定下点。写盘与补存档可能同时来读，先读完的算 */
  async function load(sessionId: string, room: Room): Promise<Point | undefined> {
    if (room.point) return room.point;
    const { arrivals } = room;
    const stored = (await memory.use.getMetadata(RECEIVED_METADATA_NS, sessionId)) as Room['saved'];
    if (stored) {
      const { landed, ...point } = stored;
      for (const received of landed) arrivals.set(received.id, { ...received, landed: true });
      room.saved = stored;
      room.point ??= point;
      return room.point;
    }
    const [last] = await recentBefore(memory.use, sessionId, {
      limit: 1,
      keep: (m): m is Message => {
        const id = inboundId(m);
        return id !== undefined && !arrivals.has(id);
      },
    });
    // 历史里没有时，清过历史的从清空的时刻算起
    const known = last ? last.timestamp! - CLOCK_SLACK : session(sessionId)?.historyClearedAt;
    const at = Math.min(known ?? Infinity, ...Array.from(arrivals.values(), arrival => arrival.at));
    if (at < Infinity) room.point ??= { ...(last && { id: inboundId(last) }), at };
    return room.point;
  }

  /** 点往前挪，早于它的去掉 */
  function advance({ arrivals }: Room, { told, ...point }: Point, connected: boolean): Point {
    const all = [...arrivals.values()];
    const times = { landed: [-Infinity], open: [Infinity], missed: [Infinity] };
    for (const arrival of all) {
      const state = stateOf(arrival);
      times[state].push(arrival.at);
      if (state === 'landed') arrival.landed = true;
      // 不留着整条消息：没接上的房间可能记着很多条
      if (state !== 'open') arrival.message = undefined;
    }
    let { at } = point;
    if (connected) at = Math.max(at, Math.min(Math.max(...times.landed), ...times.open, ...times.missed));
    if (all.length > RECEIVED_MAX) at = Math.max(at, all.map(a => a.at).sort((a, b) => b - a)[RECEIVED_MAX - 1]);
    for (const arrival of arrivals.values()) if (arrival.at < at) arrivals.delete(arrival.id);
    const kept = !connected && told && { told };
    if (at === point.at) return { ...point, ...kept };
    const same = all.filter(arrival => arrival.at === at);
    return { ...(same.every(({ landed }) => landed) && { id: same.at(-1)!.id }), at, ...kept };
  }

  const has = ({ arrivals }: Room, state: ReturnType<typeof stateOf>) =>
    [...arrivals.values()].some(arrival => stateOf(arrival) === state);
  const write = (step: () => Promise<unknown>): Promise<unknown> =>
    (writing = writing.then(step).catch(err => logger.warn('OneBot 各房间收到过哪些没能写下:', err)));
  const saveSoon = (): void => {
    timer ??= setTimeout(() => void save(), SAVE_DELAY).unref();
  };
  const save = (): Promise<unknown> => {
    clearTimeout(timer);
    timer = undefined;
    return write(async () => {
      const changed = new Map<Room, Room['saved']>();
      const ops: MetadataOp[] = [];
      for (const [sessionId, room] of rooms) {
        const info = session(sessionId);
        // 建档没落盘的不写：这个会话 id 重启之后找不回。补存档时看过、什么也没有的不必每次再读一遍
        if (!info || !(room.point || room.arrivals.size)) continue;
        let point: Point;
        try {
          point = (await load(sessionId, room))!;
        } catch (err) {
          logger.warn(`OneBot 会话 ${sessionId} 收到过哪些读不出，这次不写它:`, err);
          continue;
        }
        const connected = caughtUp(info);
        room.point = advance(room, point, connected);
        const landed = [...room.arrivals.values()].filter(a => a.landed).map(({ id, at }) => ({ id, at }));
        const mark = { ...room.point, landed };
        if (isDeepStrictEqual(mark, room.saved)) continue;
        changed.set(room, mark);
        ops.push({ op: 'put', namespace: RECEIVED_METADATA_NS, key: sessionId, data: mark });
        if (!connected || has(room, 'missed')) refill(info);
      }
      // 还有没处理完的（如要跑一阵的指令）：过一会儿再看，处理完了就写下，不等下一条消息
      if (!signal.aborted && [...rooms.values()].some(room => has(room, 'open'))) saveSoon();
      if (ops.length === 0) return;
      await memory.use.commitMetadata(ops);
      for (const [room, mark] of changed) room.saved = mark;
    });
  };

  return {
    received(sessionId, { id, at }) {
      const arrival = { id, at, busy: true };
      roomOf(sessionId).arrivals.set(id, arrival);
      saveSoon();
      return arrival;
    },
    async read(sessionId) {
      const room = roomOf(sessionId);
      await load(sessionId, room);
      return room.point && (room as Room & { point: Point });
    },
    save,
    forget(sessionId) {
      if (sessionId === undefined) rooms.clear();
      else rooms.delete(sessionId);
      return write(() =>
        sessionId === undefined
          ? clearMetadataNamespaces(memory.use, [RECEIVED_METADATA_NS], logger)
          : memory.use.deleteMetadata(RECEIVED_METADATA_NS, sessionId),
      );
    },
  };
}
