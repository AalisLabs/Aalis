import type {} from '@aalis/api-events'; // declaration merging 锚点（下方 EventMap 增强）
import { roomClass, rootSessionOf, type SessionInfo } from '@aalis/api-session-manager';
import { isStorageUri, isWebUrl } from '@aalis/api-storage';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import {
  buildIncomingContent,
  type IncomingMessage,
  type Message,
  type MessageAttachment,
  type OutgoingMessage,
} from '@aalis/schema-message';
import { archivedAttachments, archivedDescriptions } from './attachments.js';
import { t } from './texts.js';

export { archivedAttachments, archivedDescriptions, attachmentPointer, withPointer } from './attachments.js';

/** 平台通知/事件归档参数（参考 OneBot v11/v12 notice 规范） */
export interface ArchiveNoticeOptions {
  /** 归档目标会话 ID（与正常消息共用同一会话） */
  sessionId: string;
  /** 通知类型：onebot 中的 notice_type / detail_type，例如 group_ban、group_recall、group_increase 等 */
  noticeType: string;
  /** 通知子类型（如 v11 group_ban 的 ban / lift_ban） */
  subType?: string;
  /** 人类可读的描述文本，将作为 notice 消息内容写入记忆 */
  content: string;
  /**
   * 描述是要翻译的文字时，它的文字对象（content 写它按原文渲染的整句）：记进元数据的 WellKnownMetadataKeys.Text，
   * 界面按读者的语言显示
   */
  text?: TextRef;
  /** 平台标识（如 onebot） */
  platform?: string;
  /** 触发者用户 ID */
  userId?: string;
  /** 被操作者用户 ID（如禁言对象、撤回消息发送者） */
  targetId?: string;
  /** 群 ID（群聊场景） */
  groupId?: string;
  /** 操作者用户 ID（如管理员） */
  operatorId?: string;
  /** 事件时间戳（毫秒），缺省使用当前时间 */
  timestamp?: number;
  /** 任意附加数据（持续时长、消息 ID 等），透传至 metadata */
  data?: Record<string, unknown>;
}

/**
 * 同一会话里经存档写进会话历史的各条时间戳各不相同，与记忆里这个会话已存着的各条也不同（回滚按时间戳删，按时间戳改一条）：每个会话
 * 一个时钟，四个写入口（saveMessage、recordArrival 与 archiveIncoming 记的新一条、recordOutbound、archiveNotice）共用，想要的时间戳
 * （saveMessage 是消息带的，archiveNotice 是 options.timestamp，recordArrival 与 archiveIncoming 是这条收到的时刻 receivedAt、不早于这个
 * 会话上次清空历史的时刻，recordOutbound 与没有的取此刻）晚于这个会话上一条、也晚于这个会话在记忆里存着的最后一条就照用，否则记成
 * 两者中较晚的加 1 毫秒；别的会话的时间戳不影响它。删了会话时钟不归零：之后的一代接着往后排，与删除
 * 之前的一代不会撞上同一个时间戳（删除之前一到就记下的话之后补的时候，按时间戳改不到新一代的哪一条）。同一会话的各条按调用的先后写进记忆、发
 * message-archive:written：这个会话里先调用的都写完、通知完，才取时间戳写这一条，时间戳的先后就是调用的先后。只有两处例外：
 * archiveIncoming 补一到就记下的那一条、那一条已被删掉时另记的一条不取时间戳，用那一条的（见 archiveIncoming）；一条入站没写成、再交来
 * 记的，排在没写成时轮到它的位置，那之后别的各条已经写下了也排在它们前面。
 * 存档按记忆服务的每次登记分别读取时间戳下限，同名重新登记也重新读。
 *
 * 删过、不会再回来的会话（api-session-manager 的 isRetired，轮到写时问）不往里添：删除的清理已经跑过或正在等着跑，写进去的之后没有
 * 谁再清。各入口都一样，不写、不发写完与归档的通知：recordArrival 不写 recordedAt、不识别，archiveIncoming 回 undefined，archiveNotice
 * 回 null。子会话投递排队期间被删而跳过写入时，存档回报未送达。按时间戳改写已有的一条不算添。会话管理不在时没有删除，照常写。
 * 标了 cleared 的入站（schema-message：到了之后会话清掉过消息历史，网关写）同样不往里添，也是轮到写时看：recordArrival 与 archiveIncoming
 * 不另记新的，也不把已清掉的那一条写回来，不写 recordedAt、不发通知，archiveIncoming 回 undefined
 */
