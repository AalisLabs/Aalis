import { isDeepStrictEqual } from 'node:util';
import { authority } from '@aalis/api-authority';
import { events } from '@aalis/api-events';
import { media, settleBy } from '@aalis/api-media';
import { type MemoryService, memory, readRecent, storedMessage } from '@aalis/api-memory';
import type { ArchiveNoticeOptions, MessageArchiveService } from '@aalis/api-message-archive';
import { messageArchive, outboundAddress, speakerOf, unaddressedText } from '@aalis/api-message-archive';
import { sessionManager } from '@aalis/api-session-manager';
import { isWebUrl, storageRootOf } from '@aalis/api-storage';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  config,
  definePlugin,
  lifecycle,
  logger,
  optional,
  pluginsService,
  provide,
  services,
} from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { isTextRef, type TextRef, textOf, toSource, truncateParams } from '@aalis/schema-i18n';
import type { ArchivedAttachment, IncomingMessage, Message, OutgoingMessage } from '@aalis/schema-message';
import {
  ATTACHMENT_REF_KINDS,
  buildIncomingContent,
  extractMentions,
  formatAttachmentRef,
  getMessageName,
  getSenderLabel,
  outboundMarkerMessage,
  outboundMediaMessage,
  parseAttachmentRefs,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { t } from './texts.js';

const configSchema = defineConfig({
  debugLogs: {
    type: 'boolean',
    label: t('debugLogsLabel'),
    default: true,
    description: t('debugLogsDescription'),
  },
});

/** 正文引用里的地址：引用以 ] 结束，网址里的 ] 写成 %5D，照样取得到；存储地址没有这种转义，原样 */
const inReference = (address: string) => (isWebUrl(address) ? address.replaceAll(']', '%5D') : address);

/**
 * 能当地址的写法：网址，以及根是存储根之一的存储地址。形似存储地址而根不是存储根的与相对路径不算。交回正文引用里的写法
 */
function addressOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return isWebUrl(value) || storageRootOf(value) ? inReference(value) : undefined;
}

/**
 * 入站附件清单带上预处理识别出的描述。地址取 data，内联数据和本机路径取预处理写下的 ref。
 * 附件判据把清单当作系统记下的引用，不能从可能含有群友所起文件名的描述里取地址。
 */
function attachmentList(incoming: IncomingMessage): ArchivedAttachment[] {
  return (incoming.attachments ?? []).map(attachment => {
    const { kind, name, description } = attachment;
    const ref = addressOf(attachment.data) ?? addressOf(attachment.ref);
    return { kind, ...(name ? { name } : {}), ...(ref ? { ref } : {}), ...(description ? { description } : {}) };
  });
}

/** 附件写成它的引用，desc 不给时是空着的；地址不明的没有 */
const pointerTo = ({ kind, ref }: ArchivedAttachment, desc?: string) =>
  ref ? formatAttachmentRef({ kind: ATTACHMENT_REF_KINDS[kind], ref, desc }) : undefined;

/** 说明前面带上附件的引用，里面已有它的地址的不带 */
const referenced = (attachment: ArchivedAttachment, text: string) =>
  parseAttachmentRefs(text).some(r => r.ref === attachment.ref) ? text : `${pointerTo(attachment)} ${text}`;

/**
 * 附件描述位，没有描述的（识别还没落定、不识别这一种、提供描述的插件不在）写成它的引用：读上文的一方看得到这里有个附件、按需看找得到
 * 它，识别落定之后存档补成带描述的样子。有话而没有写进附件的 description 的（没识别成的说明、语音的转写），引用留着，写在它后面。
 * 地址见 {@link attachmentList}；地址不明的，与正文里已有它的引用的（适配器按消息段写下的）不写引用
 */
function describedOrReferenced(
  incoming: IncomingMessage,
  attachments: ArchivedAttachment[],
): IncomingMessage['_attachmentDescriptions'] {
  const descriptions = incoming._attachmentDescriptions;
  let inContent: Set<string> | undefined;
  const slots = attachments.map((attachment, i) => {
    const text = descriptions?.[i];
    if (!attachment.ref || (text && attachment.description)) return text;
    inContent ??= new Set(parseAttachmentRefs(incoming.content).map(r => r.ref));
    if (inContent.has(attachment.ref)) return text;
    return text ? referenced(attachment, text) : pointerTo(attachment);
  });
  return slots.some(Boolean) ? slots : descriptions;
}

/** 给人看的那句记进 metadata：参数截到 200 字（同其余落盘方）；截完退成字符串的不记，读历史的一方照旧显示正文 */
function recordText(meta: Record<string, unknown>, text: TextRef | undefined): void {
  const cut = text && truncateParams(text, 200);
  if (isTextRef(cut)) meta[WellKnownMetadataKeys.Text] = cut;
}

/** 平台通知在会话历史里的那一条（archiveNotice 与 backfillIncoming 的 notice 共用）；描述去掉首尾空白后为空的没有 */
function noticeEntry(opts: Omit<ArchiveNoticeOptions, 'sessionId' | 'timestamp'>): Message | undefined {
  const text = opts.content.trim();
  if (!text) return undefined;
  const metadata: Record<string, unknown> = {};
  if (opts.subType) metadata.subType = opts.subType;
  if (opts.platform) metadata[WellKnownMetadataKeys.Platform] = opts.platform;
  if (opts.userId) metadata[WellKnownMetadataKeys.UserId] = opts.userId;
  if (opts.targetId) metadata.targetId = opts.targetId;
  if (opts.groupId) metadata[WellKnownMetadataKeys.GroupId] = opts.groupId;
  if (opts.operatorId) metadata.operatorId = opts.operatorId;
  if (opts.data) Object.assign(metadata, opts.data);
  recordText(metadata, opts.text);
  return {
    role: 'notice',
    kind: opts.noticeType,
    content: text,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
  };
}

