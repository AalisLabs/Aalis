// ============================================================
// 补漏收：断线、停机期间别人说的话，连上之后向实现端取回，补进历史
//
// 落盘的只有各房间收到到哪：收到过的最晚一条的发送时间（只到秒）与那一秒里收到过的各条，指令也算。取历史取到它或上次清空的时刻就停：
// 执行过的指令、回滚与清空掉的都不晚于它，不会当成漏收的补回来。补进的只写历史，不交给网关，按实现端的先后夹在历史里已有的两条之间。
//
// 取历史失败的那一段下次上线再补，这之前又收到过、随后停机的就不补了。
// ============================================================

import type { AttachmentReceipt, SessionAttachmentsService } from '@aalis/api-media';
import { type MemoryService, readRecent } from '@aalis/api-memory';
import type { MessageArchiveService } from '@aalis/api-message-archive';
import { oneBotMessageId, oneBotSentAt } from '@aalis/api-platform';
import { type RoomAddress, roomAddressOf, type SessionManagerService } from '@aalis/api-session-manager';
import type { Logger, ServiceSelection } from '@aalis/core';
import { toSource } from '@aalis/schema-i18n';
import { type IncomingMessage, WellKnownMetadataKeys } from '@aalis/schema-message';
import type { StoreAttachment } from './attachment-cache.js';
import { t } from './texts.js';
import {
  idOf,
  isGroupInviteCard,
  type NormalizedMessageEvent,
  type OneBotProtocol,
  type OneBotRawEvent,
} from './types.js';

/** 存在记忆元数据的这个命名空间里，键是会话 id */
const RECEIVED_METADATA_NS = 'onebot:received';
/** 有变化之后隔多久写一次：各房间的一起写 */
const SAVE_DELAY = 5000;
/** 每次向实现端要的历史条数 */
const PAGE = 20;
/** 每个房间最多补的条数：断开太久的只补最近这些 */
const LIMIT = 100;
/** 认历史里已有的消息时读最近几条 */
const KNOWN_WINDOW = 500;

/** 收到到哪：最晚一条的发送时间（毫秒，平台只给到秒）与那一秒里收到过的消息号 */
interface Point {
  at: number;
  ids: string[];
}

/** 一个房间收到到哪。from 是还没补过时从哪补起，收到到哪往后挪了也不变；fresh 是这次运行里才头一次记的 */
interface Mark extends Point {
  from?: Point;
  fresh?: true;
}

/** 取回的漏收的一条：at 是平台的发送时间，stamp 是写进历史的时间戳 */
interface Missed {
  event: NormalizedMessageEvent;
  id: string;
  at: number;
  stamp: number;
}

/** 一条连接这次上线之后的补漏收：还没补的房间，没列出之前没有。断开、离线、换号之后换一个新的 */
export interface Backfill {
  started?: true;
  pending?: Set<string>;
}

/** 补漏收用的一条连接。going 为假时停下：这条连接断开过、离线过或换了号 */
interface Source {
  readonly backfill: Backfill;
  readonly selfId: string;
  readonly protocol: OneBotProtocol;
  going(): boolean;
  /** 取历史；交回 undefined 是实现端不支持这个动作 */
  history(action: string, params: Record<string, unknown>): Promise<unknown>;
  /** 群里各人的名字，解析提及用 */
  names(groupId: string | undefined): Parameters<OneBotProtocol['parseMessageEvent']>[2];
  /** 发言人的昵称，事件里没带的向实现端问 */
  speakerName(event: NormalizedMessageEvent): Promise<string | undefined>;
  land(
    event: NormalizedMessageEvent,
    groupId: string | undefined,
    store: StoreAttachment,
  ): Promise<Pick<IncomingMessage, 'content' | 'attachments'>>;
  /** 登记这个会话收到了这一条带着的合并转发 */
  received(event: NormalizedMessageEvent, sessionId: string): Promise<unknown>;
}

interface Deps {
  logger: Logger;
  memory: ServiceSelection<MemoryService>;
  archive: ServiceSelection<MessageArchiveService>;
  rooms: SessionManagerService;
  attachments: SessionAttachmentsService;
  /** 这次运行里收到过或补进过这一条 */
  seen(sessionId: string, messageId: string): boolean;
  /** 记下收到了这一条，早就收到过的交回 false */
  first(sessionId: string, messageId: string): boolean;
}