export interface MessageArchiveService {
  /** 写一条进会话历史，交回记下的那一条（带记下的时间戳）；删过的会话不写，交回 undefined */
  saveMessage(sessionId: string, message: Message): Promise<Message | undefined>;
  /**
   * 话一到就记：记的是调用时它的样子（不等附件识别）、不带回合，元数据带 Arrived（schema-message）；记下之后把这一条的时间戳写在消息的
   * recordedAt 上，这时不发 inbound:message:archived。之后交给 archiveIncoming 的带着这个 recordedAt（同一个对象或它的拷贝）时补这一条、
   * 不另记，兑现之前交给 archiveIncoming 的另记一条。有附件的消息只有记下之后才交给媒体服务开始识别（api-media 的
   * processMessage，不等它）：之后对同一条消息（同一个对象或它的展开拷贝）要识别结果的一方（判定、输入阶段、archiveIncoming）命中
   * 这一次。记过的（带 recordedAt）再交来，那一条还在就不另记，已被删掉的重新记（标了 cleared 的不记）。
   *
   * 空闲开话题的提示（triggerType 为 idle）不落档、不识别（同 archiveIncoming）；删过的会话一样，不写 recordedAt
   */
  recordArrival(message: IncomingMessage): Promise<void>;
  /**
   * 把一条入站消息记成最终的样子，发一次 inbound:message:archived。同一条消息只交给它一次：没交给 agent 的由网关交（相位里不回、照样
   * 留下的与叫停时放掉的，见 api-gateway 的 keep 与 abort），交给 agent 的由 agent 在它进了一轮或被放掉时交。存档写入定稿后交回实际写入
   * 的那一条，不等附件识别。
   * 有附件识别时，api-media 的 processMessage 将结果写回入参。识别结束后，存档在后台按原时间戳补描述，再发 inbound:message:archived。
   * 存档停用时等待补写完成。补写前记录已删除的，不补写、不发事件。
   * - 不带 recordedAt 的（没经 recordArrival 记过）记一条新的。turn 是它进的那一轮（agent 开轮或插入时给）：回合 id 与进入方式
   *   （opened 开轮，joined 插进在跑的一轮）记进元数据的 TurnId、TurnEntry；没进一轮的（被触发判定或流控吞掉的、被放掉的）不给。
   * - 带 recordedAt 的按时间戳读回那一条，用 replaceMessageAt 定稿。记录未变时更新整条，改写过时保留实存的正文与附件清单，只更新
   *   其余元数据。两种情况都不带 Arrived、不记回合，不发 memory:messages-rewritten。那一条已被删掉时，进了一轮的（给了 turn，没有标
   *   cleared）在它到的位置另记一条：时间戳就是那一条的，聊天记录照到的先后，同样不带 Arrived、不记回合；没进一轮的不另记，交回
   *   undefined、不发事件。
   *   定稿、原位另记与补描述都用到达时写入的那家记忆。它的登记撤回了的（提供者重载过，或换了一家），定稿时改用此刻选中的那一家：同一时刻
   *   正文与记下时一样的就是那一条，没有的照已被删掉处理，记着别的一条的拒绝。后台补描述途中撤回的不换，失败记告警。
   *
   * 空闲开话题的提示（triggerType 为 idle）不落档：它是写给模型的话，不是谁的发言，也不是要留档的事件；回 undefined，不发
   * inbound:message:archived。调用方不必自己挡
   */
  archiveIncoming(
    message: IncomingMessage,
    turn?: { turnId: string; entry: 'opened' | 'joined' },
  ): Promise<Message | undefined>;
  /**
   * 按送达的快照把出站消息记进会话历史，所有平台一条规则（送达之后发 outbound:delivered 的适配器由存档据此调，送达本身就是写进
   * 会话历史的适配器直接调、等它兑现，没有窗口的子会话由存档认领后调）。要记的内容在调用时同步取走：调用之后对消息的改写不算，
   * 调用方不必另做快照。
   *
   * 1. 不是她回复的文字记成事件标记（schema-message 的 outboundMarkerMessage）；她的回复由 agent 存档，不记。
   * 2. 附件逐个记，不分来源、种类，也不分是否随她的回复发出，按有没有地址分（{@link outboundAddress}）。有地址的按
   *    outboundMediaMessage 记（她发的 role assistant，插件发的 role notice），元数据带 SentRef，文件的描述位写文件名、另带
   *    SentName；没有地址的（data URL、file:// 与本机路径）记成事件标记，正文与元数据的文字对象是 {@link unaddressedText}，
   *    不把内容写进正文。
   * 3. 每条记录的元数据带出站的 Source、TurnId、CallId 与 ApprovalId，都是有才记。
   * 4. 图、音、视频的描述取附件带的，发出即记、不等识图。她发的网址图片与视频没带描述时，参考实现记完之后在后台识图，补到后经
   *    记忆的 replaceMessageAt 按时间戳改写这一条、发 memory:messages-rewritten。
   *
   * 全部记录写完才兑现（不等后台的识图），写失败时以原因拒绝，已写成的几条不撤回。
   */
  recordOutbound(message: OutgoingMessage): Promise<void>;
  /** 平台 notice/事件入档（系统级条目，不会触发 agent 响应） */
  archiveNotice?(options: ArchiveNoticeOptions): Promise<Message | null>;
  /**
   * 补记会话 sessionId 里漏掉的入站消息（如平台适配器从平台取回的、断开期间或收到了却没能记下的）：各条按它的发送时间 at（毫秒）插进会话历史
   * 里它该在的位置，正文与元数据同 archiveIncoming 记的新一条（不记回合），另带 Backfilled（schema-message）。不发
   * message-archive:written 与 inbound:message:archived（它们的监听方把收到的当成刚到的消息），写进了至少一条时各发一次
   * memory:messages-inserted（带真写下的各条的时间戳）与 history:changed（api-memory），读历史的一方据此补上、重新取。给了 notice（如补到了上限、更早的没有补上）时在补进的最早一条之前记
   * 这条通知，记法同 archiveNotice，不带 Backfilled；entries 为空时什么都不记。
   *
   * 带附件的写进之后在后台交给媒体服务识别（api-media 的 processMessage；交给它的消息带着写下的时间戳 recordedAt，识别读的前文
   * 截到这一条之前），识别落定之后按时间戳把那一条补成带描述的样子（记忆的 replaceMessageAt），改到了发 memory:messages-rewritten，
   * 那一条已不在的不补。补记的各条不论在哪个会话，一条识别落定了才开始下一条：补回来的可能有几百条，不一下子都开始识别。兑现不等
   * 识别。写进了的，在交来的那条 message 的 recordedAt 上写下它的时间戳。后续写入失败时，存档为已写入的部分通知历史变化并安排补描述，
   * 再把错误交回调用方，没有 recordedAt 的就是没写进的。
   *
   * 调用方交来的 at 不晚于此刻。
   * 时间戳照用 at，与这个会话已存着的一条同一毫秒时往后错开 1 毫秒，直到不撞；同一毫秒的几条按交来的先后排（先交来的在前，通知
   * 在各条之前）。补进的晚于时钟（见上）时把时钟抬到最晚的那一条，之后写的排在它后面。排在这个会话的写入里，与别的入口一条接一条；
   * 删过的会话不写（同别的入口）。不去重：历史里已有的由调用方挡掉
   */
  backfillIncoming?(
    sessionId: string,
    entries: ReadonlyArray<{ message: IncomingMessage; at: number }>,
    notice?: Omit<ArchiveNoticeOptions, 'sessionId' | 'timestamp'>,
  ): Promise<void>;
  /**
   * 在指定会话完整历史（含压缩归档掉的）最近 `scanLimit` 条里从新往旧查找 metadata.messageId 命中的归档消息。
   * 用于"引用回复"反查我方原文（含图片描述等富信息），避免远端再拉一次，以及撤回通知找被撤回的那条。
   * 命中返回归档消息；缺省 scanLimit=100，最多 2000。
   */
  findByMessageId?(sessionId: string, messageId: string, scanLimit?: number): Promise<Message | null>;
}

