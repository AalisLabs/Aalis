import { inspect } from 'node:util';
import type {} from '@aalis/api-agent'; // declaration merging 激活点（agent:* 钩子与 agent:prompt 贡献点）——删掉会丢键类型，不可删
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { flowControl } from '@aalis/api-flow-control';
import { chatScopeOf, gateway, INBOUND_PHASE, inOrder, type Tails } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { i18n } from '@aalis/api-i18n';
import { llm } from '@aalis/api-llm';
import {
  type AttachmentReceipt,
  isAttachmentName,
  media,
  sessionAttachments,
  sessionAttachmentsUri,
} from '@aalis/api-media';
import { historyCleared, memory, readRecent } from '@aalis/api-memory';
import {
  type ArchiveNoticeOptions,
  type MessageArchiveService,
  messageArchive,
  outboundAddress,
} from '@aalis/api-message-archive';
import { network } from '@aalis/api-network';
import {
  oneBotMessageId,
  oneBotSentAt,
  type PlatformAdapter,
  type PlatformConnection,
  platform,
  type SessionTypeDecl,
  segmentSource,
  sizeText,
} from '@aalis/api-platform';
import { processService } from '@aalis/api-process';
import {
  deletedSince,
  type RoomAddress,
  roomAddressOf,
  roomKey,
  type SessionInfo,
  sessionManager,
} from '@aalis/api-session-manager';
import { isWebUrl, storage, withoutLocations } from '@aalis/api-storage';
import { type NoticeHandle, webuiServer } from '@aalis/api-webui';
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
import { type ConfigOf, configError, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses, textOf, toSource, truncateParams } from '@aalis/schema-i18n';
import {
  ATTACHMENT_REF_KINDS,
  buildAttachmentRefMatcher,
  escapeMarkup,
  type ForwardedChat,
  formatAttachmentRef,
  formatTimeLabel,
  getSenderLabel,
  type IncomingMessage,
  type Message,
  type MessageAttachment,
  type OutboundDeliveryResult,
  type OutgoingMessage,
  parseAttachmentRefs,
  quoted,
  REPLY_MARKUP,
  stripSenderPrefix,
  WellKnownKinds,
  WellKnownMetadataKeys,
  WellKnownNoticeTypes,
  withForwards,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import WebSocket from 'ws';
import { cacheOneAttachment, type StoreAttachment, warnNotStored } from './attachment-cache.js';
import {
  type AttachmentFailure,
  capReplyMedia,
  downloadForInline,
  inlineMarkupMedia,
  MAX_INLINE_BYTES,
  MEDIA_FETCH_CONCURRENCY,
  materializeAttachments,
  type StreamUpload,
} from './attachments.js';
import { FLASH_ACTIONS, type FlashCall, flashIn, flashUrl, listFlash } from './flash.js';
import { normalizeForwardNodes } from './forward.js';
import {
  createConcurrencyLimited,
  createForwardExpander,
  defaultForwardSummaryPrompt,
  type ForwardConfig,
  fetchForward,
} from './forward-expand.js';
import {
  createLastReceived,
  inboundId,
  type LastRooms,
  RECEIVED_MAX,
  type Received,
  stateOf,
} from './last-received.js';
import { lookupDescriptionByUrl, rememberLandedAlias } from './media-alias.js';
import { extractSentMessageId, SentMessageTracker } from './sent-messages.js';
import { t } from './texts.js';
import type {
  NormalizedMessageEvent,
  NormalizedRequestEvent,
  OneBotActionResponse,
  OneBotConnectionConfig,
  OneBotMessageSegment,
  OneBotProtocol,
  OneBotRawEvent,
  OutgoingPiece,
} from './types.js';
import {
  ATTACHMENT_LABELS,
  hasContent,
  idOf,
  isGroupInviteCard,
  MARKER_URL,
  memberInfo,
  nameOf,
  normalizeOneBotMessage,
  parseContentToSegments,
  replyIdOf,
  saidIn,
  segmentsToText,
  senderId,
  sentText,
} from './types.js';
import { OneBotV11 } from './v11.js';

/**
 * 从原始配置对象中解析出 forward 子配置。
 */
function parseForwardConfig(fwdRaw: ConfigOf<typeof configSchema>['forward']): ForwardConfig {
  return {
    enabled: fwdRaw.enabled,
    maxDepth: Math.max(1, Math.floor(fwdRaw.maxDepth)),
    maxNodesPerLevel: Math.max(1, Math.floor(fwdRaw.maxNodesPerLevel)),
    imageRecognitionConcurrency: Math.max(1, Math.floor(fwdRaw.imageRecognitionConcurrency)),
    recognitionMaxItems: Math.floor(fwdRaw.recognitionMaxItems),
    summarize: fwdRaw.summarize,
    summaryMaxChars: Math.max(80, Math.floor(fwdRaw.summaryMaxChars)),
    summaryInputLimit: Math.floor(fwdRaw.summaryInputLimit),
    summaryPrompt: fwdRaw.summaryPrompt,
  };
}

import { OneBotV12 } from './v12.js';

// ===== 插件元数据 =====

const configSchema = defineConfig({
  connections: {
    type: 'array',
    onInvalid: 'error',
    label: t('connectionsLabel'),
    description: t('connectionsDescription'),
    items: {
      url: {
        type: 'string',
        label: t('urlLabel'),
        required: true,
        onInvalid: 'error',
        description: t('urlDescription'),
      },
      accessToken: {
        type: 'string',
        label: t('accessTokenLabel'),
        secret: true,
        onInvalid: 'error',
        description: t('accessTokenDescription'),
      },
      selfId: { type: 'string', label: t('selfIdLabel'), description: t('selfIdDescription') },
      protocol: {
        type: 'select',
        label: t('protocolLabel'),
        description: t('protocolDescription'),
        default: 'auto',
        options: [
          { label: t('protocolAuto'), value: 'auto' },
          { label: 'OneBot v11', value: 'v11' },
          { label: 'OneBot v12', value: 'v12' },
        ],
      },
    },
    default: [],
  },
  splitMessage: {
    label: t('splitLabel'),
    description: t('splitDescription'),
    fields: {
      enabled: { type: 'boolean', label: t('enable'), description: t('splitEnabledDescription'), default: false },
      delayPerChar: {
        type: 'number',
        label: t('delayPerCharLabel'),
        description: t('delayPerCharDescription'),
        default: 50,
      },
      maxDelay: {
        type: 'number',
        label: t('maxDelayLabel'),
        description: t('maxDelayDescription'),
        default: 3000,
      },
      patterns: {
        type: 'multiselect',
        label: t('patternsLabel'),
        description: t('patternsDescription'),
        allowCustom: true,
        onInvalid: 'error',
        options: [
          { label: t('patternFullStop'), value: '。' },
          { label: t('patternExclamation'), value: '！' },
          { label: t('patternQuestion'), value: '？' },
          { label: t('patternSemicolon'), value: '；' },
          { label: t('patternComma'), value: '，' },
          { label: t('patternEnumComma'), value: '、' },
          { label: t('patternPeriod'), value: '.' },
          { label: t('patternPeriodSpace'), value: '. ' },
          { label: t('patternBang'), value: '!' },
          { label: t('patternQuery'), value: '?' },
          { label: t('patternAsciiSemicolon'), value: ';' },
          { label: t('patternAsciiComma'), value: ',' },
          { label: t('patternAsciiCommaSpace'), value: ', ' },
          { label: t('patternNewline'), value: '\\n' },
          { label: t('patternTab'), value: '\\t' },
          { label: t('patternSpace'), value: ' ' },
        ],
        default: ['。', '！', '？', '.', '!', '?', '\\n'],
      },
    },
  },
  forward: {
    label: t('forwardLabel'),
    description: t('forwardDescription'),
    fields: {
      enabled: {
        type: 'boolean',
        label: t('forwardEnabledLabel'),
        default: true,
        description: t('forwardEnabledDescription'),
      },
      maxDepth: {
        type: 'number',
        label: t('forwardMaxDepthLabel'),
        default: 3,
        description: t('forwardMaxDepthDescription'),
      },
      maxNodesPerLevel: {
        type: 'number',
        label: t('maxNodesLabel'),
        default: 30,
        description: t('maxNodesDescription'),
      },
      imageRecognitionConcurrency: {
        type: 'number',
        label: t('concurrencyLabel'),
        default: 8,
        description: t('concurrencyDescription'),
      },
      recognitionMaxItems: {
        type: 'number',
        label: t('recognitionMaxLabel'),
        default: 32,
        description: t('recognitionMaxDescription'),
      },
      summarize: {
        type: 'boolean',
        label: t('summarizeLabel'),
        default: true,
        description: t('summarizeDescription'),
      },
      summaryMaxChars: {
        type: 'number',
        label: t('summaryMaxCharsLabel'),
        default: 600,
        description: t('summaryMaxCharsDescription'),
      },
      summaryInputLimit: {
        type: 'number',
        label: t('summaryInputLimitLabel'),
        default: 8000,
        description: t('summaryInputLimitDescription'),
      },
      summaryPrompt: {
        type: 'textarea',
        label: t('summaryPromptLabel'),
        default: '',
        description: t('summaryPromptDescription', { prompt: defaultForwardSummaryPrompt('<输出语言>') }),
      },
    },
  },
  reply: {
    label: t('replyLabel'),
    description: t('replyDescription'),
    fields: {
      maxDepth: {
        type: 'number',
        label: t('replyMaxDepthLabel'),
        default: 5,
        description: t('replyMaxDepthDescription'),
      },
    },
  },
  attachmentCache: {
    label: t('cacheLabel'),
    description: t('cacheDescription'),
    fields: {
      maxBytes: {
        type: 'number',
        label: t('cacheMaxBytesLabel'),
        default: 10 * 1024 * 1024,
        min: 1,
        description: t('cacheMaxBytesDescription'),
      },
      fetchMaxBytes: {
        type: 'number',
        label: t('cacheFetchMaxBytesLabel'),
        default: 100 * 1024 * 1024,
        min: 1,
        description: t('cacheFetchMaxBytesDescription'),
      },
    },
  },
});

// ===== 内部类型 =====

/** 单个 WebSocket 连接状态 */
interface ConnectionState {
  config: OneBotConnectionConfig;
  ws?: WebSocket;
  status: 'online' | 'offline' | 'connecting';
  /**
   * 这条连接的账号：配置里写明的，实现端报了别的就换成它（见 takeAccount）。断线之后照旧：会话路由、出站认领、已知账号与身份都
   * 按它，连接没上来时也认
   */
  selfId?: string;
  /**
   * selfId 确认过：实现端在开着的这条连接上报出过它（见 takeAccount），配置里写明的也要等报出。断开（含没连上）与换号时清掉（见
   * leaveAccount）。报出之前，实现端登录的可能是别的账号，这时按 selfId 发出去的会以那个账号发出。发消息、做动作只经确认过的连接
   * （见 connectionAs）
   */
  accountConfirmed: boolean;
  selfNickname?: string;
  /** 自己的频道成员 id（v11 的频道扩展，经 get_guild_service_profile 取）：频道消息里的提及按它认 */
  selfTinyId?: string;
  /** 这条连接断开与换号（见 takeAccount）各加一：在那之前发出的请求回来时按它认出过时 */
  accountEpoch: number;
  /** 最近一次换号之后的 accountEpoch，没换过是 0：过时的是因为换了号还是断开过，按它说（见 leftReason） */
  switchedAt: number;
  protocol?: OneBotProtocol;
  /** 协议设成自动、探测没得出结果时发的提示，探出之后撤回 */
  protocolNotice?: NoticeHandle;
  connectTimer?: ReturnType<typeof setTimeout>;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  lastPong: number;
  pendingActions: Map<
    string,
    {
      action: string;
      resolve: (data: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      /** 查资料的请求发起时的 accountEpoch：停用时不等回执，回执到时换过号的不收（见 sendAction） */
      epoch?: number;
    }
  >;
  /**
   * 实现端回过「不支持」的可选动作（见 sendOptional）：这条连接上不再发。连上时清空，认出实现端标识之后放回这个账号在同一实现端上
   * 记下的（见 unsupportedByAccount）；实现端换了或升级之后重新试
   */
  unsupported: Set<string>;
  /**
   * 这次连上时认出的实现端标识（见 implementationOf）：协议设成自动的在版本检测时认，配置写明协议的按那一版问；断开时清掉，认出之前
   * 与没认出的没有（配置写明协议的连接认出之前已在收发，这时回的不支持只记进这条连接）
   */
  implementation?: string;
  /**
   * 这一遍补存档：列出要补的会话的时刻，与各会话补到了哪（排着或在补、补完了，没补成的记着何时试的）。补完了的与列出之后才建的就是接上了
   * （见 last-received.ts）。request 排一个会话补一次，列出之后才有。离线、未登录、断开、换号与另起一遍时作废整遍
   */
  backfill: {
    readonly progress: Map<string, 'queued' | 'done' | number>;
    listedAt?: number;
    request?: (session: SessionInfo) => void;
  };
  /** 等待确认账号，或已知未登录而等待同账号的有效消息或在线心跳。 */
  backfillPaused?: 'account' | 'login';
  /** 同一连接已经看过 online=true，持续在线心跳不反复触发补存档。 */
  backfillOnlineSeen?: boolean;
  /** 这条连接上最近起的一遍补存档（见 startBackfill）：再起的一遍等它落定才开始 */
  backfilling?: Promise<void>;
}

/** 收件时（或补存档开始时）的连接与它那时的 accountEpoch：交之前的查询按它发，之后断开过或换了号的不再发（见 sendAction） */
interface ReceivedOn {
  state: ConnectionState;
  epoch: number;
}

/**
 * TeaHare 的返回码：发消息、转发或传文件写出去之后断线或没等到结果，可能已经发出去了，它说不准，之后也不补报（确定没发成的回 100）
 */
const RETCODE_UNCERTAIN = 1504;

/**
 * action 的三种结局之一：已经发给实现端，没等到回执（超时，或在飞时连接关闭、适配器停止），或实现端回说它不确定
 * （RETCODE_UNCERTAIN）。实现端可能已经执行，结果未知，不能当作没发出，适配器不重发
 */
class ActionUnconfirmedError extends Error {
  constructor(action: string, why: string) {
    // 协议里查询类的动作都以 get_ 开头（v11 的扩展有写成 _get_ 的），什么都不改
    super(
      /^_?get_/.test(action)
        ? `OneBot action ${action} 没拿到结果（${why}）；这是查询，可以再查`
        : `OneBot action ${action} 结果未知（${why}），可能已经执行；先不要重做，查实际情况或问过对方再定`,
    );
  }
}

/**
 * action 的三种结局之一：实现端回了失败，确定没执行。unsupported 表示实现端不支持这个动作（返回码由协议对象的
 * unsupportedRetcode 给），调用方只在这时才可以改用别的动作名。带文字对象（投递失败的原因给人看），实现端的原话作
 * 参数；message 是它的原文（工具结果取它）
 */
class OneBotActionError extends Error {
  readonly text: TextRef;
  readonly unsupported: boolean;
  constructor(action: string, retcode: number, unsupported: boolean, detail: string | undefined) {
    const text = detail ? t('actionFailedDetail', { action, retcode, detail }) : t('actionFailed', { action, retcode });
    super(text.source);
    this.text = text;
    this.unsupported = unsupported;
  }
}

/**
 * 结清全部在飞 action：清定时器、reject 唤醒等待方、清掉记录。返回结清条数。
 * ws 断开与插件拆卸两条清理路共用——只清定时器不 reject 会让等待方的 promise
 * 永久悬空（重载瞬间在飞的 get_forward_msg/get_msg 静默丢失、闭包泄漏）。在飞的都已发给实现端，按结果未知结清。
 * @internal 导出仅为让对称性可被直接断言。
 */
export function settlePendingActions(
  pendingActions: Map<string, { action: string; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>,
  reason: string,
): number {
  const n = pendingActions.size;
  for (const [, pending] of pendingActions) {
    clearTimeout(pending.timer);
    pending.reject(new ActionUnconfirmedError(pending.action, reason));
  }
  pendingActions.clear();
  return n;
}

// ===== 工具函数 =====

/** 撤回原文的时间标注：同日 HH:mm，跨日 M/D HH:mm（供撤回通知内嵌，纯函数）。 */
function formatRecallClock(ts: number, now: number): string {
  const d = new Date(ts);
  const n = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 通知里的人：标签同别处说话人的（{@link getSenderLabel}），昵称与账号都没有写 fallback（给模型的正文取它的原文） */
function who(nick: string | undefined, id: string | undefined, fallback: TextRef): string | TextRef {
  return getSenderLabel(nick, id) ?? fallback;
}

/**
 * 撤回通知文案（纯函数，供单测）。
 *
 * 能反查到归档原文时，附「发送时间 + 内容摘录」——LLM 由此知道被撤回的**是哪句话**，
 * 而不是只看到一个对它毫无意义的平台 msg id（历史消息呈现给 LLM 时不带 messageId，
 * 只给 id 它对应不上）。查不到原文时退回旧文案（msg id 便于人工排查）。
 *
 * 摘录规则：按存档记下的标签（senderLabel，存档元数据的 SenderLabel）去掉与通知重复的发送者前缀，附件引用去掉地址、只留种类与描述
 * （地址占满这几十个字，断在一半的又取不到东西），压平空白、truncateChars 截断（不切碎代理对——见 llm-lone-surrogate 教训）。
 */
export function buildRecallNoticeContent(opts: {
  isGroup: boolean;
  userLabel: string;
  opLabel?: string;
  messageId?: string;
  original?: { content: string; timestamp?: number; senderLabel?: string };
}): string {
  const { isGroup, userLabel, opLabel, messageId, original } = opts;
  let detail = messageId ? `（msg=${messageId}）` : '';
  if (original?.content) {
    const said = stripSenderPrefix(original.content, original.senderLabel);
    const bare = parseAttachmentRefs(said)
      .reduce(
        (text, { kind, ref }) =>
          text.replace(buildAttachmentRefMatcher(kind, ref), it => `${it.slice(0, it.indexOf(' | ref:'))}]`),
        said,
      )
      .replace(/\s+/g, ' ')
      .trim();
    if (bare) {
      const clock = original.timestamp ? formatRecallClock(original.timestamp, Date.now()) : '';
      detail = `（${clock ? `${clock} 发送` : '原文'}：${quoted(truncateChars(bare, 60, '…'))}）`;
    }
  }
  const head = isGroup
    ? opLabel && opLabel !== userLabel
      ? `${opLabel} 撤回了 ${userLabel} 的消息`
      : `${userLabel} 撤回了一条消息`
    : `${userLabel} 撤回了一条私聊消息`;
  return `[notice/${isGroup ? 'group_recall' : 'friend_recall'}] ${head}${detail}`;
}

/** 本平台的类型：消息带的类型名（v11 的 message_type、v12 的 detail_type）与聊天窗口记下的类型名，群与频道多方、私聊一对一 */
const SESSION_TYPES: readonly SessionTypeDecl[] = [
  { name: 'group', label: t('typeGroup'), multiParty: true },
  { name: 'private', label: t('typePrivate'), multiParty: false },
  { name: 'channel', label: t('typeChannel'), multiParty: true },
];

/** 生成唯一 echo ID */
let echoCounter = 0;
function nextEcho(): string {
  return `aalis_${Date.now()}_${++echoCounter}`;
}

// ===== 附件统一缓存 =====
//
// image/audio/video/file 一律存成会话附件（attachments:/{会话目录}/{原文件名}.{内容哈希}.{扩展名}），便于人工归档、
// 跨轮工具复用、多模态历史回放。详见 ./attachment-cache.ts。

/** 本适配器收到的附件在会话附件元信息里记的入口 */
const PLATFORM = 'onebot';

// ===== 协议版本实例 =====
const protocolV11 = new OneBotV11();
const protocolV12 = new OneBotV12();

/** v11 的频道扩展里取自己频道成员 id 的动作 */
const CHANNEL_PROFILE = 'get_guild_service_profile';

// ===== 重连配置 =====
const RECONNECT_INTERVAL = 5000;
/** 等回执的时限：要长于实现端自己等的，按链接列闪传的文件它最多等 20 秒 */
const ACTION_TIMEOUT = 30000;
const HEARTBEAT_INTERVAL = 30000;
const HEARTBEAT_TIMEOUT = 10000;
const CONNECT_TIMEOUT = 15000;
/** 握手被拒时日志里留的响应体字符数 */
const REJECTED_BODY_LIMIT = 4096;
/** 私聊「正在输入」的重发间隔：实现端显示一次只亮约 2 秒 */
const TYPING_INTERVAL = 1000;

/** 收到闪传时正文里至多列几个文件：实现端一页 18 个，列满一页就不再翻，交出这条消息只多等一次应答 */
const FLASH_LISTED = 18;
/** 收到闪传时为列里面的文件最多等多久：这条消息与同一会话后到的都等着它。取回时不受它管，照 ACTION_TIMEOUT 等 */
const FLASH_LIST_WAIT = 10_000;

// ===== 补存档 =====
/** 每次向实现端要的历史条数 */
const BACKFILL_PAGE = 20;
/** 每个房间最多补的条数：断开太久的只补最近这些 */
const BACKFILL_LIMIT = 100;
/** 一个房间没补成的，至少隔这么久再试：实现端一直取不出时，不每来一条都去取 */
const BACKFILL_RETRY = 60_000;
/** 认历史里已有的消息时头一次读的条数：还没读到停下那一刻之前时加倍再读（见 backfillRoom） */
const BACKFILL_KNOWN_WINDOW = 500;
/** 更早的没有补上时那条通知的种类，历史里认它也靠这个 */
const BACKFILL_NOTICE = 'backfill';

/** 工具经 callActionAs 往群或私聊里发消息的动作：发到哪种窗口，发出的那条在「撤回自己发的消息」里写成什么 */
const SENDING_ACTIONS = new Map<string, { type: 'group' | 'private'; preview: string }>([
  ['send_group_forward_msg', { type: 'group', preview: '[合并转发]' }],
  ['send_private_forward_msg', { type: 'private', preview: '[合并转发]' }],
  ['forward_group_single_msg', { type: 'group', preview: '[转发的消息]' }],
  ['forward_friend_single_msg', { type: 'private', preview: '[转发的消息]' }],
]);
/** 每个适配器实例记下的消息号上限 */
const RECEIVED_IDS_MAX = 5000;
const messageKey = (sessionId: string, id: string) => `${sessionId}:${id}`;
function rememberId(set: Set<string>, key: string) {
  if (set.has(key)) return false;
  if (set.size >= RECEIVED_IDS_MAX) set.delete(set.values().next().value!);
  set.add(key);
  return true;
}

/** 按写入时间过期，读不续期。访问时从最早写入的一端清理，包括再也不会命中的键。 */
function expiring<V>(ttl: number) {
  const entries = new Map<string, { value: V; expires: number }>();
  const prune = () => {
    const now = Date.now();
    for (const [key, entry] of entries) {
      if (entry.expires > now) break;
      entries.delete(key);
    }
  };
  return {
    get(key: string) {
      prune();
      return entries.get(key)?.value;
    },
    set(key: string, value: V) {
      prune();
      entries.delete(key);
      entries.set(key, { value, expires: Date.now() + ttl });
    },
    delete(key: string) {
      entries.delete(key);
    },
  };
}

/** epoch 过时的原因：在它之后换过号，还是只断开过 */
const leftReason = (state: ConnectionState, epoch: number) =>
  t(state.switchedAt > epoch ? 'accountSwitched' : 'connectionDropped');

/** 账号即使换走又换回，原调用也不能再使用这条连接。 */
function accountGuard(state: ConnectionState) {
  const epoch = state.accountEpoch;
  return () => {
    if (state.accountEpoch !== epoch) throw new TextError(leftReason(state, epoch));
  };
}

// ===== 请求事件 =====
/** 好友申请、入群邀请与加群申请合成的系统通知的 IncomingMessage.source */
const REQUEST_SOURCE = 'onebot-request';

// ===== 消息分条逻辑 =====

/**
 * 解析「切割模式列表」：每项是一个字符串，按 JS 风格解码转义序列
 * （\\n→换行、\\t→制表符、\\r→回车、\\\\→反斜杠）。空串与重复项被忽略。
 */
function resolveSplitPatterns(items: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of items) {
    if (raw.length === 0) continue;
    const decoded = raw.replace(/\\([nrt\\])/g, (_, c) =>
      c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : '\\',
    );
    if (!out.includes(decoded)) out.push(decoded);
  }
  return out;
}

/** 转义正则元字符，用于 lookbehind。 */
function escapeForRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 一条消息只能引用一条：正文里的引用标记从第二个起各另起一条 */
function splitQuotes(content: string): string[] {
  const cuts = [...content.matchAll(new RegExp(REPLY_MARKUP, 'g'))].slice(1).map(mark => mark.index);
  return cuts.length ? [0, ...cuts].map((from, i) => content.slice(from, cuts[i]).trim()) : [content];
}

/**
 * 按配置的「切割模式列表」将文本拆分为多条消息。
 * 每个模式作为一个原子 lookbehind 匹配——文本必须以该模式整体结尾才会切割。
 * XML 标记（<at>、<image> 等）保持与相邻文本在一起，不在标记内部切割。
 */
export function splitMessageByPunctuation(content: string, patterns: string[]): string[] {
  if (content.length <= 10 || patterns.length === 0) return [content];

  // 识别 XML 标记位置，拆分时不切割它们。at 用 [^>]* 容纳属性（含 <at id=..>/<at self id=..>/<at>all</at>），
  // 并覆盖自闭合的 video/record，与下游 parseContentToSegments 接受的格式一致，避免昵称含逗号/url 含点时被切碎。
  const xmlTagRegex = new RegExp(
    String.raw`<at\b[^>]*>[^<]*<\/at>|<(?:face|reply)\s+id=["'][^"']*["']\s*\/>|<(?:image|video|record)\s+${MARKER_URL}\s*\/>`,
    'g',
  );

  interface Token {
    type: 'text' | 'tag';
    value: string;
  }
  const tokens: Token[] = [];
  let lastIdx = 0;
  let m: RegExpExecArray | null = xmlTagRegex.exec(content);
  while (m !== null) {
    if (m.index > lastIdx) tokens.push({ type: 'text', value: content.slice(lastIdx, m.index) });
    tokens.push({ type: 'tag', value: m[0] });
    lastIdx = m.index + m[0].length;
    m = xmlTagRegex.exec(content);
  }
  if (lastIdx < content.length) tokens.push({ type: 'text', value: content.slice(lastIdx) });

  // 拆分正则：每个模式独立 lookbehind，用 | 合并
  const splitRegex = new RegExp(patterns.map(p => `(?<=${escapeForRegex(p)})`).join('|'), 'g');

  const pieces: string[] = [];
  let current = '';
  for (const token of tokens) {
    if (token.type === 'tag') {
      current += token.value;
      continue;
    }
    // 文字段末尾也可能是分条位置，紧随其后的标签归下一条。
    let start = 0;
    for (const { index } of token.value.matchAll(splitRegex)) {
      current += token.value.slice(start, index);
      start = index;
      if (current.trim()) {
        pieces.push(current);
        current = '';
      }
    }
    current += token.value.slice(start);
  }
  if (current.trim()) pieces.push(current);

  // 尾部清理：去除每段末尾匹配到的切割模式（按长度倒序匹配，优先去掉长模式）
  const sortedPatterns = [...patterns].sort((a, b) => b.length - a.length);
  const stripTrailing = (s: string): string => {
    let cur = s;
    let changed = true;
    while (changed) {
      changed = false;
      for (const p of sortedPatterns) {
        if (cur.endsWith(p)) {
          cur = cur.slice(0, -p.length);
          changed = true;
        }
      }
      const trimmed = cur.replace(/\s+$/, '');
      if (trimmed !== cur) {
        cur = trimmed;
        changed = true;
      }
    }
    return cur;
  };

  const result: string[] = [];
  for (const piece of pieces) {
    const cleaned = stripTrailing(piece).trim();
    if (cleaned) result.push(cleaned);
  }

  return result.length > 0 ? result : [content];
}

/**
 * 把一条消息中的 `<image url="..." />` 标签拆成独立片段，
 * 让图片始终单条发送，避免与文字粘连显得"假"。
 * 文本两侧留白会被 trim，只有空白的不成条。
 */
function splitImageOut(content: string): string[] {
  const re = new RegExp(String.raw`<image\s+${MARKER_URL}\s*\/>`, 'g');
  const out: string[] = [];
  let last = 0;
  let m: RegExpExecArray | null = re.exec(content);
  while (m !== null) {
    if (m.index > last) {
      const text = content.slice(last, m.index).trim();
      if (text) out.push(text);
    }
    out.push(m[0]);
    last = m.index + m[0].length;
    m = re.exec(content);
  }
  if (last < content.length) {
    const tail = content.slice(last).trim();
    if (tail) out.push(tail);
  }
  return out;
}

// ===== 插件入口 =====

const uses = {
  storage,
  processService,
  /**
   * 连实现端的 WebSocket 与取外来网址的附件、媒体都按本实例的出口走（实现端在本机回环上时直连）。必需：它不在时连不了
   * 实现端
   */
  network,
  events,
  /**
   * 收到的消息经 inbound:message 交给网关，由它经整条处理链交给 agent。必需：交出的消息只有网关收，它不在时群里的话没人收，
   * 聊天记录里也没有；本插件随网关停下、网关回来再起
   */
  gateway,
  /**
   * 收到的消息与通知按平台、账号与聊天窗口找或建会话（openRoom），出站、认领、平台动作与上传按会话记下的账号与窗口取。必需：
   * 它不在时收到的消息没有会话可落，回复也认不出该发到哪个群
   */
  sessionManager,
  /** 收发的附件存成会话附件：与会话管理同一个插件提供 */
  attachments: sessionAttachments,
  logger,
  lifecycle,
  config,
  contributions,
  provide,
  services,
  llm: optional(llm),
  /**
   * 缺席即降级：不登记落盘附件的描述别名，引用里的图不查描述，转发里的图、语音与视频不识别（照常存成附件、写引用），
   * 收发主干照常
   */
  media: optional(media),
  /**
   * 转发条目（展开结果与收到它的会话）存在它的元数据里，重启后按 id 取用靠它。声明成必需：它不在时收到的转发存不下，
   * 关闭时等在后台写的条目落定也要它在（required 的提供者等本插件关完才开始关）
   */
  memory,
  messageArchive: optional(messageArchive),
  flowControl: optional(flowControl),
  hooks: optional(hooks),
  /** 默认合并转发摘要的输出语言（全局层的语言列表），缺席时按中文 */
  i18n: optional(i18n),
  /** 协议设成自动、探测没得出结果时在「需要处理」里提示；缺席时不提示，别的照常 */
  webui: optional(webuiServer),
};
type Caps = BoundOf<typeof uses>;

/** 一个实例收下了什么，只在内存里 */
interface Inbox {
  /** 收到过的与补进历史的各条（{@link messageKey}）：平台再推来同一条时不再交给网关 */
  readonly received: Set<string>;
  /** 各房间收到过哪些（见 last-received.ts） */
  readonly rooms: LastRooms;
}
/**
 * 各宿主上各实例的 {@link Inbox}，按宿主身份记，弱引用不延长宿主寿命：重载本插件与没重载一样，已经交给网关、还没记进历史的不会当成漏收的
 * 再补一份，没补完的缺口接着补；宿主重启重新算。进程内本模块的各份共用一张表（经全局符号表取同一个对象）：从市场更新本插件时换上的新代码
 * 是另起的一份模块，照样认得。Inbox 的形状变了，符号名一起换：新代码接上旧形状的会读错
 */
const INBOXES = Symbol.for('@aalis/plugin-adapter-onebot.inboxes');
const kept = globalThis as Record<symbol, WeakMap<object, Map<string, Inbox>> | undefined>;
kept[INBOXES] ??= new WeakMap();
const inboxes = kept[INBOXES];

function runAdapter(caps: Caps): void {
  const { contributions, events, lifecycle, logger, media, messageArchive, flowControl } = caps;
  const cfg = parseConfig(configSchema, caps.config.use, logger.use);
  const storage = caps.storage.use;
  const proc = caps.processService.use;
  const net = caps.network.use;
  const rooms = caps.sessionManager.use;
  const sessionFiles = caps.attachments.use;
  const connections: OneBotConnectionConfig[] = cfg.connections;
  for (const conn of connections) {
    const url = URL.parse(conn.url);
    if (!url || !['ws:', 'wss:'].includes(url.protocol)) throw configError(t('badUrl'));
  }

  // 消息分条配置
  const splitEnabled = cfg.splitMessage.enabled;
  const splitDelayPerChar = Math.max(0, cfg.splitMessage.delayPerChar);
  const splitMaxDelay = Math.max(0, cfg.splitMessage.maxDelay);
  const splitPatterns = resolveSplitPatterns(cfg.splitMessage.patterns);

  // 合并转发处理配置。
  const forwardCfg = parseForwardConfig(cfg.forward);

  // 引用消息最多回查几层
  const maxReplyDepth = Math.max(1, Math.floor(cfg.reply.maxDepth));

  // 收发时自动存与按需取回各有一个单文件上限
  const { maxBytes: attachmentMaxBytes, fetchMaxBytes } = cfg.attachmentCache;

  if (connections.length === 0) {
    logger.use.info('OneBot 适配器未配置任何连接');
  }

  const states: ConnectionState[] = [];
  /**
   * 账号（连接记下的，账号确认之前是上一次连上时的或配置里写明的）→ 它的连接上实现端回过不支持的可选动作，连同那时的实现端标识：
   * 同一账号再连上标识相同的实现端时放回那条连接的 unsupported，不用每次重连都再试一遍（补存档要先读存档才发得出取历史，再试就白读
   * 一遍）。标识不同或没有标识时丢掉。不支持是实现端的事，记在账号确认之前的账号下也不会错
   */
  const unsupportedByAccount = new Map<string, { implementation: string; actions: Set<string> }>();

  // ===== 用户昵称缓存（群号与 userId → nickname，从每条消息的 sender 信息累积） =====
  // 键按群区分发言者，需软上限 + onDispose 清理，否则长跑/大群下无界增长。
  const NICKNAME_CACHE_MAX = 5000;
  const nicknameCache = new Map<string, string>();
  const nicknameKey = (group: string | undefined, user: string) => `${group ?? ''}:${user}`;
  const namesIn = (group: string | undefined) => ({
    get: (user: string) => nicknameCache.get(nicknameKey(group, user)),
  });

  // ===== 待处理请求（好友/入群）=====
  // 键 → 实现端给的 flag。键带收到它的账号（同一实例多个账号的申请互不覆盖），群请求另带申请类型与群号。成功回执只移除对应标识，未处理的在本地保留一天
  const requestTtl = 24 * 60 * 60 * 1000;
  const pendingFriendRequests = expiring<string>(requestTtl);
  const pendingGroupRequests = expiring<string>(requestTtl);
  const friendRequestKey = (selfId: string, userId: string) => `${selfId}:${userId}`;
  const groupRequestKey = (selfId: string, subType: 'add' | 'invite', userId: string, groupId: string) =>
    `${selfId}:${subType}:${userId}:${groupId}`;

  /**
   * 没收到过申请事件的群请求（机器人离线时提交的、重启之前收到的）在实现端待处理的列表（get_group_system_msg）里的标识：群号与
   * 申请人对得上、类型相同、没处理过的第一条，取它的 flag，没有时取 request_id（实现端的 set_group_add_request 认的写法）；没有这
   * 一条时没有。回包两种形状：{ join_requests, invited_requests } 按所在的列表分类型；平铺的数组不分，靠条目写明的入群者
   * （target_uin）分：加群申请的入群者是申请人，入群邀请的是本账号，对不上的不算（同一群里那人邀本账号入群的邀请不能当他的
   * 加群申请批），没写的分不出类型、不当这一类处理。申请人取 requester_uin，没有时取 invitor_uin，同列表工具。回包认不出、平铺的
   * 数组里对得上的只有没写入群者的条目时报错
   */
  async function listedGroupRequest(
    state: ConnectionState,
    selfId: string,
    subType: 'add' | 'invite',
    userId: string,
    groupId: string,
  ): Promise<string | undefined> {
    const data = await sendAction(state, 'get_group_system_msg', {
      group_id: Number(groupId),
      only_pending: true,
      count: 100,
    });
    const flat = Array.isArray(data);
    const list = flat
      ? data
      : (data as Record<string, unknown> | null)?.[subType === 'add' ? 'join_requests' : 'invited_requests'];
    const unrecognized = () => new Error('实现端待处理的群请求列表的返回格式认不出');
    if (!Array.isArray(list)) throw unrecognized();
    const joiner = subType === 'add' ? userId : selfId;
    const candidates = (list as Array<Record<string, unknown> | null>).filter(
      r =>
        r?.checked !== true &&
        idOf(r?.group_id) === groupId &&
        (idOf(r?.requester_uin) ?? idOf(r?.invitor_uin)) === userId,
    );
    const found = candidates.find(r => (r?.target_uin === undefined && !flat) || idOf(r?.target_uin) === joiner);
    if (!found && flat && candidates.some(r => r?.target_uin === undefined)) throw unrecognized();
    if (!found) return undefined;
    const flag = idOf(found.flag) ?? idOf(found.request_id);
    if (flag == null) throw unrecognized();
    return flag;
  }

  // ===== 桥接：平台 notice 入档 + 自禁言桥接 =====
  //
  // 平台事件经 archivePlatformNotice 入档。自己在群里的禁言按群记下（setSelfMute），经 carryMute 告诉流控
  // （flow-control.setMuted，由它暂停触发）；启动、重连与换号之后经 recoverSelfMuteIfNeeded 向实现端核实。

  /**
   * 自禁言记录，按群（{@link accountGroupKey}）记、不按会话：账号、群号、解禁时间（毫秒）与流控里按它禁着的会话 id（还没告诉过流控时没有），
   * 用于 adapter.getSelfMutes()。群里的会话删掉、另建之后还是这一条，交出另建的会话里的事之前把剩下的禁言告诉流控（见 {@link carryMute}）
   */
  const selfMuted = new Map<
    string,
    { selfId: string; groupId: string; untilTs: number; sessionId?: string; toldUntil: number }
  >();
  /** 按账号与群记下禁言查询。断开或换号时立即失效，不能等到新登录应答才清掉。 */
  const muteRecoveryChecked = new Map<string, { selfId: string; pending?: Promise<void> }>();
  function clearMuteChecks(state: ConnectionState) {
    for (const [key, query] of muteRecoveryChecked) {
      if (query.selfId === state.selfId) muteRecoveryChecked.delete(key);
    }
  }
  function leaveAccount(state: ConnectionState) {
    clearMuteChecks(state);
    state.accountEpoch++;
    state.accountConfirmed = false;
    state.backfill = { progress: new Map() };
    state.selfNickname = undefined;
    state.selfTinyId = undefined;
  }
  const accountGroupKey = (selfId: string, groupId: string) => `${selfId}:${groupId}`;
  /** 正在对好友显示「正在输入」的私聊窗口 → 停下它的开关（见「私聊里生成回复期间显示正在输入」） */
  const typingSessions = new Map<string, AbortController>();
  /**
   * 机器人自身近期发出消息记录，支撑 adapter.getSentMessages() / 撤回自己发的消息。按账号与聊天窗口（roomKey）记、不按会话：那里的
   * 会话删掉、另建之后照样撤得回删除之前发的
   */
  const sentTracker = new SentMessageTracker();

  /**
   * 账号 selfId 在群 groupId 被禁言 durationSec 秒（不大于 0 为解禁）：按群记下，不用找会话（会话管理建不了会话时照样记得下），
   * 流控里按这条记录禁着的会话随之改。这个群此刻的会话经 {@link carryMute} 告诉流控
   */
  function setSelfMute(selfId: string, groupId: string, durationSec: number): void {
    const key = accountGroupKey(selfId, groupId);
    const { sessionId, toldUntil = 0 } = selfMuted.get(key) ?? {};
    const untilTs = durationSec > 0 ? Date.now() + durationSec * 1000 : 0;
    const sync = sessionId !== undefined && flowControl.present && (durationSec > 0 || toldUntil > Date.now());
    if (sync) flowControl.use.setMuted(sessionId, durationSec, 'onebot');
    // 流控缺席时保留上次告知的期限，回来后同步期间的解禁或时长变化。
    if (untilTs || (!sync && toldUntil > Date.now()))
      selfMuted.set(key, { selfId, groupId, untilTs, sessionId, toldUntil: sync ? untilTs : toldUntil });
    else selfMuted.delete(key);
  }

  /**
   * 账号在这个群还在禁言、流控里按它禁着的不是会话 sessionId（还没告诉过流控，或群里的会话删掉、另建了）：把剩下的禁言告诉流控、
   * 记在这个会话下。收到这个会话里的事（禁言通知本身也是）、会话落定之后调，各件的准备同时做、不等前面的交出：第一条消息到流控时
   * 它已知禁言；会话管理在建档通知之前取不到新会话，没能落定的也就不告诉流控。按实现端报的禁言时间恢复禁言之后也调
   */
  function carryMute(sessionId: string, inbound = false) {
    const address = addressOf(sessionId);
    if (address?.type !== 'group' || address.selfId === undefined) return;
    const mute = selfMuted.get(accountGroupKey(address.selfId, address.targetId));
    if (mute && flowControl.present) {
      if (mute.untilTs <= Date.now()) setSelfMute(address.selfId, address.targetId, 0);
      else if (mute.sessionId !== sessionId || mute.toldUntil !== mute.untilTs) {
        flowControl.use.setMuted(sessionId, Math.ceil((mute.untilTs - Date.now()) / 1000), 'onebot');
        mute.toldUntil = mute.untilTs;
        mute.sessionId = sessionId;
      }
    }
    if (inbound) return recoverSelfMuteIfNeeded(sessionId, address.selfId, address.targetId);
  }

  // ── 平台 notice 入档 ──

  /** content 写给模型（text 的原文加上 [notice/…]，有的另带排查细节），text 是给人看的那句 */
  async function archivePlatformNotice(
    opts: Omit<ArchiveNoticeOptions, 'platform' | 'timestamp'> & { text: TextRef },
  ): Promise<void> {
    const archive = messageArchive.present ? messageArchive.use : undefined;
    if (!archive?.archiveNotice) return;
    try {
      await archive.archiveNotice({ ...opts, platform: 'onebot', timestamp: Date.now() });
    } catch (err) {
      logger.use.warn(`notice 入档失败 (${opts.noticeType}): ${err}`);
    }
  }

  // ── 通过 selfId 反查连接 ──

  type ReadyConnection = ConnectionState & { status: 'online'; accountConfirmed: true; protocol: OneBotProtocol };
  const isReady = (s?: ConnectionState): s is ReadyConnection => s?.status === 'online' && s.accountConfirmed;

  function findStateBySelfId(selfId: string | undefined): ConnectionState | undefined {
    if (!selfId) return undefined;
    const matches = states.filter(s => s.selfId === selfId);
    return matches.find(isReady) ?? matches.find(s => s.status === 'online') ?? matches[0];
  }

  /**
   * 以账号 selfId 发消息、做动作的连接：账号归它（findStateBySelfId），在线，且账号确认过（accountConfirmed）。在线的连接开着、
   * 协议已定（协议定下之前不算在线）。各个发送与动作都经它取连接；取不到时抛错写明原因
   */
  function connectionAs(selfId: string | undefined): ReadyConnection {
    const state = findStateBySelfId(selfId);
    if (isReady(state)) return state;
    const reason = !state
      ? t('noConnection')
      : state.status !== 'online'
        ? t('connectionStatus', { status: state.status })
        : t('accountUnconfirmed');
    throw new TextError(t('connectionDownBecause', { selfId: selfId ?? '?', reason }));
  }

  // ── 会话：按平台、账号与聊天窗口找或建，收发按会话记下的账号与窗口 ──

  /**
   * 账号 selfId 在这个聊天窗口的会话：按地址找，没有就建（会话管理的 openRoom）。窗口按消息上的类型名、群号与对端账号算
   * （api-gateway 的 chatScopeOf：多方取群号，一对一取对端账号），与会话管理记下的聊天窗口同一口径
   */
  function roomOf(selfId: string, chat: Pick<IncomingMessage, 'sessionType' | 'groupId' | 'userId'>): string {
    const { type, targetId } = chatScopeOf({ platform: 'onebot', ...chat }, SESSION_TYPES);
    return rooms.openRoom({ platform: 'onebot', selfId, type, targetId }).id;
  }

  /** 会话记下的本平台房间的地址（账号与聊天窗口）：本平台房间的根会话才有，子会话没有窗口 */
  function addressOf(sessionId: string): RoomAddress | undefined {
    const address = roomAddressOf(rooms.getSession(sessionId));
    return address?.platform === 'onebot' ? address : undefined;
  }

  /** 会话记下的账号是本实例的连接（含配置里写明、连接还没上来的）：会话路由与出站认领都按它判断 */
  function ownsRoom(sessionId: string): boolean {
    return findStateBySelfId(addressOf(sessionId)?.selfId) !== undefined;
  }

  /**
   * 启动、重连与换号之后通过 get_group_member_info.shut_up_timestamp 核实禁言状态（每个群一次）：本地记着还没到期的也核实，断开或
   * 换走期间解除了的随之解掉。这时连接不能以这个账号查的不算查过
   */
  function recoverSelfMuteIfNeeded(sessionId: string, selfId: string, groupId: string) {
    const key = accountGroupKey(selfId, groupId);
    const checked = muteRecoveryChecked.get(key);
    if (checked) return checked.pending;
    const state = findStateBySelfId(selfId);
    if (!isReady(state)) return;
    const recover = async () => {
      try {
        const data = (await ask({ state, epoch: state.accountEpoch }, 'get_group_member_info', {
          group_id: Number(groupId) || groupId,
          user_id: Number(selfId) || selfId,
          no_cache: true,
        })) as Record<string, unknown>;
        if (muteRecoveryChecked.get(key)?.pending !== pending) return;
        const raw = data?.shut_up_timestamp;
        const ts = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
        if (typeof ts !== 'number' || !Number.isFinite(ts)) return;
        const muted = (selfMuted.get(key)?.untilTs ?? 0) > Date.now();
        const nowSec = Math.floor(Date.now() / 1000);
        if (ts <= nowSec) {
          if (muted) setSelfMute(selfId, groupId, 0);
          return;
        }
        const remainSec = ts - nowSec;
        setSelfMute(selfId, groupId, remainSec);
        carryMute(sessionId);
        // 本地已经记着禁言的只按实现端报的时间改，不另记恢复通知
        if (!muted) {
          logger.use.info(
            `[禁言恢复] session=${sessionId} 检测到 shut_up_timestamp=${ts}，剩余 ${remainSec}s，已恢复禁言状态`,
          );
          await archivePlatformNotice({
            sessionId,
            noticeType: 'group_ban',
            subType: 'recovered',
            content: `[notice/group_ban/recovered] 检测到我在该群仍处于禁言状态，剩余约 ${remainSec} 秒（重启/重连后从 shut_up_timestamp 恢复）`,
            text: t('muteRecovered', { ms: remainSec * 1000 }),
            targetId: selfId,
            groupId,
            data: { duration: remainSec, until: ts * 1000 },
          });
        }
      } catch (err) {
        // 静默失败：可能是协议端不支持或群已退出
        logger.use.debug(
          `[禁言恢复] session=${sessionId} shut_up_timestamp 查询失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };
    const pending = recover();
    muteRecoveryChecked.set(key, { selfId, pending });
    return pending;
  }

  // ----- 群信息缓存 -----

  const GROUP_CACHE_TTL = 10 * 60 * 1000;
  const groupNameCache = expiring<string>(GROUP_CACHE_TTL);

  async function getGroupName(on: ReceivedOn, groupId: string): Promise<string | undefined> {
    const cached = groupNameCache.get(groupId);
    if (cached) return cached;

    try {
      const data = (await ask(on, 'get_group_info', {
        group_id: Number(groupId) || groupId,
      })) as Record<string, unknown>;
      const name = String(data.group_name ?? '');
      if (!name) return;
      groupNameCache.set(groupId, name);
      return name;
    } catch {
      return;
    }
  }

  // ----- self 群身份缓存 -----

  type SelfMemberInfo = ReturnType<typeof memberInfo>;
  const selfMemberInfoCache = expiring<Promise<SelfMemberInfo>>(GROUP_CACHE_TTL);

  /**
   * 获取 self 账号在指定群内的角色与头衔（带缓存）。
   * 用于把"自己是管理员"等关键身份信息注入到 system prompt，
   * 避免 LLM 误以为自己只是普通群员。
   */
  async function getSelfMemberInfo(on: ReceivedOn, selfId: string, groupId: string): Promise<SelfMemberInfo | null> {
    const key = accountGroupKey(selfId, groupId);
    // 同群并发查询共用缓存项，只有身份变动或过期才会使在途查询失效。
    let query = selfMemberInfoCache.get(key);
    if (!query) {
      query = ask(on, 'get_group_member_info', {
        group_id: Number(groupId) || groupId,
        user_id: Number(selfId) || selfId,
      }).then(data => memberInfo(data as Record<string, unknown>));
      selfMemberInfoCache.set(key, query);
    }
    try {
      const info = await query;
      return selfMemberInfoCache.get(key) === query ? info : getSelfMemberInfo(on, selfId, groupId);
    } catch (err) {
      if (selfMemberInfoCache.get(key) === query) selfMemberInfoCache.delete(key);
      logger.use.debug(
        `获取 self 群身份失败 (selfId=${selfId} groupId=${groupId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /** 获取用户昵称（群聊优先取群名片，私聊取陌生人昵称） */
  async function resolveNickname(on: ReceivedOn, userId?: string, groupId?: string): Promise<string | undefined> {
    if (!userId) return undefined;
    try {
      if (groupId) {
        const data = (await ask(on, 'get_group_member_info', {
          group_id: Number(groupId) || groupId,
          user_id: Number(userId) || userId,
        })) as Record<string, unknown>;
        return nameOf(data.card, data.nickname);
      }
      const data = (await ask(on, 'get_stranger_info', {
        user_id: Number(userId) || userId,
      })) as Record<string, unknown>;
      return nameOf(data.nickname);
    } catch {
      return undefined;
    }
  }

  /**
   * 消息是不是账号 selfId 发的：按实现端 get_msg 给的发送者（v11 的 sender.user_id）认。表情回应的通知只带消息 id、不带发送者，
   * 各实现端对群里每条消息的回应都推；取不到这条消息（实现端没存、停用途中）时判不出，不算
   */
  async function sentBySelf(on: ReceivedOn, selfId: string, messageId: string): Promise<boolean> {
    try {
      const data = (await ask(on, 'get_msg', { message_id: oneBotMessageId(messageId) })) as {
        sender?: { user_id?: unknown };
      } | null;
      return String(data?.sender?.user_id) === selfId;
    } catch (err) {
      logger.use.debug(`表情回应：取消息 ${messageId} 失败，不当成她发的: ${err}`);
      return false;
    }
  }

  /**
   * get_msg 交回的消息明确属于别的聊天窗口：写明的类型、群号或频道与收到的这一条对不上，或私聊里发件人、自己发出的消息的收件人对不上。
   * 没写的不算对不上
   */
  function elsewhere(
    data: Record<string, unknown>,
    event: NormalizedMessageEvent,
    userId: string | undefined,
  ): boolean {
    const type = data.message_type ?? data.detail_type;
    // v11 的频道消息写 guild
    if (typeof type === 'string' && type !== event.detailType && !(type === 'guild' && event.detailType === 'channel'))
      return true;
    const differs = (given: unknown, expected: string | undefined) => given != null && String(given) !== expected;
    if (event.detailType === 'group') return differs(data.group_id, event.groupId);
    if (event.detailType === 'channel') {
      return differs(data.guild_id, event.guildId) || differs(data.channel_id, event.channelId);
    }
    return event.detailType === 'private' && differs(userId === event.selfId ? data.target_id : userId, event.userId);
  }

  /**
   * 获取收到的消息 event 引用的消息的内容并渲染为可读文本，按收件时的连接 on 查。
   *
   * 与主消息流程对称：
   * - 复用 segmentsToText 完整渲染所有段（at / 图片 / forward 占位 / face / record / video …），提及按 event 认自己（频道里是
   *   频道成员 id）
   * - 嵌套 forward：调用 expandForwards 展开为信封+摘要，换回占位的位置；里面的媒体经 store（收到这条消息的那个存法）落盘
   * - 图片：按段查描述缓存，命中时写成 `[图片: 描述]`，未命中保留 `[图片]` 占位符
   *   （主消息流的图片识别会自动写缓存，因此先发图、后被引用的常见路径能复用）
   * get_msg 交回的明确属于别的聊天窗口（见 {@link elsewhere}）时不用它，同取不到。嵌套的引用逐层往下查（引用段按收件连接的
   * 协议版本 version 取消息 id，见 replyIdOf），seen 是查过的各层
   */
  async function fetchReplyMessage(
    on: ReceivedOn,
    version: OneBotProtocol['version'],
    event: NormalizedMessageEvent,
    messageId: string,
    sessionId: string,
    store: StoreAttachment,
    seen = new Set<string>(),
  ): Promise<{
    content?: string;
    userId?: string;
    nickname?: string;
  } | null> {
    if (seen.size >= maxReplyDepth || seen.has(messageId)) return null;
    seen.add(messageId);

    // 0. 优先查我们自己的归档：命中即可拿到已烘焙了图片描述、forward 摘要等的"富文本"原文，
    //    避免再走 OneBot get_msg（且能跨 URL 鉴权失效）。
    const archive = messageArchive.present ? messageArchive.use : undefined;
    if (archive?.findByMessageId) {
      try {
        const archived = await archive.findByMessageId(sessionId, messageId);
        if (archived) {
          const {
            [WellKnownMetadataKeys.UserId]: rawUserId,
            [WellKnownMetadataKeys.Nickname]: rawNickname,
            [WellKnownMetadataKeys.SenderLabel]: label,
            [WellKnownMetadataKeys.SpokenContent]: spoken,
            [WellKnownMetadataKeys.Attachments]: attachments,
          } = archived.metadata ?? {};
          const userId = rawUserId != null ? String(rawUserId) : undefined;
          const nickname = rawNickname != null ? String(rawNickname) : undefined;
          // 归档正文带发送者前缀，引用渲染层会再加发送者标签：按存档记下的标签去掉这一层，避免重复
          let body = stripSenderPrefix(archived.content ?? '', typeof label === 'string' ? label : undefined);
          // 存档已把更早的引用拼在正文后面。只保留剩余层数和本条自己的附件行。
          const remaining = maxReplyDepth - seen.size;
          const replies = /\n\[(?:引用|该引用消息又引用) [^\n]*? 的消息: /g;
          // 原话中的转发占位在存档里已展开，用每段的结束标签和紧跟的原话对齐。
          const said = typeof spoken === 'string' ? spoken : body;
          const [head, ...tails] = said.split(/<forward id="[^"]+">\[合并转发消息\]/);
          replies.lastIndex = head.length;
          for (const tail of tails) {
            const at = body.indexOf(tail, replies.lastIndex);
            replies.lastIndex = at < 0 ? body.length : at + tail.length;
          }
          const cut = Array.from(body.matchAll(replies))[remaining];
          if (cut) {
            let end = body.length;
            let own = end;
            // 描述位按附件顺序追加，可以跨行。语音转写有时只在正文里，附件只记了种类和地址。
            for (const att of Array.isArray(attachments) ? attachments.toReversed() : []) {
              const start = body.lastIndexOf('\n', end - 1);
              if (start <= cut.index) break;
              const line = body.slice(start + 1, end);
              const [ref] = parseAttachmentRefs(line);
              const desc = att?.description;
              const text = desc && att.kind === 'image' ? `[图片描述] ${desc}` : desc;
              // 存档在描述、转写与失败说明前面写上的引用；话里已有它的引用时存档不写，往前找到的是内层的
              const kind = ATTACHMENT_REF_KINDS[att?.kind as MessageAttachment['kind']];
              const pointer = att?.ref && !said.includes(att.ref) && formatAttachmentRef({ kind, ref: att.ref });
              const noted = pointer ? body.lastIndexOf(`\n${pointer}`, start) : -1;
              const whole = typeof text === 'string' && text && `\n${pointer ? `${pointer} ` : ''}${text}`;
              if (ref && ref.ref === att?.ref && formatAttachmentRef(ref) === line) end = start;
              else if (whole && body.endsWith(whole, end)) end -= whole.length;
              else if (noted > cut.index && !body.slice(noted, end).includes(']\n')) end = noted;
              else if (/^\[(?:图片|音频|视频|文件)：获取或识别失败(?:（.*）)?，内容未知\]$/.test(line)) end = start;
              // 视频与文件的失败说明不带附件引用。引用末行比它里面的原文多一个 ]，本条没有描述时据此不认成它的
              else if (att?.kind === 'video' && /^\[视频\] .*[^\]]$/.test(line)) end = start;
              else if (att?.kind === 'file' && /^\[文件: .*[^\]]\]$/.test(line)) end = start;
              else if (att?.kind === 'audio') {
                const voice = body.lastIndexOf('\n[音频] ', start);
                // 本条语音可能还没有转写，不能越过引用末尾去取内层的转写。
                if (voice > cut.index && !body.slice(voice, end).includes(']\n')) end = voice;
              } else if (att?.kind === 'file') {
                // 文件的描述可以有好几行（说明、提取出的正文），第一行是带这个附件地址的文件引用（只有一行的上面已认过）
                for (let at = body.lastIndexOf('\n', start - 1); at > cut.index; at = body.lastIndexOf('\n', at - 1)) {
                  const [file] = parseAttachmentRefs(body.slice(at + 1, body.indexOf('\n', at + 1)));
                  if (file && file.ref === att.ref) {
                    end = at;
                    break;
                  }
                }
              }
              // 只有紧跟在引用右括号之后的整段才属于本条。
              if (body[end - 1] === ']') own = end;
            }
            body = body.slice(0, cut.index) + ']'.repeat(remaining) + body.slice(own);
          }
          return { content: body || undefined, userId, nickname };
        }
      } catch (err) {
        logger.use.debug(`引用消息归档反查失败: ${err}`);
      }
    }

    try {
      const data = (await ask(on, 'get_msg', {
        message_id: oneBotMessageId(messageId),
      })) as Record<string, unknown>;
      const sender = data.sender as Record<string, unknown> | undefined;
      const rawUserId = data.user_id ?? sender?.user_id;
      const userId = rawUserId != null ? String(rawUserId) : undefined;
      if (elsewhere(data, event, userId)) return null;
      // 与入站共用同一条归一路径（段数组 / CQ 字符串 / raw_message 原文）：
      // CQ 码不会流进引用文本，reply/at 段语义也与数组格式一致。
      const segments = normalizeOneBotMessage(data.message, data.raw_message);
      const nickname = nameOf(sender?.card, sender?.nickname);

      // 1. 用与主流程同款渲染器把所有段转成可读文本；图片只查描述缓存复用，不主动触发视觉模型。描述是识别模型写的字，与用户
      // 写的字同样转义
      const mediaSvc = media.present ? media.use : undefined;
      const describe = (seg: OneBotMessageSegment) => {
        if (seg.type !== 'image' || !mediaSvc || typeof seg.data.url !== 'string') return undefined;
        const desc = lookupDescriptionByUrl(mediaSvc, seg.data.url, sessionId);
        return desc ? `[图片: ${escapeMarkup(desc)}]` : undefined;
      };
      let content = segmentsToText(segments, event.mentionSelfId, undefined, describe);

      // 2. 嵌套合并转发：展开为信封 + 摘要（缓存有效时复用原文与摘要），换回占位的位置
      try {
        content = withForwards(content, await expandForwards(on, segments, sessionId, store, messageId));
      } catch (err) {
        logger.use.debug(`引用消息中的合并转发展开失败: ${err}`);
      }

      // 3. 闪传只写消息号，不去列里面的文件：列一次最多等 FLASH_LIST_WAIT，这条消息与同一会话后到的都得跟着等
      if (flashIn(segments)) {
        const why = FLASH_ACTIONS.some(action => on.state.unsupported.has(action))
          ? `没有列出来：${toSource(t('flashUnsupported'))}`
          : '没有列，要看时用 onebot_download_attachment 取';
        content += `\n[闪传里的文件（msg=${messageId}）${why}]`;
      }

      const nestedReplyId = replyIdOf(segments, version);
      if (nestedReplyId) {
        const nested = await fetchReplyMessage(on, version, event, nestedReplyId, sessionId, store, seen);
        if (nested?.content) {
          const nestedLabel = getSenderLabel(nested.nickname, nested.userId) ?? '?';
          content += `\n[该引用消息又引用 ${nestedLabel} 的消息: ${nested.content}]`;
        }
      }

      return {
        content: content || undefined,
        userId,
        nickname,
      };
    } catch {
      return null;
    }
  }

  // ===== 合并转发自动展开（详见 ./forward-expand.ts）=====
  const forwardExpander = createForwardExpander({
    logger: logger.use,
    memory: caps.memory,
    media,
    llm: caps.llm,
    i18n: caps.i18n,
    storage,
    processService: caps.processService,
    network: net,
    forwardCfg,
    attachmentMaxBytes,
    signal: lifecycle.use.signal,
    sendAction: ask,
    fileUrl: (on, sessionId, id) => {
      const room = addressOf(sessionId);
      return receivedFileUrl(on, room?.type ?? '', room?.targetId, id);
    },
  });
  const { getOrLoadForward, expandForwards } = forwardExpander;

  // 参与 memory:clear。转发原文是聊天内容，归入 context：条目记下的会话只用于取用判定，只在全局清理时清，会话级清理不动它
  // （靠持久化层的 7 天回收）。收发的附件是会话附件，由会话附件服务清。多实例共用同一命名空间、各有一份内存缓存：每个实例都清
  // 一遍（重复删是空操作），回显按来源合成一行——已有成功项时不再追加，前一实例失败而本实例成功时改写那一行。
  caps.hooks.use.middleware('memory:clear', async (data, next) => {
    /** 要清的会话里，清之前收到的各条 */
    const earlier = [...inbox.rooms].flatMap(([sessionId, { arrivals }]) =>
      data.scope === 'all' || sessionId === data.sessionId ? [...arrivals.values()] : [],
    );
    const report = (line: (typeof data.results)[number]) => {
      const prev = data.results.find(r => r.source === line.source);
      if (!prev) data.results.push(line);
      else if (!prev.success && line.success) Object.assign(prev, line);
    };
    if (data.scope === 'all' && (!data.types || data.types.includes('context'))) {
      try {
        const removed = await forwardExpander.clearAll();
        report({ source: 'onebot-forward', success: true, message: t('forwardCleared', { count: removed }) });
      } catch (err) {
        report({ source: 'onebot-forward', success: false, message: t('forwardFailed', { error: textOf(err) }) });
      }
    }
    try {
      await next();
    } finally {
      // 历史清掉了（之后链上别处才出错的也算）：清之前没能记下的算有了着落，不再补
      if (historyCleared(data)) for (const arrival of earlier) arrival.landed = true;
    }
    // 清空历史的不去掉：收到过什么与历史清没清无关
    if (data.sessionId !== undefined && rooms.isRetired(data.sessionId)) await lastReceived.forget(data.sessionId);
  });

  // ----- Action 发送 -----

  /**
   * 向实现端发一个动作，等它的回执。给了 epoch（发起时的 accountEpoch）的是查资料的请求（见 {@link ask}）：停用时不等回执、以
   * 中止原因落定（停用之后再发的直接拒绝），排着的入站才能在关闭时交完；这条连接在发出之前断开过或换了号的、回执到之前换了号的
   * 都拒绝，不用新账号查到的东西。发送类的不给：已经发出去的照旧等回执、超时或连接关闭
   */
  function sendAction(
    state: ConnectionState,
    action: string,
    params: Record<string, unknown>,
    epoch?: number,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (epoch !== undefined && lifecycle.use.signal.aborted) {
        reject(lifecycle.use.signal.reason);
        return;
      }
      if (epoch !== undefined && state.accountEpoch !== epoch) {
        reject(new TextError(leftReason(state, epoch)));
        return;
      }
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
        reject(new TextError(t('wsNotConnected')));
        return;
      }

      const echo = nextEcho();
      const timer = setTimeout(() => {
        state.pendingActions.delete(echo);
        reject(new ActionUnconfirmedError(action, `${ACTION_TIMEOUT / 1000} 秒没等到回执`));
      }, ACTION_TIMEOUT);

      state.pendingActions.set(echo, { action, resolve, reject, timer, epoch });

      const payload = JSON.stringify({ action, params, echo });
      state.ws.send(payload);
    });
  }

  /**
   * 发一个实现端不一定有的动作（分块上传、正在输入、取文件下载地址），同 sendAction（epoch 同它）；实现端回「不支持」时记进
   * 这条连接的 unsupported，调用方据它不再发；认出了实现端的另按账号记进 unsupportedByAccount
   */
  async function sendOptional(
    state: ConnectionState,
    action: string,
    params: Record<string, unknown>,
    epoch?: number,
  ): Promise<unknown> {
    try {
      return await sendAction(state, action, params, epoch);
    } catch (err) {
      if (err instanceof OneBotActionError && err.unsupported) {
        state.unsupported.add(action);
        const { selfId, implementation } = state;
        if (selfId !== undefined && implementation !== undefined) {
          const known = unsupportedByAccount.get(selfId);
          if (known?.implementation === implementation) known.actions.add(action);
          else unsupportedByAccount.set(selfId, { implementation, actions: new Set([action]) });
        }
      }
      throw err;
    }
  }

  /**
   * 查资料的请求（入站交之前取群名、昵称、自己在群里的身份、被引用的消息、表情回应所贴的消息、语音、转发内容）：按收件时的连接
   * on 发，停用时不等回执，收件之后断开过、换过号的不再经这条连接查（见 sendAction）。工具发起的动作（含当场取转发内容）不走它，照常等回执
   */
  function ask(on: ReceivedOn, action: string, params: Record<string, unknown>): Promise<unknown> {
    return sendAction(on.state, action, params, on.epoch);
  }

  lifecycle.use.signal.addEventListener('abort', () => {
    for (const state of states) {
      for (const [echo, pending] of state.pendingActions) {
        if (pending.epoch === undefined) continue;
        clearTimeout(pending.timer);
        state.pendingActions.delete(echo);
        pending.reject(lifecycle.use.signal.reason);
      }
    }
  });

  /**
   * 把一段文字切成要发的各条。markup：正文含平台标记，按配置分条、一条至多一个引用、图片单独成条，各条的标记解析成 @、媒体与
   * 引用；不设时整段作一个文字段原样发出
   */
  function toPieces(content: string, markup?: boolean): OutgoingPiece[] {
    if (!markup)
      return content.trim() ? [{ text: content, segments: [{ type: 'text', data: { text: content } }] }] : [];
    return (splitEnabled ? splitMessageByPunctuation(content, splitPatterns) : [content])
      .flatMap(splitQuotes)
      .flatMap(p => splitImageOut(p))
      .map(text => ({ text, segments: parseContentToSegments(text) }))
      .filter(piece => piece.segments.length > 0);
  }

  function startSending(address: RoomAddress) {
    if (address.type === 'private') typingSessions.get(roomKey(address))?.abort();
    return connectionAs(address.selfId);
  }

  /**
   * 经这条连接往聊天窗口 room 里发一条，交回应答；可撤回的记录里发出时就记下（said 是撤回时回显的内容），应答到了填上编号，不然撤最近
   * 一条会撤到它之前的。确定没发成的去掉，没等到确认的（可能已经发出）留着
   */
  async function sendInto(
    state: ConnectionState,
    room: RoomAddress,
    said: string,
    action: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const record = sentTracker.begin(room, said, performance.now());
    try {
      const data = await sendAction(state, action, params);
      record.messageId = extractSentMessageId(data);
      return data;
    } catch (err) {
      if (!(err instanceof ActionUnconfirmedError)) sentTracker.drop(record);
      throw err;
    }
  }

  /**
   * 逐条发出，一条没发成就停，后面的不发：交回实现端给出的各条消息 id（按发送顺序，没给的不算）、已发出的各条发出的正文（见
   * sentText，按发送顺序，条数即已发出的条数）与停下那一条的错误。不重试：没等到回执的那条实现端可能已经发出，重发会在群里出现两遍。连接不可用时在发第一条之前抛错；之后这条连接断开过
   * 或换了号的，停在没发的那一条。replyTo 是被引用的平台消息 id，只加在第一条前。还在下载的媒体逐条等，空分条和只有引用的分条不计条数。
   */
  async function sendPieces(
    sessionId: string,
    pieces: (OutgoingPiece | Promise<OutgoingPiece>)[],
    replyTo?: string,
    connection?: ReadyConnection,
    replies: OutgoingPiece['segments'] = [],
  ): Promise<{ messageIds: string[]; texts: string[]; failure?: unknown }> {
    const address = addressOf(sessionId);
    if (!address) throw new TextError(t('notRoom', { sessionId }));

    const state = connection ?? startSending(address);
    const epoch = state.accountEpoch;
    const messageIds: string[] = [];
    const texts: string[] = [];
    for (const pending of pieces) {
      const piece = await pending;
      const { text, segments } = piece;
      // 只有引用的分条留给下一条能发出的文字或媒体，正文末尾的也能跟随后面的附件；下一条自己带着引用时不要它。
      if (!hasContent(piece)) {
        replies.splice(0, replies.length, ...segments);
        continue;
      }
      const carried = replies.splice(0);
      if (!segments.some(seg => seg.type === 'reply')) segments.unshift(...carried);
      // 与上一条之间按这一条的字数延迟
      if (texts.length > 0) {
        const delay = Math.min(text.replace(/<[^>]+>/g, '').length * splitDelayPerChar, splitMaxDelay);
        if (delay > 0) {
          await new Promise(r => setTimeout(r, delay));
        }
      }
      // 等这一条（下载、分条延迟）期间这条连接断开过或换了号的，剩下的不经它发：实现端登录的可能已是别的账号
      if (state.accountEpoch !== epoch) {
        const failure = new TextError(
          t('connectionDownBecause', { selfId: address.selfId ?? '?', reason: leftReason(state, epoch) }),
        );
        return { messageIds, texts, failure };
      }
      const { action, params, sent } = state.protocol.buildSendMessage({
        detailType: address.type,
        targetId: address.targetId,
        segments:
          texts.length === 0 && replyTo !== undefined
            ? [{ type: 'reply', data: { id: replyTo } }, ...segments]
            : segments,
      });

      const said = sentText(sent ?? segments);
      let sendResult: unknown;
      try {
        sendResult = await sendInto(state, address, said, action, params);
      } catch (failure) {
        return { messageIds, texts, failure };
      }
      const sentId = extractSentMessageId(sendResult);
      if (sentId) messageIds.push(sentId);
      texts.push(said);
    }
    return { messageIds, texts };
  }

  // ----- 版本检测与实现端标识 -----

  /**
   * 按给定协议问实现端的版本（v11 的 get_version_info，v12 的 get_version），交回实现端标识：协议版本加实现端的名字与版本（v11 取
   * app_name 与 app_version，v12 取 impl 与 version），名字或版本取不到的交回 undefined。实现端回失败、超时或连接断开时照抛
   */
  async function implementationOf(state: ConnectionState, protocol: OneBotProtocol): Promise<string | undefined> {
    const [action, spec, nameKey, versionKey] =
      protocol.version === 'v11'
        ? ['get_version_info', 'protocol_version', 'app_name', 'app_version']
        : ['get_version', 'onebot_version', 'impl', 'version'];
    const info = (await sendAction(state, action, {})) as Record<string, unknown> | null;
    const name = info?.[nameKey];
    const version = info?.[versionKey];
    logger.use.info(
      `OneBot 版本: ${action} 成功 (${spec}=${info?.[spec] ?? '?'}, ${nameKey}=${name ?? 'unknown'}, ${versionKey}=${version ?? '?'})`,
    );
    return typeof name === 'string' && name && typeof version === 'string' && version
      ? JSON.stringify([protocol.version, name, version])
      : undefined;
  }

  /**
   * 先问 v11 的版本动作，回了就是 v11（有些实现报 v12 却走 v11 的接口，以接口可用性为准），不回再问 v12 的；交回协议与实现端标识
   * （见 implementationOf）。都不回交回 undefined，由调用方定
   */
  async function detectProtocol(
    state: ConnectionState,
  ): Promise<{ protocol: OneBotProtocol; implementation?: string } | undefined> {
    for (const protocol of [protocolV11, protocolV12]) {
      try {
        return { protocol, implementation: await implementationOf(state, protocol) };
      } catch {
        // 这一版的版本动作不可用，问下一版
      }
    }
    return undefined;
  }

  /**
   * 以账号 selfId 向实现端发一个动作：连接不可用时抛错。合并转发先查收到时记下的条目（展开结果与收到它的会话），没展开过的交给
   * 工具过了取用判定再按 id 获取。取账号信息的应答同连上时取的一样经 takeAccount 认（发出之后换了号的不认）；取历史的应答里各条的
   * 正文同当场获取的转发一样归一成消息段（实现端可能写成带 CQ 码的一串），形状不对的由工具认；发出的合并转发同发出的消息记进可撤回的
   * 记录
   */
  async function accountAction(
    selfId: string | undefined,
    action: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const sending = SENDING_ACTIONS.get(action);
    const target = sending && {
      platform: PLATFORM,
      selfId,
      type: sending.type,
      targetId: String(sending.type === 'group' ? params.group_id : params.user_id),
    };
    const state = target ? startSending(target) : connectionAs(selfId);
    if (action === 'get_forward_msg') {
      const check = accountGuard(state);
      const id = String(params.id ?? '');
      if (id) {
        const entry = await getOrLoadForward(id);
        // 没有媒体的展开结果各会话共用，工具核对收件会话后读取。
        if (entry?.fullText !== undefined) return { __aalisForwardEntry: true, ...entry };
        // 有媒体的按收件会话取各自的展开结果。工具通过取用判定后，没有本会话的展开结果才当场获取。
        return {
          __aalisForwardReceipt: true,
          sessionIds: entry?.sessionIds ?? [],
          messageIds: entry?.messageIds,
          forSession: (id: string) => entry?.views?.[id],
          fetch: () => {
            check();
            return fetchForward(sendAction, state, id).then(normalizeForwardNodes);
          },
        };
      }
    }

    if (sending && target) return sendInto(state, target, sending.preview, action, params);
    const epoch = state.accountEpoch;
    const history = action === 'get_group_msg_history' || action === 'get_friend_msg_history';
    // 取历史等应答时换过号的作废（见 sendAction）：回来的是新账号看得到的
    const data = await sendAction(state, action, params, history ? epoch : undefined);
    if (state.accountEpoch === epoch && action === state.protocol.getSelfInfoAction()) {
      takeAccount(state, state.protocol.parseSelfInfo(data).userId, 'login');
    } else if (action === 'delete_msg') {
      sentTracker.forget(selfId, String(params.message_id));
    } else if (history) {
      const messages = (data as { messages?: unknown } | null)?.messages;
      for (const message of Array.isArray(messages) ? messages : [])
        if (message && typeof message === 'object')
          message.message = normalizeOneBotMessage(message.message, message.raw_message);
    }
    return data;
  }

  /**
   * 按需取回消息附件、群文件或闪传里的文件。下载不另设时限，停只认这次调用的中止信号与本插件停用。换出地址后、写入前都检查中止，
   * 内联来源和迟到的下载结果也不能在停下后写入。给了 size 的下到的字节数要与它相同
   */
  async function storeFetched(
    sessionId: string,
    kind: MessageAttachment['kind'],
    name: string | undefined,
    { url, error, size }: { url: string; error?: Error; size?: number },
    signal?: AbortSignal,
  ): Promise<string> {
    const stop = signal ? AbortSignal.any([lifecycle.use.signal, signal]) : lifecycle.use.signal;
    stop.throwIfAborted();
    if (!url) throw error ?? new TextError(t('noAttachmentUrl'));
    const ref = await cacheOneAttachment(
      storage,
      proc,
      net,
      kind,
      url,
      name,
      input => {
        stop.throwIfAborted();
        return sessionFiles.write(sessionId, input, { from: PLATFORM });
      },
      fetchMaxBytes,
      stop,
      reason => {
        error ??= new TextError(reason);
      },
      stop,
      size,
    );
    if (!ref) throw error;
    return ref;
  }

  /**
   * 经给的连接发闪传的动作：停用时不等回执，之后换了号的不再经它发（见 sendAction），报换了号。实现端没有这个动作的报它还不支持
   * 闪传，这条连接上不再发；没等到应答的（停用、断线、超时）只报没等到：两个动作都是查询，再做一次不碍事。signal 中止之后不再发
   */
  function flashCall({ state, epoch }: ReceivedOn, signal?: AbortSignal): FlashCall {
    return async (action, params) => {
      signal?.throwIfAborted();
      if (!state.unsupported.has(action)) {
        try {
          return await sendOptional(state, action, params, epoch);
        } catch (err) {
          if (state.switchedAt > epoch) throw new TextError(t('accountSwitched'));
          if (!(err instanceof OneBotActionError)) throw new TextError(t('flashNoReply'));
          if (!err.unsupported) throw err;
        }
      }
      throw new TextError(t('flashUnsupported'));
    };
  }

  /**
   * 收到的消息里的闪传有哪些文件，写成接在正文后面的一行：序号（接在这条消息的附件后面数，取回时照它取）、名字与大小。列不出的
   * 写明原因，等满 FLASH_LIST_WAIT 的写还没列出来，消息照常交出。没有闪传的没有
   */
  async function flashListing(on: ReceivedOn, event: NormalizedMessageEvent): Promise<string | undefined> {
    const flash = flashIn(event.message);
    if (!flash) return undefined;
    const from = event.messageId === undefined ? '' : `（msg=${event.messageId}）`;
    const late = AbortSignal.timeout(FLASH_LIST_WAIT);
    try {
      const { files, more } = await Promise.race([
        listFlash(flashCall(on, late), flash, FLASH_LISTED),
        new Promise<never>((_, reject) => late.addEventListener('abort', () => reject(late.reason))),
      ]);
      if (files.length === 0) return `[闪传里没有列出文件${from}]`;
      const first = (event.attachments?.length ?? 0) + 1;
      const items = files.map(
        ({ id, name, size }, i) =>
          `${first + i}. ${quoted(escapeMarkup(name))}（${sizeText(size)}${id ? '' : '，QQ 没给下载，取不了'}）`,
      );
      if (more) items.push('后面还有，没有列全');
      return `[闪传里的文件${from}，数字是取回时的序号：${items.join('；')}]`;
    } catch (err) {
      if (late.aborted) return `[闪传里的文件${from}还没列出来，要看时用 onebot_download_attachment 取]`;
      return `[闪传里的文件${from}没有列出来：${escapeMarkup(toSource(textOf(err)))}]`;
    }
  }

  // ----- PlatformAdapter 实现 -----

  const adapter = {
    adapterName: 'OneBot',
    platform: 'onebot',
    sessionTypes: SESSION_TYPES,

    getConnections(): PlatformConnection[] {
      return states.map(s => ({
        id: `onebot:${s.selfId ?? s.config.url}`,
        platform: 'onebot',
        selfId: s.selfId,
        selfNickname: s.selfNickname,
        status: s.status,
        detail: {
          accountConfirmed: s.accountConfirmed,
          url: s.config.url,
          protocol: s.protocol?.version ?? 'unknown',
          nickname: s.selfNickname,
        },
      }));
    },

    /**
     * 只认会话记下的账号是本实例连接的房间（含配置里写明、连接还没上来的账号）：同一插件装多个实例时，会话按记下的账号
     * 路由到所属实例。只认根会话，子会话没有窗口。离线的已知账号照样认领，由发送处报出连接不可用。
     */
    canHandle: ownsRoom,

    /** 给了会话只回那个会话记下的账号；不给会话时本实例恰好一个已知账号才回它，多个账号时说不出是哪个，不回 */
    getSelfIdentity(sessionId?: string) {
      let selfId: string | undefined;
      if (sessionId === undefined) {
        const known = new Set(states.map(s => s.selfId).filter(Boolean));
        if (known.size !== 1) return undefined;
        selfId = known.values().next().value;
      } else selfId = addressOf(sessionId)?.selfId;
      const state = findStateBySelfId(selfId);
      if (!state) return undefined;
      const nickname = state.selfNickname ?? states.find(s => s.selfId === selfId && s.selfNickname)?.selfNickname;
      return { platform: 'onebot', selfId, nickname };
    },

    /** 契约的直发：纯文字，不解析标记、不分条。她的回复经 outbound:message 带 markup 发出 */
    async sendMessage(sessionId: string, content: string): Promise<void> {
      const { failure } = await sendPieces(sessionId, toPieces(content));
      if (failure !== undefined) throw failure;
    },

    /** 按会话记下的账号调平台原生 API（见 {@link accountAction}） */
    async callAction(sessionId: string, action: string, params: Record<string, unknown>): Promise<unknown> {
      const address = addressOf(sessionId);
      if (!address) throw new TextError(t('notRoom', { sessionId }));
      return accountAction(address.selfId, action, params);
    },

    /** 非标准扩展：以账号 selfId 调平台原生 API，不经会话（见 {@link accountAction}）。账号的平台动作都走它 */
    callActionAs(selfId: string, action: string, params: Record<string, unknown>): Promise<unknown> {
      return accountAction(selfId, action, params);
    },

    /**
     * 非标准扩展：返回当前进程内已知"自身被禁言"的群快照。
     * 数据来自适配器自身的 selfMuted（由 group_ban notice 与 shut_up_timestamp 恢复维护）。
     */
    getSelfMutes(): Array<{ selfId: string; groupId: string; untilTs: number; remainingSec: number }> {
      const now = Date.now();
      const out: Array<{ selfId: string; groupId: string; untilTs: number; remainingSec: number }> = [];
      for (const [key, { selfId, groupId, untilTs, toldUntil }] of selfMuted) {
        if (untilTs > now) out.push({ selfId, groupId, untilTs, remainingSec: Math.ceil((untilTs - now) / 1000) });
        else if (toldUntil <= now) selfMuted.delete(key);
      }
      return out;
    },

    /**
     * 非标准扩展：返回机器人自身在某会话的聊天窗口近期发出的消息（新→旧，至多 20 条），用于「撤回自己发的消息」；ts 是发出的时刻
     * （performance.now()），还没等到实现端确认的、它没给编号的 messageId 是空串。按会话记下的账号与窗口取，那里的会话删掉、另建
     * 之前发的也在；不是本平台房间的会话没有
     */
    getSentMessages(sessionId: string) {
      const address = addressOf(sessionId);
      return address ? sentTracker.recent(address, performance.now()) : [];
    },

    /**
     * 非标准扩展：从已经过取用判定的 get_msg 原始应答里按收件顺序取一个附件，index 从 0 起。消息里有闪传时，闪传里的文件接在附件
     * 后面数（同 flashListing 写的序号）
     */
    async fetchMessageAttachment(
      selfId: string,
      sessionId: string,
      message: OneBotRawEvent,
      index: number,
      signal?: AbortSignal,
    ) {
      const state = connectionAs(selfId);
      const event = state.protocol.parseMessageEvent(message, selfId);
      const own = event?.attachments?.length ?? 0;
      const flash = event && flashIn(event.message);
      if (flash && index >= own) {
        const call = flashCall({ state, epoch: state.accountEpoch }, signal);
        const { files } = await listFlash(call, flash, index - own + 1);
        const file = files[index - own];
        if (!file) throw new TextError(t('flashOutOfRange', { count: own + files.length }));
        const { id, name, size } = file;
        if (!id) throw new TextError(t('flashNotGiven', { name: quoted(escapeMarkup(name)) }));
        if (size > fetchMaxBytes) throw new TextError(t('attachmentTooLarge', { max: fetchMaxBytes }));
        const ref = await storeFetched(sessionId, 'file', name, { url: await flashUrl(call, id), size }, signal);
        return { ref, kind: 'file' as const, name };
      }
      if (!event?.attachments) throw new TextError(t('noMessageAttachments'));
      const att = event.attachments[index];
      if (!att) throw new TextError(t('attachmentOutOfRange', { count: event.attachments.length }));
      const source = await attachmentSource({ state }, event, att);
      const ref = await storeFetched(sessionId, att.kind, att.name, source, signal);
      return { ref, kind: att.kind, name: att.name ?? att.kind };
    },

    /** 非标准扩展：经 fileUrl 换取群文件的地址，按 attachmentCache.fetchMaxBytes 的上限存成指定会话的附件。 */
    async fetchGroupFile(
      selfId: string,
      sessionId: string,
      file: { groupId: string; fileId: string; busid?: number; name: string },
      signal?: AbortSignal,
    ): Promise<string> {
      const url = await fileUrl(connectionAs(selfId), file);
      return storeFetched(sessionId, 'file', file.name, { url }, signal);
    },

    /** 处理账号 selfId 收到的好友请求：approve=true 同意，remark 为备注（同意时有效）。没有这条申请、连接不可用时抛错 */
    async handleFriendRequest(selfId: string, userId: string, approve: boolean, remark?: string): Promise<string> {
      const key = friendRequestKey(selfId, userId);
      const flag = pendingFriendRequests.get(key);
      if (!flag) throw new Error(`未找到来自 ${userId} 的好友申请（可能已处理）`);
      await sendAction(connectionAs(selfId), 'set_friend_add_request', { flag, approve, remark: remark ?? '' });
      if (pendingFriendRequests.get(key) === flag) pendingFriendRequests.delete(key);
      return approve
        ? `已同意 ${userId} 的好友申请${remark ? `，备注：${remark}` : ''}`
        : `已拒绝 ${userId} 的好友申请`;
    },

    /**
     * 处理账号 selfId 收到的群请求：subType 是调用方要处理的申请类型（add 加群申请、invite 入群邀请），类型对不上的按没有这条
     * 申请报错；approve=true 同意，reason 为拒绝理由。没收到过申请事件的在实现端待处理的列表里找（见 {@link listedGroupRequest}）。
     * 连接不可用、哪里都没有这条申请时抛错
     */
    async handleGroupRequest(
      selfId: string,
      subType: 'add' | 'invite',
      userId: string,
      groupId: string,
      approve: boolean,
      reason?: string,
      signal?: AbortSignal,
    ): Promise<string> {
      const key = groupRequestKey(selfId, subType, userId, groupId);
      const typeLabel = subType === 'invite' ? '入群邀请' : '加群申请';
      const state = connectionAs(selfId);
      const check = accountGuard(state);
      const flag = pendingGroupRequests.get(key) ?? (await listedGroupRequest(state, selfId, subType, userId, groupId));
      if (!flag) throw new Error(`未找到来自 ${userId} 关于群 ${groupId} 的${typeLabel}（可能已处理）`);
      signal?.throwIfAborted();
      check();
      await sendAction(state, 'set_group_add_request', { flag, sub_type: subType, approve, reason: reason ?? '' });
      if (pendingGroupRequests.get(key) === flag) pendingGroupRequests.delete(key);
      return approve
        ? `已同意 ${userId} 的${typeLabel}（群 ${groupId}）`
        : `已拒绝 ${userId} 的${typeLabel}（群 ${groupId}）${reason ? `，理由：${reason}` : ''}`;
    },
  } satisfies PlatformAdapter & Record<string, unknown>;

  caps.provide.use(platform, adapter);

  // ----- 连接管理 -----

  function connectOne(connConfig: OneBotConnectionConfig): void {
    const state: ConnectionState = {
      config: connConfig,
      status: 'offline',
      selfId: connConfig.selfId,
      accountConfirmed: false,
      accountEpoch: 0,
      switchedAt: 0,
      lastPong: 0,
      pendingActions: new Map(),
      unsupported: new Set(),
      backfill: { progress: new Map() },
    };

    // 根据配置预设协议版本
    if (connConfig.protocol === 'v11') {
      state.protocol = protocolV11;
    } else if (connConfig.protocol === 'v12') {
      state.protocol = protocolV12;
    }
    // 'auto' 时 state.protocol 在连接后检测设置

    states.push(state);
    doConnect(state);
  }

  function stopHeartbeat(state: ConnectionState): void {
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = undefined;
    }
  }

  function doConnect(state: ConnectionState): void {
    if (lifecycle.use.signal.aborted) return;

    logger.use.info(`正在连接 OneBot: ${state.config.url} (协议: ${state.protocol?.version ?? '待检测'})`);

    const headers: Record<string, string> = {};
    if (state.config.accessToken) {
      headers.Authorization = `Bearer ${state.config.accessToken}`;
    }

    // 握手的连接池每次连接新取，按本实例的出口连。建立连接时当场抛错（如凭据里有请求头放不下的字符、出口没有定义）的不改
    // 状态：它没在连，照旧是离线
    const ws = new WebSocket(state.config.url, { headers, agent: net.agentFor(state.config.url) });
    state.ws = ws;
    state.status = 'connecting';

    // 握手被拒、连接超时时先记下原因再自己断开：断开引出的 error（WebSocket was closed before the connection was
    // established）不是新的错，不再记
    let reported = false;

    // 握手被拒（服务器回了非 101，如鉴权不过的 401）：记下状态码、响应头与响应体后立即断开重连。挂了这个监听时 ws 不自己
    // 中断握手、也不触发 error，不断开就要空等连接超时。响应体只留开头一段：地址指错到别的服务时它可能很大、一直不结束；
    // 读完、读到上限、读到一半断开都在这时断开。没到上限又不结束的由连接超时断开，随后响应流关上时照样记下读到的部分
    ws.on('unexpected-response', (_req, res) => {
      reported = true;
      logger.use.warn(`OneBot unexpected-response: status=${res.statusCode}, headers=${JSON.stringify(res.headers)}`);
      let body = '';
      let logged = false;
      const finish = () => {
        if (logged) return;
        logged = true;
        logger.use.warn(`OneBot unexpected-response body: ${body}`);
        if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      };
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if (body.length < REJECTED_BODY_LIMIT) return;
        body = body.slice(0, REJECTED_BODY_LIMIT);
        finish();
      });
      res.on('close', finish);
    });

    // 连接超时：如果 WS 握手在 CONNECT_TIMEOUT 内未完成，主动关闭并触发重连
    state.connectTimer = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) {
        logger.use.warn(
          `OneBot 连接超时 (${CONNECT_TIMEOUT / 1000}s): ${state.config.url}, readyState=${ws.readyState}`,
        );
        reported = true;
        ws.terminate();
      }
    }, CONNECT_TIMEOUT);

    ws.on('upgrade', res => {
      logger.use.debug(`OneBot WS upgrade: status=${res.statusCode}`);
    });

    ws.on('open', () => {
      clearTimeout(state.connectTimer);
      // 协议未定（设成自动、还没探出）的不算在线：探出之后才算（见 onConnected）
      if (state.protocol) state.status = 'online';
      state.unsupported.clear();
      state.backfillPaused = undefined;
      state.backfillOnlineSeen = false;
      state.lastPong = Date.now();
      logger.use.info(`OneBot 已连接: ${state.config.url}`);

      // 客户端心跳：定期 ping，检测待机后的死连接
      stopHeartbeat(state);
      ws.on('pong', () => {
        state.lastPong = Date.now();
      });
      state.heartbeatTimer = setInterval(() => {
        if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - state.lastPong > HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT) {
          logger.use.warn(`OneBot 心跳超时，主动断开: ${state.config.url}`);
          state.ws.terminate();
          return;
        }
        state.ws.ping();
      }, HEARTBEAT_INTERVAL);

      onConnected(state);
    });

    ws.on('message', raw => {
      // 收到任何消息即说明链路存活，重置心跳计时器
      state.lastPong = Date.now();
      try {
        const data = JSON.parse(raw.toString());

        // Action 响应 (有 echo 字段且不为空字符串)
        if ('echo' in data && typeof data.echo === 'string' && data.echo !== '') {
          const resp = data as OneBotActionResponse;
          const pending = state.pendingActions.get(resp.echo!);
          if (pending) {
            clearTimeout(pending.timer);
            state.pendingActions.delete(resp.echo!);
            const { status, retcode } = resp;
            // 成功只认 ok 配 0 与 async 配 1（v11 的异步受理），失败只认 failed 配非 0 的数字；状态与返回码对不上、缺返回码的认不出，
            // 按失败报。查资料的请求在回执到之前换了号的不收（见 sendAction）
            if (pending.epoch !== undefined && pending.epoch !== state.accountEpoch) {
              pending.reject(new TextError(t('accountSwitched')));
            } else if ((status === 'ok' && retcode === 0) || (status === 'async' && retcode === 1)) {
              pending.resolve(resp.data);
            } else if (status === 'failed' && typeof retcode === 'number' && retcode !== 0) {
              // 实现端的原话里可能带着交给它的文件在本机哪里、带签名的网址；报错进日志、存档，也回给模型
              const said = nameOf(resp.message, resp.wording);
              const detail = said && toSource(withoutLocations(said));
              const unsupported = retcode === state.protocol?.unsupportedRetcode;
              pending.reject(
                retcode === RETCODE_UNCERTAIN
                  ? new ActionUnconfirmedError(pending.action, `实现端不确定做成没有${detail ? `：${detail}` : ''}`)
                  : new OneBotActionError(pending.action, retcode, unsupported, detail),
              );
            } else {
              const field = (value: unknown) => (typeof value === 'string' ? value : inspect(value));
              const reason = t('receiptUnrecognized', {
                action: pending.action,
                status: field(status),
                retcode: field(retcode),
              });
              pending.reject(new TextError(reason));
            }
          }
          return;
        }

        // 不对应任何请求的失败回执：实现端拒绝了这条连接（如 token 不对时回完就断开）或报了别的错，照原话记下。
        // 回执带数字返回码，事件没有：顶层碰巧有 status: 'failed' 的事件照常往下走
        if (data.status === 'failed' && typeof data.retcode === 'number') {
          const resp = data as OneBotActionResponse;
          const detail = resp.message ? `，${resp.message}` : '';
          logger.use.warn(`OneBot 实现端报错: ${state.config.url}，返回码 ${resp.retcode}${detail}`);
          return;
        }

        // 事件分发（需要协议已确定）
        if (!state.protocol) return;

        const event = data as OneBotRawEvent;
        const eventType = state.protocol.parseEventType(event);
        if (eventType === 'meta') {
          handleMetaEvent(state, event, state.protocol);
        } else if (eventType === 'other') {
          // 未识别事件类型（如 NapCat 的 post_type='message_sent' 自身消息回显、自定义 post_type 等）
          const ev = event as Record<string, unknown>;
          const ident = String(ev.post_type ?? ev.type ?? 'unknown');
          logger.use.debug(
            `OneBot[${state.protocol.version}] 跳过未识别事件类型: post_type=${ident}, keys=[${Object.keys(ev).slice(0, 12).join(',')}]`,
          );
        } else {
          // 停用开始之后收到的消息、通知与申请不收：关闭只等已收下的交完
          if (lifecycle.use.signal.aborted) return;
          // 正文为空也先认账号。v12 不按事件换号，其他账号的事件不能进入解析和会话。
          const reported = state.protocol.selfOf(event);
          takeAccount(state, reported);
          if (reported !== undefined && reported !== state.selfId) return;
          if (eventType === 'message') handleMessageEvent(state, event, state.protocol, reported);
          else if (eventType === 'notice') handleNoticeEvent(state, event, state.protocol);
          else handleRequestEvent(state, event, state.protocol);
        }
      } catch (err) {
        // 解析不了的帧只记调试日志；处理事件时抛的错（如会话管理不建会话）照实告警：这一件放掉了
        if (err instanceof SyntaxError) logger.use.debug('OneBot 消息解析失败:', err);
        else logger.use.warn('OneBot 事件处理出错，这一件放掉:', err);
      }
    });

    ws.on('close', () => {
      clearTimeout(state.connectTimer);
      state.status = 'offline';
      state.ws = undefined;
      if (state.config.protocol === 'auto') state.protocol = undefined;
      state.implementation = undefined;
      leaveAccount(state);
      stopHeartbeat(state);
      settlePendingActions(state.pendingActions, '连接已关闭');

      logger.use.warn(`OneBot 连接断开: ${state.config.url}，${RECONNECT_INTERVAL / 1000}s 后重连`);
      scheduleReconnect(state);
    });

    ws.on('error', err => {
      clearTimeout(state.connectTimer);
      if (reported) return;
      logger.use.warn(
        `OneBot 连接错误: ${err.message}, code=${(err as NodeJS.ErrnoException).code}, readyState=${ws.readyState}`,
      );
    });
  }

  async function onConnected(state: ConnectionState): Promise<void> {
    const { backfill } = state;
    if (state.protocol) {
      const epoch = state.accountEpoch;
      // 配置写明协议的：只按这一版问实现端标识，不改协议；问不到（回失败、超时、取不到名字或版本）就没有标识，连接照常提供服务
      state.implementation = await implementationOf(state, state.protocol).catch(err => {
        logger.use.debug(`取实现端标识失败: ${err}`);
        return undefined;
      });
      // 这条连接连上就在收发：问的途中断开或报了新账号（两者都让 accountEpoch 变），后面的事由下一条连接或 takeAccount 起的新账号
      // 初始化去做
      if (state.accountEpoch !== epoch) return;
    } else {
      // 协议未确定（auto），先检测
      const ws = state.ws;
      const detected = await detectProtocol(state);
      // 检测途中这条连接断了（如实现端回完拒绝回执就断开）：检测失败只因连接已关，不据此定协议，下次连上重新检测。
      // state.ws 只在这条连接关闭之后才换成新连接，看它还开着就够
      if (ws?.readyState !== WebSocket.OPEN) return;
      // 连接还在、两种都没得出结果：协议待定，这条连接不提供服务（不算在线、不处理事件，发送与账号动作报连接不可用），不为此
      // 断开，下一条连接再探
      if (!detected) {
        const { url } = state.config;
        logger.use.error(
          `OneBot 协议版本自动检测失败: ${url}，实现端对 get_version_info 与 get_version 都没给出结果，这条连接不提供服务；` +
            '检查实现端，或在配置里给这条连接写明协议 v11 或 v12。下次连上时再探',
        );
        state.protocolNotice ??= caps.webui.use.notify({
          id: `protocol-undetected:${states.indexOf(state)}`,
          level: 'error',
          title: t('protocolUndetectedTitle', { url }),
          detail: t('protocolUndetectedDetail'),
          open: 'config',
        });
        return;
      }
      state.protocol = detected.protocol;
      state.implementation = detected.implementation;
      state.status = 'online';
      state.protocolNotice?.clear();
      state.protocolNotice = undefined;
      logger.use.info(`OneBot 协议版本: ${state.protocol.version} (${state.config.url})`);
    }
    // 同一账号重连到标识相同的实现端：记下的不支持的动作放进这条连接，取账号信息、补存档之前就生效；标识不同（含没有标识）的丢掉
    const { selfId, implementation } = state;
    const known = selfId === undefined ? undefined : unsupportedByAccount.get(selfId);
    if (known !== undefined && known.implementation === implementation)
      for (const action of known.actions) state.unsupported.add(action);
    else if (selfId !== undefined) unsupportedByAccount.delete(selfId);

    await setUpAccount(state, backfill);
  }

  /**
   * 连上时与同一条连接上换了号之后为账号做的事：取自己的账号信息（配置已给账号时也取，补齐昵称）；补存档（断开期间、停机期间与换号之前
   * 漏掉的消息）。取账号信息期间换号时，由新账号的初始化流程启动补存档。backfill 是连上或换号那一刻的补存档
   */
  async function setUpAccount(state: ConnectionState, backfill = state.backfill): Promise<void> {
    await fetchSelfInfo(state);
    // 这期间（含认实现端时）换过号、离线过、回过未登录或已经起了一遍的：由换号、重新上线那一边起
    if (state.backfill !== backfill || state.backfillPaused === 'login') return;
    if (!state.accountConfirmed) {
      state.backfillPaused = 'account';
      return;
    }
    startBackfill(state);
  }

  /**
   * 实现端报的当前账号：消息、通知、申请、在线心跳与连接事件上的 self_id，取账号信息的应答（连上时取的与工具查的），都已经过
   * reportedAccount（0 与空是没登录，认不出的不算，交来 undefined）。还没记下账号的记下它；
   * 报的就是记下的账号（含配置里写明的）时记下这次连接上报过（accountConfirmed），之后才经这条连接发消息、做动作。
   * v11 一条连接只对一个账号，报的与记下的不同就是同一条连接上换了号（实现端换号不断开重连）：记下新账号，旧号的昵称、频道成员
   * id 与补存档的暂停作废，按新号重做 {@link setUpAccount}；换号之前发出的取账号信息回来时不写（fetchSelfInfo），旧号在跑的补存档
   * 停下、取到的不写（startBackfill）。v12 一条连接只用确认的账号收发，换号只认取账号信息的应答（login）。
   * 交回是不是换了号
   */
  function takeAccount(
    state: ConnectionState,
    id: string | undefined,
    source: 'event' | 'login' | 'online' = 'event',
  ): boolean {
    if (id === undefined) return false;
    const previous = state.selfId;
    const switched = previous !== undefined && id !== previous;
    if (switched && source !== 'login' && state.protocol?.version !== 'v11') return false;
    if (switched) leaveAccount(state);
    if (previous === undefined) logger.use.info(`OneBot self_id: ${id}`);
    state.selfId = id;
    state.accountConfirmed = true;
    if (switched) {
      state.switchedAt = state.accountEpoch;
      state.backfillPaused = undefined;
      state.backfillOnlineSeen = false;
      logger.use.info(`OneBot 同一条连接换了账号: ${previous} → ${id}`);
      void setUpAccount(state);
    } else if (state.backfillPaused === 'account') {
      state.backfillPaused = undefined;
      startBackfill(state, source === 'online');
    }
    return switched;
  }

  /**
   * v11 的频道成员 id 还缺着时向实现端取它（实现端回过不支持的，这条连接上不再取），账号或昵称还缺着时取自己的账号信息：连上时与
   * 换号之后取一次；账号未登录时取不到，同一条连接上登录之后（实现端不断开重连）心跳转为在线时再取。应答里的账号经 takeAccount
   * 认；发出之后换了号的应答不写。取不到只记 debug，账号不在线的另暂停补存档（见 {@link pauseIfOffline}）。afterOnline：由明确在线的心跳的边沿取
   */
  async function fetchSelfInfo(state: ConnectionState, afterOnline = false): Promise<void> {
    if (!state.protocol) return;
    const epoch = state.accountEpoch;
    const current = () => state.accountEpoch === epoch;
    if (state.protocol.version === 'v11' && !state.selfTinyId && !state.unsupported.has(CHANNEL_PROFILE)) {
      try {
        const data = (await sendOptional(state, CHANNEL_PROFILE, {})) as { tiny_id?: unknown } | null;
        if (current()) state.selfTinyId = idOf(data?.tiny_id);
      } catch (err) {
        logger.use.debug(`获取频道成员 id 失败: ${err}`);
      }
    }
    if (!current() || (state.selfId && state.selfNickname)) return;
    try {
      const action = state.protocol.getSelfInfoAction();
      const confirmed = state.accountConfirmed;
      const selfInfo = state.protocol.parseSelfInfo(await sendAction(state, action, {}));
      // 查询期间事件已首次确认账号，异号应答不能推翻这次确认。
      if (!current() || (!confirmed && state.accountConfirmed && selfInfo.userId !== state.selfId)) return;
      // 换号时由新账号的初始化查询昵称，未登录的应答不提供昵称。
      if (!selfInfo.userId || takeAccount(state, selfInfo.userId, 'login') || !selfInfo.nickname) return;
      state.selfNickname = selfInfo.nickname;
      logger.use.info(`OneBot self_id: ${state.selfId}, nickname=${state.selfNickname} (via ${action})`);
    } catch (err) {
      logger.use.debug(`获取 self info 失败: ${err}`);
      if (current() && !(err instanceof OneBotActionError && err.unsupported)) await pauseIfOffline(state, afterOnline);
    }
  }

  /**
   * 取历史或自己的账号信息失败时，问实现端账号是不是不在线：没登录、会话没了、等结果时断线回的原话不固定，从失败的回执认不出。明确不在线的
   * 暂停这条连接的补存档，等同账号的入站消息或明确在线的心跳：掉着时漏收的由重新登录之后的一遍补，在补的一遍作废，补完了的房间也要重来。
   * 不是由在线心跳的边沿起的（afterOnline）：期间看到的在线心跳没拿来补，之后明确在线的心跳算登录恢复的边沿、重新补；边沿起的等再次明确
   * 离线后转为在线。没说清、问不到的，与问的途中断开、换号、离线过或另起了一遍的，算普通失败
   */
  async function pauseIfOffline(state: ConnectionState, afterOnline: boolean): Promise<void> {
    if (state.unsupported.has('get_status')) return;
    const { backfill } = state;
    const status = await sendOptional(state, 'get_status', {}, state.accountEpoch).catch(err =>
      logger.use.debug(`OneBot 问不到账号在不在线: ${err}`),
    );
    if (state.backfill !== backfill || state.protocol?.onlineOf(status, state.selfId) !== false) return;
    state.backfill = { progress: new Map() };
    state.backfillPaused = 'login';
    if (!afterOnline) state.backfillOnlineSeen = false;
    logger.use.info('OneBot 账号不在线，暂停这条连接补存档，等待同账号入站消息或明确在线心跳后再补');
  }

  // 记的是根提供的插件管理服务实例（每个 App 一个；业务句柄每次激活各一个，认不出同一个宿主）
  const host = caps.services.use.get(pluginsService);
  const inboxesHere = (host && inboxes.get(host)) ?? new Map<string, Inbox>();
  if (host) inboxes.set(host, inboxesHere);
  // 换了一家记忆的另记一份：换来的那一家里没有的都算漏收，照补
  const owner = `${lifecycle.use.id}\n${caps.memory.list()[0]?.id}`;
  const inbox = inboxesHere.get(owner) ?? { received: new Set(), rooms: new Map() };
  inboxesHere.set(owner, inbox);
  // 会话只属于一个账号。连接交接时，实时与补记共用去重记录。
  const { received } = inbox;
  /** 各房间收到过哪些，落盘记着：重启之后补存档取到点就停，逐条记着的跳过（见 last-received.ts） */
  const lastReceived = createLastReceived({
    rooms: inbox.rooms,
    memory: caps.memory,
    logger: logger.use,
    session: sessionId => rooms.getSession(sessionId),
    caughtUp: session =>
      states.some(
        ({ selfId, backfill }) =>
          selfId === roomAddressOf(session)?.selfId &&
          (backfill.progress.get(session.id) === 'done' || session.createdAt > (backfill.listedAt ?? Infinity)),
      ),
    refill(session) {
      for (const { backfill } of states) backfill.request?.(session);
    },
    signal: lifecycle.use.signal,
  });
  const findArrival = (sessionId: string, id: string | undefined) =>
    id === undefined ? undefined : inbox.rooms.get(sessionId)?.arrivals.get(id);
  caps.events.use.on('message-archive:written', ({ sessionId, message }) => {
    const arrival = findArrival(sessionId, inboundId(message));
    if (arrival) arrival.landed = true;
  });
  // 没能一到就记下的，开轮时还会归档：所在的一轮还没完之前不当没能记下
  caps.hooks.use.middleware(INBOUND_PHASE.DISPATCH, async ({ message }, next) => {
    const arrival = findArrival(message.sessionId, message.messageId);
    if (arrival) arrival.busy = true;
    try {
      await next();
    } finally {
      if (arrival) arrival.busy = false;
    }
  });
  // 存档停下时在跑的补存档作废；回来时重新补，停着时没有谁记下的随之补上。账号没确认、没登录的，等它好了再补
  messageArchive.watch(() => {
    for (const state of states) {
      if (state.accountConfirmed && !state.backfillPaused) startBackfill(state);
    }
  });
  /** 每个账号最后排入的补存档。停用时等各账号的队尾落定。 */
  const backfills = new Map<string, Promise<void>>();
  /** 同账号或同一条连接上的补存档一步接一步做，不会各按自己读到的已存消息把同一段写两次 */
  function enqueueBackfill(state: ConnectionState, selfId: string, step: () => Promise<void>): void {
    const done: Promise<void> = Promise.all([state.backfilling, backfills.get(selfId)])
      .then(step)
      .catch(err => logger.use.warn('OneBot 补存档出错，这条连接不再补:', err))
      .finally(() => {
        if (backfills.get(selfId) === done) backfills.delete(selfId);
      });
    backfills.set(selfId, done);
    state.backfilling = done;
  }

  /**
   * 连上之后、存档停过又回来之后在后台补存档，不挡收发：这个账号在会话管理里的群与私聊逐个经 {@link backfillRoom} 补，补完了的算接上了。
   * 列出之后，还有缺口的房间（没补成，或补完之后又有没能记下的）又有一条有了着落时再排它一次（request）；没补成的隔 BACKFILL_RETRY 才再试。
   * 上一遍随之作废。账号不明、存档不在时不补；连接断了、账号报离线或未登录、换号或本插件停用时停下。
   * 前面还有没落定的房间等它们落定（见 api-gateway 的 placed）、清空做完才排进队，先收到的才排得到补的前面；队不等它，别的房间照补。
   * 补到一半碰上清空的同样让出队，在队外等清完再排一次。
   * afterOnline：这一遍由明确在线的心跳的边沿起（见 {@link pauseIfOffline}）
   */
  function startBackfill(state: ConnectionState, afterOnline = false): void {
    const backfill: ConnectionState['backfill'] = { progress: new Map() };
    state.backfill = backfill;
    const { ws, selfId, protocol, accountEpoch } = state;
    if (!ws || !selfId || !protocol) return;
    const archive = messageArchive.present ? messageArchive.use : undefined;
    if (!archive) return;
    const { progress } = backfill;
    const going = () => state.backfill === backfill && !lifecycle.use.signal.aborted;
    const fill = async (sessionId: string, room: RoomAddress, since: number) => {
      if (!going()) return;
      /** 没能记下的，由这一遍补 */
      const missed = [...(inbox.rooms.get(sessionId)?.arrivals.values() ?? [])].filter(a => stateOf(a) === 'missed');
      let done: boolean | undefined = false;
      try {
        done = await backfillRoom(run, sessionId, room, since);
      } catch (err) {
        logger.use.warn(`OneBot 补存档失败，跳过会话 ${sessionId}`, err);
      }
      if (done === undefined) return void whenPlaced(sessionId, room);
      progress.set(sessionId, done ? 'done' : Date.now());
      // 这一遍也没补进的（平台上撤回了，或没有谁会来补）算过去了
      if (done) for (const arrival of missed) arrival.landed = true;
      // 没补完的也写：写到一半出错的，已经写进历史的那几条有了着落
      void lastReceived.save();
    };
    const whenPlaced = async (sessionId: string, room: RoomAddress) => {
      await inboundTails.get(sessionId);
      // 等的是这一刻之前收到的；之后收到的在要补的后面
      const since = Date.now();
      await caps.gateway.use.placed(sessionId);
      // 停用不等这里，等到时会话管理可能已经撤走，再去用它就抛错、没有人接
      if (!going()) return;
      await rooms.betweenClears(sessionId, async () => {});
      enqueueBackfill(state, selfId, () => fill(sessionId, room, since));
    };
    const run = { on: { state, epoch: accountEpoch }, protocol, selfId, going, archive, afterOnline };
    enqueueBackfill(state, selfId, async () => {
      // 排着时作废的、停用的不必再列
      if (!going()) return;
      backfill.listedAt = Date.now();
      backfill.request = session => {
        const room = roomAddressOf(session);
        if (room?.platform !== PLATFORM || room.selfId !== selfId) return;
        if (room.type !== 'group' && room.type !== 'private') return;
        const last = progress.get(session.id);
        if (last === 'queued' || (typeof last === 'number' && Date.now() - last < BACKFILL_RETRY)) return;
        progress.set(session.id, 'queued');
        void whenPlaced(session.id, room);
      };
      for (const session of rooms.listSessions({ parentId: null })) backfill.request(session);
    });
  }

  /**
   * 补一个房间（会话 sessionId，聊天窗口 room）：从最新往旧向实现端取历史（群 get_group_msg_history，私聊 get_friend_msg_history，
   * 每页 BACKFILL_PAGE 条，第一页不给起点，之后的从上一页最旧的一条往前），取到落盘记着的点（lastReceived），或发送时间早于上次清空历史的
   * （historyClearedAt，会话管理记着，本实例停用着时清的也认得）为止，最多 BACKFILL_LIMIT 条，交给存档的 backfillIncoming 补进历史、
   * 标明补进来的，不交给网关。补满了还再往前看一条：有要补的才是更早的没补上（下次连上时补到这次补进的就停，也补不上了），交给存档的同时
   * 给一条通知，记在补进的最早一条之前；正好补满、再往前就是收到过的不给。逐条记着的满了（RECEIVED_MAX）、点因此挪过的给另一句，没有要补的也给。
   * 没收到过、也没有历史的房间认不出从哪接，不补。
   * 补进的按发送时间排，夹在平台次序里它前后已在历史里的两条之间，也在 placedSince 起收到的之前；中间没有空着的毫秒时只保它在前一条
   * 之后。两边的钟不一样、发送时间晚于此刻的按此刻算。
   * 轮到写时正在清空，或取着、下着附件时清空过的，取到的不算数：让出队，清完整个房间重来一遍。
   * 只看这个账号在这个窗口里的记录：解析出的收件账号、会话类型或目标不符的不当停止点，也不补。跳过：有了着落的与还在处理的（取历史、落盘
   * 期间才收到的也算，不占名额）、历史里已有的（按消息 id 认：异常退出时没来得及落盘的靠它）、她自己发的（她的话由出站那条路记）、解析不出的与
   * 私聊里的入群邀请卡片（同入站）、发送时间无效的消息。附件经 landAttachments 照收到的消息落盘，从新往旧一条落完再落下一条：补回的可能
   * 有上百条，不一下子都开始下载；不取群名、不回查引用。
   * 实现端不认这个动作时这条连接不再为这一种房间取，记一条 info；回别的失败、连接断开、本插件停用时这个房间一条也不写：只写较新的
   * 一段的话，下次连上时它成了已有的，更早漏掉的就接不上了。
   * 交回这个房间补完了没有：补进了、没有要补的、认不出从哪接、会话删过的算补完，实现端不认这个动作、存档不能补记（没有 backfillIncoming）的
   * 也算（没有谁会来补）；没取完、没写成的不算；要重来的交回 undefined
   */
  async function backfillRoom(
    run: {
      on: ReceivedOn;
      protocol: OneBotProtocol;
      selfId: string;
      going: () => boolean;
      archive: MessageArchiveService;
      afterOnline: boolean;
    },
    sessionId: string,
    room: RoomAddress,
    placedSince: number,
  ): Promise<boolean | undefined> {
    const { on, protocol, selfId, going, archive, afterOnline } = run;
    const { state } = on;
    const group = room.type === 'group';
    const action = group ? 'get_group_msg_history' : 'get_friend_msg_history';
    if (!archive.backfillIncoming || state.unsupported.has(action)) return true;
    const known = await lastReceived.read(sessionId);
    if (!known) return true;
    const { arrivals } = known;
    /** 上次清空历史的时刻 */
    const lastCleared = () => rooms.getSession(sessionId)?.historyClearedAt;
    const clearedAt = lastCleared();
    /** 发送时间比它早的是有了着落的，或清掉了的：平台的发送时间只到秒，与清空同一秒的算清掉了，清空正好在整秒时也是 */
    const floor = () => Math.max(known.point.at, clearedAt === undefined ? 0 : clearedAt + 1);
    const reached = (id: string, at: number | undefined) => id === known.point.id || (at !== undefined && at < floor());
    /** 逐条记着的满了，点因此挪过：更早的可能有漏收的，还没说过 */
    const overflowed = !known.point.told && arrivals.size >= RECEIVED_MAX && known.point.at === floor();
    /**
     * 会话最近的记录，按时间升序：头一次读 BACKFILL_KNOWN_WINDOW 条，还没读到停下那一刻之前、又没读完时，读的条数加倍再读。记忆读回的
     * 各条都带时间戳（api-memory 的 storedMessage）
     */
    const recentHistory = async () => {
      for (let n = BACKFILL_KNOWN_WINDOW; ; n *= 2) {
        const { messages, exhausted } = await readRecent(caps.memory.use, sessionId, n);
        if (exhausted || messages[0].timestamp! < floor()) return messages;
      }
    };
    /** 历史里的入站，各自的时间戳 */
    const recorded = new Map<string, number>();
    const readRecorded = async () => {
      const recent = await recentHistory();
      for (const m of recent) {
        const id = inboundId(m);
        if (id !== undefined) recorded.set(id, m.timestamp!);
      }
      return recent;
    };
    if (!going()) return false;
    await readRecorded();
    /** 这一遍开始时历史里已有的 */
    const earlier = [...recorded.keys()];
    /** 没有着落、也没有谁在处理它 */
    const unseen = (id: string) => {
      const arrival = arrivals.get(id);
      return !recorded.has(id) && (!arrival || stateOf(arrival) === 'missed');
    };
    const target = { [group ? 'group_id' : 'user_id']: Number(room.targetId) || room.targetId };
    const groupId = group ? room.targetId : undefined;
    /** 取历史失败或停下了：这个房间不写 */
    let stopped = false;
    /** 从新往旧逐页取，交出这个账号在这个窗口里停下之前别人发的各条 */
    async function* candidates(): AsyncGenerator<{ event: NormalizedMessageEvent; id: string; at: number }> {
      /** 取到过的消息 id：一页里没有新的就是到头了 */
      const paged = new Set<string>();
      /** 这个窗口里看过的消息 id */
      const seen = new Set<string>();
      let before: string | undefined;
      for (;;) {
        // 连接换了、本插件停用：不往别的连接上发，这个房间不写
        if (!going()) {
          stopped = true;
          return;
        }
        let data: unknown;
        try {
          const start = before === undefined ? {} : { message_id: oneBotMessageId(before) };
          data = await sendOptional(state, action, { ...target, count: BACKFILL_PAGE, ...start }, on.epoch);
        } catch (err) {
          if (err instanceof OneBotActionError && err.unsupported) {
            logger.use.info(`OneBot 实现端不支持 ${action}，这条连接不再为${group ? '群' : '私聊'}补存档`);
          } else if (going()) {
            logger.use.debug(`OneBot 补存档取会话 ${sessionId} 的历史失败，这个房间不补: ${err}`);
            await pauseIfOffline(state, afterOnline);
          }
          stopped = true;
          return;
        }
        const page = (data as { messages?: unknown } | null)?.messages;
        if (!Array.isArray(page)) throw new Error('历史响应缺少消息列表');
        let oldest: string | undefined;
        // 实现端从早到晚排：从最新往旧看
        for (let i = page.length - 1; i >= 0; i--) {
          const raw = page[i] as OneBotRawEvent;
          const id = idOf(raw?.message_id);
          if (id === undefined) {
            logger.use.warn('OneBot 补存档跳过缺少消息号的记录', sessionId);
            continue;
          }
          if (!paged.has(id)) {
            paged.add(id);
            oldest = id;
          }
          let event: NormalizedMessageEvent | null;
          try {
            event = protocol.parseMessageEvent(raw, selfId, namesIn(groupId));
            if (!event) throw new Error('消息类型或正文无法解析');
          } catch (err) {
            logger.use.warn('OneBot 补存档跳过无法解析的消息', sessionId, id, err);
            continue;
          }
          if (
            event.selfId !== selfId ||
            event.detailType !== room.type ||
            (group ? event.groupId : event.userId) !== room.targetId ||
            seen.has(id)
          )
            continue;
          seen.add(id);
          const at = oneBotSentAt(raw);
          if (reached(id, at)) return;
          if (event.userId === selfId || at === undefined) continue;
          if (event.detailType === 'private' && isGroupInviteCard(event.message)) continue;
          yield { event, id, at };
        }
        // 这一页没有没见过的：到头了
        if (oldest === undefined) return;
        before = oldest;
      }
    }
    // 补进了的附件随历史留着，没补进的留给之后的清理
    const receipts: AttachmentReceipt[] = [];
    const forwards = new Map<string, OneBotMessageSegment[]>();
    try {
      const landed: Array<{ message: IncomingMessage; upload: AttachmentReceipt }> = [];
      /** 去掉已落盘、之后收到了的（经入站那条路交给网关）：不补，也不占名额 */
      const dropReceived = () => {
        for (let i = landed.length - 1; i >= 0; i--) if (!unseen(landed[i].message.messageId!)) landed.splice(i, 1);
      };
      /** 补满了、更早的还有要补的：其中最新一条的发送时间 */
      let abandonedAt: number | undefined;
      const order = new Map<string, number>();
      for await (const { event, id, at } of candidates()) {
        order.set(id, at);
        dropReceived();
        if (!unseen(id)) continue;
        if (landed.length === BACKFILL_LIMIT) {
          abandonedAt = at;
          break;
        }
        if (!going()) return false;
        // 删过的会话不补（存档也不往里写）：存进去的附件没有谁再清。之后才删的由各条自己的收据认出
        if (rooms.isRetired(sessionId)) return true;
        const upload = sessionFiles.receive(sessionId, { from: PLATFORM, sender: event.userId });
        receipts.push(upload);
        const { content, attachments } = await landAttachments(on, event, groupId, upload.store);
        const segments = event.message.filter(segment => segment.type === 'forward');
        if (segments.length) forwards.set(id, segments);
        landed.push({
          upload,
          message: {
            content,
            attachments,
            sessionId,
            platform: PLATFORM,
            selfId,
            messageId: id,
            userId: event.userId,
            nickname: event.nickname,
            sessionType: room.type,
            ...(groupId === undefined ? {} : { groupId }),
          },
        });
      }
      if (stopped) return state.unsupported.has(action);
      // 按从早到晚交出、交给存档：同一秒里的几条按交来的先后排
      const entries = new Map<string, IncomingMessage>();
      for (const { message, upload } of landed.reverse()) {
        // 这个会话领了收据之后删过的不交出，存下的附件随之删掉
        const id = message.messageId!;
        if (unseen(id) && (await upload.handOver(message))) entries.set(id, message);
      }
      /** 已有记录占着的毫秒：撞上时存档往后错开，会错到后一条的后面去，这里就避开 */
      const taken = new Set<number>();
      // 取历史和落盘期间也可能有实时消息入档：交接完成后再读一遍，按它们记下的时间排
      if (entries.size) for (const m of await readRecorded()) taken.add(m.timestamp!);
      // 从新往旧：各条最晚排到哪一毫秒，才早于平台次序里它后面已在历史里的一条，与 placedSince 起收到的
      const latest = new Map<string, number>();
      let nextAt = placedSince;
      for (const id of order.keys()) {
        if (!unseen(id)) nextAt = Math.min(nextAt, recorded.get(id) ?? Infinity);
        else if (entries.has(id)) {
          do nextAt--;
          while (taken.has(nextAt));
          latest.set(id, nextAt);
        }
      }
      /** 上次没写完、通知写下了的：它在历史里，前面的各条之后，不再给一条 */
      const told = history.some(m => m.kind === BACKFILL_NOTICE && m.timestamp! > previousAt);
      /**
       * 平台次序里，还没排的各条前面已在历史里的最晚一条的时间戳：先是开始时已有、这次没翻到的，停下那一刻之后发的（在平台上撤回了）不算
       */
      let previousAt = -Infinity;
      for (const id of earlier)
        if (!order.has(id) && (arrivals.get(id)?.at ?? 0) <= floor())
          previousAt = Math.max(previousAt, recorded.get(id)!);
      const fresh: Array<{ message: IncomingMessage; at: number }> = [];
      /** 这一遍之后有着落的 */
      const settled: Received[] = [];
      const now = Date.now();
      for (const [id, at] of [...order].reverse()) {
        const message = unseen(id) ? entries.get(id) : undefined;
        if (message) {
          // 夹在两头之间，放不下时保前一头，由存档往后错开。入档时间不能晚于当前时钟
          previousAt = Math.min(now, Math.max(previousAt + 1, Math.min(at, latest.get(id)!)));
          fresh.push({ message, at: previousAt });
        } else if (recorded.has(id)) previousAt = Math.max(previousAt, recorded.get(id)!);
        else continue;
        settled.push({ id, at });
      }
      const text = told
        ? undefined
        : abandonedAt !== undefined
          ? t('backfillTruncated', { limit: BACKFILL_LIMIT })
          : overflowed
            ? t('backfillOverflowed')
            : undefined;
      const notice = text && {
        noticeType: BACKFILL_NOTICE,
        subType: 'truncated',
        content: `[notice/backfill/truncated] ${toSource(text)}`,
        text,
        platform: PLATFORM,
      };
      /** 没写进历史的（写到一半出错时）不算 */
      const finish = (left?: ReadonlySet<string>) => {
        for (const { id, at } of settled) if (!left?.has(id)) arrivals.set(id, { id, at, landed: true });
      };
      if (!fresh.length && !notice) {
        finish();
        return true;
      }
      const placed = async () => {
        if (!going() || rooms.isRetired(sessionId) || lastCleared() !== clearedAt) return false;
        const added = new Set(
          fresh.map(({ message }) => message.messageId!).filter(id => rememberId(received, messageKey(sessionId, id))),
        );
        try {
          if (fresh.length) await archive.backfillIncoming!(sessionId, fresh, notice);
          else await archive.archiveNotice?.({ sessionId, ...notice! });
        } catch (err) {
          // 写到一半出错：已经写进去的算有了着落，之后回滚掉也不再补；没写进的下次再补，先收到了照交
          const left = new Set(fresh.flatMap(({ message: m }) => (m.recordedAt === undefined ? [m.messageId!] : [])));
          for (const id of left) if (added.has(id)) received.delete(messageKey(sessionId, id));
          finish(left);
          // 头一条写进了，它前面的通知也写下了。更早的不补了的，再补时取到这次补进的最早一条就停
          const first = fresh[0]?.message;
          if (first?.recordedAt !== undefined && (overflowed || abandonedAt !== undefined))
            known.point = {
              ...(abandonedAt === undefined ? known.point : { id: first.messageId, at: order.get(first.messageId!)! }),
              told: true,
            };
          throw err;
        }
        finish();
        return true;
      };
      try {
        // 正在清空的不在队里等它清完。取着的途中清空过的，取到的里有清掉了的；会话删了的也重来，认出删过就停
        if (rooms.isClearing(sessionId) || !(await rooms.betweenClears(sessionId, placed))) return undefined;
      } finally {
        // 写进历史的才登记收件，写到一半出错时已写进去的也登记：之后不再补它
        for (const { message: m } of fresh)
          if (m.recordedAt !== undefined)
            await expandForwards(on, forwards.get(m.messageId!) ?? [], sessionId, undefined, m.messageId);
      }
      logger.use.debug(`OneBot 补存档：会话 ${sessionId} 补进 ${fresh.length} 条`);
      return true;
    } finally {
      for (const upload of receipts) upload.dropped();
    }
  }

  function scheduleReconnect(state: ConnectionState): void {
    if (lifecycle.use.signal.aborted) return;
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    logger.use.info(`OneBot 将在 ${RECONNECT_INTERVAL / 1000}s 后尝试重连: ${state.config.url}`);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = undefined;
      logger.use.info(`OneBot 正在重试连接: ${state.config.url}`);
      doConnect(state);
    }, RECONNECT_INTERVAL);
  }

  // ----- 事件处理 -----

  /** 收件时带上连接当时的 accountEpoch；按需取回时不带，用账号当前的连接，和取群文件一样等动作回执 */
  type AttachmentConnection = { state: ConnectionState; epoch?: number };

  /** 没有网址的文件段换出的地址也留给未落盘的附件。语音用 get_record 换出的来源转码，换不到时用段里的来源。 */
  async function attachmentSource(
    on: AttachmentConnection,
    event: NormalizedMessageEvent,
    att: NonNullable<NormalizedMessageEvent['attachments']>[number],
  ): Promise<{ url: string; error?: Error }> {
    if (att.kind === 'file' && !att.url) {
      att.url = await receivedFileUrl(on, event.detailType, event.groupId, idOf(att.segment.data.file_id));
    }
    const fileRef = att.name;
    // v12 的语音没有 name，也没有 get_record 动作。
    if (att.kind !== 'audio' || !fileRef) return { url: att.url };
    try {
      const data = (await sendAction(on.state, 'get_record', { file: fileRef, out_format: 'mp3' }, on.epoch)) as
        | { file?: string; url?: string; base64?: string }
        | undefined;
      logger.use.debug(
        `OneBot get_record 完成 (file=${fileRef}, ` +
          `kind=${data?.base64 ? 'base64' : data?.url ? 'url' : data?.file ? 'file' : 'empty'})`,
      );
      if (data?.base64) return { url: `data:audio/mpeg;base64,${data.base64}` };
      if (data?.url) return { url: String(data.url) };
      if (data?.file) return { url: `file://${data.file}` };
    } catch (err) {
      // 原网址仍可用时继续转码，取不回时把换取的错误交给工具。
      if (on.epoch === undefined) return { url: att.url, error: err as Error };
      logger.use.debug(`OneBot get_record 转换失败 (file=${fileRef}): ${err}`);
    }
    return { url: att.url };
  }

  /**
   * 群文件、私聊文件的下载地址：调实现端取地址的动作，群文件 get_group_file_url（群号与 file_id，给了 busid 的一并带上），私聊文件
   * get_private_file_url（只给 file_id），交回它给的地址，只认网址与 base64 的 data URL（同消息段的来源，见 segmentSource）。实现端
   * 在这条连接上回过不支持的不再发（见 sendOptional）；回失败、不支持，或交回的不是网址时抛错。epoch 同 sendAction
   */
  async function fileUrl(
    state: ConnectionState,
    { fileId, groupId, busid }: { fileId: string; groupId?: string; busid?: unknown },
    epoch?: number,
  ): Promise<string> {
    const action = groupId === undefined ? 'get_private_file_url' : 'get_group_file_url';
    if (state.unsupported.has(action)) throw new TextError(t('unsupportedAction', { action }));
    const params =
      groupId === undefined
        ? { file_id: fileId }
        : { group_id: Number(groupId) || groupId, file_id: fileId, ...(busid === undefined ? {} : { busid }) };
    const data = (await sendOptional(state, action, params, epoch)) as { url?: unknown } | null;
    const url = segmentSource(data?.url);
    if (!url) throw new TextError(t('noFileUrl', { action }));
    return url;
  }

  /**
   * 收到的文件（没有网址的文件段、群文件上传通知）的下载地址：带着 file_id、在群或私聊里的经 {@link fileUrl} 换。
   * 按需取回时换的时候出错（实现端回失败、不支持，或没等到回执）照原样抛给工具。收件时换不出的（别的会话类型、没有 file_id、换的
   * 时候出错）为空串，出错的记 debug：附件照留、没有来源，与段里没有地址一样
   */
  async function receivedFileUrl(
    on: AttachmentConnection,
    sessionType: string,
    groupId: string | undefined,
    fileId: string | undefined,
    busid?: unknown,
  ): Promise<string> {
    if (!fileId || !(sessionType === 'private' || (sessionType === 'group' && groupId))) {
      return '';
    }
    const file = { fileId, groupId: sessionType === 'group' ? groupId : undefined, busid };
    try {
      return await fileUrl(on.state, file, on.epoch);
    } catch (err) {
      if (on.epoch === undefined) throw err;
      logger.use.debug(`OneBot 收到的文件换不出下载地址 (file_id=${file.fileId}): ${err}`);
      return '';
    }
  }

  /**
   * 统一附件落盘：收到的消息（实时收到的与补存档取回的）里所有 image / audio / video / file 经 store 存成会话附件
   * （attachments:/{会话目录}/），让历史回放、跨轮工具调用、人工归档使用同一份目录布局。交回正文与交出的附件。
   *  - 来源见 segmentSource 与 attachmentSource。没有来源的不落盘，附件照留、data 为空。来源取不到（如过期了）的按落盘失败。
   *  - 落盘了的按段写成 [xxx | ref:attachments:/...]、重新渲染正文，交出的附件 data 用存储地址（下游按本地文件读取，避免远程
   *    URL 反复下载与 QQ 鉴权过期）；落盘失败的正文里写占位 [图片]/[语音]/...，data 退回原 URL，下游各自尝试。
   *  - 闪传里的文件不下载，只列在正文后面（见 flashListing），取用时经 fetchMessageAttachment。
   */
  async function landAttachments(
    on: ReceivedOn,
    event: NormalizedMessageEvent,
    groupId: string | undefined,
    store: StoreAttachment,
  ): Promise<Pick<IncomingMessage, 'content' | 'attachments'>> {
    const atts = event.attachments ?? [];
    const listing = flashListing(on, event);
    const localPaths: (string | null)[] = await Promise.all(
      atts.map(async att => {
        try {
          const { url: source } = await attachmentSource(on, event, att);
          if (!source) return null;
          const landed = await cacheOneAttachment(
            storage,
            proc,
            net,
            att.kind,
            source,
            att.name,
            store,
            attachmentMaxBytes,
            lifecycle.use.signal,
            warnNotStored(logger.use, att.kind),
          );
          // 拒收的内联图片不再交给媒体服务落盘。写入异常仍保留来源。
          if (!landed && att.kind === 'image' && /^data:/i.test(source)) att.url = '';
          if (landed) {
            rememberLandedAlias(media.present ? media.use : undefined, att.kind, att.url, landed);
          }
          return landed;
        } catch (err) {
          logger.use.debug(`OneBot 附件缓存异常 [${att.kind}]: ${err}`);
          return null;
        }
      }),
    );
    const refs = new Map<OneBotMessageSegment, string>();
    const attachments = event.attachments?.map((a, i) => {
      const local = localPaths[i];
      if (local) refs.set(a.segment, formatAttachmentRef({ kind: ATTACHMENT_REF_KINDS[a.kind], ref: local }));
      return {
        kind: a.kind,
        data: local ?? a.url,
        name: a.name,
      };
    });
    const content =
      refs.size > 0
        ? segmentsToText(event.message, event.mentionSelfId, namesIn(groupId), seg => refs.get(seg))
        : event.text;
    const listed = await listing;
    return { content: listed ? `${content}\n${listed}` : content, attachments };
  }

  /** 各会话入站的队尾 */
  const inboundTails: Tails = new Map();

  /**
   * 同一个会话里收到的事按收到的先后交出去（api-gateway 的 inOrder）。prepare 是交之前要做的事（落盘、取昵称等），收到时就开始，
   * 各件同时做；它交回的那一步（交给网关，或通知的入档）排队：带附件的消息后面收到的不越过它，网关打的到达序号与收到的
   * 先后一致。不同会话互不等待；抛的错记一条告警、把 upload 记作不交了，不拦后面的。
   * 收到时就找或建了会话，记下它的代号。新建的会话等它落定（会话管理的 roomSettled：记录落了盘）才做 prepare：没落盘的会话 id
   * 重启之后找不回，往里存附件、入档都成了孤儿；建档没能落盘的这一件不交出、不入档（会话管理撤回这个会话并告警），下一件另找或建。
   * 准备期间这个会话被删了（deletedSince）的这一件属于删掉的那一代，同样不交出、不入档，下一件另找或建会话。带附件记账（upload）的
   * 消息由交出时的 handOver 核代号，存下的附件随之删掉（删会话时的清理可能在存完之前就跑过，之后不会再有清这个会话的）；通知在
   * 这里比代号，它的入档不经会话管理的收录
   */
  function deliverInOrder(
    kind: 'inbound' | 'archive',
    sessionId: string,
    failure: string,
    prepare: () => Promise<() => Promise<unknown>>,
    upload?: Pick<AttachmentReceipt, 'dropped'>,
  ): void {
    const generation = rooms.generationOf(sessionId);
    inOrder(inboundTails, sessionId, async () => {
      const settled = await rooms.roomSettled(sessionId);
      // 同群首批入站共用一次核实，与各件准备并行，交给网关之前等它落定。
      const mute = settled && carryMute(sessionId, kind === 'inbound');
      const deliver = settled ? await prepare() : undefined;
      await mute;
      return async () => {
        if (deliver && (upload || !deletedSince(rooms, sessionId, generation))) return deliver();
        logger.use.debug(`会话 ${sessionId} 在准备期间删除了或建档没能落盘，这一件不交出`);
        upload?.dropped();
      };
    }).catch(err => {
      upload?.dropped();
      logger.use.warn(`${failure}: ${err}`);
    });
  }

  function handleMessageEvent(
    state: ConnectionState,
    raw: OneBotRawEvent,
    protocol: OneBotProtocol,
    reportedSelfId: string | undefined,
  ): void {
    // 认不出消息类型的不猜：缺省成私聊会把群里的话交进发言人的私聊
    const sessionType = protocol.messageType(raw);
    if (sessionType === undefined) {
      logger.use.warn(
        `OneBot[${protocol.version}] 消息事件没有认得出的消息类型，丢弃: message_type=${String(raw.message_type ?? raw.detail_type)}`,
      );
      return;
    }
    // 从 sender 信息累积昵称缓存（在解析消息前，以便 at 标签能查到昵称）
    const sender = (raw.sender ?? raw.user) as Record<string, unknown> | undefined;
    const user = senderId(raw, sessionType);
    const group = idOf(raw.group_id);
    const nick = user && sender && nameOf(sender.card, sender.nickname);
    if (nick) {
      const key = nicknameKey(group, user);
      // 软上限 FIFO：满了且是新键就淘汰最早一个（Map 按插入序），防无界增长
      if (nicknameCache.size >= NICKNAME_CACHE_MAX && !nicknameCache.has(key)) {
        nicknameCache.delete(nicknameCache.keys().next().value!);
      }
      nicknameCache.set(key, nick);
    }

    const { selfId = 'unknown', selfTinyId } = state;
    const event = protocol.parseMessageEvent(raw, selfId, namesIn(group), selfTinyId, sessionType);
    if (!event) {
      // 解析器把消息丢弃（通常是文本为空），打日志暴露原始段类型以便诊断
      const segs = Array.isArray(raw.message)
        ? (raw.message as Array<{ type?: string }>).map(s => String(s?.type ?? '?')).filter(Boolean)
        : [];
      const rawText = typeof raw.raw_message === 'string' ? raw.raw_message : '';
      logger.use.debug(
        `OneBot[${protocol.version}] 消息事件被解析器丢弃（text 为空）: post_type=${String(raw.post_type ?? raw.type ?? '?')}, message_type=${String(raw.message_type ?? raw.detail_type ?? '?')}, segments=[${segs.join(',')}], raw_message=${rawText}`,
      );
      return;
    }
    if (state.backfillPaused === 'login' && reportedSelfId !== undefined) {
      state.backfillPaused = undefined;
      startBackfill(state);
    }
    if (event.detailType === 'private' && isGroupInviteCard(event.message)) {
      logger.use.debug(
        `OneBot[${protocol.version}] 私聊里的入群邀请卡片不入站（与入群邀请事件重复）: userId=${event.userId}`,
      );
      return;
    }

    // 类型名原样带出实现端给的消息类型：声明里没有的（如 v11 的 guild 里 channel 之外的子类型）由会话管理按多方记下并告警
    if (sessionType === 'channel' && (!event.guildId || !event.channelId)) return;
    const groupId = sessionType === 'channel' ? `${event.guildId}:${event.channelId}` : event.groupId;
    if ((sessionType === 'private' && !event.userId?.trim()) || (sessionType === 'group' && !groupId?.trim())) return;
    const sessionId = roomOf(event.selfId, { sessionType, groupId, userId: event.userId });
    /** 群与私聊：补存档的只有它们 */
    const canBackfill = sessionType === 'group' || sessionType === 'private';
    // 补进过的迟到帧与同一窗口重复的实时帧都只交一次
    if (event.messageId && !rememberId(received, messageKey(sessionId, event.messageId))) return;
    const at = oneBotSentAt(raw);
    const arrival =
      canBackfill && event.messageId && at !== undefined
        ? lastReceived.received(sessionId, { id: event.messageId, at })
        : undefined;
    // 交之前的查询按收件时的账号发（见 ask）
    const on = { state, epoch: state.accountEpoch };

    logger.use.debug(
      `OneBot[${protocol.version}] 收到消息 [${event.detailType}] ${event.userId ?? '?'}: ${event.text}`,
    );

    // 异步获取群信息、引用消息，然后送入 inbound:message
    const upload = sessionFiles.receive(sessionId, { from: PLATFORM, sender: event.userId });
    deliverInOrder(
      'inbound',
      sessionId,
      'OneBot 消息处理异常',
      async () => {
        let replyTo: { messageId: string; content?: string; userId?: string; nickname?: string } | undefined;

        const landed = await landAttachments(on, event, groupId, upload.store);

        // 主动展开合并转发，LLM 不必再调用工具。展开另放 forwards，正文里留占位：转发里别人的话不算发言人写的，存档拼回原位。
        // 转发里的媒体与直接收到的附件同样经 upload 存：交接完之前清理不删
        let forwards: ForwardedChat[] = [];
        try {
          forwards = await expandForwards(on, event.message, sessionId, upload.store, event.messageId);
        } catch (err) {
          logger.use.debug(`合并转发自动展开失败: ${err}`);
        }

        const groupName = sessionType === 'group' ? await getGroupName(on, groupId!) : undefined;

        // 获取引用消息内容
        if (event.replyToMessageId) {
          const reply = await fetchReplyMessage(
            on,
            protocol.version,
            event,
            event.replyToMessageId,
            sessionId,
            upload.store,
          );
          replyTo = {
            messageId: event.replyToMessageId,
            content: reply?.content,
            userId: reply?.userId,
            nickname: reply?.nickname,
          };
        }

        const selfInfo = sessionType === 'group' ? await getSelfMemberInfo(on, event.selfId, groupId!) : undefined;

        return async () => {
          const message: IncomingMessage = {
            content: landed.content,
            said: saidIn(event.message),
            sessionId,
            platform: 'onebot',
            selfId: event.selfId,
            messageId: event.messageId,
            userId: event.userId,
            nickname: event.nickname,
            attachments: landed.attachments,
            sessionType,
            groupName,
            groupId,
            senderRole: event.senderRole,
            senderTitle: event.senderTitle,
            selfRole: selfInfo?.role,
            selfTitle: selfInfo?.title,
            replyTo,
            ...(forwards.length > 0 ? { forwards } : {}),
            // triggerType 由生效的触发插件在 inbound:trigger 相位中填充
          };
          // 收到之后这个会话删过：删除之前的一代，不交出（附件已删）
          if (!(await upload.handOver(message))) {
            logger.use.debug(`OneBot 会话删除之前收到的消息，不交出: session=${sessionId}`);
            return;
          }
          if (arrival) Object.assign(arrival, { message, busy: false });
          return events.use.emit('inbound:message', message);
        };
      },
      {
        dropped() {
          // 没交出去：没能记下，之后补
          if (arrival) arrival.busy = false;
          upload.dropped();
        },
      },
    );
  }

  // ===== 请求事件处理（加好友 / 加群 / 邀请入群）=====
  // 合成的系统通知带 source：属于系统侧注入，不经触发判定、不过回复后冷却（禁言与限速照常），
  // 在 agent 里各自成一轮，排在同一会话在跑的一轮之后

  function handleRequestEvent(state: ConnectionState, raw: OneBotRawEvent, protocol: OneBotProtocol): void {
    const fallbackSelfId = state.selfId ?? 'unknown';
    const req: NormalizedRequestEvent | null = protocol.parseRequestEvent(raw, fallbackSelfId);
    if (!req) {
      logger.use.debug(
        `OneBot[${protocol.version}] 跳过未识别 request: request_type=${String(raw.request_type ?? raw.detail_type ?? '?')}, sub_type=${String(raw.sub_type ?? '?')}`,
      );
      return;
    }

    const requestLabel = req.requestType === 'group' ? `${req.requestType}/${req.subType}` : req.requestType;
    const requestGroupId = req.requestType === 'group' ? req.groupId : '-';
    logger.use.info(
      `OneBot[${protocol.version}] 请求事件: ${requestLabel}, userId=${req.userId}, groupId=${requestGroupId}`,
    );

    // 只有申请加入群的通知投到群里，好友申请与入群邀请都交到私聊。
    const deliver = (content: string, text: TextRef, failure: string, groupId?: string) => {
      const target = groupId === undefined ? { sessionType: 'private' } : { sessionType: 'group', groupId };
      const sessionId = roomOf(req.selfId, { ...target, userId: req.userId });
      deliverInOrder(
        'inbound',
        sessionId,
        failure,
        async () => () =>
          events.use.emit('inbound:message', {
            content,
            text,
            sessionId,
            platform: 'onebot',
            selfId: req.selfId,
            userId: req.userId,
            ...target,
            source: REQUEST_SOURCE,
          }),
      );
    };

    if (req.requestType === 'friend') {
      // 存储待处理的好友请求 flag
      pendingFriendRequests.set(friendRequestKey(req.selfId, req.userId), req.flag);

      const commentPart = req.comment ? `，验证信息：${quoted(escapeMarkup(req.comment))}` : '';
      const content = `[系统通知] 用户 ${req.userId} 向我发出了好友申请${commentPart}。请决定是否同意，调用 onebot_handle_friend_request 工具处理（user_id="${req.userId}"）。`;
      const text = req.comment
        ? t('friendRequestWithComment', { user: req.userId, comment: req.comment })
        : t('friendRequest', { user: req.userId });

      deliver(content, text, '请求事件处理失败');
    } else {
      pendingGroupRequests.set(groupRequestKey(req.selfId, req.subType, req.userId, req.groupId), req.flag);

      const groupPart = `群 ${req.groupId}`;
      const commentPart = req.comment ? `，备注：${quoted(escapeMarkup(req.comment))}` : '';
      const said = { user: req.userId, group: req.groupId };

      if (req.subType === 'invite') {
        const content = `[系统通知] 用户 ${req.userId} 邀请我加入${groupPart}${commentPart}。请决定是否接受邀请，调用 onebot_handle_group_invite 工具处理（user_id="${req.userId}", group_id="${req.groupId}"）。`;
        deliver(
          content,
          req.comment ? t('groupInviteWithComment', { ...said, comment: req.comment }) : t('groupInvite', said),
          '邀请事件处理失败',
        );
      } else {
        const content = `[系统通知] 用户 ${req.userId} 申请加入${groupPart}${commentPart}。请决定是否同意，调用 onebot_approve_join_request 工具处理（user_id="${req.userId}", group_id="${req.groupId}"）。`;
        deliver(
          content,
          req.comment ? t('joinRequestWithComment', { ...said, comment: req.comment }) : t('joinRequest', said),
          '群申请事件处理失败',
          req.groupId,
        );
      }
    }
  }

  function handleNoticeEvent(state: ConnectionState, raw: OneBotRawEvent, protocol: OneBotProtocol): void {
    const fallbackSelfId = state.selfId ?? 'unknown';
    const notice = protocol.parseNoticeEvent(raw, fallbackSelfId);
    if (notice.noticeType === 'notify' && notice.subType === 'input_status') return;
    // 交之前的查询按收件时的账号发（见 ask）
    const on = { state, epoch: state.accountEpoch };

    logger.use.debug(
      `OneBot[${protocol.version}] 通知事件: ${notice.noticeType}${notice.subType ? `/${notice.subType}` : ''}`,
    );

    // 所有用户戳一戳共用入站链路；触发插件按目标区分点名与旁观互动。给人看的那句放 text（会话历史画成通知）；
    // 不带 source：带了就按内部注入，不经触发策略。
    if (notice.noticeType === WellKnownNoticeTypes.Poke) {
      const selfId = notice.selfId;
      // 自己发出的动作是工具回显，不作为新用户输入再次触发。
      if (notice.userId === selfId || notice.senderId === selfId || (!notice.groupId && !notice.userId)) return;
      const sessionType = notice.groupId ? 'group' : 'private';
      const targetIsBot = notice.targetId === selfId || (!notice.groupId && notice.targetId == null);
      const sessionId = roomOf(selfId, { sessionType, groupId: notice.groupId, userId: notice.userId });
      deliverInOrder('inbound', sessionId, 'poke 处理异常', async () => {
        // 两个昵称一起查：入站只等一个来回，与只查戳的人时一样
        const [nick, targetNick] = await Promise.all([
          resolveNickname(on, notice.userId, notice.groupId),
          targetIsBot ? undefined : resolveNickname(on, notice.targetId, notice.groupId),
        ]);
        const user = who(nick, notice.userId, t('someoneSubject'));
        const target = targetIsBot ? '你' : (notice.targetId ?? '某人');
        return () =>
          events.use.emit('inbound:message', {
            content: `[戳一戳: ${escapeMarkup(toSource(user))} 戳了${target}]`,
            said: '',
            text: targetIsBot
              ? t('poked', { user })
              : t('pokedOther', { user, target: who(targetNick, notice.targetId, t('someone')) }),
            sessionId,
            platform: 'onebot',
            selfId,
            userId: notice.userId,
            nickname: nick,
            sessionType,
            groupId: notice.groupId,
            noticeType: WellKnownNoticeTypes.Poke,
            noticeTargetIsSelf: targetIsBot,
          });
      });
      return;
    }

    // 群禁言（v11: group_ban / v12: group_member_ban|group_member_unban）
    // 当被禁言的是 bot 自己时，将该群的流控会话静默掉，避免无意义的回复尝试
    if (
      notice.noticeType === 'group_ban' ||
      notice.noticeType === 'group_member_ban' ||
      notice.noticeType === 'group_member_unban'
    ) {
      if (notice.groupId) {
        const isLift = notice.noticeType === 'group_member_unban' || notice.subType === 'lift_ban';
        // 成员是 0 的是全员禁言的开与关（实现端的约定），不是哪个成员被禁言
        const wholeGroup = notice.userId === '0';
        const isSelf = notice.userId === notice.selfId;
        const duration = notice.data?.duration ?? 0;
        const operatorId = notice.data?.operatorId as string | undefined;
        // 自己被禁言/解禁：先按群记下，再找会话（找或建抛错时记录照样改了）。时长未知时按 60s 兜底
        const untilTs = !isLift && duration > 0 ? Date.now() + duration * 1000 : 0;
        const dur = isLift ? 0 : duration > 0 ? duration : 60;
        if (isSelf) {
          muteRecoveryChecked.set(accountGroupKey(notice.selfId, notice.groupId), { selfId: notice.selfId });
          setSelfMute(notice.selfId, notice.groupId, dur);
        }
        const sessionId = roomOf(notice.selfId, { sessionType: 'group', groupId: notice.groupId });

        // 禁言由 carryMute 同步。收到解禁通知时，流控从存储恢复、适配器没有记录的禁言也解掉。
        if (isSelf) {
          if (isLift && flowControl.present && flowControl.use.isMuted(sessionId))
            flowControl.use.setMuted(sessionId, 0);
          logger.use.info(
            isLift
              ? `[禁言解除] session=${sessionId} 操作者=${operatorId ?? 'unknown'}`
              : `[被禁言] session=${sessionId} 时长=${dur}s 操作者=${operatorId ?? 'unknown'}`,
          );
        }

        // notice 入档（自己 / 他人都记录，便于 agent 感知群内动态）
        deliverInOrder('archive', sessionId, 'group_ban 入档异常', async () => {
          const opNick = await resolveNickname(on, operatorId, notice.groupId);
          const op = who(opNick, operatorId, t('adminSubject'));
          const tag = `[notice/group_ban${isLift ? '/lift' : ''}]`;
          let content: string;
          let text: TextRef;
          if (wholeGroup) {
            text = t(isLift ? 'wholeBanOff' : 'wholeBanOn', { op });
            content = `${tag} ${toSource(text)}`;
          } else {
            const targetNick = isSelf ? undefined : await resolveNickname(on, notice.userId, notice.groupId);
            const target = isSelf ? t('self') : who(targetNick, notice.userId, t('someone'));
            const verb = isLift ? '解除了禁言' : `禁言了 ${duration > 0 ? `${duration} 秒` : '若干时间'}`;
            const untilLabel = untilTs > 0 ? `（解禁于 ${formatTimeLabel(untilTs, Date.now())}）` : '';
            content = `${tag} ${toSource(op)} 把 ${toSource(target)} ${verb}${untilLabel}`;
            text = isLift
              ? t('banLifted', { op, target })
              : untilTs > 0
                ? t('banned', { op, target, ms: duration * 1000, until: untilTs })
                : t('bannedUnknown', { op, target });
          }
          const member = wholeGroup ? undefined : notice.userId;
          return () =>
            archivePlatformNotice({
              sessionId,
              noticeType: notice.noticeType,
              subType: notice.subType,
              content,
              text,
              userId: member,
              targetId: member,
              groupId: notice.groupId,
              operatorId,
              data: { duration, isSelf, isLift, untilTs },
            });
        });
      }
      return;
    }

    // 消息撤回
    // v11: group_recall / friend_recall
    // v12: group_message_delete / private_message_delete (sub_type: recall|delete)
    const privateRecall = notice.noticeType === 'friend_recall' || notice.noticeType === 'private_message_delete';
    if (privateRecall || notice.noticeType === 'group_recall' || notice.noticeType === 'group_message_delete') {
      const isGroup = !privateRecall;
      if (isGroup ? !notice.groupId : !notice.userId) return;
      const sessionId = isGroup
        ? roomOf(notice.selfId, { sessionType: 'group', groupId: notice.groupId })
        : roomOf(notice.selfId, { sessionType: 'private', userId: notice.userId });
      const operatorId = notice.data?.operatorId as string | undefined;
      const messageId = notice.data?.messageId as string | undefined;
      // 撤的是她自己发的也去掉（群管理撤的、她在别的设备上撤的），不然撤回自己的消息时先去撤这条已经没了的
      if (messageId) sentTracker.forget(notice.selfId, messageId);
      deliverInOrder('archive', sessionId, 'recall 入档异常', async () => {
        const userNick = await resolveNickname(on, notice.userId, notice.groupId);
        const opNick = isGroup ? await resolveNickname(on, operatorId, notice.groupId) : undefined;
        const user = who(userNick, notice.userId, t('someoneSubject'));
        const userLabel = toSource(user);
        const opLabel = getSenderLabel(opNick, operatorId);
        // 反查与入档排在这个会话先收到的入站交出之后。被撤回的那条刚交出、还没入档时反查不到，照没有原文写
        return async () => {
          // 反查被撤回的归档原文：入站消息归档时带 metadata.messageId（archive:meta.messageId）。
          // 显式传 2000 条扫描窗（活跃群百条几分钟即滚过，撤回常发生在更久之后；存档在含压缩归档的完整历史里找）。
          // 查不到（未归档/超窗）或反查抛错都退回旧文案，不阻塞通知入档。
          let original: { content: string; timestamp?: number; senderLabel?: string } | undefined;
          // 找到原文时通知记下它的时间戳：读历史的一方据此指回那一条、标出它被撤回了，原文不动。被撤回那条的平台 id 不记在
          // 登记的消息 id 键上：按消息 id 反查的（引用回填、再来一次的同一撤回事件）会先撞上这条通知
          let target: number | undefined;
          if (messageId) {
            try {
              const found = await (messageArchive.present
                ? messageArchive.use.findByMessageId?.(sessionId, messageId, 2000)
                : undefined);
              target = found?.timestamp;
              if (found && typeof found.content === 'string' && found.content) {
                const label = found.metadata?.[WellKnownMetadataKeys.SenderLabel];
                original = {
                  content: found.content,
                  timestamp: found.timestamp,
                  senderLabel: typeof label === 'string' ? label : undefined,
                };
              }
            } catch {
              /* 反查失败不阻塞 */
            }
          }
          const content = buildRecallNoticeContent({ isGroup, userLabel, opLabel, messageId, original });
          await archivePlatformNotice({
            sessionId,
            noticeType: notice.noticeType,
            content,
            text: !isGroup
              ? t('recalledPrivate', { user })
              : opLabel && opLabel !== userLabel
                ? t('recalledOther', { op: opLabel, user })
                : t('recalled', { user }),
            userId: notice.userId,
            groupId: notice.groupId,
            operatorId,
            data: {
              recalledMessageId: messageId,
              ...(target === undefined ? {} : { [WellKnownMetadataKeys.RecallTarget]: target }),
            },
          });
        };
      });
      return;
    }

    const isSelf = notice.userId === notice.selfId;
    const memberLabel = async (id?: string) =>
      who(await resolveNickname(on, id, notice.groupId), id, t('someoneSubject'));

    // 群成员增减
    if (
      notice.noticeType === 'group_increase' ||
      notice.noticeType === 'group_decrease' ||
      notice.noticeType === 'group_member_increase' ||
      notice.noticeType === 'group_member_decrease'
    ) {
      if (!notice.groupId) return;
      const isJoin = notice.noticeType === 'group_increase' || notice.noticeType === 'group_member_increase';
      const sessionId = roomOf(notice.selfId, { sessionType: 'group', groupId: notice.groupId });
      const operatorId = notice.data?.operatorId as string | undefined;
      deliverInOrder('archive', sessionId, 'group_member 变动 入档异常', async () => {
        const user = isSelf ? t('selfSubject') : await memberLabel(notice.userId);
        const { subType } = notice;
        const byOperator = isJoin ? subType === 'invite' : subType === 'kick' || subType === 'kick_me';
        const opLabel = byOperator && operatorId ? await memberLabel(operatorId) : undefined;
        let text: TextRef;
        if (isJoin) text = opLabel ? t('joinedInvited', { user, op: opLabel }) : t('joined', { user });
        else if (opLabel || subType === 'kick_me') text = t('removed', { user, op: opLabel ?? t('admin') });
        else text = t('left', { user });
        const content = `[notice/${notice.noticeType}${notice.subType ? `/${notice.subType}` : ''}] ${toSource(text)}`;
        return () =>
          archivePlatformNotice({
            sessionId,
            noticeType: notice.noticeType,
            subType: notice.subType,
            content,
            text,
            userId: notice.userId,
            groupId: notice.groupId,
            operatorId,
            data: { isSelf },
          });
      });
      return;
    }

    // 群管理员变动
    if (notice.noticeType === 'group_admin' || notice.noticeType === 'group_member_admin') {
      if (!notice.groupId) return;
      const sessionId = roomOf(notice.selfId, { sessionType: 'group', groupId: notice.groupId });
      if (isSelf) selfMemberInfoCache.delete(accountGroupKey(notice.selfId, notice.groupId));
      deliverInOrder('archive', sessionId, 'group_admin 入档异常', async () => {
        const user = isSelf ? t('selfSubject') : await memberLabel(notice.userId);
        const text =
          notice.subType === 'set'
            ? t('adminSet', { user })
            : notice.subType === 'unset'
              ? t('adminUnset', { user })
              : t('adminChanged', { user });
        const content = `[notice/group_admin/${notice.subType ?? 'change'}] ${toSource(text)}`;
        return () =>
          archivePlatformNotice({
            sessionId,
            noticeType: notice.noticeType,
            subType: notice.subType,
            content,
            text,
            userId: notice.userId,
            groupId: notice.groupId,
            data: { isSelf },
          });
      });
      return;
    }

    // 好友添加
    if (notice.noticeType === 'friend_add' || notice.noticeType === 'friend_increase') {
      if (!notice.userId) return;
      const sessionId = roomOf(notice.selfId, { sessionType: 'private', userId: notice.userId });
      deliverInOrder('archive', sessionId, 'friend_add 入档异常', async () => {
        const userNick = await resolveNickname(on, notice.userId);
        const text = t('friendAdded', { user: who(userNick, notice.userId, t('someoneSubject')) });
        const content = `[notice/${notice.noticeType}] ${toSource(text)}`;
        return () =>
          archivePlatformNotice({
            sessionId,
            noticeType: notice.noticeType,
            content,
            text,
            userId: notice.userId,
          });
      });
      return;
    }

    // 群文件上传 → 转化为 inbound:message；给人看的那句与不带 source 同戳一戳。上传的文件收成这条通知的附件：下载地址经
    // get_group_file_url 换（receivedFileUrl），与收到的文件段同一条路存成会话附件；换不出、存不下的附件照留，同文件段。她自己传的
    // 实现端同样推，是工具回显，不收
    if (notice.noticeType === 'group_upload' && notice.groupId) {
      const { selfId, groupId } = notice;
      if (notice.userId === selfId) return;
      const sessionId = roomOf(selfId, { sessionType: 'group', groupId });
      const fileName = notice.data?.fileName;
      const name = fileName == null ? undefined : String(fileName);
      const content = `[文件上传: ${notice.userId} 上传了 ${name === undefined ? '未知文件' : quoted(escapeMarkup(name))}]`;
      const upload = sessionFiles.receive(sessionId, { from: PLATFORM, sender: notice.userId });

      deliverInOrder(
        'inbound',
        sessionId,
        'group_upload 处理异常',
        async () => {
          const [nick, url] = await Promise.all([
            resolveNickname(on, notice.userId, groupId),
            receivedFileUrl(on, 'group', groupId, notice.data?.fileId, notice.data?.busid),
          ]);
          const landed = url
            ? await cacheOneAttachment(
                storage,
                proc,
                net,
                'file',
                url,
                name,
                upload.store,
                attachmentMaxBytes,
                lifecycle.use.signal,
                warnNotStored(logger.use, 'file'),
              ).catch(err => {
                logger.use.debug(`OneBot 群文件上传的附件缓存异常: ${err}`);
                return null;
              })
            : null;
          return async () => {
            const message: IncomingMessage = {
              content,
              said: '',
              text: t('uploaded', {
                user: who(nick, notice.userId, t('someoneSubject')),
                file: name ?? t('unknownFile'),
              }),
              sessionId,
              platform: 'onebot',
              selfId,
              userId: notice.userId,
              sessionType: 'group',
              groupId,
              noticeType: 'group_upload',
              attachments: [{ kind: 'file', data: landed ?? url, name }],
            };
            // 收到之后这个会话删过：删除之前的一代，不交出（附件已删）
            if (!(await upload.handOver(message))) return;
            return events.use.emit('inbound:message', message);
          };
        },
        upload,
      );
      return;
    }

    // 表情回应：别人给她发过的消息贴上表情时转成 inbound:message，给人看的那句与不带 source 同戳一戳；正文里的人只写账号，
    // 昵称放 nickname。她自己贴的是工具回显，取消贴的不说，这两种不去取那条消息
    if (notice.noticeType === 'group_msg_emoji_like') {
      const { selfId, userId, groupId } = notice;
      const messageId = notice.data?.messageId as string | undefined;
      const emojiIds = (notice.data?.emojiIds ?? []) as string[];
      if (!groupId || !userId || userId === selfId || !messageId || emojiIds.length === 0 || notice.data?.removed)
        return;
      const sessionId = roomOf(selfId, { sessionType: 'group', groupId });
      deliverInOrder('inbound', sessionId, '表情回应处理异常', async () => {
        if (!(await sentBySelf(on, selfId, messageId))) return async () => {};
        const nick = await resolveNickname(on, userId, groupId);
        const emojis = emojiIds.map(id => `[表情:${id}]`).join('');
        return () =>
          events.use.emit('inbound:message', {
            content: `[表情回应: ${userId} 给你的消息贴了 ${emojis}（msg=${messageId}）]`,
            said: '',
            text: t('reacted', { user: who(nick, userId, t('someoneSubject')), emoji: emojiIds.join(' ') }),
            sessionId,
            platform: 'onebot',
            selfId,
            userId,
            nickname: nick,
            sessionType: 'group',
            groupId,
            noticeType: 'group_msg_emoji_like',
          });
      });
      return;
    }
  }

  function handleMetaEvent(state: ConnectionState, raw: OneBotRawEvent, protocol: OneBotProtocol): void {
    const meta = protocol.parseMetaEvent(raw);

    if (meta.subType === 'connect' || meta.subType === 'lifecycle') {
      logger.use.debug(`OneBot[${protocol.version}] meta 事件: ${meta.subType}`);
      takeAccount(state, meta.selfId);
      if (meta.version) {
        logger.use.info(
          `OneBot 实现: ${meta.version.impl ?? 'unknown'} v${meta.version.version ?? '?'} (onebot ${meta.version.onebot_version ?? '?'})`,
        );
      }
    } else if (meta.subType === 'heartbeat' || meta.subType === 'status_update') {
      // v11 的状态随每次心跳报，v12 的变了才报（status_update），心跳不带
      const online = protocol.onlineOf(raw.status, state.selfId);
      // v12 的元事件不写是哪个账号的，onlineOf 已经照 status 里列的认过
      const selfId = protocol.version === 'v12' ? state.selfId : meta.selfId;
      const ready = online === true && (raw.status as { good?: unknown }).good === true;
      // 换号时由新账号的初始化流程补记，这次心跳只记下在线状态。
      if (online && takeAccount(state, selfId, ready ? 'online' : 'event')) {
        state.backfillOnlineSeen = ready;
        return;
      }
      // 还没取到账号时报的离线也算
      if (state.selfId !== undefined && selfId !== state.selfId) return;
      if (online === false && selfId !== undefined) {
        state.backfillOnlineSeen = false;
        clearMuteChecks(state);
        state.backfill = { progress: new Map() };
        if (!state.backfillPaused) logger.use.info('OneBot 账号离线，暂停这条连接补存档，转为在线后再补');
        state.backfillPaused = 'login';
      } else if (ready && !state.backfillOnlineSeen) {
        state.backfillOnlineSeen = true;
        void fetchSelfInfo(state, true);
        if (state.backfillPaused === 'login') {
          state.backfillPaused = undefined;
          startBackfill(state, true);
        }
      }
    } else {
      logger.use.debug(`OneBot[${protocol.version}] 跳过未识别 meta 事件: sub_type=${meta.subType}`);
    }
  }

  // ----- 群聊时间感知提示 + 特殊事件触发上下文 -----
  // 群聊中多人消息平铺在历史中，注入提示帮助模型关注时间线
  // 特殊事件（戳一戳、群文件上传、表情回应）转成的入站进了这一轮时注入说明，让模型知道触发原因：按入站自带的事件种类认，不看正文
  const noticeHints: Array<{ noticeType: string; hint: string }> = [
    {
      noticeType: WellKnownNoticeTypes.Poke,
      hint: '「[戳一戳: …]」是平台的互动通知，不是用户输入的文字。请根据正文中的发起者和被戳对象理解事件，不要把群友互戳当成有人戳你。',
    },
    { noticeType: 'group_upload', hint: '「[文件上传: …]」是平台的文件上传通知，不是用户输入的文字。' },
    {
      noticeType: 'group_msg_emoji_like',
      hint: '「[表情回应: …]」是平台的通知，不是用户输入的文字：有人给你发过的一条消息贴了表情。',
    },
  ];

  /**
   * 该会话是否该由本插件实例出声——多实例（reusable）下各管各的会话，避免
   * 每个实例都注一份同样的提示。只认本平台房间的根会话，账号与窗口取会话记下的。
   *
   * 判定取"疑罪从无"：只有当记下的账号明确指向**别的**实例时才拒绝。selfId 尚未
   * 握手获取时账号以 'unknown' 兜底（见 fallbackSelfId），这种判不出
   * 归属的情形一律放行——宁可多实例下偶有重复，也不让单实例场景静默缺提示。
   */
  function hintsFor(address: RoomAddress | undefined): boolean {
    if (!address) return false;
    if (findStateBySelfId(address.selfId)) return true;
    return address.selfId === 'unknown' || states.every(s => s.selfId == null);
  }

  // 群提示 + 事件提示同属 turn-hint 槽（落点：本轮指令块之前，没有时本轮最后一条 user 消息之前），合成**一个**贡献返回多块。
  // 一轮可以有几条输入，落点后面挨着的不一定是事件提示说的那条，所以提示里写明是谁、哪个时刻的。幂等由组装器按全局键保障。
  contributions.use.contribute('agent:prompt', {
    id: 'platform-hint',
    anchor: 'turn-hint',
    build(view) {
      // 会话不属于本实例就不出声——否则多账号并存时每个实例都注一份重复提示
      const address = view.sessionId === undefined ? undefined : addressOf(view.sessionId);
      if (!hintsFor(address)) return null;
      const now = Date.now();
      /** 一条输入是谁、哪个时刻的：按账号写，群友自己设的名字不进系统消息 */
      const labelOf = ({ message: { userId, recordedAt }, archived }: (typeof view.inputs)[number]) =>
        `(${formatTimeLabel(archived?.timestamp ?? recordedAt ?? now, now)}) ${userId ?? '某人'}`;
      const blocks: string[] = [];

      // 多方的聊天窗口（群与频道）：按会话记下的类型名查本平台声明的多方标记
      if (address && SESSION_TYPES.some(decl => decl.name === address.type && decl.multiParty)) {
        // 措辞不用「以上」——本块落点在检索材料/状态块之后，位置指代会把
        // 非历史的注入材料错误圈进去；按内容指称写成位置无关的表述。
        blocks.push(
          '注意：本轮上下文中的群聊历史记录包含多位群友的发言。' +
            '请留意消息的时间先后顺序，优先关注近期的对话内容和上下文。',
        );
        // 引用要写的消息 id 正文里没有，在这里列出各条的。示例用单引号，回复写在 JSON 里时不用转义。发不出引用的窗口（v11 的频道）
        // 只说用 @
        const quotes = view.inputs.flatMap(input => {
          const { messageId, userId } = input.message;
          return messageId && userId ? [`- ${labelOf(input)}：<reply id='${messageId}'/>`] : [];
        });
        if (quotes.length > 0) {
          const canQuote = findStateBySelfId(address.selfId)?.protocol?.canQuote(address.type) ?? true;
          blocks.push(
            [
              '有不止一个人在跟你说话时，让群里的人看得出你每句是对谁说的：' +
                (canQuote ? '回某一条，就在那一句的开头写它的引用标记；' : '') +
                "叫某个人，写 <at id='账号'>名字</at>。同时回几个人的，一人一句，各写各的。只有一个人在跟你说话时不用写。",
              ...(canQuote ? ['各条的引用标记，按时间与账号认：', ...quotes] : []),
            ].join('\n'),
          );
        }
      }

      // 特殊事件触发上下文：这一轮的输入里有这种事件时，写明是哪几条、说明缘由
      for (const { noticeType, hint } of noticeHints) {
        const notices = view.inputs.filter(({ message }) => message.noticeType === noticeType);
        if (notices.length > 0) blocks.push(`${notices.map(labelOf).join('、')} 的${hint}`);
      }

      return blocks.length > 0 ? blocks : null;
    },
  });

  // ----- 私聊里生成回复期间显示「正在输入」 -----

  // 这一轮的会话是本实例账号的私聊时，这一轮里（agent:turn:before 的 next 就是这一轮的全部）对那位好友显示「正在输入」
  // （set_input_status，event_type 1 是正在输入）：实现端显示一次只亮约 2 秒，回执到了隔 TYPING_INTERVAL 再发一次。不等它，
  // 这一轮照常往下走。停在四处：这一轮结束；同一窗口另一轮开始显示（一个窗口同时只亮一份：前一轮还没收尾时会话删了、对方再发
  // 消息开了新一轮，前一轮的就此停下）；给这个窗口发出消息（startSending）；实现端回失败或没回执（只记 debug，下一轮照样发），
  // 回「不支持」的这条连接之后不再发。群聊不显示，这一轮开始时连接不能以这个账号做动作（见 connectionAs）的也不显示
  caps.hooks.use.middleware('agent:turn:before', async (data, next) => {
    const address = addressOf(data.sessionId);
    if (address?.type !== 'private') return next();
    let state: ConnectionState;
    try {
      state = connectionAs(address.selfId);
    } catch {
      return next();
    }
    if (state.unsupported.has('set_input_status')) return next();
    const check = accountGuard(state);
    const typing = new AbortController();
    const key = roomKey(address);
    typingSessions.get(key)?.abort();
    typingSessions.set(key, typing);
    const params = { user_id: Number(address.targetId) || address.targetId, event_type: 1 };
    let timer: ReturnType<typeof setTimeout> | undefined;
    typing.signal.addEventListener('abort', () => clearTimeout(timer));
    const show = () => {
      try {
        check();
      } catch {
        return;
      }
      void sendOptional(state, 'set_input_status', params).then(
        () => {
          if (!typing.signal.aborted) timer = setTimeout(show, TYPING_INTERVAL);
        },
        err => logger.use.debug(`OneBot 正在输入没显示出来: ${err}`),
      );
    };
    show();
    try {
      await next();
    } finally {
      typing.abort();
      // 同一窗口后开始的一轮（会话删了、对方再发消息开的）换上的是它自己的，留给它
      if (typingSessions.get(key) === typing) typingSessions.delete(key);
    }
  });

  // ----- 监听消息回复事件 -----

  /**
   * 每条出站至多记一份回报。按失败的正文条号、附件种类与上传文件名区分，没等到回执的单列，避免重复发送。写进存档才返回：送达结果
   * 在它之后交回（schema-message 的 OutboundDeliveryFailed）；存档不在时不记，写不进时记一条 debug
   */
  async function reportUndelivered(
    msg: OutgoingMessage,
    result: { error: TextRef; sentPieces?: number },
    failed: Set<string>,
    files: { sent: string[]; failed: string[] },
    resendFrom: number | undefined,
    unconfirmed: readonly TextRef[],
  ): Promise<void> {
    if (msg.source !== 'agent') return;
    let content = '[投递回报] ';
    if (files.sent.length) content += `已送达的文件：${files.sent.join('、')}。`;
    if (files.failed.length) content += `未送达的文件：${files.failed.join('、')}。`;
    const partial = files.sent.length > 0 || result.sentPieces !== undefined || resendFrom !== undefined;
    if (partial) {
      content +=
        `${result.sentPieces ? `前 ${result.sentPieces} 条已经发出，` : ''}` +
        `${resendFrom === undefined ? '' : `从第 ${resendFrom} 条起没有送达；要补就只补没发出的部分，`}不要整条重发。`;
    }
    if (failed.size) content += `未送达的${[...failed].join('、')}。如确有必要可补发或改用文字说明。`;
    const pending = unconfirmed.map(toSource);
    if (pending.length) {
      content += `这些已发出但没等到确认，结果未知，可能已经送达；先不要重发，以免出现两份，对方说没收到再发：${pending.join('、')}。`;
    }
    const note: Message = {
      role: 'system',
      kind: WellKnownKinds.OutboundDeliveryFailed,
      content,
      timestamp: Date.now(),
      metadata: {
        [WellKnownMetadataKeys.Source]: 'adapter-onebot',
        [WellKnownMetadataKeys.DeliveryError]: truncateParams(result.error, 200),
        ...(result.sentPieces ? { [WellKnownMetadataKeys.SentPieces]: result.sentPieces } : {}),
        [WellKnownMetadataKeys.Unconfirmed]: pending,
        ...(msg.turnId ? { [WellKnownMetadataKeys.TurnId]: msg.turnId } : {}),
        ...(msg.callId ? { [WellKnownMetadataKeys.CallId]: msg.callId } : {}),
      },
    };
    try {
      if (messageArchive.present) await messageArchive.use.saveMessage(msg.sessionId, note);
    } catch (e) {
      logger.use.debug(`投递失败提示入档失败: ${e}`);
    }
  }

  events.use.on('outbound:message', msg => {
    // 多个适配器实例只认领自己的连接（与会话路由同一判断）；离线的已知连接仍需返回明确失败。
    const address = msg.delivery ? undefined : addressOf(msg.sessionId);
    // 同步交出回执，实际发送可在后台执行，不阻塞出站旁观者。
    if (address && findStateBySelfId(address.selfId)) msg.delivery = deliverOutbound(msg, address);
  });

  /** 分块与使用实现端本地路径的消息段、文件上传都经认领时选定的连接发。 */
  async function deliverOutbound(msg: OutgoingMessage, address: RoomAddress): Promise<OutboundDeliveryResult> {
    const errors: unknown[] = [];
    const failed = new Set<string>();
    function attachmentFailed({ kind, name, error }: AttachmentFailure) {
      if (name) files.failed.push(name);
      if (!name || kind !== 'file') failed.add(ATTACHMENT_LABELS[kind]);
      errors.push(error);
    }
    /** 已经发出、没等到确认的各项（消息按条、文件按名）：实现端可能已经收下，只能报「结果未知」，不能劝重发 */
    const unconfirmed: TextRef[] = [];
    const delivered: MessageAttachment[] = [];
    const files = { sent: [] as string[], failed: [] as string[] };
    /** 正文发出了的各条的原文，按先后换行连起来（见 sendPieces） */
    let said = '';
    /** 正文各条的平台消息 id */
    let messageIds: string[] = [];
    /** 正文与附件的消息段逐条发，条号按过滤后实际可发的各条算 */
    let bodyCount = 0;
    let inlineAttachments: MessageAttachment[] = [];
    let sentPieces = 0;
    let stopped: unknown;
    try {
      // 认领的连接此刻要能以会话的账号发消息（见 connectionAs），不能的不读附件、不分块上传；之后换号与断开由 check 拦下
      const state = startSending(address);
      const check = accountGuard(state);
      // 她的回复：正文里的媒体段与附件里的媒体（image-sender 把存储地址的标记转成的）合计有上限，多出的不读、不下载
      const plain = toPieces(msg.content, msg.markup);
      const replyTo = plain.some(p => p.segments.some(seg => seg.type === 'reply')) ? undefined : msg.replyTo;
      const reply = msg.markup ? capReplyMedia(plain, msg.attachments ?? [], logger.use) : undefined;
      const attachments = reply?.attachments ?? msg.attachments ?? [];
      let attachmentPieces: OutgoingPiece[] = [];
      let uploads: Awaited<ReturnType<typeof materializeAttachments>>['uploads'] = [];
      if (attachments.length) {
        // 缓存与发送仍经 storage 和受保护下载；落盘的副本只用来发，原来的地址留在 ref 上，送达之后记进历史的是它。已是本会话的
        // 会话附件（这个会话的附件目录里、附件的写法）不读出来重存，直接用它的地址，元信息不动；语音要转码，只有元信息里按内容
        // 判出的格式是 WAV 的直接用，别的格式与没有元信息的照样转码。读取与下载同时最多 MEDIA_FETCH_CONCURRENCY 个，按附件的
        // 先后排队。缓存的上限不超过内联上限：超过的存储文件经分块上传按字节区间读，缓存时不整份读进内存
        const own = sessionAttachmentsUri(msg.sessionId);
        const cacheMaxBytes = Math.min(attachmentMaxBytes, MAX_INLINE_BYTES);
        const reusable = async ({ kind, data }: MessageAttachment) => {
          const cut = data.lastIndexOf('/');
          if (data.slice(0, cut) !== own || !isAttachmentName(data.slice(cut + 1))) return false;
          return kind !== 'audio' || (await sessionFiles.get(data))?.format === 'WAV';
        };
        const prepare = createConcurrencyLimited(async (att: MessageAttachment) => {
          const source = isWebUrl(att.data)
            ? await downloadForInline(att.data, net, lifecycle.use.signal, logger.use)
            : att.data;
          try {
            if (await reusable(att)) return att;
            const local = await cacheOneAttachment(
              storage,
              proc,
              net,
              att.kind,
              source,
              att.name,
              file => sessionFiles.write(msg.sessionId, file, { from: PLATFORM }),
              cacheMaxBytes,
              lifecycle.use.signal,
              reason => logger.use.debug(`OneBot 出站附件没有缓存 [${att.kind}]: ${toSource(reason)}`),
            );
            if (local) {
              rememberLandedAlias(media.present ? media.use : undefined, att.kind, att.data, local);
              const address = outboundAddress(att);
              if (address) att.ref = address;
              att.data = local;
              return att;
            }
          } catch (err) {
            logger.use.debug(`OneBot 出站附件缓存异常 [${att.kind}]: ${err}`);
          }
          // 下载成功但不能落盘时，仍可内联这份字节。送达记录保留网址。
          return typeof source === 'string'
            ? att
            : {
                ...att,
                ref: outboundAddress(att),
                data: `data:application/octet-stream;base64,${source.toString('base64')}`,
              };
        }, MEDIA_FETCH_CONCURRENCY);
        const prepared = await Promise.allSettled(attachments.map(prepare));
        const ready: MessageAttachment[] = [];
        for (const [index, item] of prepared.entries()) {
          if (item.status === 'fulfilled') ready.push(item.value);
          else {
            logger.use.warn(`OneBot 网址附件未发出: ${item.reason}`);
            attachmentFailed({ ...attachments[index], error: item.reason });
          }
        }
        const upload: StreamUpload = {
          unsupported: () => state.unsupported.has('upload_file_stream'),
          send: async params => {
            check();
            return sendOptional(state, 'upload_file_stream', params);
          },
        };
        const materialized = await materializeAttachments(ready, storage, upload, lifecycle.use.signal, logger.use);
        attachmentPieces = materialized.segments.map(segment => ({ text: '', segments: [segment] }));
        inlineAttachments = materialized.inlineAttachments;
        uploads = materialized.uploads;
        for (const failure of materialized.errors) attachmentFailed(failure);
      }
      // 她回复里的媒体段在后台按先后下载，正文逐条等、等到一条发一条：前面的文字不等后面的下载
      const inlined = reply ? inlineMarkupMedia(reply.pieces, net, lifecycle.use.signal, logger.use) : undefined;
      const pieces = inlined?.pieces ?? plain;

      // 正文按 markup 发；附件物化出的消息段接在后面各自单独成一条，不拼成标记、不经正文媒体段的那道过滤。逐条发，一条没发成
      // 就停，后面的（含附件的消息段）不再发
      const replies: OutgoingPiece['segments'] = [];
      const attempt = async (list: (OutgoingPiece | Promise<OutgoingPiece>)[], replyTo?: string) => {
        try {
          check();
          return await sendPieces(msg.sessionId, list, replyTo, state, replies);
        } catch (failure) {
          return { messageIds: [], texts: [], failure };
        }
      };
      if (pieces.length) {
        logger.use.debug(`OneBot 发送消息 [${msg.sessionId}]: ${msg.content}`);
        const body = await attempt(pieces, replyTo);
        messageIds = body.messageIds;
        sentPieces = body.texts.length;
        stopped = body.failure;
        said = body.texts.join('\n');
      }
      if (reply?.error) {
        failed.add('超限媒体');
        errors.push(reply.error);
      }
      const result = inlined ? await inlined.result : undefined;
      bodyCount = result?.count ?? plain.length;
      result?.errors.forEach(attachmentFailed);
      if (attachmentPieces.length && stopped === undefined) {
        const media = await attempt(attachmentPieces, sentPieces ? undefined : replyTo);
        delivered.push(...inlineAttachments.slice(0, media.texts.length));
        sentPieces += media.texts.length;
        stopped = media.failure;
      }
      for (const { file, name, attachment } of uploads) {
        try {
          check();
          if (state.protocol.version !== 'v11') throw new TextError(t('v12NoFile'));
          const targetId = Number(address.targetId) || address.targetId;
          if (address.type === 'group') {
            await sendInto(state, address, name, 'upload_group_file', { group_id: targetId, file, name });
          } else if (address.type === 'private') {
            await sendInto(state, address, name, 'upload_private_file', { user_id: targetId, file, name });
          } else {
            throw new TextError(t('typeNoFile', { type: address.type }));
          }
          delivered.push({ ...attachment, kind: 'file', name });
          files.sent.push(name);
        } catch (err) {
          logger.use.warn(`OneBot 上传文件失败 [${name}]: ${err}`);
          if (err instanceof ActionUnconfirmedError) unconfirmed.push(t('unconfirmedFile', { name }));
          else attachmentFailed({ kind: 'file', name, error: err });
        }
      }
    } catch (err) {
      // 交出回执后的所有异常都转为结果，防止后台 Promise 拒绝或调用方永远等不到。
      failed.add('整条消息');
      errors.push(err);
    }

    // 停在中途：停下那一条没等到回执的记结果未知。一条都没发出的照原因报；前面有发出或结果未知、后面还有没发的，写明从第几条起
    // 没发出，她补发时只补后面的
    const unknown = stopped instanceof ActionUnconfirmedError;
    let resendFrom: number | undefined;
    if (stopped !== undefined) {
      const from = sentPieces + (unknown ? 2 : 1);
      const total = bodyCount + inlineAttachments.length;
      if (from <= bodyCount) failed.add(`正文第 ${from}${from === bodyCount ? ' 条' : ' 条起的各条'}`);
      for (const att of inlineAttachments.slice(Math.max(0, from - bodyCount - 1)))
        failed.add(ATTACHMENT_LABELS[att.kind]);
      logger.use.warn(`OneBot 发送消息失败（共 ${total} 条，已发出 ${sentPieces} 条）: ${stopped}`);
      if (unknown) unconfirmed.unshift(t('unconfirmedMessage', { n: sentPieces + 1 }));
      if (!sentPieces && !unknown) errors.push(stopped);
      else if (from <= total) resendFrom = from;
    }
    // 确定没发出的各条原因：接住的报错逐条取文字对象或原话。停下那一条之后的没发出：已发出的条数随 sentPieces 交出，原因只写
    // 停下那一条的原话；那一条结果未知时它在名单里，这里写从第几条起没发出
    const reasons = errors.map(textOf);
    if (resendFrom !== undefined) reasons.push(unknown ? t('notSentFrom', { from: resendFrom }) : textOf(stopped));

    if (said || delivered.length) {
      // 存档据此把送达的部分记进会话历史：正文只记发出了的各条（去掉的媒体标记、停下之后没发的不记），附件只交成功的快照，
      // 失败的图片不能写成「已发送」历史。
      void events.use.emit('outbound:delivered', {
        ...msg,
        delivery: undefined,
        content: said,
        attachments: delivered.map(att => ({ ...att })),
      });
    }
    if (reasons.length || unconfirmed.length) {
      // 投递结果的原因：确定没发出的各条连成一句，与结果未知的一句并列相连（textClauses：原文以「；」，英文以「; 」）
      const problems: (string | TextRef)[] = [];
      if (reasons.length) problems.push(textClauses(reasons));
      if (unconfirmed.length) problems.push(t('unconfirmed', { items: unconfirmed }));
      const result = {
        ok: false as const,
        error: textClauses(problems),
        ...(sentPieces ? { sentPieces } : {}),
        // 有结果未知的部分就带，不论另有没有确定没发出的：那几项可能已经送达，发起方不得整条重发
        ...(unconfirmed.length ? { unconfirmed: true as const } : {}),
      };
      await reportUndelivered(msg, result, failed, files, resendFrom, unconfirmed);
      return result;
    }
    if (!said && !delivered.length) return { ok: false, error: t('nothingToSend') };
    return messageIds.length ? { ok: true, messageIds } : { ok: true };
  }

  // ----- 生命周期 -----

  lifecycle.use.onDispose(() => {
    // 只撤销本实例已同步且未到期的平台禁言。停机时流控可能已撤回，无法再通知它。
    if (flowControl.present) {
      const now = Date.now();
      for (const { sessionId, toldUntil } of selfMuted.values()) {
        if (sessionId !== undefined && toldUntil > now) flowControl.use.setMuted(sessionId, 0);
      }
    }
    selfMuted.clear();
    muteRecoveryChecked.clear();
    nicknameCache.clear();

    for (const state of states) {
      clearTimeout(state.connectTimer);
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      stopHeartbeat(state);
      if (state.ws) {
        state.ws.removeAllListeners();
        // removeAllListeners 摘掉了 'error' 监听，而下面 terminate() 对 CONNECTING 套接字走
        // abortHandshake → process.nextTick(emit('error'))，close() 路径的套接字错误同理。
        // 无监听器的 'error' 会从 nextTick 抛成 uncaughtException，被 runtime 的处理器判为
        // 致命并结束进程——重载撞上握手在途即整个实例退出（脚本实测复现）。
        // 拆卸期的错误无需处理，只需有人接。
        state.ws.on('error', () => {});
        if (state.ws.readyState === 0 /* CONNECTING */) {
          state.ws.terminate();
        } else {
          state.ws.close();
        }
      }
      const settled = settlePendingActions(state.pendingActions, '适配器已停止');
      if (settled > 0) logger.use.debug(`适配器停止：拒绝 ${settled} 个在飞 action`);
    }
    states.length = 0;
  });

  // 关闭时先等补存档停下，把排着的入站交完，再等在后台写的转发原文落定，最后写下各房间收到过哪些。信号断了之后连接虽还开着，
  // 新收到的事不再排进来（见事件分发），也不再开始新的原文写入。清理按登记的逆序执行：这一段登记在关连接那一段之后，先于它执行。
  // 这时本插件对外的登记已经撤回；在途的下载（含域名解析）、转码、模型调用与向实现端查资料、取历史的请求随信号落定；本机的存储、
  // 记忆、存档读写不认信号，卡在它们上的等它们做完，不另设上限（停机的总上限由宿主管）
  lifecycle.use.onDispose(async () => {
    await Promise.all(backfills.values());
    await Promise.all(inboundTails.values());
    await forwardExpander.settled();
    // 指令触发的停机（/restart、/shutdown）：那条指令在请宿主停机之后的几个微任务里才处理完，让它先走完
    await new Promise(resolve => setImmediate(resolve));
    await lastReceived.save();
  }, '等补存档停下、排着的入站交完、转发原文与各房间收到过哪些落盘');

  // 激活就连接，不等别的插件。建立连接时当场抛错（如凭据里有请求头放不下的字符）只挡住这一条：记下原因，别的连接与适配器照常
  for (const connConfig of connections) {
    try {
      connectOne(connConfig);
    } catch (err) {
      logger.use.error(`连接 OneBot 失败: ${connConfig.url}`, err);
    }
  }
}

export default definePlugin({
  name: '@aalis/plugin-adapter-onebot',
  displayName: t('displayName'),
  subsystem: 'platform',
  configSchema,
  reusable: true,
  uses,
  apply: runAdapter,
});