/** 入站进的那一轮：回合 id 与进入方式 */
type ArchiveTurn = Parameters<MessageArchiveService['archiveIncoming']>[1];

/** 她发的网址图片与视频补描述时等识图的上限：视频要抽帧加转写，放得更宽 */
const DESCRIBE_TIMEOUT_MS = { image: 25_000, video: 30_000 } as const;

/** 一条出站记录；pending 是记完之后要在后台补描述的（她发的、没带描述的网址图片与视频） */
interface OutboundRecord {
  message: Message;
  pending?: { kind: keyof typeof DESCRIBE_TIMEOUT_MS; url: string; ref: string };
}

/** 出站消息在会话历史里的各条，记法见 api-message-archive 的 recordOutbound */
function outboundRecords(msg: OutgoingMessage): OutboundRecord[] {
  const marker = outboundMarkerMessage(msg);
  const records: OutboundRecord[] = marker ? [{ message: marker }] : [];
  for (const att of msg.attachments ?? []) {
    const address = outboundAddress(att);
    if (address === undefined) {
      const text = unaddressedText(att);
      const metadata: Record<string, unknown> = {};
      recordText(metadata, text);
      records.push({
        message: { role: 'system', kind: WellKnownKinds.EventMarker, content: toSource(text), metadata },
      });
      continue;
    }
    const { kind } = att;
    const file = kind === 'file';
    // 存档元数据和后台识别仍用原网址
    const ref = inReference(address);
    const message: Message = {
      ...outboundMediaMessage(kind, ref, { desc: file ? att.name : att.description, source: msg.source }),
      metadata: {
        [WellKnownMetadataKeys.SentRef]: address,
        ...(file && att.name ? { [WellKnownMetadataKeys.SentName]: att.name } : {}),
      },
    };
    const later =
      isWebUrl(address) && msg.source === 'agent' && (kind === 'image' || kind === 'video') && !att.description;
    records.push(later ? { message, pending: { kind, url: address, ref } } : { message });
  }
  // 每条记录的元数据带出站的来源、回合 id、调用 id 与审批 id，都是有才记
  const facts = {
    ...(msg.source ? { [WellKnownMetadataKeys.Source]: msg.source } : {}),
    ...(msg.turnId ? { [WellKnownMetadataKeys.TurnId]: msg.turnId } : {}),
    ...(msg.callId ? { [WellKnownMetadataKeys.CallId]: msg.callId } : {}),
    ...(msg.approvalId ? { [WellKnownMetadataKeys.ApprovalId]: msg.approvalId } : {}),
  };
  return records.map(({ message, pending }) => {
    const metadata = { ...facts, ...message.metadata };
    return { message: Object.keys(metadata).length > 0 ? { ...message, metadata } : message, pending };
  });
}

/**
 * 限时识别：时限作中止信号，与 signal 合并后交给 describe，到时识别随之停下，以「超时」拒绝（describeVideo 中止时不抛、回空串，
 * 到时回的空串同样按超时）
 */
async function describeWithin(
  ms: number,
  signal: AbortSignal,
  describe: (signal: AbortSignal) => Promise<string>,
): Promise<string> {
  const deadline = AbortSignal.timeout(ms);
  const within = AbortSignal.any([signal, deadline]);
  within.throwIfAborted();
  return settleBy(describe(within), within).catch((err: unknown) => {
    throw deadline.aborted ? new Error(`识图超时（${ms / 1000} 秒）`) : err;
  });
}

const uses = {
  memory,
  media: optional(media),
  /**
   * 认出子会话：它的出站没人认领时由这里认领；入站的发送者前缀按根会话的房间类别给（speakerOf）；删过、不会再回来的会话不往里写
   * （isRetired）。不在时判不出，不认领，入站一律写这条消息自己的说话人；没有会话管理就没有删除，照常写
   */
  sessionManager: optional(sessionManager),
  /** 发送者前缀判谁是 owner、取 owner 在房间所在平台登记的账号；不在时没有人是 owner */
  authority: optional(authority),
  events,
  logger,
  lifecycle,
  config,
  provide,
  services,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-message-archive',
  displayName: t('displayName'),
  subsystem: 'message',
  configSchema,
  uses,
  apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
    // 本插件自己发起的后台写（认领或送达之后记出站、补描述、入站与补记的识别落定之后补那一条）记在这里：清理时等它们落定。开始关时监听与
    // 服务已撤、信号已断，识图停在当前这一步，已经开始的写入写完；入站的识别是媒体服务的，等它落定（图有上限，媒体服务停用时随之停下）
    // 再补，补记的还没轮到识别的不再开始；memory 是 required，它的提供者等本插件关完才开始关
    const running = new Set<Promise<unknown>>();
    const track = (work: Promise<unknown>): void => {
      running.add(work);
      void work.then(() => running.delete(work));
    };
    caps.lifecycle.use.onDispose(async () => {
      while (running.size > 0) await Promise.all(running);
    }, '等在途的出站记录、补描述与入站补写');
    const archive = createArchiveService(caps, cfg.debugLogs, track);
    caps.provide.use(messageArchive, archive);
    // 适配器送达之后发的快照记进会话历史；不等它写完，免得阻塞同一事件的其它监听
    caps.events.use.on('outbound:delivered', msg => {
      track(
        archive
          .recordOutbound(msg)
          .catch(err => caps.logger.use.warn('[message-archive] 出站消息没能记进会话历史:', err)),
      );
    });
  },
});