/**
 * 出站附件记进会话历史用的地址（{@link MessageArchiveService.recordOutbound} 第 2 条）：ref，没有 ref 时 data 是网址或存储地址的
 * 取 data；data URL、file:// 与本机路径没有。发送前要改写 data 的适配器（如换成自己落盘的副本）先按它把原来的地址留在 ref 上
 */
export function outboundAddress(att: MessageAttachment): string | undefined {
  return att.ref ?? (isWebUrl(att.data) || isStorageUri(att.data) ? att.data : undefined);
}

/** 没有地址的出站附件记成的那一句（recordOutbound 第 2 条）：「[种类] 名字」，没有名字时只写种类 */
export function unaddressedText(att: MessageAttachment): TextRef {
  const kind = t(att.kind);
  return att.name ? t('unaddressed', { kind, name: att.name }) : t('unaddressedKind', { kind });
}

/** {@link speakerOf} 判说话人要问的两个服务，都可缺：调用方按自己可选依赖的在场情况给 */
export interface SpeakerDeps {
  /** 会话管理：按 id 取会话记录 */
  sessionManager?: { getSession(sessionId: string): SessionInfo | undefined };
  /** 权限服务：谁是 owner、owner 在某个平台登记的账号 */
  authority?: {
    isOwner(platform: string, userId?: string): boolean;
    ownerOn(platform: string): { userId: string } | undefined;
  };
}