export function createBackfills({ logger, memory, archive, rooms, attachments, seen, first }: Deps) {
  const marks = new Map<string, Mark>();
  const changed = new Set<string>();
  /** 各账号的补漏收一遍接一遍：同一账号的两条连接同时补会把同一段写两次 */
  const queues = new Map<string, Promise<void>>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const loaded = memory.use
    .listMetadata(RECEIVED_METADATA_NS)
    .then(entries => {
      for (const { key, data } of entries) {
        const { at, ids } = data;
        if (typeof at !== 'number' || !Array.isArray(ids)) continue;
        const mark = marks.get(key);
        if (mark) mark.from ??= { at, ids };
        else marks.set(key, { at, ids });
      }
    })
    .catch(err => logger.warn('OneBot 各房间收到到哪读不出，停机期间漏收的不补:', err));

  async function save(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    await loaded;
    const ops = [...changed].flatMap(sessionId => {
      const mark = marks.get(sessionId);
      if (!mark) return [];
      const { at, ids } = mark;
      return [{ op: 'put' as const, namespace: RECEIVED_METADATA_NS, key: sessionId, data: { at, ids } }];
    });
    changed.clear();
    if (ops.length)
      await memory.use.commitMetadata(ops).catch(err => logger.warn('OneBot 各房间收到到哪没能写下:', err));
  }

  /** 历史里最近的各条入站：消息号与时间戳 */
  async function recorded(sessionId: string): Promise<Map<string, number>> {
    const { messages } = await readRecent(memory.use, sessionId, KNOWN_WINDOW);
    return new Map(
      messages.flatMap(m => {
        const id = m.role === 'user' ? m.metadata?.[WellKnownMetadataKeys.MessageId] : undefined;
        return id == null || m.timestamp === undefined ? [] : [[String(id), m.timestamp]];
      }),
    );
  }

  /** 从最新往旧逐页取，交回停点与清空之后别人发的各条，从新到旧；至多 LIMIT + 1 条，多出的那条只说明更早的还有 */
  async function missed(source: Source, sessionId: string, room: RoomAddress, from: Point, cleared: number) {
    const { protocol, selfId } = source;
    const group = room.type === 'group';
    const action = group ? 'get_group_msg_history' : 'get_friend_msg_history';
    const target = { [group ? 'group_id' : 'user_id']: Number(room.targetId) || room.targetId };
    const groupId = group ? room.targetId : undefined;
    /** 历史里已有的：先后照它们排；异常退出时没来得及写下收到到哪的也靠它认 */
    let known: Map<string, number> | undefined;
    const found: Missed[] = [];
    /** 往旧看时历史里上一条已有的的时间戳：之后找到的都在它前面 */
    let upper = Infinity;
    const seen = new Set<string>();
    for (let before: string | undefined; ; ) {
      const start = before === undefined ? {} : { message_id: oneBotMessageId(before) };
      const data = await source.history(action, { ...target, count: PAGE, ...start });
      if (data === undefined || !source.going()) return found;
      const page = (data as { messages?: unknown } | null)?.messages;
      if (!Array.isArray(page)) throw new Error('历史响应缺少消息列表');
      known ??= await recorded(sessionId);
      before = undefined;
      // 实现端从早到晚排：从最新往旧看
      for (const raw of (page as OneBotRawEvent[]).toReversed()) {
        const id = idOf(raw?.message_id);
        if (id === undefined) {
          logger.warn('OneBot 补存档跳过缺少消息号的记录', sessionId);
          continue;
        }
        if (seen.has(id)) continue;
        seen.add(id);
        before = id;
        let event: NormalizedMessageEvent | null;
        try {
          event = protocol.parseMessageEvent(raw, selfId, source.names(groupId));
          if (!event) throw new Error('消息类型或正文无法解析');
        } catch (err) {
          logger.warn('OneBot 补存档跳过解析不了的消息', sessionId, id, err);
          continue;
        }
        // 只看这个账号在这个窗口里的，别处的不当停点
        if (event.selfId !== selfId || event.detailType !== room.type) continue;
        if ((group ? event.groupId : event.userId) !== room.targetId) continue;
        const at = oneBotSentAt(raw);
        if (at === undefined) continue;
        const written = known.get(id);
        if (written !== undefined) {
          upper = written - 1;
          for (const later of found) later.stamp = Math.max(later.stamp, written + 1);
        }
        if (at < from.at || at <= cleared || from.ids.includes(id)) return found;
        if (written !== undefined || event.userId === selfId) continue;
        if (event.detailType === 'private' && isGroupInviteCard(event.message)) continue;
        found.push({ event, id, at, stamp: Math.min(at, upper) });
        if (found.length > LIMIT) return found;
      }
      // 这一页没有没见过的：到头了
      if (before === undefined) return found;
    }
  }

  /** 这个房间还没补过：定下从哪补起 */
  function hold(sessionId: string): Mark | undefined {
    const mark = marks.get(sessionId);
    if (mark) mark.from ??= { at: mark.at, ids: [...mark.ids] };
    return mark;
  }

  /** 收到到哪往后挪，隔一会儿一起写下 */
  function advance(sessionId: string, at: number, id: string): void {
    const mark = marks.get(sessionId);
    if (mark && at < mark.at) return;
    if (!mark) marks.set(sessionId, { at, ids: [id], fresh: true });
    else if (at > mark.at) Object.assign(mark, { at, ids: [id] });
    else mark.ids.push(id);
    changed.add(sessionId);
    timer ??= setTimeout(() => void save(), SAVE_DELAY).unref();
  }

  async function fill(source: Source, sessionId: string, room: RoomAddress, from: Point): Promise<void> {
    /** 平台的发送时间只到秒：与清空同一秒的算清掉了 */
    const cleared = () => rooms.getSession(sessionId)?.historyClearedAt ?? 0;
    const found = await missed(source, sessionId, room, from, cleared());
    const more = found.length > LIMIT;
    const receipts: AttachmentReceipt[] = [];
    const entries: Array<Missed & { message: IncomingMessage }> = [];
    try {
      for (const one of found.slice(0, LIMIT)) {
        const { event, id } = one;
        if (!source.going()) return;
        const upload = attachments.receive(sessionId, { from: 'onebot', sender: event.userId });
        receipts.push(upload);
        const groupId = room.type === 'group' ? room.targetId : undefined;
        const message: IncomingMessage = {
          ...(await source.land(event, groupId, upload.store)),
          sessionId,
          platform: 'onebot',
          selfId: source.selfId,
          messageId: id,
          userId: event.userId,
          nickname: await source.speakerName(event),
          sessionType: room.type,
          ...(groupId === undefined ? {} : { groupId }),
        };
        // 期间删了会话的不交出，存下的附件随之删掉
        if (await upload.handOver(message)) entries.unshift({ ...one, message });
      }
      const written = await rooms.betweenClears(sessionId, async () => {
        if (!source.going()) return [];
        // 取着、下着附件时清空过的、收到了的去掉
        const floor = cleared();
        const fresh = entries.filter(({ id, at }) => at > floor && first(sessionId, id));
        if (fresh.length === 0) return [];
        const text = t('backfillTruncated', { limit: LIMIT });
        await archive.use.backfillIncoming!(
          sessionId,
          fresh.map(({ message, stamp }) => ({ message, at: Math.min(stamp, Date.now()) })),
          more && fresh.length === LIMIT
            ? {
                noticeType: 'backfill',
                subType: 'truncated',
                content: `[notice/backfill/truncated] ${toSource(text)}`,
                text,
                platform: 'onebot',
              }
            : undefined,
        );
        for (const { at, id } of fresh) advance(sessionId, at, id);
        logger.debug(`OneBot 补存档：会话 ${sessionId} 补进 ${fresh.length} 条`);
        return fresh;
      });
      for (const { event } of written) await source.received(event, sessionId);
    } finally {
      for (const upload of receipts) upload.dropped();
    }
  }

  /** 补一遍这个账号的群与私聊，一个接一个。没补成的与中途停下的留着起点，下次上线接着补 */
  async function pass(source: Source): Promise<void> {
    await loaded;
    if (!source.going()) return;
    const list = archive.present && archive.use.backfillIncoming ? rooms.listSessions({ parentId: null }) : [];
    const mine = new Map<string, RoomAddress>();
    for (const session of list) {
      const room = roomAddressOf(session);
      if (room?.platform === 'onebot' && room.selfId === source.selfId && /^(?:group|private)$/.test(room.type))
        mine.set(session.id, room);
    }
    const pending = new Set(mine.keys());
    source.backfill.pending = pending;
    for (const [sessionId, room] of mine) {
      const mark = hold(sessionId);
      try {
        let from = mark?.from;
        if (!mark || mark.fresh) {
          // 没记过的从历史里最后一条不是这次收到的入站接起；历史里也没有的认不出从哪接，不补
          const last = [...(await recorded(sessionId)).keys()].findLast(id => !seen(sessionId, id));
          if (last !== undefined) from = { at: 0, ids: [last] };
        }
        if (from) await fill(source, sessionId, room, from);
        if (!source.going()) return;
        const done = marks.get(sessionId);
        if (done) Object.assign(done, { from: undefined, fresh: undefined });
      } catch (err) {
        if (!source.going()) return;
        logger.warn(`OneBot 漏收的消息没能补上，跳过会话 ${sessionId}:`, err);
      }
      pending.delete(sessionId);
    }
  }

  return {
    /** 收到了一条（指令也算），at 是它的发送时间 */
    received({ pending }: Backfill, sessionId: string, at: number, id: string): void {
      if (!pending || pending.has(sessionId)) hold(sessionId);
      advance(sessionId, at, id);
    },
    /** 在后台补一遍，不挡收发；这次上线已经起过的不重复起 */
    start(source: Source): void {
      if (source.backfill.started) return;
      source.backfill.started = true;
      const done = (queues.get(source.selfId) ?? Promise.resolve())
        .then(() => pass(source))
        .catch(err => logger.warn('OneBot 补存档出错:', err));
      queues.set(source.selfId, done);
    },
    /** 会话删了 */
    async forget(sessionId: string): Promise<void> {
      marks.delete(sessionId);
      changed.delete(sessionId);
      await memory.use.deleteMetadata(RECEIVED_METADATA_NS, sessionId);
    },
    /** 停用时：在补的停下，收到到哪写下 */
    async settled(): Promise<void> {
      await Promise.all(queues.values());
      await save();
    },
  };
}