/** 经存档记下的一条：时间戳由存档的时钟给 */
type Stamped = Message & { timestamp: number };
type Snapshot = { recorded: Stamped; before?: IncomingMessage['_attachmentDescriptions'] };
type Pending = { store: MemoryService; arrival?: Snapshot };

const makeStore = () => ({
  /**
   * 各宿主上存档的时钟（会话 id → 这个会话上一条记下的时间戳）与没定稿、没补完的各条，按宿主身份记：插件重载不丢；新 App 各起一份。
   * 弱引用不延长宿主寿命。同一会话里经存档写进会话历史的各条按时钟往后错开，时间戳各不相同（回滚按时间戳删，补正文按时间戳认）；
   * 连写把它排到此刻之后时，重载之后马上写的照样排在后面。各会话各一个：契约只要同一会话里各不相同，一个会话存着的时间戳不推别的
   * 会话。每次启动从 0 起，记忆里已存的各条由下限挡住（见 createArchiveService 的 floors）。删了会话不归零：删除之前一到就记下、之后才
   * 补的话按时间戳改，新一代的时间戳都在它之后，改不到新一代的哪一条
   */
  hosts: new WeakMap<object, { clocks: Map<string, number>; pending: Map<string, Pending> }>(),
  /** 入站可能止于判定。展开拷贝共享占位，最后一份被释放时回收没有交来定稿的占位 */
  abandoned: new FinalizationRegistry<{ pending: Map<string, Pending>; key: string }>(({ pending, key }) =>
    pending.delete(key),
  ),
});
/**
 * 进程内本模块的各份共用（经全局符号表取同一个对象，消息上占位的标记同样）：从市场更新本插件时换上的新代码是另起的一份模块，旧代码
 * 一到就记下、还没补完的由它接着补。里面哪一样的形状变了，符号名一起换：新代码接上旧形状的会读错
 */
const STORE = Symbol.for('@aalis/plugin-message-archive.store');
const kept = globalThis as Record<symbol, ReturnType<typeof makeStore> | undefined>;
kept[STORE] ??= makeStore();
const { hosts, abandoned } = kept[STORE];
const arrival = Symbol.for('@aalis/plugin-message-archive.arrival');