/**
 * 入站消息归档文本的说话人，交给 schema-message 的 buildIncomingContent 加前缀。依次：
 * 1. 带 source 的（子代理、定时任务、工作流、宿主通知、平台事件合成的通知等内部注入）不给：不是任何人的发言；
 * 2. 根会话的受众只有 owner（api-session-manager 的 roomClass 为 owner-only）时不给；
 * 3. 从别的平台往房间里插话（入口平台不是根会话的出生平台）、发言者是 owner 时，给 owner 在
 *    出生平台登记的账号，没登记时给这条消息自己的身份；
 * 4. 其余给这条消息自己的昵称与账号。
 * 会话管理不在时第 2、3 条判不出，按第 4 条；权限服务不在时没有人是 owner。
 */
export function speakerOf(
  incoming: IncomingMessage,
  { sessionManager, authority }: SpeakerDeps,
): Pick<IncomingMessage, 'nickname' | 'userId'> | undefined {
  if (incoming.source) return undefined;
  const own = { nickname: incoming.nickname, userId: incoming.userId };
  if (!sessionManager) return own;
  const lookup = (id: string) => sessionManager.getSession(id);
  const isOwner = (platform: string, userId?: string) => authority?.isOwner(platform, userId) ?? false;
  const root = rootSessionOf(lookup(incoming.sessionId), lookup);
  if (roomClass(root, lookup, isOwner) === 'owner-only') return undefined;
  const birth = root?.originPlatform;
  if (birth === undefined || birth === incoming.platform || !isOwner(incoming.platform, incoming.userId)) return own;
  const account = authority?.ownerOn(birth);
  return account ? { userId: account.userId } : own;
}

/**
 * 入站消息此刻的归档正文：发送者前缀按 {@link speakerOf}，附件按 {@link archivedDescriptions}。存档写历史、触发判定拼当前
 * 消息、agent 给没有归档的输入拼正文都用它，判定方看到的与存档逐字一致
 */
export function incomingContent(incoming: IncomingMessage, deps: SpeakerDeps): string {
  const _attachmentDescriptions = archivedDescriptions(incoming, archivedAttachments(incoming));
  return buildIncomingContent({ ...incoming, _attachmentDescriptions }, speakerOf(incoming, deps));
}

declare module '@aalis/api-events' {
  interface EventMap {
    /**
     * 经存档写进会话历史的一条写完了，message 是写下的那一条（带记下的时间戳）；四个写入口（saveMessage、recordArrival 与
     * archiveIncoming 记的新一条、recordOutbound、archiveNotice）写的每一条都发。同一会话里按时间戳的先后发，下一条等这一次派发完
     * 才写：旁观会话历史的一方（如会话服务的时间线）按收到的先后就排出与历史相同的次序，时间戳取了、还没写完的那一条不会落在后取的
     * 之后。例外是 archiveIncoming 在一到就记下的那一条的位置另记的一条：它的时间戳早于之后写下的，旁观的一方收到早于已收到的时间戳
     * 时按历史重排。监听方当场处理完，不要等同一会话的存档写入（会互相等住）
     */
    'message-archive:written': [data: { sessionId: string; message: Message }];
  }
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const messageArchive = defineService<MessageArchiveService>('message-archive');