function createArchiveService(
  { memory, media, sessionManager, authority, events, logger, lifecycle, services }: Caps,
  debugLogs: boolean,
  /** 记下本插件自己发起的后台写，清理时等它们落定 */
  track: (work: Promise<unknown>) => void,
): MessageArchiveService {
  // 记的是根提供的插件管理服务实例（每个 App 一个；业务句柄每次激活各一个，认不出同一个宿主）
  const host = services.use.get(pluginsService);
  const state = (host && hosts.get(host)) ?? {
    clocks: new Map<string, number>(),
    pending: new Map<string, Pending>(),
  };
  if (host) hosts.set(host, state);
  const { clocks, pending } = state;
  const slot = (sessionId: string, timestamp: number) => `${sessionId}:${timestamp}`;
  const retired = (sessionId: string) => sessionManager.present && sessionManager.use.isRetired(sessionId);
  // 待定稿、待补描述的时间戳同时记住写下它的登记。登记撤回后句柄报错，同名的新登记也不能接手。
  function pendingRecord(sessionId: string, timestamp: number): Pending {
    const record = pending.get(slot(sessionId, timestamp));
    if (!record) throw new Error(`找不到待改写的存档记录（session=${sessionId}, timestamp=${timestamp}）`);
    return record;
  }
  /** 这个会话下一条记下的时间戳：想要的（缺省为此刻）晚于这个会话上一条就照用，否则取上一条加 1 毫秒 */
  const stamp = (sessionId: string, wanted = Date.now()): number => {
    const at = Math.max(wanted, (clocks.get(sessionId) ?? 0) + 1);
    clocks.set(sessionId, at);
    return at;
  };

  /** 一条入站想要的时间戳：收到的时刻，没经网关进来的取此刻。不早于上次清空：清完才记的几句不看着像清空之前的 */
  const arrivedAt = ({ sessionId, receivedAt }: IncomingMessage): number => {
    const session = sessionManager.present ? sessionManager.use.getSession(sessionId) : undefined;
    return Math.max(receivedAt ?? Date.now(), session?.historyClearedAt ?? 0);
  };

  // 同一会话的写入已串行。每次登记首次写入前，用该登记的固定句柄读下限，成功才记。同名重新登记有自己的句柄。
  const floors = new Map<string, WeakSet<MemoryService>>();
  async function floorIn(store: MemoryService, sessionId: string): Promise<void> {
    let known = floors.get(sessionId);
    if (!known) {
      known = new WeakSet();
      floors.set(sessionId, known);
    }
    if (known.has(store)) return;
    const { messages } = await readRecent(store, sessionId, 1);
    for (const { timestamp } of messages) {
      if (Number.isFinite(timestamp)) clocks.set(sessionId, Math.max(clocks.get(sessionId) ?? 0, timestamp as number));
    }
    known.add(store);
  }

  /** 各会话排着的最后一件（写入连同它的 message-archive:written 派发）的落定：同一会话的下一件接在它后面 */
  const writing = new Map<string, Promise<unknown>>();
  /** 排进这个会话：前一件落定（成败都算）之后才做，交回这一件 */
  function queued<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const done = (writing.get(sessionId) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => {});
    writing.set(sessionId, settled);
    void settled.then(() => {
      if (writing.get(sessionId) === settled) writing.delete(sessionId);
    });
    return done;
  }
  /**
   * 写一条进会话历史、发 message-archive:written，交回记下的那一条（写失败时以原因拒绝）。同一会话里按调用的先后一条接一条写，
   * 前一条写失败不拦后一条。要写的内容在调用时取走，轮到这一条时才取时间戳（wanted 是想要的，见 stamp），时间戳的先后就是调用的
   * 先后；at 给了时照用它、不取时间戳（补记在一到就记下的那一条的位置，见 record）。定下限与写入固定当时选中的同一家记忆（一次
   * 激活内胜者也可能换人：偏好变更、更高优先级的提供者登场），选不到时经业务句柄照常抛错。
   * 删过、不会再回来的会话（会话管理的 isRetired）不写，交回 undefined：删除的清理已经跑过或正在等着跑，写进去的之后没有谁再清。
   * 经存档往会话历史里添一条的都经这里（一到就记、补成最终样子时改不到另记的、影子归档、她的输出、出站与平台通知），一条规则；
   * 轮到写时才问，排在前面的写入期间开始的删除也算。按时间戳改写已有的一条（补成最终样子、补描述）不经这里：改不到时不添
   */
  function write(
    sessionId: string,
    message: Message,
    { wanted, at, reserve }: { wanted?: number; at?: number; reserve?: boolean } = {},
  ): Promise<Stamped | undefined> {
    const entry = { ...message };
    return queued(sessionId, async () => {
      if (retired(sessionId)) return undefined;
      const fixed = at === undefined ? memory.list()[0]?.use : pendingRecord(sessionId, at).store;
      if (at === undefined && fixed) {
        await floorIn(fixed, sessionId);
        if (retired(sessionId)) return undefined;
      }
      const store = fixed ?? memory.use;
      const stored = { ...entry, timestamp: at ?? stamp(sessionId, wanted) };
      await store.saveMessage(sessionId, stored);
      if (reserve) pending.set(slot(sessionId, stored.timestamp), { store });
      await events.use.emit('message-archive:written', { sessionId, message: stored });
      return stored;
    });
  }
  // 会话删了：下限随会话忘掉，之后再写这个会话的重新读；时钟不归零（见 hosts）
  events.use.on('session:deleted', sessionId => void floors.delete(sessionId));

  async function saveMessage(sessionId: string, message: Message): Promise<Message | undefined> {
    const stored = await write(sessionId, message, { wanted: message.timestamp });
    if (!stored) return;
    void announce(sessionId, stored);
    return stored;
  }

  /**
   * saveMessage 不等派发完成，recordOutbound 等本条派发完成再补描述。只发 assistant「对外可见的回复」：
   * 带 toolCalls 的行是工具调用回合的内部前言（「我来查一下」），从未发给任何人，不该进语义记忆；tool/摘要等其他 saveMessage
   * 用途同理不发。core 的 emit 恒 resolve（per-handler try/catch），无需 catch。
   */
  function announce(sessionId: string, message: Message): Promise<void> {
    if (message.role !== 'assistant' || !message.content?.trim() || message.toolCalls?.length) return Promise.resolve();
    return events.use.emit('assistant:message:archived', { sessionId, message });
  }

  /**
   * 她发的网址图片与视频记完之后补描述：识图拿到描述就按时间戳把这一条的正文换成带描述的，改到了发 memory:messages-rewritten。
   * 图片按会话的后台识图规则识别。视频由视频模式控制，画面用后台识图模型，可另转写音轨。描述为空时不补。
   * 媒体服务不在时不补；识图超时或失败记一条 warn，这一条保持不带描述
   */
  async function describeLater(
    sessionId: string,
    record: Stamped,
    { kind, url, ref }: NonNullable<OutboundRecord['pending']>,
  ) {
    if (!media.present) return;
    const service = media.use;
    // 补描述是本插件自己发起的：识别接本插件这次激活的信号，停用、停机时随之停下；时限同样交给识别
    const desc = (
      await describeWithin(DESCRIBE_TIMEOUT_MS[kind], lifecycle.use.signal, signal =>
        kind === 'image'
          ? service.describeImage(url, { background: true, sessionId, signal })
          : service.describeVideo(url, { sessionId, signal }),
      )
    ).trim();
    if (!desc || lifecycle.use.signal.aborted) return;
    const { content } = outboundMediaMessage(kind, ref, { desc, source: 'agent' });
    await supplement(sessionId, record.timestamp, current => {
      const pointer = record.content;
      if (lifecycle.use.signal.aborted || !pointer || !current.content?.includes(pointer)) return;
      return { ...current, content: current.content.replace(pointer, () => content) };
    });
  }

  /** 识别落定后读同一登记里现存的那一条。实时入站发定稿，出站与补记只在确实改写时通知。 */
  async function supplement(
    sessionId: string,
    timestamp: number,
    fill: (current: Message) => (Message & { content: string }) | undefined,
    incoming?: IncomingMessage,
  ) {
    const { store } = pendingRecord(sessionId, timestamp);
    const [current] = await store.getMessagesBySessionRange(sessionId, timestamp, timestamp);
    if (!current) return;
    const updated = fill(current);
    if (updated && !(await store.replaceMessageAt(sessionId, timestamp, updated.content, updated.metadata ?? {})))
      return;
    if (incoming) announceIncoming(incoming, { ...(updated ?? current), timestamp });
    else if (updated) await events.use.emit('memory:messages-rewritten', { sessionId, messages: [updated] });
  }

  /**
   * 这条入站附件的识别落定（识别完或失败）：调媒体服务的 processMessage，识别结果写回入参。processMessage 对同一条消息（同一个对象与它的
   * 展开拷贝）只处理一次：一到就记下时开始的、判定与输入阶段等过的在这里命中（在途则等它），没开始的（没一到就记过的）从这里开始；
   * 对结构化克隆、JSON 拷贝调用会再识别一遍。
   * 没有附件或媒体服务不在时没有识别。识别完时归档调试日志开着的记一行；识别出错照这时的样子记（告警由媒体服务记）
   */
  function recognition(incoming: IncomingMessage): Promise<void> | undefined {
    if (!incoming.attachments?.length || !media.present) return undefined;
    return media.use.processMessage(incoming).then(
      report => {
        if (debugLogs && report.total > 0) {
          logger.use.debug(`附件识别完成: ${report.successCount}/${report.total} 个成功 | ${incoming.content}`);
        }
      },
      () => undefined,
    );
  }

  /**
   * 入站消息此刻在会话历史里的样子（不含时间戳）与它的归档正文；给了 turn 的记回合，arrived 为真的（一到就记下、还没判完的那一条）
   * 记 Arrived，backfilled 为真的（补记的）记 Backfilled
   */
  function entryOf(
    incoming: IncomingMessage,
    { turn, arrived = false, backfilled = false }: { turn?: ArchiveTurn; arrived?: boolean; backfilled?: boolean },
  ): { working: IncomingMessage; message: Message & { content: string } } {
    const attachments = attachmentList(incoming);
    const working: IncomingMessage = {
      ...incoming,
      attachments: arrived ? incoming.attachments : incoming.attachments?.map(a => ({ ...a })),
      _attachmentDescriptions: describedOrReferenced(incoming, attachments),
    };

    const speaker = speakerOf(working, {
      sessionManager: sessionManager.present ? sessionManager.use : undefined,
      authority: authority.present ? authority.use : undefined,
    });
    const content = buildIncomingContent(working, speaker);

    // 把会话身份信息存入 metadata，供向量检索/上下文渲染等场景使用
    const meta: Record<string, unknown> = {};
    if (working.userId) meta[WellKnownMetadataKeys.UserId] = working.userId;
    if (working.nickname) meta[WellKnownMetadataKeys.Nickname] = working.nickname;
    if (working.platform) meta[WellKnownMetadataKeys.Platform] = working.platform;
    if (working.groupId) meta[WellKnownMetadataKeys.GroupId] = working.groupId;
    if (working.groupName) meta[WellKnownMetadataKeys.GroupName] = working.groupName;
    if (working.sessionType) meta[WellKnownMetadataKeys.SessionType] = working.sessionType;
    // 平台侧消息 ID（如 OneBot message_id），用于"引用回复"反查归档原文
    if (working.messageId) meta[WellKnownMetadataKeys.MessageId] = working.messageId;
    // 发言人写的话、附件清单与转发：归档正文拼进了发送者前缀、转发的展开、引用与附件描述（给模型看），读历史给人看的一方取
    // 这三样；转发只记 id 与事实，展开已在归档正文里
    if (working.content !== content) {
      meta[WellKnownMetadataKeys.SpokenContent] = working.content;
    }
    if (working.forwards?.length) {
      meta[WellKnownMetadataKeys.Forwards] = working.forwards.map(({ id, facts }) => (facts ? { id, facts } : { id }));
    }
    // 加了发送者前缀时记下用的标签：把归档正文重排给模型或界面看的一方按它去掉这一层
    const label = speaker && getSenderLabel(speaker.nickname, speaker.userId);
    if (label) meta[WellKnownMetadataKeys.SenderLabel] = label;
    if (attachments.length > 0) meta[WellKnownMetadataKeys.Attachments] = attachments;
    // 触发与来源溯源：用于区分真实用户消息 vs proactive 代发任务/调度等系统注入，也方便事后审计"agent 在 X 群做过什么"
    if (working.triggerType) meta[WellKnownMetadataKeys.TriggerType] = working.triggerType;
    if (working.source) meta[WellKnownMetadataKeys.Source] = working.source;
    // 一到就记下、还没判完的：读历史的一方据此认出截断点之后可能还在判定、排着或要插进一轮的话
    if (arrived) meta[WellKnownMetadataKeys.Arrived] = true;
    // 事后补记进历史的：没交给过她，也没经触发判定
    if (backfilled) meta[WellKnownMetadataKeys.Backfilled] = true;
    // 进了哪一轮、怎么进的：会话服务据此把它归回回合，连对话回滚据此只删这一轮的
    if (turn) {
      meta[WellKnownMetadataKeys.TurnId] = turn.turnId;
      meta[WellKnownMetadataKeys.TurnEntry] = turn.entry;
    }
    // 平台事件合成的入站给人看的那句：读历史的一方据此把它画成通知
    recordText(meta, working.text);
    // 被 @ 的人只从发言人自己写的话里取：引用、附件描述与转发里别人 @ 的不算
    const mentions = extractMentions(working.content);
    if (mentions.length > 0) meta[WellKnownMetadataKeys.Mentions] = mentions;

    // proactive 代发任务（如工作流的 agent 节点）：作为 notice 角色 + kind='cross-session-delegation' 落盘，
    // 与 plugin-agent 的 buildMessages 保持一致，避免目标会话下次回看历史时
    // 把派发任务误读为「曾经有用户说过这个」。
    //
    // 宿主通知同样落成 notice，kind='host-notice'。只归档宿主正文：注入方包好的不可信段
    // （hostNotice.untrusted）不写进消息也不写进 metadata——归档的 notice 出口转成 system，
    // 之后这个房间每一轮都看得到它，不可信段只能在当轮出现。子类、id、给界面的事实与给人看的文字另记，读历史的一方据此画通知
    if (working.hostNotice) {
      const { kind, id, facts, text } = working.hostNotice;
      meta[WellKnownMetadataKeys.HostNoticeKind] = kind;
      if (id) meta[WellKnownMetadataKeys.HostNoticeId] = id;
      if (facts) meta[WellKnownMetadataKeys.HostNoticeFacts] = facts;
      recordText(meta, text);
    }
    const directive = working.hostNotice
      ? WellKnownKinds.HostNotice
      : working.triggerType === 'proactive'
        ? WellKnownKinds.CrossSessionDelegation
        : undefined;

    // 平台事件转成的入站（如戳一戳）仍是 user 消息，子类（noticeType）记成 kind，读历史的一方据此给出通知的种类
    const message: Message & { content: string } = {
      role: directive ? 'notice' : 'user',
      kind: directive ?? working.noticeType,
      content,
      name: directive ? undefined : getMessageName(working.userId),
      metadata: Object.keys(meta).length > 0 ? meta : undefined,
    };

    return { working, message };
  }

  /** 通知监听者：这条入站在会话历史里的记录定下来了（archivedMessage 是写下的那一条），与 agent 是否回复无关 */
  function announceIncoming(incoming: IncomingMessage, archivedMessage: Stamped): void {
    void events.use.emit('inbound:message:archived', { sessionId: incoming.sessionId, incoming, archivedMessage });
  }

  /**
   * 写入定稿，不发 inbound:message:archived。新记录按 turn 记回合。已有到达记录的按原时间戳定稿，保留改写过的正文和附件清单。
   * 到达记录已清掉时，进了一轮的在原位另记：会话时钟已越过这个时间戳，不会撞上别的记录；没进哪一轮的不另记，清掉的不写回来。已删除的
   * 会话不再添记录（见 write）。
   */
  async function record(
    incoming: IncomingMessage,
    turn: ArchiveTurn,
    reserve: boolean,
  ): Promise<{ working: IncomingMessage; message: Stamped & { content: string }; edited?: Snapshot } | undefined> {
    const { recordedAt } = incoming;
    const { working, message: entry } = entryOf(incoming, recordedAt === undefined ? { turn } : {});
    const { sessionId } = working;
    let message: Stamped | undefined;
    let edited: Snapshot | undefined;
    if (recordedAt === undefined) message = await write(sessionId, entry, { wanted: arrivedAt(incoming), reserve });
    else {
      const { store, arrival } = pendingRecord(sessionId, recordedAt);
      const [current] = await store.getMessagesBySessionRange(sessionId, recordedAt, recordedAt);
      if (current) {
        // 人工改写过的正文和清单以实存为准。若这条在读后被清掉，原位另记仍用入站本身。
        let { content, metadata } = entry;
        if (arrival && !isDeepStrictEqual(current, arrival.recorded)) {
          edited = arrival;
          content = current.content ?? '';
          const key = WellKnownMetadataKeys.Attachments;
          metadata = { ...metadata };
          if (current.metadata?.[key]) metadata[key] = current.metadata[key];
          else delete metadata[key];
        }
        if (await store.replaceMessageAt(sessionId, recordedAt, content, metadata ?? {}))
          message = { ...entry, content, metadata, timestamp: recordedAt };
        else edited = undefined;
      }
      if (!message && turn) message = await write(sessionId, entry, { at: recordedAt });
    }
    if (!message) return undefined;
    if (debugLogs && working.attachments?.length) {
      logger.use.debug(
        `附件消息已写入记忆: session=${sessionId}, attachments=${working.attachments.length} | ${message.content}`,
      );
    }
    return { working, message: message as Stamped & { content: string }, edited };
  }

  /** 记录未改动时换上整段描述与清单。有人改写过时，保留现有文字和附件，只填空位。 */
  function complete(incoming: IncomingMessage, { recorded, before }: Snapshot, backfilled = false) {
    const { sessionId, platform } = incoming;
    const recognized = attachmentList(incoming);
    const descriptions = describedOrReferenced(incoming, recognized);
    const join = (content: string, _attachmentDescriptions: typeof before) =>
      buildIncomingContent({ sessionId, platform, content, _attachmentDescriptions });
    const fill = (current: Message) => {
      const { Attachments, SpokenContent } = WellKnownMetadataKeys;
      const stored = current.metadata?.[Attachments] as ArchivedAttachment[] | undefined;
      if (!Array.isArray(stored)) return;
      let content = current.content ?? '';
      const tail = join('', before);
      const intact = content === recorded.content && content.endsWith(tail);
      let attachments = recognized;
      let slots = descriptions;
      if (isDeepStrictEqual(current, storedMessage(recorded))) {
        if (!intact || recognized.length !== stored.length) return;
      } else {
        const edits = intact ? [...(before ?? [])] : [];
        attachments = stored.map((old, i) => {
          const text = descriptions?.[i];
          const prior = before?.[i];
          if (!text || text === prior || old.description || !recognized[i]) return old;
          const { name: _, ...next } = recognized[i];
          if (old.kind !== next.kind || (old.ref && old.ref !== next.ref)) return old;
          const pointer = pointerTo(old);
          if (prior && prior !== pointer) return old;
          if (pointer && (!intact || !prior)) {
            if (!content.includes(pointer)) return old;
            // 正文里已有引用时，媒体服务只交描述。就地填图须带回引用，不能把描述里的替换符当指令。
            const replacement = next.description ? pointerTo(old, next.description) : referenced(old, text);
            content = content.replace(pointer, () => replacement as string);
          } else edits[i] = text;
          return { ...old, ...next };
        });
        slots = edits;
      }
      content = join(intact && tail ? content.slice(0, -tail.length).replace(/\n$/, '') : content, slots);
      if (content === current.content && isDeepStrictEqual(stored, attachments)) return;
      const metadata = { [SpokenContent]: current.content, ...current.metadata, [Attachments]: attachments };
      return { ...current, content, metadata };
    };
    const final = backfilled ? undefined : { ...incoming, _attachmentDescriptions: descriptions };
    return supplement(sessionId, recorded.timestamp, fill, final);
  }

  /** 补记的各条的识别排成的一队，不论哪个会话：一条落定了才开始下一条（见 backfillIncoming） */
  let backfillRecognition: Promise<void> = Promise.resolve();

  /**
   * 补记的一条识别附件（incoming 是补记时取走的那份拷贝，recorded 是写下的那一条）：交给识别的带着写下的时间戳（recordedAt），读的
   * 前文截到这一条之前；落定之后按时间戳补成带描述的样子，改到了发 memory:messages-rewritten。轮到时本插件已开始停用的不识别（停用
   * 只等在识别的那一条）；与写下时一样的不改；那一条已不在（清了消息历史、删了会话）的不补
   */
  async function describeBackfilled(incoming: IncomingMessage, snapshot: Snapshot): Promise<void> {
    if (lifecycle.use.signal.aborted) return;
    incoming.recordedAt = snapshot.recorded.timestamp;
    await recognition(incoming);
    await complete(incoming, snapshot, true);
  }

  async function recordOutbound(msg: OutgoingMessage, delivering: boolean): Promise<void> {
    // 要记的内容在第一次等待之前取走（契约：调用之后对消息的改写不算）
    const { sessionId } = msg;
    // 各条同时排进这个会话的写入，夹不进别的写入
    const writes = outboundRecords(msg).map(async ({ message, pending: attachment }) => {
      const stored = await write(sessionId, message, { reserve: !!attachment });
      if (!stored) {
        if (delivering) throw new Error('子会话已删除，消息未送达');
        return;
      }
      // 每条只等自己的落库通知，其他条写入失败也要完成已写条目的补描述并释放时间戳。
      await announce(sessionId, stored);
      if (!attachment) return;
      track(
        describeLater(sessionId, stored, attachment)
          .finally(() => pending.delete(slot(sessionId, stored.timestamp)))
          .catch(err => {
            if (!lifecycle.use.signal.aborted)
              logger.use.warn('[message-archive] 发出的附件没能补上描述，这一条不带描述:', err);
          }),
      );
    });
    // 投递可在一条失败时交回失败，停用仍要等其余已排队的写入。
    if (delivering) track(Promise.allSettled(writes));
    await Promise.all(writes);
  }

  // 子会话没有窗口，任何适配器都不认领它的出站：还没人认领的由这里认领，记进子会话自己的历史即算送达
  events.use.on('outbound:message', msg => {
    if (msg.delivery || !sessionManager.present) return;
    if (!sessionManager.use.getSession(msg.sessionId)?.parentId) return;
    msg.delivery = recordOutbound(msg, true).then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error: textOf(error) }),
    );
  });

  return {
    saveMessage,

    recordOutbound: msg => recordOutbound(msg, false),

    async recordArrival(incoming: IncomingMessage): Promise<void> {
      if (incoming.triggerType === 'idle') return;
      const { sessionId, recordedAt: at } = incoming;
      // 记过的：那一条还在就不另记，已被删掉（如清空了历史）的重新记
      if (at !== undefined) {
        const { store } = pendingRecord(sessionId, at);
        if ((await store.getMessagesBySessionRange(sessionId, at, at)).length > 0) return;
      }
      const { working, message } = entryOf(incoming, { arrived: true });
      const stored = await write(working.sessionId, message, { wanted: arrivedAt(incoming), reserve: true });
      // 删过的会话不记、不识别
      if (!stored) return;
      pendingRecord(working.sessionId, stored.timestamp).arrival = {
        recorded: storedMessage(stored),
        before: working._attachmentDescriptions,
      };
      incoming.recordedAt = stored.timestamp;
      const token = {};
      Object.assign(incoming, { [arrival]: token });
      abandoned.register(token, { pending, key: slot(working.sessionId, stored.timestamp) }, token);
      // 附件一到就开始识别，在记下之后（识别读的前文截到这一条之前）。判定、交给 agent 与归档对同一条消息（同一个对象或它的展开
      // 拷贝）等它时命中这一次，出错由媒体服务记一条告警
      if (incoming.attachments?.length && media.present) void media.use.processMessage(incoming).catch(() => {});
    },

    async archiveIncoming(incoming: IncomingMessage, turn?: ArchiveTurn): Promise<Message | undefined> {
      // 空闲开话题的提示是写给模型的话，不是谁的发言，也不是要留档的事件：不落档、不发 inbound:message:archived
      if (incoming.triggerType === 'idle') return undefined;
      const recognized = recognition(incoming);
      // 写入定稿后就交回。有附件识别时，存档等识别结束后在后台补描述，再发 inbound:message:archived。
      const token = (incoming as IncomingMessage & { [arrival]?: object })[arrival];
      let recorded: Awaited<ReturnType<typeof record>>;
      try {
        recorded = await record(incoming, turn, !!recognized);
      } finally {
        if (token) abandoned.unregister(token);
        if (incoming.recordedAt !== undefined && (!recorded || !recognized))
          pending.delete(slot(incoming.sessionId, incoming.recordedAt));
      }
      if (!recorded) return undefined;
      const { working, message, edited } = recorded;
      if (recognized) {
        track(
          recognized
            .then(() => complete(incoming, edited ?? { recorded: message, before: working._attachmentDescriptions }))
            .finally(() => pending.delete(slot(working.sessionId, message.timestamp)))
            .catch(err =>
              logger.use.warn(`[message-archive] 识别落定之后没能补上那一条（session=${working.sessionId}）:`, err),
            ),
        );
      } else announceIncoming(working, message);
      return message;
    },

    async archiveNotice(opts: ArchiveNoticeOptions): Promise<Message | null> {
      const entry = noticeEntry(opts);
      if (!entry) return null;
      const message = await write(opts.sessionId, entry, { wanted: opts.timestamp });
      if (!message) return null;

      if (debugLogs) {
        logger.use.debug(
          `[notice 入档] session=${opts.sessionId} type=${opts.noticeType}${opts.subType ? `/${opts.subType}` : ''} | ${entry.content}`,
        );
      }

      return message;
    },

    async backfillIncoming(sessionId, entries, notice): Promise<void> {
      // 要记的内容在调用时取走：写下的那一条（时间戳先取发送时间，写时错开），带附件的另留一份交给识别：附件是这时的拷贝，描述位
      // 照交来的样子，与实时那条路交给识别的一样。source 是交来的那条，写进之后在它上面写时间戳
      type Row = Snapshot & { source?: IncomingMessage; incoming?: IncomingMessage };
      const rows: Row[] = entries.map(({ message: source, at }) => {
        const { working, message } = entryOf(source, { backfilled: true });
        const incoming = working.attachments?.length
          ? { ...source, sessionId, attachments: working.attachments }
          : undefined;
        return { recorded: { ...message, timestamp: at }, source, incoming, before: working._attachmentDescriptions };
      });
      if (rows.length === 0) return;
      const head = notice && noticeEntry(notice);
      if (head) {
        const earliest = rows.reduce((at, { recorded }) => Math.min(at, recorded.timestamp), Infinity);
        rows.unshift({ recorded: { ...head, timestamp: earliest } });
      }
      // 不经 write：时间戳不由时钟取，按发送时间插回历史中间，避开已存着的各条；不发写完的通知
      let written = 0;
      try {
        await queued(sessionId, async () => {
          if (retired(sessionId)) return;
          const store = memory.list()[0]?.use ?? memory.use;
          // 按交来的先后写：同一毫秒的几条，先交来的占住那一毫秒，后交来的往后错开
          for (const { recorded, source, incoming } of rows) {
            while (
              pending.has(slot(sessionId, recorded.timestamp)) ||
              (await store.getMessagesBySessionRange(sessionId, recorded.timestamp, recorded.timestamp)).length > 0
            )
              recorded.timestamp += 1;
            if (retired(sessionId)) return;
            await store.saveMessage(sessionId, recorded);
            written++;
            if (source) source.recordedAt = recorded.timestamp;
            if (incoming) pending.set(slot(sessionId, recorded.timestamp), { store });
            clocks.set(sessionId, Math.max(clocks.get(sessionId) ?? 0, recorded.timestamp));
          }
        });
      } finally {
        // 即使后续写入失败，也要通知已写入的部分并交给识别。错误由调用方处理。
        if (written) {
          const timestamps = rows.slice(0, written).map(({ recorded }) => recorded.timestamp);
          await events.use.emit('memory:messages-inserted', { sessionId, timestamps });
          await events.use.emit('history:changed', { sessionId });
          const tail = backfillRecognition;
          for (let i = 0; i < written; i++) {
            const row = rows[i];
            const { incoming, recorded } = row;
            if (!incoming) continue;
            backfillRecognition = backfillRecognition
              .then(() => describeBackfilled(incoming, row))
              .finally(() => pending.delete(slot(sessionId, recorded.timestamp)))
              .catch(err => logger.use.warn(`[message-archive] 补记的附件没能补上描述（session=${sessionId}）:`, err));
          }
          if (backfillRecognition !== tail) track(backfillRecognition); // 停用时等队尾即可
        }
      }
    },

    async findByMessageId(sessionId: string, messageId: string, scanLimit?: number): Promise<Message | null> {
      if (!messageId) return null;
      // 缺省 100；撤回反查按需显式传大窗（见 onebot 撤回处）。不抬缺省：
      // 引用回填热路径也调本方法并按 maxDepth 递归，缺省窗口抬多少，它每层就多扫多少条。
      const limit = Math.max(1, Math.min(2000, Math.floor(scanLimit ?? 100)));
      const history = await memory.use.getFullHistory(sessionId, limit);
      // 从最新往旧找：引用通常指向最近发的消息
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const m = history[i];
        const mid = m.metadata?.[WellKnownMetadataKeys.MessageId];
        if (mid != null && String(mid) === messageId) return m;
      }
      return null;
    },
  };
}
