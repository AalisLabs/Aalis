import { fitEntries, fitPage } from '@aalis/api-llm';
import { type AttachmentKind, media } from '@aalis/api-media';
import {
  flashCardText,
  forwardSender,
  forwardSenderId,
  getPlatformAdapters,
  getPlatformNames,
  oneBotMessageId,
  oneBotSentAt,
  type PlatformAdapter,
  participantsForModel,
  platform as platformService,
  resolvePlatformBySession,
  segmentSource,
} from '@aalis/api-platform';
import { type SessionHistoryReadResult, sessionHistory } from '@aalis/api-session-history';
import { ACCESS_UNKNOWN, type AccessAction, accessOf, roomAddressOf, sessionManager } from '@aalis/api-session-manager';
import type { BoundTools, RegisteredTool, ToolCallContext, ToolFunction } from '@aalis/api-tools';
import { tools, withToolGroups } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, logger, optional } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { toSource } from '@aalis/schema-i18n';
import {
  escapeMarkup,
  formatTimeLabel,
  getSenderLabel,
  joinRendered,
  labelName,
  type RenderedPart,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { t } from './texts.js';

// ===== 插件元数据 =====

const configSchema = defineConfig({
  groupManagement: {
    label: t('groupManagementLabel'),
    fields: {
      enabled: {
        type: 'boolean',
        label: t('groupManagementEnabledLabel'),
        default: true,
        onInvalid: 'error',
        description: t('groupManagementEnabledDescription'),
      },
    },
  },
  groupInfo: {
    label: t('groupInfoLabel'),
    fields: {
      enabled: {
        type: 'boolean',
        label: t('groupInfoEnabledLabel'),
        default: true,
        onInvalid: 'error',
        description: t('groupInfoEnabledDescription'),
      },
    },
  },
  account: {
    label: t('accountLabel'),
    fields: {
      enabled: {
        type: 'boolean',
        label: t('accountEnabledLabel'),
        default: true,
        onInvalid: 'error',
        description: t('accountEnabledDescription'),
      },
    },
  },
  interaction: {
    label: t('interactionLabel'),
    fields: {
      enabled: {
        type: 'boolean',
        label: t('interactionEnabledLabel'),
        default: true,
        onInvalid: 'error',
        description: t('interactionEnabledDescription'),
      },
    },
  },
  sessionHistory: {
    label: t('sessionHistoryLabel'),
    fields: {
      enabled: {
        type: 'boolean',
        label: t('sessionHistoryEnabledLabel'),
        default: true,
        onInvalid: 'error',
        description: t('sessionHistoryEnabledDescription'),
      },
      maxLimit: {
        type: 'number',
        label: t('maxLimitLabel'),
        default: 100,
        min: 1,
        description: t('maxLimitDescription'),
      },
      defaultLimit: {
        type: 'number',
        label: t('defaultLimitLabel'),
        default: 20,
        min: 1,
        description: t('defaultLimitDescription'),
      },
    },
  },
});

// ===== 能力声明 =====

const uses = {
  tools: optional(tools),
  platform: optional(platformService),
  media: optional(media),
  sessionHistory: optional(sessionHistory),
  /**
   * 当前会话的账号与群、私聊按它记下的取；按群号或 QQ 号找会话（解析会话 id、读历史、撤回自己的消息、取消息、列精华与公告）查它的
   * 记录。onebot_get_msg、onebot_download_attachment 与 onebot_forward_single_msg 取到的消息所在的会话、onebot_recall_self 的目标会话、
   * 精华与公告列表的目标群的会话与 onebot_get_forward_msg 取的转发收到它的会话按它的规则给判定（accessOf）；按群号或 QQ 号对一个窗口
   * 做事、查资料的工具按目标窗口的聊天地址给判定（approveWindow）。判定交给工具调用上下文的 approveFor。不在时判不出当前会话是哪个
   * 群或私聊，要找会话的工具照实报错，聊天地址按范围外判；会话只有同一个会话 id 判得出来历（accessOf 的退路）：撤回与取转发只取得到当前会话里的，
   * 取消息与附件、原样转发时认不出取到的消息在哪个会话，一律按判不出来历拒绝
   */
  sessionManager: optional(sessionManager),
  logger,
  config,
};
type Caps = BoundOf<typeof uses>;

/** 平台适配器引用：工具的平台动作全部按账号找到所属的 OneBot 实例 */
type PlatformRef = Caps['platform'];
/** 会话管理的引用：当前会话的账号与窗口、按群号或 QQ 号找会话都查它 */
type SessionRef = Caps['sessionManager'];
/** 定账号与目标群：平台适配器汇总已知账号，会话管理取当前会话记下的 */
type TargetCaps = Pick<Caps, 'platform' | 'sessionManager'>;
/** 绝大多数工具要平台适配器、会话管理与日志 */
type ToolCaps = TargetCaps & Pick<Caps, 'logger'>;
/** 合并转发展开还要识别其中的图片 */
type ForwardCaps = Pick<Caps, 'platform' | 'logger' | 'media'>;
/** 群信息查询另有合并转发与按 id 取消息 */
type GroupInfoCaps = ForwardCaps & Pick<Caps, 'sessionManager'>;

// ===== 辅助函数 =====

/** 当前会话不是要的那种 OneBot 窗口时的报错：会话管理不在时判不出，照实说 */
function notInRoom(sessionManager: SessionRef, message: string): Error {
  return new Error(
    sessionManager.present
      ? message
      : `${message}（没有会话管理服务，判不出当前会话是哪个群或私聊，请启用 @aalis/plugin-session-manager）`,
  );
}

/**
 * 按调用方给的群号或 QQ 号找账号 selfId 的会话（会话管理的 findRoom）。会话管理不在、这个群或人还没有会话时报错，不顺手建：
 * 会话由适配器收到消息或通知时建
 */
function findRoomId(sessionManager: SessionRef, selfId: string, type: 'group' | 'private', targetId: string): string {
  const who = type === 'group' ? `群 ${targetId}` : `QQ ${targetId} 的私聊`;
  if (!sessionManager.present)
    throw new Error(`没有会话管理服务，找不到${who}的会话，请启用 @aalis/plugin-session-manager`);
  const room = sessionManager.use.findRoom({ platform: 'onebot', selfId, type, targetId });
  if (!room) throw new Error(`${who}在账号 ${selfId} 上还没有会话（会话在机器人收到那里的消息或通知时才建）`);
  return room.id;
}

/**
 * 对账号 selfId 上的一个群或一个人的私聊做的事交判定：按聊天地址经会话管理判（accessOf：会话表里没有这个窗口也判得出，当前会话
 * 判不出时按范围外），在查权限、发出动作之前；不放行时抛它的原因（交给模型的取原文）
 */
async function approveWindow(
  sessionManager: SessionRef,
  callCtx: ToolCallContext,
  action: AccessAction,
  selfId: string,
  type: 'group' | 'private',
  targetId: string,
): Promise<void> {
  const target = { platform: 'onebot', selfId, type, targetId, multiParty: type === 'group' };
  const verdict = await callCtx.approveFor([accessOf(sessionManager, callCtx.sessionId, target, action)]);
  if (!verdict.ok) throw new Error(toSource(verdict.reason));
}

/** 群管：对这个会话所在的群 0 级；对别的群 2 级（范围外一律要确认） */
const GROUP_ADMIN = {
  policy: { level: 2, inScope: 0, confirm: false },
  touches: ['session:operate'],
} satisfies Pick<RegisteredTool, 'policy' | 'touches'>;

/** 按群号或 QQ 号对一个窗口做的日常操作：范围内外都是 0 级，范围外那一行 owner 可以在权限页单独调高 */
const WINDOW_OPERATE = {
  policy: { level: 0, inScope: 0, confirm: false },
  touches: ['session:operate'],
} satisfies Pick<RegisteredTool, 'policy' | 'touches'>;

/** 按群号或 QQ 号查一个群或一个人的资料：范围内外都是 0 级，范围外那一行 owner 可以在权限页单独调高 */
const WINDOW_READ = {
  policy: { level: 0, inScope: 0, confirm: false },
  touches: ['session:read'],
  parallel: true,
} satisfies Pick<RegisteredTool, 'policy' | 'touches' | 'parallel'>;

/** 每个用到机器人账号的工具都带的 self_id 参数 */
const SELF_ID_PARAM = {
  type: 'string',
  description: '机器人账号（QQ 号）。在 OneBot 会话里可以省，用这个会话的账号；不在 OneBot 会话里且有多个账号时必填',
};

function trimArg(value: unknown) {
  return (value as string | undefined)?.trim();
}

/** 当前会话是哪个 OneBot 窗口：子会话不算，会话管理不在时判不出 */
function currentRoom(sessionManager: SessionRef, callCtx: ToolCallContext) {
  const address = sessionManager.present ? roomAddressOf(sessionManager.use.getSession(callCtx.sessionId)) : undefined;
  return address?.platform === 'onebot' ? address : undefined;
}

/**
 * 本次调用用哪个机器人账号：写明的 self_id；否则当前 OneBot 会话的账号；都没有时汇总各 OneBot 实例的已知账号（不论在不在线），
 * 恰好一个才用它，多个时报错列出账号、要求写明。子会话不算 OneBot 会话，账号不从根会话推
 */
function resolveAccount(caps: TargetCaps, callCtx: ToolCallContext, args: Record<string, unknown>, needRoom = false) {
  const fromArgs = trimArg(args.self_id);
  const current = !fromArgs || needRoom ? currentRoom(caps.sessionManager, callCtx) : undefined;
  const selfId = fromArgs || current?.selfId;
  if (selfId) return { selfId, current };
  const known = new Map(
    getPlatformAdapters(caps.platform)
      .filter(a => a.platform === 'onebot')
      .flatMap(a => a.getConnections())
      .flatMap(c => (c.selfId ? [[c.selfId, c.status] as const] : [])),
  );
  if (known.size === 1) return { selfId: [...known.keys()][0], current };
  if (known.size === 0) throw new Error('未找到 OneBot 账号');
  const listed = [...known].map(([selfId, status]) => `${selfId}(${status})`).join('、');
  throw new Error(`有 ${known.size} 个 OneBot 账号：${listed}，请用 self_id 写明用哪个`);
}

const groupOnly: ToolFunction['parameters'] = {
  type: 'object',
  properties: {
    group_id: { type: 'string', description: '可选：目标群号。不传则使用当前群会话的群号。' },
    self_id: SELF_ID_PARAM,
  },
  required: [],
};

async function approveGroupRead(sessionManager: SessionRef, callCtx: ToolCallContext, selfId: string, groupId: string) {
  const target = findRoomId(sessionManager, selfId, 'group', groupId);
  const verdict = await callCtx.approveFor([accessOf(sessionManager, callCtx.sessionId, target, 'read')]);
  if (!verdict.ok) throw new Error(toSource(verdict.reason));
}

function groupWindow(caps: TargetCaps, callCtx: ToolCallContext, args: Record<string, unknown>) {
  const argGroupId = trimArg(args.group_id);
  const { selfId, current } = resolveAccount(caps, callCtx, args, !argGroupId);
  return { selfId, current, groupId: argGroupId || (current?.type === 'group' ? current.targetId : undefined) };
}

function resolveGroupTarget(caps: TargetCaps, callCtx: ToolCallContext, args: Record<string, unknown>) {
  const { selfId, groupId } = groupWindow(caps, callCtx, args);
  if (!groupId)
    throw notInRoom(caps.sessionManager, '未提供 group_id，且当前不在 OneBot 群会话中。请在参数中显式传入 group_id。');
  return { selfId, groupId };
}

function windowTarget(caps: TargetCaps, callCtx: ToolCallContext, args: Record<string, unknown>) {
  const argGroupId = trimArg(args.group_id);
  const argUserId = trimArg(args.user_id);
  return { argGroupId, argUserId, ...resolveAccount(caps, callCtx, args, !argGroupId && !argUserId) };
}

/** 往一个窗口发东西的工具发到哪：写了 group_id 是那个群，写了 user_id 是那个人的私聊，都没写时是当前的群或私聊 */
function sendTarget(caps: TargetCaps, callCtx: ToolCallContext, args: Record<string, unknown>) {
  const { selfId, current, argGroupId, argUserId } = windowTarget(caps, callCtx, args);
  if (argGroupId) return { selfId, type: 'group', targetId: argGroupId } as const;
  if (argUserId) return { selfId, type: 'private', targetId: argUserId } as const;
  if (current?.type === 'group' || current?.type === 'private') {
    return { selfId, type: current.type, targetId: current.targetId } as const;
  }
  throw notInRoom(caps.sessionManager, '当前不在 OneBot 群或私聊会话中，请用 group_id 或 user_id 指定发到哪里');
}

// 工具列表按实现端给的类型保留编号，按窗口比对时再转成字符串。
function identifier(value: unknown): string | number | undefined {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

function nickname(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value !== '');
}

/**
 * get_msg 取到的消息所在的窗口：群按群号，私聊按对端账号（发送者不是机器人自己时就是发送者）。她自己发的私聊消息与没给这些
 * 字段的实现端判不出，为 undefined
 */
function windowOfMessage(
  selfId: string,
  data: Record<string, unknown>,
): { type: 'group' | 'private'; targetId: string } | undefined {
  const sender = data.sender as Record<string, unknown> | undefined;
  const group = identifier(data.group_id);
  if (data.message_type === 'group' && group !== undefined) return { type: 'group', targetId: String(group) };
  const peer = identifier(sender?.user_id)?.toString();
  if (data.message_type === 'private' && peer && peer !== selfId) return { type: 'private', targetId: peer };
  return undefined;
}

/**
 * 按 id 取一条消息，连同取它所在会话的判定（由调用方交 approveFor，过了才用）。判不出窗口（她自己发的私聊消息、实现端不给字段）
 * 的、那里没有会话的（会话删过、会话管理不在）按判不出来历报错：号码取自这条消息、不是调用方给的，报错不带，不先于取用判定透露
 * 它在哪个群或私聊
 */
async function locateMessage(caps: TargetCaps, callCtx: ToolCallContext, selfId: string, messageId: string) {
  const { platform, sessionManager } = caps;
  let data: Record<string, unknown> | null;
  try {
    data = (await callAction(platform, selfId, 'get_msg', { message_id: oneBotMessageId(messageId) })) as Record<
      string,
      unknown
    > | null;
  } catch (err) {
    throw new Error(`获取消息失败：${err instanceof Error ? err.message : String(err)}`);
  }
  const window = data ? windowOfMessage(selfId, data) : undefined;
  const target =
    window && sessionManager.present
      ? sessionManager.use.findRoom({ platform: 'onebot', selfId, ...window })?.id
      : undefined;
  if (!data || target === undefined) throw new Error(toSource(ACCESS_UNKNOWN));
  return { data, access: accessOf(sessionManager, callCtx.sessionId, target, 'read') };
}

const forwardReadFailed = (err: unknown) =>
  new Error(`合并转发读取失败：${err instanceof Error ? err.message : String(err)}`);

/**
 * 按 id 向适配器要收到过的合并转发，连同取它的判定（由调用方交 approveFor，过了才用）。适配器按账号调动作的那条路
 * （callActionAs）上记着收到它的会话：展开过的连同 ForwardEntry 形状（fullText / summary / 元信息与截断标志），没展开过的连同按 id
 * 当场获取的办法。优先当前会话收到的，其次范围内的，再次判得出来历的第一处；几处都判不出的与没记会话的（从没收到过的、别的
 * 适配器交回的原始数据）按判不出报错
 */
async function receivedForward(caps: TargetCaps, callCtx: ToolCallContext, selfId: string, forwardId: string) {
  let data: unknown;
  try {
    data = await callAction(caps.platform, selfId, 'get_forward_msg', { id: forwardId });
  } catch (err) {
    throw forwardReadFailed(err);
  }
  const reply = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const recorded = reply.__aalisForwardEntry === true || reply.__aalisForwardReceipt === true;
  const sessionIds = recorded && Array.isArray(reply.sessionIds) ? reply.sessionIds.map(String) : [];
  const verdicts = sessionIds.map(id => accessOf(caps.sessionManager, callCtx.sessionId, id, 'read'));
  const own = verdicts[sessionIds.indexOf(callCtx.sessionId)];
  const access = own ?? verdicts.find(v => v.ok && v.inRange) ?? verdicts.find(v => v.ok);
  if (!access) throw new Error(toSource(ACCESS_UNKNOWN));
  return { reply, access, sessionId: sessionIds[verdicts.indexOf(access)] };
}

/** 带着这份合并转发的那条消息的 id，连同取它的判定 */
async function carrierOf(caps: TargetCaps, callCtx: ToolCallContext, selfId: string, forwardId: string) {
  const { reply, access, sessionId } = await receivedForward(caps, callCtx, selfId, forwardId);
  const messageId = (reply.messageIds as Record<string, string> | undefined)?.[sessionId];
  if (messageId === undefined) {
    throw new Error(
      '没有记下带着这份聊天记录的是哪条消息：嵌在别的聊天记录里的转不了单独这一段，转外面那份；别的写 message_id 再试',
    );
  }
  return { messageId, access };
}

/** 发出之后的回话：实现端给了新消息的 id 时带上 */
function withMessageId(done: string, data: unknown): string {
  const id = (data as { message_id?: unknown } | null)?.message_id;
  return id == null ? done : `${done}（message_id=${id}）`;
}

/** 认得账号的 OneBot 适配器（非标准扩展 callActionAs，不在平台契约内） */
type AccountAdapter = PlatformAdapter & {
  callActionAs(selfId: string, action: string, params: Record<string, unknown>): Promise<unknown>;
};

/** 能把消息附件与群文件取成会话附件的 OneBot 适配器（非标准扩展，不在平台契约内） */
type AttachmentAdapter = PlatformAdapter & {
  fetchMessageAttachment(
    selfId: string,
    sessionId: string,
    message: Record<string, unknown>,
    index: number,
    signal?: AbortSignal,
  ): Promise<{ ref: string; kind: AttachmentKind; name: string }>;
  fetchGroupFile(
    selfId: string,
    sessionId: string,
    file: { groupId: string; fileId: string; busid?: number; name: string },
    signal?: AbortSignal,
  ): Promise<string>;
};

/**
 * 账号所属的 OneBot 实例的适配器：优先在线且确认账号的连接，其次在线，最后取其余已知连接。没有实例认得这个账号时报错，列出各实例已知的账号与
 * 连接状态，分得清是账号写错、账号不属于任何实例，还是连接没上来
 */
function accountInstance(platform: PlatformRef, selfId: string): PlatformAdapter {
  const onebot = platform.list().filter(({ use }) => use.platform === 'onebot');
  let online: PlatformAdapter | undefined;
  let knownAccount: PlatformAdapter | undefined;
  for (const { use } of onebot) {
    for (const connection of use.getConnections()) {
      if (connection.selfId !== selfId) continue;
      knownAccount ??= use;
      if (connection.status !== 'online') continue;
      if (connection.detail?.accountConfirmed === true) return use;
      online ??= use;
    }
  }
  if (online) return online;
  if (knownAccount) return knownAccount;
  const known = onebot.map(({ use, id }) => {
    const connections = use.getConnections().map(c => `${c.selfId ?? '?'}(${c.status})`);
    return `${id}：${connections.join('、') || '无连接'}`;
  });
  throw new Error(`没有 OneBot 实例认得账号 ${selfId}${known.length > 0 ? `（已知连接：${known.join('；')}）` : ''}`);
}

/** 调用 OneBot 协议 action：selfId 决定走哪个机器人账号，发到账号所属实例的连接 */
async function callAction(
  platform: PlatformRef,
  selfId: string,
  action: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const adapter: Partial<AccountAdapter> = accountInstance(platform, selfId);
  if (typeof adapter.callActionAs !== 'function') {
    throw new Error(
      `账号 ${selfId} 所在的 OneBot 适配器不支持按账号调用动作（callActionAs 不在平台契约内，第三方适配器可不提供）`,
    );
  }
  return adapter.callActionAs(selfId, action, params);
}

function isFiniteNumber(value: unknown): value is number {
  return Number.isFinite(value);
}

const LIST_PARAMS = {
  limit: { type: 'number', description: '本页最多返回条数，默认 30' },
  offset: { type: 'number', description: '跳过前 N 条用于翻页，默认 0' },
  self_id: SELF_ID_PARAM,
};
const PAGE_HINT = '一页放不下时少给几条。翻页：下次调用传 offset = 上次结果的 next_offset，直到 has_more=false。';
function pageParams(args: Record<string, unknown>, { resultMaxTokens: maxTokens }: ToolCallContext) {
  return {
    maxTokens,
    limit: Math.min(200, Math.max(1, Math.floor((args.limit as number | undefined) || 30))),
    offset: Math.max(0, Math.floor((args.offset as number | undefined) || 0)),
  };
}

/** 列表工具的结果：about 是翻页之外、写在最前的几项，这一页的几条放在 key 下 */
function page<T>(
  args: Record<string, unknown>,
  callCtx: ToolCallContext,
  about: object,
  key: string,
  list: T[],
  search: (item: T) => string,
) {
  const keyword = ((args.keyword as string | undefined) ?? '').trim().toLowerCase();
  const matches = keyword ? list.filter(item => search(item).toLowerCase().includes(keyword)) : list;
  return fitPage(matches, pageParams(args, callCtx), (given, paging) => ({
    ...about,
    ...paging,
    ...(keyword ? { keyword } : {}),
    [key]: given,
  }));
}

const isEntry = (item: unknown): item is Record<string, unknown> =>
  item !== null && typeof item === 'object' && !Array.isArray(item);

/** 实现端回的列表：每项都是对象，不是时报返回格式认不出（what 是列表的名字） */
function listOf(data: unknown, what: string): Record<string, unknown>[] {
  if (!Array.isArray(data) || !data.every(isEntry)) throw new Error(`${what}的返回格式认不出`);
  return data;
}

/**
 * 要发的合并转发的节点（NapCat 的写法）：每条写 content（文字作一个文字段发出，不当 CQ 码解析）或嵌套的 messages（这一条是一个
 * 合并转发），二选一；发送人一律是 sender（机器人账号与它的昵称），不能冒用别人。没有一条、或哪一条两样都写或都没写时报错，
 * 一条也不发
 */
function forwardNodes(items: unknown, sender: { userId: string; nickname: string }): Record<string, unknown>[] {
  if (!Array.isArray(items) || items.length === 0) throw new Error('合并转发至少要有一条');
  return items.map((item, index) => {
    const node = (item !== null && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const nested = Object.hasOwn(node, 'messages');
    const text = node.content;
    if (nested ? Object.hasOwn(node, 'content') : typeof text !== 'string' || text === '')
      throw new Error(`合并转发的第 ${index + 1} 条要写 content 或 messages，二选一`);
    return {
      type: 'node',
      data: {
        user_id: Number(sender.userId),
        nickname: sender.nickname,
        content: nested ? forwardNodes(node.messages, sender) : [{ type: 'text', data: { text } }],
      },
    };
  });
}

/** 适配器的动作失败：实现端回「不支持该动作」时带 unsupported（OneBot 适配器按协议的返回码标） */
type OneBotActionFailure = Error & { unsupported?: boolean };

/**
 * 按顺序调候选动作名，只有实现端回不支持该动作时才换下一个；其余错误（超时、没权限、对方不在群）原样抛出，不换个动作再做
 * 一次。换下一个之前看这次调用的 signal，停下了就不再发。戳一戳的动作名各实现端不同：NapCat 是 group_poke、friend_poke 与
 * send_poke，没有 send_group_poke，群里在 NapCat 上只有 group_poke 一个，后面的候选留给别的实现端
 */
async function callFirstSupported(
  platform: PlatformRef,
  selfId: string,
  actions: readonly string[],
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  signal?.throwIfAborted();
  const [action, ...rest] = actions;
  try {
    return await callAction(platform, selfId, action, params);
  } catch (err) {
    if (rest.length === 0 || (err as OneBotActionFailure).unsupported !== true) throw err;
    return callFirstSupported(platform, selfId, rest, params, signal);
  }
}

interface ForwardImageRef {
  source: string;
  segment: Record<string, unknown>;
}

function imageRefKey(ref: ForwardImageRef): string {
  return `${ref.source}|${JSON.stringify(ref.segment)}`;
}

function imageSourceFromSegment(data: Record<string, unknown>): string {
  const direct = data.url ?? data.file;
  return direct == null ? '' : String(direct);
}

function nestedNodes(data: Record<string, unknown>): ForwardNode[] {
  const nodes = [data.messages, data.message, data.content].find(Array.isArray);
  return nodes?.map(unpackForwardNode) ?? [];
}

function extractImageRefsFromContent(content: unknown): ForwardImageRef[] {
  const refs: ForwardImageRef[] = [];
  if (!Array.isArray(content)) return refs;
  for (const seg of content) {
    const segment = seg as { type?: string; data?: Record<string, unknown> };
    const data = segment.data ?? {};
    if (segment.type === 'forward') {
      for (const node of nestedNodes(data)) refs.push(...extractImageRefsFromContent(node.content));
    }
    if (segment.type !== 'image') continue;
    const source = imageSourceFromSegment(data);
    if (source) refs.push({ source, segment: data });
  }
  return refs;
}

/** 转发里的一个节点：正文只取节点数据上的 content，适配器交来之前已把各种写法归一成消息段数组 */
function unpackForwardNode(item: unknown) {
  const node = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
  const nodeData =
    node.type === 'node' && node.data && typeof node.data === 'object' ? (node.data as Record<string, unknown>) : node;
  return { node, nodeData, content: nodeData.content };
}

type ForwardNode = ReturnType<typeof unpackForwardNode>;

/**
 * 转发里一张图交给识图的来源。图片段里写的只认网址与 base64 的 data URL；别的（文件名、本机路径、像存储地址的串）只当
 * get_image 的 file 参数，读的是实现端交回的地址（自己发起的请求的应答），段里写的不读：群友能给文件起名。交回的地址原样
 * 交给识图，由 media 按文件头认；换不出地址的为 undefined，这张图不识别
 */
async function resolveForwardImageSource(
  caps: ForwardCaps,
  selfId: string,
  ref: ForwardImageRef,
): Promise<string | undefined> {
  if (segmentSource(ref.source)) return ref.source;
  const { platform, logger } = caps;

  try {
    const imageData = (await callAction(platform, selfId, 'get_image', { file: ref.source })) as Record<
      string,
      unknown
    >;
    const resolvedSource = imageData.url ?? imageData.file;
    return typeof resolvedSource === 'string' ? resolvedSource : undefined;
  } catch (err) {
    logger.use.debug(`get_image 解析转发图片失败 (${ref.source}): ${err}`);
    return undefined;
  }
}

/** signal 是这次工具调用的，交给识图 */
async function recognizeForwardImages(
  caps: ForwardCaps,
  selfId: string,
  nodes: ForwardNode[],
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<Map<string, string>> {
  const refs = nodes.flatMap(({ content }) => extractImageRefsFromContent(content));
  const imageDescriptions = new Map<string, string>();
  if (refs.length === 0) return imageDescriptions;

  const { logger, media } = caps;
  if (!media.present) {
    logger.use.debug(`合并转发包含 ${refs.length} 张图片，但 media 服务不可用`);
    return imageDescriptions;
  }
  const mediaService = media.use;

  const seen = new Set<string>();
  for (const ref of refs) {
    const key = imageRefKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const imageSource = await resolveForwardImageSource(caps, selfId, ref);
      if (!imageSource) continue;
      const description = await mediaService.describeImage(imageSource, { signal, sessionId, background: true });
      if (description) imageDescriptions.set(key, description);
    } catch (err) {
      // 中止时后面的图不再识别，也不把缺了描述的正文当结果交出：抛中止原因
      signal?.throwIfAborted();
      logger.use.debug(`合并转发图片识别失败 (${ref.source}): ${err}`);
    }
  }

  return imageDescriptions;
}

function formatMessageContent(content: unknown, images?: Map<string, string>): string {
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);

  return joinRendered(
    content.map((seg): RenderedPart => {
      if (!seg || typeof seg !== 'object') return { user: String(seg ?? '') };
      const segment = seg as { type?: string; data?: Record<string, unknown> };
      const data = segment.data ?? {};
      switch (segment.type) {
        case 'text':
          return { user: String(data.text ?? '') };
        case 'mention':
          return `@${identifier(data.user_id) ?? ''}`;
        case 'mention_all':
        case 'at':
          return segment.type === 'mention_all' || data.qq === 'all' ? '@全体成员' : `@${String(data.qq ?? '')}`;
        case 'image': {
          const source = imageSourceFromSegment(data);
          const desc = source ? images?.get(imageRefKey({ source, segment: data })) : undefined;
          return desc ? `[图片: ${escapeMarkup(desc)}]` : '[图片]';
        }
        case 'face':
          return `[表情:${String(data.id ?? '')}]`;
        case 'reply':
          return '';
        case 'forward': {
          if (images) {
            const nested = nestedNodes(data);
            if (nested.length) return `\n${formatForwardMessage(nested, nested.length, images)}`;
          }
          return data.id ? `[合并转发:${String(data.id)}]` : '[合并转发]';
        }
        case 'voice':
        case 'audio':
        case 'record':
          return '[语音]';
        case 'video':
          return '[视频]';
        case 'file': {
          const name = nickname(data.file, data.file_name);
          return name ? `[文件:${escapeMarkup(labelName(name))}]` : '[文件]';
        }
        case 'flash_file':
          return flashCardText(data);
        case 'share':
          return `[分享:${escapeMarkup(labelName(String(data.title ?? '')))}]`;
        case 'json':
          return '[JSON卡片]';
        case 'xml':
          return '[XML卡片]';
        default:
          return segment.type ? `[${segment.type}]` : '';
      }
    }),
  );
}

function formatForwardMessage(nodes: ForwardNode[], total: number, images: Map<string, string>): string {
  const lines = nodes.map(({ node, nodeData, content: rawContent }, index) => {
    const sender =
      node.sender && typeof node.sender === 'object' ? (node.sender as Record<string, unknown>) : undefined;
    const userId = forwardSenderId(nodeData.user_id, nodeData.uin, sender?.user_id);
    const name = String(nodeData.nickname ?? sender?.nickname ?? nodeData.name ?? userId ?? `节点${index + 1}`);
    const content = formatMessageContent(rawContent, images);
    return `${index + 1}. ${escapeMarkup(forwardSender(name, userId))}: ${content || '[空消息]'}`;
  });

  const header = `合并转发共 ${total} 条${total > nodes.length ? `，以下显示前 ${nodes.length} 条` : ''}：`;
  return `${header}\n${lines.join('\n')}`;
}

// ===== 权限检查辅助 =====

const ROLE_LEVEL: Record<string, number> = { owner: 3, admin: 2, member: 1 };

function roleLevel(role: string): number {
  return ROLE_LEVEL[role] ?? 0;
}

function muteExpiry(value: unknown): number | undefined {
  const ts = typeof value === 'string' && value.trim() ? Number(value) : value;
  return isFiniteNumber(ts) ? ts : undefined;
}

/** 查询群成员信息，失败时抛出适配器的原话 */
async function getGroupMemberInfo(
  platform: PlatformRef,
  selfId: string,
  groupId: string,
  userId: string,
): Promise<Record<string, unknown> | null> {
  return (await callAction(platform, selfId, 'get_group_member_info', {
    group_id: Number(groupId),
    user_id: Number(userId),
    no_cache: true,
  })) as Record<string, unknown> | null;
}

/**
 * 机器人在群里的角色够不够做这个管理操作，不够时抛错。取不到机器人自身信息或其中没有角色时放过检查：真不够权限时实现端的
 * 返回码会报出来。目标成员的信息或角色取不到（查询失败，或实现端回成功却没给）时报错，不当成普通成员
 */
async function assertAdminPermission(
  platform: PlatformRef,
  selfId: string,
  groupId: string,
  targetUserId?: string,
  requireOwner?: boolean,
): Promise<void> {
  const selfInfo = await getGroupMemberInfo(platform, selfId, groupId, selfId).catch(() => null);
  if (!selfInfo?.role) return;

  const selfRole = String(selfInfo.role);

  if (requireOwner && selfRole !== 'owner') {
    throw new Error(`操作失败：此操作仅群主可执行（当前角色：${selfRole}）`);
  }
  if (selfRole === 'member') {
    throw new Error(`操作失败：机器人不是管理员（当前角色：${selfRole}），无法执行管理操作`);
  }

  if (targetUserId) {
    const targetInfo = await getGroupMemberInfo(platform, selfId, groupId, targetUserId).catch((err: unknown) => {
      throw new Error(
        `操作失败：无法获取用户 ${targetUserId} 的信息：${err instanceof Error ? err.message : String(err)}`,
      );
    });
    if (!targetInfo) throw new Error(`操作失败：无法获取用户 ${targetUserId} 的信息：实现端没给成员信息`);
    if (!targetInfo.role) throw new Error(`操作失败：无法获取用户 ${targetUserId} 的信息：实现端没给成员角色`);
    const targetRole = String(targetInfo.role);
    if (roleLevel(targetRole) >= roleLevel(selfRole)) {
      const targetLabel = targetRole === 'owner' ? '群主' : '管理员';
      throw new Error(`操作失败：无法对${targetLabel}执行此操作（机器人角色：${selfRole}，目标角色：${targetRole}）`);
    }
  }
}

// ===== 插件入口 =====

// 变更动作（禁言、踢人、撤回等）在等过别的事（查权限、取适配器、上一个动作名不支持）之后才发的，处理函数发之前看这次
// 调用的中止信号，停下了就不发；一进处理函数就发的不用看，执行器调处理函数之前看过。已经发出的照旧等回执：结果未知，不能当成
// 没发生。

/**
 * OneBot 工具按职责语义拆成三组（彼此互不重叠）：
 * - onebot-daily：只读查询 + 日常低风险互动（戳一戳、点赞、表情回应、发合并转发）
 * - onebot-group：群务管理（禁言/踢人/撤回/改群名/设管理员/设精华/发删群公告/群打卡/审批加群申请 等）
 * - onebot-personal：影响 bot 账号本身的人际关系（退群/删好友/处理好友申请/接受入群邀请）
 */
interface OneBotToolBundle {
  daily: BoundTools;
  group: BoundTools;
  personal: BoundTools;
}

export default definePlugin({
  name: '@aalis/plugin-tool-onebot',
  displayName: t('displayName'),
  subsystem: 'tools',
  configSchema,
  uses,
  apply(caps) {
    const { tools, logger, platform } = caps;
    const cfg = parseConfig(configSchema, caps.config.use, logger.use);
    const bundle: OneBotToolBundle = {
      daily: withToolGroups(tools.use, ['onebot-daily']),
      group: withToolGroups(tools.use, ['onebot-group']),
      personal: withToolGroups(tools.use, ['onebot-personal']),
    };

    const maxLimit = Math.min(1000, cfg.sessionHistory.maxLimit);
    const defaultLimit = Math.min(Math.floor(cfg.sessionHistory.defaultLimit), maxLimit);
    const historyCfg: OneBotSessionHistoryConfig = { maxLimit, defaultLimit };

    // 仅当 OneBot 平台可用时才注册工具。platform 是可选的多提供者服务，OneBot 适配器可能晚于
    // 本插件激活才上线（WebUI 启用、市场热装、启动失败后修好），且作为非胜者上线时 follow 不触发：
    // 故在激活时与每次 platform 提供者注册时各判一次，出现 onebot 即注册，之后不再重复。
    // 平台离场不反注册：工具调用时找不到 OneBot 连接本就会报错。
    let toolsRegistered = false;
    const registerToolsOnce = (): void => {
      if (toolsRegistered || !getPlatformNames(platform).includes('onebot')) return;
      toolsRegistered = true;

      logger.use.info('检测到 OneBot 平台，开始注册 OneBot 工具');

      const daily = t('dailyGroupSummary');
      const groupAffairs = t('groupGroupSummary');
      const personal = t('personalGroupSummary');
      tools.use.registerGroup({
        name: 'onebot-daily',
        label: t('dailyGroup'),
        summary: daily,
        description: toSource(daily),
      });
      tools.use.registerGroup({
        name: 'onebot-group',
        label: t('groupGroup'),
        summary: groupAffairs,
        description: toSource(groupAffairs),
      });
      tools.use.registerGroup({
        name: 'onebot-personal',
        label: t('personalGroup'),
        summary: personal,
        description: toSource(personal),
      });

      if (cfg.groupManagement.enabled) registerGroupManagementTools(caps, bundle);
      if (cfg.groupInfo.enabled) registerGroupInfoTools(caps, bundle);
      if (cfg.account.enabled) registerAccountTools(caps, bundle);
      if (cfg.interaction.enabled) registerInteractionTools(caps, bundle);
      if (cfg.sessionHistory.enabled) registerSessionHistoryTools(caps, bundle, historyCfg);
      registerRequestTools(caps, bundle);
    };
    registerToolsOnce();
    if (!toolsRegistered) logger.use.info('未检测到 OneBot 平台，暂不注册 OneBot 工具（平台上线后自动补注册）');
    platform.watch(registerToolsOnce);
  },
});

// ===== 群管理工具 =====

function registerGroupManagementTools(caps: ToolCaps, bundle: OneBotToolBundle): void {
  const { platform, logger, sessionManager } = caps;
  const { group, personal } = bundle;

  /** 一个群管动作发出之前：定账号与群，交判定，核机器人的角色（后两个参数照 assertAdminPermission），停下了就不发 */
  async function adminTarget(
    args: Record<string, unknown>,
    callCtx: ToolCallContext,
    targetUserId?: string,
    requireOwner?: boolean,
  ) {
    const target = resolveGroupTarget(caps, callCtx, args);
    await approveWindow(sessionManager, callCtx, 'operate', target.selfId, 'group', target.groupId);
    await assertAdminPermission(platform, target.selfId, target.groupId, targetUserId, requireOwner);
    callCtx.signal?.throwIfAborted();
    return target;
  }

  // ---- 群禁言（单人）----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_group_ban',
        description: '在QQ群中禁言指定用户。duration 为 0 表示解除禁言。可传 group_id 跨群操作；不传则默认当前群。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '要禁言的用户QQ号' },
            duration: { type: 'number', description: '禁言时长（秒），0 = 解除禁言，默认 60' },
            ...groupOnly.properties,
          },
          required: ['user_id'],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx, args.user_id as string);
      const duration = (args.duration as number | undefined) ?? 60;
      const started = Math.floor(Date.now() / 1000);
      await callAction(platform, selfId, 'set_group_ban', {
        group_id: Number(groupId),
        user_id: Number(args.user_id),
        duration,
      });

      const info = await getGroupMemberInfo(platform, selfId, groupId, args.user_id as string).catch(() => null);
      const shutUp = muteExpiry(info?.shut_up_timestamp);
      if (shutUp === undefined) {
        const action = duration === 0 ? '解除禁言' : `禁言 ${duration} 秒`;
        return `对 ${args.user_id} 的${action}指令已发送，无法验证是否生效`;
      }
      const remaining = Math.max(0, shutUp - Math.floor(Date.now() / 1000));
      if (duration === 0) {
        if (remaining > 0) throw new Error('解除禁言指令已发送，但用户仍在禁言中');
        return `已解除 ${args.user_id} 的禁言`;
      }
      if (shutUp <= started) throw new Error('禁言操作未生效，回查禁言剩余 0 秒，请检查机器人实际权限');
      if (Math.abs(shutUp - (started + duration)) > 60)
        return `对 ${args.user_id} 的禁言指令已发送，回查禁言剩余 ${remaining} 秒，到期时间与要求不符`;
      return `已禁言 ${args.user_id}，时长 ${duration} 秒`;
    },
  });

  // ---- 全群禁言 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_group_whole_ban',
        description: '开启/关闭全群禁言。可传 group_id 跨群操作；不传则默认当前群。',
        parameters: {
          type: 'object',
          properties: {
            enable: { type: 'boolean', description: 'true = 开启全群禁言，false = 关闭' },
            ...groupOnly.properties,
          },
          required: ['enable'],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx);
      await callAction(platform, selfId, 'set_group_whole_ban', {
        group_id: Number(groupId),
        enable: args.enable,
      });
      return args.enable ? '已开启全群禁言' : '已关闭全群禁言';
    },
  });

  // ---- 踢人 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_group_kick',
        description: '将指定用户踢出群聊。可传 group_id 跨群操作；不传则默认当前群。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '要踢出的用户QQ号' },
            reject_add_request: { type: 'boolean', description: '是否拒绝此人再次加群，默认 false' },
            ...groupOnly.properties,
          },
          required: ['user_id'],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx, args.user_id as string);
      await callAction(platform, selfId, 'set_group_kick', {
        group_id: Number(groupId),
        user_id: Number(args.user_id),
        reject_add_request: args.reject_add_request ?? false,
      });
      return `已将 ${args.user_id} 踢出群 ${groupId}`;
    },
  });

  // ---- 主动退群 ----
  personal.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_leave_group',
        description: '让机器人主动退出指定 QQ 群。适用于群内持续骚扰、无意义刷屏或不希望继续参与的场景。不会解散群。',
        parameters: {
          type: 'object',
          properties: {
            group_id: { type: 'string', description: '要退出的群号；在群聊中可省略，默认当前群' },
            self_id: SELF_ID_PARAM,
          },
          required: [],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = groupWindow(caps, callCtx, args);
      if (!groupId) throw notInRoom(sessionManager, '请提供 group_id，或在要退出的群聊中调用此工具');
      await approveWindow(sessionManager, callCtx, 'operate', selfId, 'group', groupId);

      callCtx.signal?.throwIfAborted();
      await callAction(platform, selfId, 'set_group_leave', {
        group_id: Number(groupId),
        is_dismiss: false,
      });
      return `已退出群 ${groupId}`;
    },
  });

  // ---- 设置群名片 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_set_group_card',
        description: '设置指定用户在群中的名片（群昵称）。可传 group_id 跨群操作。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '用户QQ号' },
            card: { type: 'string', description: '新的群名片，空字符串表示取消' },
            ...groupOnly.properties,
          },
          required: ['user_id', 'card'],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx);
      await callAction(platform, selfId, 'set_group_card', {
        group_id: Number(groupId),
        user_id: Number(args.user_id),
        card: args.card,
      });
      return `已设置 ${args.user_id} 的群名片为：${args.card || '(空)'}`;
    },
  });

  // ---- 设置群名 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_set_group_name',
        description: '修改群名称。可传 group_id 跨群操作。',
        parameters: {
          type: 'object',
          properties: {
            group_name: { type: 'string', description: '新的群名称' },
            ...groupOnly.properties,
          },
          required: ['group_name'],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx);
      await callAction(platform, selfId, 'set_group_name', {
        group_id: Number(groupId),
        group_name: args.group_name,
      });
      return `已将群 ${groupId} 的名称修改为：${args.group_name}`;
    },
  });

  // ---- 设置专属头衔 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_set_group_special_title',
        description: '设置群成员专属头衔（仅群主可用）。可传 group_id 跨群操作。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '用户QQ号' },
            special_title: { type: 'string', description: '专属头衔，空字符串表示取消' },
            ...groupOnly.properties,
          },
          required: ['user_id', 'special_title'],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx, undefined, true);
      await callAction(platform, selfId, 'set_group_special_title', {
        group_id: Number(groupId),
        user_id: Number(args.user_id),
        special_title: args.special_title,
        duration: -1,
      });
      return `已设置 ${args.user_id} 的专属头衔为：${args.special_title || '(空)'}`;
    },
  });

  // ---- 设置管理员 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_set_group_admin',
        description: '设置/取消群管理员（仅群主可用）。可传 group_id 跨群操作。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '用户QQ号' },
            enable: { type: 'boolean', description: 'true = 设为管理员，false = 取消管理员' },
            ...groupOnly.properties,
          },
          required: ['user_id', 'enable'],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx, undefined, true);
      await callAction(platform, selfId, 'set_group_admin', {
        group_id: Number(groupId),
        user_id: Number(args.user_id),
        enable: args.enable,
      });
      return args.enable ? `已将 ${args.user_id} 设为管理员` : `已取消 ${args.user_id} 的管理员`;
    },
  });

  // ---- 撤回消息 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_delete_msg',
        description:
          '撤回一条消息（群聊或私聊均可）。需要 message_id（来自历史消息或事件）。机器人对他人消息的撤回需要管理员权限。',
        parameters: {
          type: 'object',
          properties: {
            message_id: { type: 'string', description: '要撤回的消息 ID' },
            self_id: SELF_ID_PARAM,
          },
          required: ['message_id'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async (args, callCtx) => {
      // 不限制必须是群聊；只要能找到可用的 OneBot 账号即可
      const { selfId } = resolveAccount(caps, callCtx, args);
      await callAction(platform, selfId, 'delete_msg', {
        message_id: oneBotMessageId(args.message_id as string),
      });
      return `已撤回消息 ${args.message_id}`;
    },
  });

  // ---- 撤回机器人自己发的消息 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_recall_self',
        description:
          '撤回机器人自己最近发送的消息——无需 message_id（适配器已记录 bot 近期发出的消息）。' +
          '默认撤回最近 1 条；一条回复被拆成多条发出时可用 count 一次撤回最近 N 条。' +
          '可用 group_id 或 user_id 指定目标会话，缺省为当前会话。' +
          '注意：QQ 通常只允许撤回约 2 分钟内的消息，过期会失败。撤回他人消息请用 onebot_delete_msg。',
        parameters: {
          type: 'object',
          properties: {
            count: { type: 'number', description: '撤回最近多少条机器人消息（默认 1，上限 10）' },
            group_id: { type: 'string', description: '可选：目标群号。不传则用当前会话。' },
            user_id: { type: 'string', description: '可选：目标私聊 QQ 号。不传则用当前会话。' },
            self_id: SELF_ID_PARAM,
          },
          required: [],
        },
      },
    },
    policy: { level: 0, inScope: 0, confirm: false },
    touches: ['session:read', 'session:operate'],
    handler: async (args, callCtx) => {
      // 最近的几条从这一刻往回数：等批期间发出的不算
      const asOf = performance.now();
      const { selfId, current, argGroupId, argUserId } = windowTarget(caps, callCtx, args);
      let targetSessionId: string;
      if (argGroupId) targetSessionId = findRoomId(sessionManager, selfId, 'group', argGroupId);
      else if (argUserId) targetSessionId = findRoomId(sessionManager, selfId, 'private', argUserId);
      else if (current?.selfId === selfId) targetSessionId = callCtx.sessionId;
      else if (current?.type === 'private' || current?.type === 'group')
        targetSessionId = findRoomId(sessionManager, selfId, current.type, current.targetId);
      else {
        throw notInRoom(sessionManager, '当前不在 OneBot 会话中，请用 group_id 或 user_id 指定要撤回的目标会话。');
      }
      // 目标会话交读与操作两项判定（撤回的回执里带着她在那里说的话）：不放行时在读发出记录之前报错，不撤回，报错里没有她在那里
      // 说的话
      const verdict = await callCtx.approveFor([
        accessOf(sessionManager, callCtx.sessionId, targetSessionId, 'read'),
        accessOf(sessionManager, callCtx.sessionId, targetSessionId, 'operate'),
      ]);
      if (!verdict.ok) throw new Error(toSource(verdict.reason));

      // 发出记录在发消息的那个实例里：按目标会话路由
      const adapter = (await resolvePlatformBySession(platform, targetSessionId))?.use as
        | (PlatformAdapter & {
            /** 新→旧；messageId 是空串的，还没等到实现端确认，或它没给编号；ts 是发出的时刻（performance.now()） */
            getSentMessages?: (sessionId: string) => Array<{ messageId: string; ts: number; preview: string }>;
          })
        | undefined;
      if (!adapter?.getSentMessages) {
        throw new Error(
          '未找到支持记录自身发出消息的 OneBot 适配器（getSentMessages 不在平台契约内，第三方适配器可不提供）。如已知 message_id 可改用 onebot_delete_msg。',
        );
      }

      const count = Math.max(1, Math.min(10, Math.floor((args.count as number | undefined) || 1)));
      const sent = adapter.getSentMessages(targetSessionId).filter(each => each.ts < asOf);
      const targets = sent.slice(0, count);
      if (targets.length === 0) {
        throw new Error('没有可撤回的记录：机器人近期未在该会话发送消息，或已超出记录时窗（约 30 分钟）。');
      }
      // 一条都还没撤时停下：以中止原因结束。撤过之后停下：不再撤下一条，撤过的照实交回、写明剩下几条没撤（适配器已忘掉撤掉的，
      // 报成失败的话，照原 count 重撤会撤到更早的消息）
      callCtx.signal?.throwIfAborted();
      const nameOf = (t: (typeof sent)[number]) => (t.preview ? `「${t.preview}」` : `msg=${t.messageId || '未知'}`);
      const recalled: string[] = [];
      const failed: string[] = [];
      for (const t of targets) {
        const label = nameOf(t);
        // 不越过它去撤更早的：要撤的是最近这条
        if (!t.messageId) {
          failed.push(`${label}：没有它的消息编号，撤不了（平台没给，或还没等到平台确认，过几秒可以再撤）`);
          continue;
        }
        try {
          await callAction(platform, selfId, 'delete_msg', { message_id: oneBotMessageId(t.messageId) });
          recalled.push(label);
        } catch (err) {
          failed.push(`${label}：${err instanceof Error ? err.message : String(err)}`);
        }
        if (callCtx.signal?.aborted) break;
      }
      const left = targets.length - recalled.length - failed.length;
      const stopped = left > 0 ? `；调用被停下，剩下的 ${left} 条没撤` : '';
      if (recalled.length === 0) {
        // 更早的按编号撤，不按条数：没有编号的那条随时可能等到编号，或没发成、不再算在内
        const older = targets.every(t => !t.messageId) && sent.find(t => t.messageId);
        const hint = older
          ? `；更早一条能撤的是${nameOf(older)}，要撤它用 onebot_delete_msg，message_id 填 ${older.messageId}`
          : '';
        throw new Error(`撤回失败：${failed.join('；')}${stopped}${hint}`);
      }
      let msg = `已撤回机器人发送的 ${recalled.length} 条消息：${recalled.join('、')}`;
      if (failed.length > 0) msg += `；另有 ${failed.length} 条撤回失败：${failed.join('；')}`;
      return msg + stopped;
    },
  });

  // ---- 设置/取消精华消息 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_set_essence_msg',
        description:
          '把一条群消息设为精华，或取消精华（需要机器人是管理员）。需要 message_id（来自历史消息或精华列表）。',
        parameters: {
          type: 'object',
          properties: {
            message_id: { type: 'string', description: '消息 ID' },
            enable: { type: 'boolean', description: 'true = 设为精华，false = 取消精华' },
            self_id: SELF_ID_PARAM,
          },
          required: ['message_id', 'enable'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async (args, callCtx) => {
      const { selfId } = resolveAccount(caps, callCtx, args);
      await callAction(platform, selfId, args.enable ? 'set_essence_msg' : 'delete_essence_msg', {
        message_id: oneBotMessageId(args.message_id as string),
      });
      return args.enable ? `已把消息 ${args.message_id} 设为精华` : `已取消消息 ${args.message_id} 的精华`;
    },
  });

  // ---- 发布群公告 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_send_group_notice',
        description: '发布一条纯文字的群公告。可传 group_id 跨群操作；不传则默认当前群。',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '公告正文' },
            pinned: { type: 'boolean', description: '是否置顶，默认 false' },
            confirm_required: { type: 'boolean', description: '是否要群成员确认收到，默认 false' },
            ...groupOnly.properties,
          },
          required: ['content'],
        },
      },
    },
    policy: { level: 1, inScope: 0, confirm: false },
    touches: ['session:operate'],
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx);
      // 可选的开关都写明，不靠实现端的缺省（各家不同）：普通公告，不弹窗，不引导群成员改群名片
      await callAction(platform, selfId, '_send_group_notice', {
        group_id: Number(groupId),
        content: args.content,
        pinned: args.pinned === true ? 1 : 0,
        type: 1,
        confirm_required: args.confirm_required === true ? 1 : 0,
        is_show_edit_card: 0,
        tip_window_type: 1,
      });
      return `已在群 ${groupId} 发布公告`;
    },
  });

  // ---- 删除群公告 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_delete_group_notice',
        description:
          '删除一条群公告（notice_id 来自 onebot_get_group_notice）。可传 group_id 跨群操作；不传则默认当前群。',
        parameters: {
          type: 'object',
          properties: {
            notice_id: { type: 'string', description: '公告 ID' },
            ...groupOnly.properties,
          },
          required: ['notice_id'],
        },
      },
    },
    policy: { level: 1, inScope: 0, confirm: false },
    touches: ['session:operate'],
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await adminTarget(args, callCtx);
      await callAction(platform, selfId, '_del_group_notice', {
        group_id: Number(groupId),
        notice_id: args.notice_id,
      });
      return `已删除群 ${groupId} 的公告 ${args.notice_id}`;
    },
  });

  logger.use.info('OneBot 群管理工具已注册');
}

// ===== 群信息查询工具 =====

function registerGroupInfoTools(caps: GroupInfoCaps, bundle: OneBotToolBundle): void {
  const { platform, logger, sessionManager } = caps;
  const { daily } = bundle;
  /** 取一个会话里的附件，存成当前会话的附件：写附件的，不声明 parallel */
  const sessionFetch = {
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['session:read'],
  } satisfies Pick<RegisteredTool, 'policy' | 'touches'>;
  const sessionRead = { ...sessionFetch, parallel: true } satisfies Partial<RegisteredTool>;

  // ---- 查看合并转发 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_forward_msg',
        description:
          '读取合并转发消息内容（OneBot v11 标准 get_forward_msg）。收到 <forward id="...">[合并转发消息]</forward> 时，把尖括号里的 id 字符串作为参数 id 传入。',
        parameters: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              description: '合并转发 ID（forward 消息段的 data.id），与 OneBot v11 标准参数名一致',
            },
            limit: { type: 'number', description: '最多返回多少条节点，默认 30' },
            self_id: SELF_ID_PARAM,
          },
          required: ['id'],
        },
      },
    },
    ...sessionRead,
    handler: async (args, callCtx) => {
      const { selfId } = resolveAccount(caps, callCtx, args);
      if (!args.id) throw new Error('参数错误：缺少 id（合并转发 ID）。请使用 <forward id="..."> 中的 id 字符串。');
      const limit = Math.max(1, Math.min(100, Math.floor((args.limit as number | undefined) ?? 30)));
      const { reply, sessionId, access } = await receivedForward(caps, callCtx, selfId, args.id as string);
      const verdict = await callCtx.approveFor([access]);
      if (!verdict.ok) throw new Error(toSource(verdict.reason));

      // 展开过的直接返回原文给 LLM，无需再做协议端结构解析
      const view =
        reply.__aalisForwardEntry === true
          ? reply
          : typeof reply.forSession === 'function'
            ? reply.forSession(sessionId)
            : undefined;
      if (view) {
        const entry = view as {
          ends?: number[];
          fullText: string;
          summary: string | null;
          count: number;
          participants: string[];
          unlisted?: number;
          truncatedDepth?: boolean;
          truncatedNodes?: boolean;
        };
        const cut = [entry.truncatedDepth && '嵌套超深', entry.truncatedNodes && '节点超限'].filter(Boolean);
        // 参与人与入站信封同一写法：条目只列前 8 个，没列出的人数另记
        const header =
          `合并转发共 ${entry.count} 条，参与人：${participantsForModel(entry) || '未知'}` +
          (cut.length ? `，已截断（${cut.join('、')}）` : '');
        const end = entry.ends?.[limit - 1];
        if (end !== undefined && limit < entry.count)
          return `${header}，以下显示前 ${limit} 条\n原文：\n${entry.fullText.slice(0, end)}`;
        const summaryLine = entry.summary ? `\n摘要：${escapeMarkup(entry.summary)}\n` : '\n';
        return `${header}${summaryLine}\n原文：\n${entry.fullText}`;
      }
      // 过了判定才按 id 当场获取，适配器从回执中取出节点列表。
      let messages: unknown;
      try {
        messages = await (reply.fetch as () => Promise<unknown>)();
      } catch (err) {
        throw forwardReadFailed(err);
      }
      if (!Array.isArray(messages)) throw new Error('合并转发的返回格式认不出');
      if (!messages.length) return '合并转发内容为空';
      const nodes = messages.slice(0, limit).map(unpackForwardNode);
      const images = await recognizeForwardImages(caps, selfId, nodes, sessionId, callCtx.signal);
      return formatForwardMessage(nodes, messages.length, images);
    },
  });

  async function readTarget(args: Record<string, unknown>, callCtx: ToolCallContext) {
    const target = resolveGroupTarget(caps, callCtx, args);
    await approveWindow(sessionManager, callCtx, 'read', target.selfId, 'group', target.groupId);
    return target;
  }

  // ---- 获取群信息 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_info',
        description: '获取指定群的基本信息（群名、人数等）。可传 group_id 跨群查询；不传则默认当前群。',
        parameters: groupOnly,
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await readTarget(args, callCtx);
      const data = await callAction(platform, selfId, 'get_group_info', {
        group_id: Number(groupId),
      });
      return JSON.stringify(data);
    },
  });

  // ---- 获取群成员信息（user_id 可缺省查自身）----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_member_info',
        description:
          '获取群成员详细信息（昵称、群名片、角色、禁言状态等）。不传 user_id 时查询机器人自身。可传 group_id 跨群查询。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '可选：要查询的用户 QQ 号。缺省查询机器人自身。' },
            ...groupOnly.properties,
          },
          required: [],
        },
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await readTarget(args, callCtx);
      const userId = (args.user_id as string | undefined) || selfId;
      const data = await getGroupMemberInfo(platform, selfId, groupId, userId);
      return JSON.stringify(data);
    },
  });

  // ---- 获取群成员列表（支持搜索 + 分页）----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_member_list',
        description:
          '查询群的成员列表，支持按昵称/群名片/QQ号关键词搜索、按角色筛选、分页返回。大群（数百上千人）务必使用 keyword 或 role 过滤，避免一次拉取过多数据。可传 group_id 跨群查询。' +
          PAGE_HINT,
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '可选：按昵称、群名片或 QQ 号子串模糊匹配（不区分大小写）' },
            role: { type: 'string', enum: ['owner', 'admin', 'member'], description: '可选：按成员角色筛选' },
            ...LIST_PARAMS,
            group_id: groupOnly.properties.group_id,
          },
          required: [],
        },
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await readTarget(args, callCtx);
      const data = await callAction(platform, selfId, 'get_group_member_list', {
        group_id: Number(groupId),
      });
      const all = listOf(data, '群成员列表').map(m => ({
        user_id: identifier(m.user_id),
        nickname: nickname(m.nickname) ?? '',
        card: nickname(m.card) ?? '',
        role: String(m.role ?? 'member'),
      }));
      const { role } = args;
      const filtered = role ? all.filter(m => m.role === role) : all;
      const about = { groupTotal: all.length, ...(role ? { role } : {}) };
      const search = (m: (typeof all)[number]) => `${m.user_id} ${m.nickname} ${m.card}`;
      return page(args, callCtx, about, 'members', filtered, search);
    },
  });

  // ---- 查询自身在当前群是否被禁言 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_self_mute_status',
        description:
          '查询机器人自身的禁言状态。默认查当前群；可传 group_id 跨群查询（也可用于在私聊中查某个群是否被禁言）。' +
          '当历史记忆里出现 [notice/group_ban] 提示时，可调用此工具确认当前实时状态再决定是否发言。',
        parameters: {
          type: 'object',
          properties: {
            group_id: {
              type: 'string',
              description: '可选。指定群号。缺省时查当前会话所在群（私聊时缺省会报错，请显式传入）。',
            },
            self_id: SELF_ID_PARAM,
          },
          required: [],
        },
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = groupWindow(caps, callCtx, args);
      if (groupId === undefined) throw notInRoom(sessionManager, '当前不在群聊中，请显式传入 group_id');
      await approveWindow(sessionManager, callCtx, 'read', selfId, 'group', groupId);
      let info: Record<string, unknown> | null = null;
      try {
        info = await getGroupMemberInfo(platform, selfId, groupId, selfId);
      } catch (err) {
        throw new Error(`查询失败：${err instanceof Error ? err.message : String(err)}`);
      }
      if (!info) throw new Error('无法获取群成员信息');
      const ts = muteExpiry(info.shut_up_timestamp);
      if (ts === undefined) throw new Error('实现端未提供有效的禁言到期时间，无法核实禁言状态');
      const nowSec = Math.floor(Date.now() / 1000);
      const muted = ts > nowSec;
      return JSON.stringify({
        muted,
        shutUpTimestamp: ts,
        untilIso: muted ? new Date(ts * 1000).toISOString() : null,
        remainingSeconds: muted ? ts - nowSec : 0,
        groupId,
        selfId,
      });
    },
  });

  // ---- 列出所有当前被禁言的群（基于内存事件快照，跨会话可用） ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_list_self_mutes',
        description:
          '列出机器人自身当前被禁言的所有群（基于已收到的禁言事件 + 启动后从 shut_up_timestamp 恢复的状态快照）。' +
          '可在任何会话（包括私聊）调用，用于自查「我目前在哪些群里被禁言、还剩多久」。' +
          '支持 limit/offset 翻页（最近会过期的在最前）。' +
          PAGE_HINT +
          '注意：未收到事件且未触发过的群可能不在列表中，最权威的方式仍是 onebot_get_self_mute_status(group_id)。',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: '最多返回多少条，默认 30，上限 200' },
            offset: LIST_PARAMS.offset,
          },
          required: [],
        },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: async (args, callCtx) => {
      // getSelfMutes 不在平台契约内；每个实例只记自己账号的禁言，汇总所有实例
      type SelfMuteAdapter = PlatformAdapter & {
        getSelfMutes(): Array<{ selfId: string; groupId: string; untilTs: number; remainingSec: number }>;
      };
      const supporting = getPlatformAdapters(platform).filter(
        (a): a is SelfMuteAdapter =>
          a.platform === 'onebot' && typeof (a as Partial<SelfMuteAdapter>).getSelfMutes === 'function',
      );
      if (supporting.length === 0) {
        throw new Error(
          '未找到支持记录自身禁言状态的 OneBot 适配器（getSelfMutes 不在平台契约内，第三方适配器可不提供）',
        );
      }
      const mutes = supporting.flatMap(a => a.getSelfMutes()).sort((a, b) => a.remainingSec - b.remainingSec);
      return fitPage(mutes, pageParams(args, callCtx), (given, { matched: total, returned: count, ...paging }) => ({
        total,
        count,
        ...paging,
        mutes: given.map(m => ({
          selfId: m.selfId,
          groupId: m.groupId,
          untilIso: new Date(m.untilTs).toISOString(),
          remainingSeconds: m.remainingSec,
        })),
      }));
    },
  });

  // ---- 获取消息与附件 ----
  function messageParams(extra: Record<string, unknown> = {}): ToolFunction['parameters'] {
    return {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: '消息 ID' },
        ...extra,
        self_id: SELF_ID_PARAM,
      },
      required: ['message_id'],
    };
  }

  async function readableMessage(args: Record<string, unknown>, callCtx: ToolCallContext) {
    const { selfId } = resolveAccount(caps, callCtx, args);
    if (!args.message_id) throw new Error('参数错误：缺少 message_id');
    const { data, access } = await locateMessage(caps, callCtx, selfId, args.message_id as string);
    const verdict = await callCtx.approveFor([access]);
    if (!verdict.ok) throw new Error(toSource(verdict.reason));
    return { selfId, data };
  }

  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_msg',
        description:
          '按 message_id 获取单条消息的完整内容（包括发送者、消息段等）。可用于回溯查看历史中的某条消息，或在收到撤回通知后查看被撤回的内容。消息所在的会话按会话管理的跨会话规则判。',
        parameters: messageParams(),
      },
    },
    ...sessionRead,
    handler: async (args, callCtx) => JSON.stringify((await readableMessage(args, callCtx)).data),
  });

  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_download_attachment',
        description:
          '把一条消息里的图片、语音、视频或文件取成这个会话的附件，交回附件地址 ref。到达时太大没存下（历史里只有占位或网址，没有 attachments:/ 地址）或地址过期时用。' +
          'QQ 闪传里的文件到达时不下载，要看时也用它取，index 写正文里列出的序号；没列的（如引用里的），接在那条消息的附件后面数。' +
          '之后用 read_uploaded_file 读文档、analyze_image 看图，或用 file_take 取进本机目录。message_id 从历史消息或事件里取。能取哪些会话按会话管理的跨会话规则。',
        parameters: messageParams({ index: { type: 'number', description: '第几个附件，从 1 起，默认 1' } }),
      },
    },
    ...sessionFetch,
    // 慢的连接上大文件要下很久：等多久由执行器的让出时限管
    background: {},
    handler: async (args, callCtx) => {
      const { index = 1 } = args as { index?: number };
      if (!Number.isInteger(index) || index < 1) {
        throw new Error('参数错误：index 必须是从 1 起的正整数');
      }
      const { selfId, data } = await readableMessage(args, callCtx);
      const adapter: Partial<AttachmentAdapter> = accountInstance(platform, selfId);
      if (typeof adapter.fetchMessageAttachment !== 'function') {
        throw new Error(
          `账号 ${selfId} 所在的 OneBot 适配器不能取消息附件（fetchMessageAttachment 不在平台契约内，第三方适配器可不提供）`,
        );
      }
      return JSON.stringify(
        await adapter.fetchMessageAttachment(selfId, callCtx.sessionId, data, index - 1, callCtx.signal),
      );
    },
  });

  // ---- 当前窗口在平台上最近的几条 ----
  /** 至多给几条。向实现端总是取这么多：取得少时，最近几条在平台上取不到的话会一条都不回 */
  const RECENT_MOST = 20;
  /** 每条正文至多给这么多字：认得出是哪一句就够 */
  const RECENT_CHARS = 500;
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_recent_msgs',
        description:
          '看当前这个 QQ 群或私聊在平台上最近的几条消息，从早到晚，你自己发的带 self。' +
          '发的消息、转发、文件回「结果未知」时，用它核实到底发出去没有；平台上刚说的与你看到的历史对不上时也用。平时看聊天记录用读历史的工具。' +
          '有一条带 self、时间不早于你发的时候、内容也一样，就是发出去了；一条回复在平台上可能是几条，转发只看得到占位，靠 self、时间与先后认。' +
          '没看到的，先看最早一条是不是比你发的时候还早，不是就把 limit 调大，写着「放不下」时调大也没用，直接问对方；' +
          '是的隔几秒再看一次，还没有的也可能晚到，问过对方再重发。' +
          '看不了别的群和更早的。',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'number', description: `最近多少条，默认 10，最多 ${RECENT_MOST}` } },
          required: [],
          additionalProperties: false,
        },
      },
    },
    ...sessionRead,
    handler: async (args, callCtx) => {
      const room = currentRoom(sessionManager, callCtx);
      if (room?.type !== 'group' && room?.type !== 'private') {
        throw notInRoom(
          sessionManager,
          '当前会话不是 QQ 的群或私聊（网页、终端、子代理的会话都不算），这个工具只看当前会话的',
        );
      }
      const { type, targetId } = room;
      const { selfId } = resolveAccount(caps, callCtx, {});
      const verdict = await callCtx.approveFor([
        accessOf(sessionManager, callCtx.sessionId, callCtx.sessionId, 'read'),
      ]);
      if (!verdict.ok) throw new Error(toSource(verdict.reason));

      const limit = Math.max(1, Math.min(RECENT_MOST, Math.floor((args.limit as number | undefined) || 10)));
      const [action, target] =
        type === 'group' ? ['get_group_msg_history', 'group_id'] : ['get_friend_msg_history', 'user_id'];
      let data: unknown;
      try {
        data = await callAction(platform, selfId, action, { [target]: Number(targetId), count: RECENT_MOST });
      } catch (err) {
        const what = (err as OneBotActionFailure).unsupported
          ? '实现端不支持取历史消息，在平台上查不了'
          : '没取到平台上的消息';
        throw new Error(`${what}：${err instanceof Error ? err.message : String(err)}`);
      }
      const listed = (data as { messages?: unknown } | null)?.messages;
      // 不成形的跳过，别的照给；一条成形的也没有的，按格式认不出报
      const shaped = Array.isArray(listed) && listed.some(isEntry) ? listed.filter(isEntry) : listed;
      const recent = listOf(shaped, '最近消息')
        .map(message => {
          const sender = (message.sender ?? {}) as Record<string, unknown>;
          return { message, sender, userId: identifier(sender.user_id ?? message.user_id)?.toString() };
        })
        // 应答里写明在别处的不给：类型不同（没写类型的按有没有群号认；写了私聊又带群号的是临时会话）、别的群、发给别的账号的，私聊里
        // 发送者不是这两个人的，她发给别人的。没写的留着；收件人有的实现端总写对方，对方发来的写着她或对方都算
        .filter(({ message, userId }) => {
          const is = (value: unknown, ...ids: string[]) => value == null || ids.includes(String(value));
          const kind = message.message_type ?? message.detail_type ?? (message.group_id == null ? type : 'group');
          if (kind !== type) return false;
          if (!is(message.self_id ?? (message.self as { user_id?: unknown } | undefined)?.user_id, selfId))
            return false;
          if (type === 'group') return is(message.group_id, targetId);
          return is(userId, selfId, targetId) && is(message.target_id, targetId, userId === selfId ? targetId : selfId);
        })
        .slice(-limit)
        .map(({ message, sender, userId }) => {
          const from = getSenderLabel(nickname(sender.card, sender.nickname), userId);
          const { message: content } = message;
          const quoted = Array.isArray(content) ? content.find(segment => segment?.type === 'reply') : undefined;
          const at = oneBotSentAt(message);
          return {
            message_id: identifier(message.message_id),
            // 写到秒：同一分钟里说过同样的话时，分得出是哪一句
            time:
              at === undefined
                ? undefined
                : `${formatTimeLabel(at, Date.now())}:${String(new Date(at).getSeconds()).padStart(2, '0')}`,
            from: from && escapeMarkup(from),
            ...(userId === selfId ? { self: true } : {}),
            reply_to: identifier(quoted?.data?.id),
            text: formatMessageContent(content) || '[空消息]',
          };
        });
      // 放不下时少给的是早的：要核实的多半是最后几条
      return fitEntries(
        recent,
        'latest',
        ({ text }) => text.length,
        (given, maxChars) =>
          JSON.stringify({
            note: given.length < recent.length ? `放不下，更早的 ${recent.length - given.length} 条没给` : undefined,
            count: given.length,
            messages: given.map(({ text, ...message }) => {
              const shown = truncateChars(text, Math.min(RECENT_CHARS, maxChars));
              const left = text.length - shown.length;
              return { ...message, text: left ? `${shown}…[已截断，还剩 ${left} 个字符未展示]` : text };
            }),
          }),
        callCtx.resultMaxTokens,
      );
    },
  });

  // ---- 获取群荣誉信息 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_honor_info',
        description: '获取指定群的荣誉信息（龙王、群聊之火、群聊炽焰、冒尖小春笋、快乐之源）。可传 group_id 跨群查询。',
        parameters: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: ['talkative', 'performer', 'legend', 'strong_newbie', 'emotion', 'all'],
              description:
                '荣誉类型：talkative=龙王, performer=群聊之火, legend=群聊炽焰, strong_newbie=冒尖小春笋, emotion=快乐之源, all=全部。默认 all。',
            },
            ...groupOnly.properties,
          },
          required: [],
        },
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await readTarget(args, callCtx);
      const honorType = (args.type as string | undefined) ?? 'all';
      const data = await callAction(platform, selfId, 'get_group_honor_info', {
        group_id: Number(groupId),
        type: honorType,
      });
      return JSON.stringify(data);
    },
  });

  // ---- 精华消息列表 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_essence_msg_list',
        description:
          '列出群的精华消息（发送人、设精华的人与时间、内容）。可传 group_id 跨群查询；不传则默认当前群。能读哪些群按会话管理的跨会话规则。',
        parameters: groupOnly,
      },
    },
    ...sessionRead,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = resolveGroupTarget(caps, callCtx, args);
      // 精华是那个群里的消息：那个群的会话的取用判定交给 approveFor（同 onebot_get_msg），过了才向实现端取
      await approveGroupRead(sessionManager, callCtx, selfId, groupId);
      const data = await callAction(platform, selfId, 'get_essence_msg_list', { group_id: Number(groupId) });
      const essences = listOf(data, '精华消息列表').map(e => ({
        message_id: identifier(e.message_id),
        sender_id: identifier(e.sender_id),
        sender_nick: nickname(e.sender_nick),
        operator_id: identifier(e.operator_id),
        operator_time: e.operator_time,
        content: formatMessageContent(e.content),
      }));
      return JSON.stringify({ groupId, count: essences.length, essences });
    },
  });

  // ---- 群公告列表 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_notice',
        description:
          '列出群公告（公告 ID、发布人、发布时间、文字与图片张数）。可传 group_id 跨群查询；不传则默认当前群。能读哪些群按会话管理的跨会话规则。',
        parameters: groupOnly,
      },
    },
    ...sessionRead,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = resolveGroupTarget(caps, callCtx, args);
      // 公告是那个群里的内容：取用判定同精华列表
      await approveGroupRead(sessionManager, callCtx, selfId, groupId);
      const data = await callAction(platform, selfId, '_get_group_notice', { group_id: Number(groupId) });
      const notices = listOf(data, '群公告列表').map(n => {
        const message = (n.message ?? {}) as Record<string, unknown>;
        // 图片列表各实现端写在 images 或 image 里（有的两个都写、内容相同）
        const images = message.images ?? message.image;
        return {
          notice_id: identifier(n.notice_id),
          sender_id: identifier(n.sender_id),
          publish_time: n.publish_time,
          text: message.text,
          images: Array.isArray(images) ? images.length : 0,
        };
      });
      return JSON.stringify({ groupId, count: notices.length, notices });
    },
  });

  // ---- 群文件列表 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_files',
        description:
          '列出群文件：不传 folder_id 列根目录，传了列那个文件夹。文件给 file_id、文件名、busid、大小、上传时间与上传人，文件夹给 folder_id、名字与文件数。' +
          '要读某个文件时用 onebot_download_group_file 取进来。可传 group_id 跨群查询；不传则默认当前群。能读哪些群按会话管理的跨会话规则。',
        parameters: {
          type: 'object',
          properties: {
            folder_id: { type: 'string', description: '可选：文件夹 ID（列表里文件夹的 folder_id）。不传则列根目录。' },
            ...groupOnly.properties,
          },
          required: [],
        },
      },
    },
    ...sessionRead,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = resolveGroupTarget(caps, callCtx, args);
      // 群文件是那个群里的内容：取用判定同精华列表
      await approveGroupRead(sessionManager, callCtx, selfId, groupId);
      const folderId = trimArg(args.folder_id);
      const data = (await (folderId
        ? callAction(platform, selfId, 'get_group_files_by_folder', { group_id: Number(groupId), folder_id: folderId })
        : callAction(platform, selfId, 'get_group_root_files', { group_id: Number(groupId) }))) as Record<
        string,
        unknown
      > | null;
      if (!data || typeof data !== 'object' || !('files' in data || 'folders' in data))
        throw new Error('群文件列表的返回格式认不出');
      // 空的列表有的实现端给 null
      const files = listOf(data.files ?? [], '群文件列表').map(f => ({
        file_id: identifier(f.file_id),
        file_name: f.file_name,
        busid: identifier(f.busid),
        file_size: f.file_size,
        upload_time: f.upload_time,
        uploader: identifier(f.uploader),
        uploader_name: nickname(f.uploader_name),
      }));
      const folders = listOf(data.folders ?? [], '群文件夹列表').map(f => ({
        folder_id: identifier(f.folder_id),
        folder_name: f.folder_name,
        total_file_count: f.total_file_count,
      }));
      return JSON.stringify({ groupId, ...(folderId ? { folderId } : {}), files, folders });
    },
  });

  // ---- 取群文件 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_download_group_file',
        description:
          '把一个群文件取成这个会话的附件，交回它的附件地址 ref。之后用 read_uploaded_file(ref) 读内容，或用 file_take 取进本机目录。' +
          'file_id、name 与 busid 取 onebot_get_group_files 列出的。可传 group_id 取别的群的；不传则默认当前群。能取哪些群按会话管理的跨会话规则。',
        parameters: {
          type: 'object',
          properties: {
            file_id: { type: 'string', description: '群文件的 file_id' },
            name: { type: 'string', description: '文件名（列表里的 file_name），附件按它起名、认扩展名' },
            busid: { type: 'number', description: '可选：列表里这个文件的 busid' },
            ...groupOnly.properties,
          },
          required: ['file_id', 'name'],
        },
      },
    },
    ...sessionFetch,
    background: {},
    handler: async (args, callCtx) => {
      const { selfId, groupId } = resolveGroupTarget(caps, callCtx, args);
      if (!args.file_id || !args.name) throw new Error('参数错误：缺少 file_id 或 name');
      // 取用判定同列群文件；取进来的存成当前会话的附件
      await approveGroupRead(sessionManager, callCtx, selfId, groupId);
      const adapter: Partial<AttachmentAdapter> = accountInstance(platform, selfId);
      if (typeof adapter.fetchGroupFile !== 'function') {
        throw new Error(
          `账号 ${selfId} 所在的 OneBot 适配器不能取群文件（fetchGroupFile 不在平台契约内，第三方适配器可不提供）`,
        );
      }
      const name = args.name as string;
      const file = {
        groupId,
        fileId: args.file_id as string,
        ...(args.busid == null ? {} : { busid: args.busid as number }),
        name,
      };
      const ref = await adapter.fetchGroupFile(selfId, callCtx.sessionId, file, callCtx.signal);
      return JSON.stringify({ ref, name });
    },
  });

  // ---- 群禁言名单 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_shut_list',
        description:
          '列出群里当前被禁言的成员与解禁时间（禁言到期的秒级时间戳与剩余秒数）。可传 group_id 跨群查询；不传则默认当前群。',
        parameters: groupOnly,
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await readTarget(args, callCtx);
      const data = await callAction(platform, selfId, 'get_group_shut_list', { group_id: Number(groupId) });
      // 两种回包：QQ 的成员对象（uin、nick、cardName、shutUpTime）与 { user_id, nickname, shut_up_time }；到期时刻都是秒级时间戳。
      // 有的实现端只列没到期的，这里统一只留没到期的
      const now = Math.floor(Date.now() / 1000);
      const members = listOf(data, '禁言名单')
        .map(m => {
          const userId = identifier(m.user_id) ?? identifier(m.uin);
          const until = m.shut_up_time ?? m.shutUpTime;
          if (userId == null || !isFiniteNumber(until)) throw new Error('禁言名单的返回格式认不出');
          return {
            user_id: String(userId),
            nickname: nickname(m.nickname, m.cardName, m.nick) ?? '',
            shut_up_time: until,
            remaining_seconds: until - now,
          };
        })
        .filter(m => m.remaining_seconds > 0);
      return JSON.stringify({ groupId, count: members.length, members });
    },
  });

  // ---- 待处理的加群申请 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_join_requests',
        description:
          '列出群里还没处理的加群申请（申请人与验证信息）。处理用 onebot_approve_join_request。可传 group_id 跨群查询；不传则默认当前群。',
        parameters: groupOnly,
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = await readTarget(args, callCtx);
      // 按群号与「只要没处理的」筛、条数，都写明：有的实现端照这几个参数筛，不认的回全部（各群、处理过的也在），下面再筛一遍
      const data = await callAction(platform, selfId, 'get_group_system_msg', {
        group_id: Number(groupId),
        only_pending: true,
        count: 100,
      });
      // 两种回包：{ join_requests, invited_requests }，与平铺的一个数组。申请人多写在 requester_uin，有的实现端写在 invitor_uin。
      // 平铺的数组不分类型，靠条目写明的入群者（target_uin）认出加群申请：没写的分不出，报返回格式认不出
      const flat = Array.isArray(data);
      const list = flat ? data : (data as Record<string, unknown> | null)?.join_requests;
      const requests = [];
      for (const r of listOf(list, '加群申请列表')) {
        const userId = identifier(r.requester_uin) ?? identifier(r.invitor_uin);
        if (userId == null) throw new Error('加群申请列表的返回格式认不出');
        if (
          identifier(r.group_id)?.toString() !== groupId ||
          r.checked === true ||
          (r.target_uin !== undefined && identifier(r.target_uin)?.toString() !== String(userId))
        )
          continue;
        if (flat && r.target_uin === undefined) throw new Error('加群申请列表的返回格式认不出');
        requests.push({
          request_id: identifier(r.request_id),
          user_id: String(userId),
          nickname: nickname(r.requester_nick) ?? '',
          message: String(r.message ?? ''),
        });
      }
      return JSON.stringify({ groupId, count: requests.length, requests });
    },
  });

  logger.use.info('OneBot 群信息查询工具已注册');
}

// ===== 账号 / 好友 / 群列表查询工具 =====

function registerAccountTools(caps: ToolCaps, bundle: OneBotToolBundle): void {
  const { platform, logger, sessionManager } = caps;
  const { daily, personal } = bundle;
  // ---- 群列表 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_group_list',
        description:
          '获取机器人加入的所有群列表（OneBot v11：get_group_list）。' +
          '支持按群名/群号关键词搜索、分页返回。' +
          '可在任何会话调用（包括私聊），用于查询「我在哪些群」。' +
          PAGE_HINT,
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '可选：按群名或群号子串模糊匹配（不区分大小写）' },
            ...LIST_PARAMS,
          },
          required: [],
        },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: async (args, callCtx) => {
      const { selfId } = resolveAccount(caps, callCtx, args);
      const data = await callAction(platform, selfId, 'get_group_list', {});
      const all = listOf(data, '群列表').map(g => ({
        group_id: identifier(g.group_id),
        group_name: String(g.group_name ?? ''),
        member_count: g.member_count,
        max_member_count: g.max_member_count,
      }));
      const about = { accountTotal: all.length };
      return page(args, callCtx, about, 'groups', all, g => `${g.group_id} ${g.group_name}`);
    },
  });

  // ---- 好友列表 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_friend_list',
        description:
          '获取机器人的好友列表（OneBot v11：get_friend_list）。' +
          '支持按昵称/备注/QQ号关键词搜索、分页返回。' +
          PAGE_HINT,
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '可选：按昵称、备注或 QQ 号子串模糊匹配（不区分大小写）' },
            ...LIST_PARAMS,
          },
          required: [],
        },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: async (args, callCtx) => {
      const { selfId } = resolveAccount(caps, callCtx, args);
      const data = await callAction(platform, selfId, 'get_friend_list', {});
      const all = listOf(data, '好友列表').map(f => ({
        user_id: identifier(f.user_id),
        nickname: nickname(f.nickname) ?? '',
        remark: String(f.remark ?? ''),
      }));
      const about = { accountTotal: all.length };
      return page(args, callCtx, about, 'friends', all, f => `${f.user_id} ${f.nickname} ${f.remark}`);
    },
  });

  // ---- 陌生人 / 任意 QQ 号信息 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_stranger_info',
        description:
          '查询任意 QQ 号的公开资料（OneBot v11：get_stranger_info）。' +
          '不需要对方是好友或同群。常用于私聊会话或跨群查人。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '要查询的 QQ 号' },
            no_cache: { type: 'boolean', description: '是否跳过缓存强制刷新，默认 false' },
            self_id: SELF_ID_PARAM,
          },
          required: ['user_id'],
        },
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { selfId } = resolveAccount(caps, callCtx, args);
      await approveWindow(sessionManager, callCtx, 'read', selfId, 'private', args.user_id as string);
      const data = await callAction(platform, selfId, 'get_stranger_info', {
        user_id: Number(args.user_id),
        no_cache: args.no_cache ?? false,
      });
      return JSON.stringify(data);
    },
  });

  // ---- 机器人自身账号信息 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_login_info',
        description:
          '显式查询当前 OneBot 连接的登录账号信息（QQ 号、昵称）。仅在用户要求核实账号、诊断连接或需要最新平台返回值时使用。',
        parameters: { type: 'object', properties: { self_id: SELF_ID_PARAM }, required: [] },
      },
    },
    policy: { level: 0, confirm: false },
    parallel: true,
    handler: async (args, callCtx) => {
      const { selfId } = resolveAccount(caps, callCtx, args);
      const data = await callAction(platform, selfId, 'get_login_info', {});
      return JSON.stringify(data);
    },
  });

  // ---- 删除好友 ----
  personal.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_delete_friend',
        description:
          '删除指定 QQ 好友。适用于私聊持续骚扰、辱骂、垃圾消息等不希望继续保持好友关系的场景。该接口是 go-cqhttp/NapCat 等 OneBot v11 实现的常见扩展。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '要删除的好友 QQ 号；在私聊中可省略，默认当前对话用户' },
            self_id: SELF_ID_PARAM,
          },
          required: [],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async (args, callCtx) => {
      const argUserId = trimArg(args.user_id);
      const { selfId, current } = resolveAccount(caps, callCtx, args, !argUserId);
      const userId = argUserId || (current?.type === 'private' ? current.targetId : '');
      if (!userId) throw notInRoom(sessionManager, '请提供 user_id，或在要删除的好友私聊中调用此工具');

      await callAction(platform, selfId, 'delete_friend', {
        user_id: Number(userId),
      });
      return `已删除好友 ${userId}`;
    },
  });

  logger.use.info('OneBot 账号 / 好友 / 群列表查询工具已注册');
}

// ===== 特殊交互工具 =====

function registerInteractionTools(caps: ToolCaps, bundle: OneBotToolBundle): void {
  const { platform, logger, sessionManager } = caps;
  const { daily, group } = bundle;
  // ---- 戳一戳 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_poke',
        description: '戳一戳（双击头像效果）。群聊默认戳当前群里指定用户；私聊默认戳对方（user_id 可省）。',
        parameters: {
          type: 'object',
          properties: {
            user_id: {
              type: 'string',
              description: '要戳的用户QQ号。群聊必填；私聊省略则戳当前对话对方。',
            },
            group_id: {
              type: 'string',
              description: '可选：目标群号。群聊省略则使用当前群；如显式传值则跨群操作。',
            },
            self_id: SELF_ID_PARAM,
          },
        },
      },
    },
    ...WINDOW_OPERATE,
    handler: async (args, callCtx) => {
      const { selfId, current, groupId } = groupWindow(caps, callCtx, args);
      const argUserId = trimArg(args.user_id);

      // 1) 群聊场景：显式 group_id 或当前是群会话
      if (groupId) {
        if (!argUserId) {
          throw new Error('群聊戳一戳必须显式提供 user_id（要戳的对象）。');
        }
        await approveWindow(sessionManager, callCtx, 'operate', selfId, 'group', groupId);
        await callFirstSupported(
          platform,
          selfId,
          ['group_poke', 'send_group_poke'],
          { group_id: Number(groupId), user_id: Number(argUserId) },
          callCtx.signal,
        );
        return `已在群 ${groupId} 戳了 ${argUserId} 一下`;
      }

      // 2) 私聊场景：从 user_id 或当前私聊会话对方取目标
      const userId = argUserId || (current?.type === 'private' ? current.targetId : '');
      if (!userId) {
        throw notInRoom(
          sessionManager,
          '无法判断戳一戳目标：当前不在 OneBot 会话内，请显式传入 group_id+user_id 或 user_id。',
        );
      }
      await approveWindow(sessionManager, callCtx, 'operate', selfId, 'private', userId);
      await callFirstSupported(
        platform,
        selfId,
        ['friend_poke', 'send_poke'],
        { user_id: Number(userId) },
        callCtx.signal,
      );
      return `已戳了 ${userId} 一下`;
    },
  });

  // ---- 发送好友赞 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_send_like',
        description:
          '给指定 QQ 用户发送好友赞（每个好友每天最多 10 次）。低成本的社交互动，适用于表达友好、打招呼等场景。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '要赞的用户 QQ 号' },
            times: { type: 'number', description: '赞的次数，默认 1，每天每个好友最多 10 次' },
            self_id: SELF_ID_PARAM,
          },
          required: ['user_id'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async (args, callCtx) => {
      const { selfId } = resolveAccount(caps, callCtx, args);
      const times = Math.min(10, Math.max(1, Math.floor((args.times as number | undefined) ?? 1)));
      await callAction(platform, selfId, 'send_like', {
        user_id: Number(args.user_id),
        times,
      });
      return `已给 ${args.user_id} 发送了 ${times} 次赞`;
    },
  });

  // ---- 群打卡 ----
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_send_group_sign',
        description: '在群聊中打卡签到。可传 group_id 跨群操作。',
        parameters: groupOnly,
      },
    },
    ...WINDOW_OPERATE,
    handler: async (args, callCtx) => {
      const { selfId, groupId } = resolveGroupTarget(caps, callCtx, args);
      await approveWindow(sessionManager, callCtx, 'operate', selfId, 'group', groupId);
      callCtx.signal?.throwIfAborted();
      await callAction(platform, selfId, 'send_group_sign', {
        group_id: Number(groupId),
      });
      return '打卡成功';
    },
  });

  // ---- 表情回应 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_set_msg_emoji_like',
        description:
          '给一条群消息贴表情（表情回应），或取消自己贴的。只有群消息能贴；需要 message_id（来自历史消息或事件）。',
        parameters: {
          type: 'object',
          properties: {
            message_id: { type: 'string', description: '消息 ID' },
            emoji_id: {
              type: 'string',
              description:
                '表情 ID：QQ 表情写它的 ID（消息里 [表情:ID] 中的 ID），Unicode 表情写码点的十进制（如 128077）',
            },
            set: { type: 'boolean', description: 'true = 贴上，false = 取消，默认 true' },
            self_id: SELF_ID_PARAM,
          },
          required: ['message_id', 'emoji_id'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async (args, callCtx) => {
      const { selfId } = resolveAccount(caps, callCtx, args);
      // 开关写明，不靠实现端的缺省
      const set = args.set !== false;
      await callAction(platform, selfId, 'set_msg_emoji_like', {
        message_id: oneBotMessageId(args.message_id as string),
        emoji_id: args.emoji_id,
        set,
      });
      return set
        ? `已给消息 ${args.message_id} 贴上表情 ${args.emoji_id}`
        : `已取消消息 ${args.message_id} 上的表情 ${args.emoji_id}`;
    },
  });

  // ---- 发合并转发 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_send_forward_msg',
        description:
          '自己写一份合并转发（聊天记录）发出，每一条的发送人都是你自己；转别人发过的话、图片或聊天记录用 onebot_forward_single_msg。messages 按先后列出其中各条：每条写纯文字的 content，或写嵌套的 messages' +
          '（这一条是一个合并转发，写法同外层），二选一。传 group_id 发到那个群，传 user_id 发到那个人的私聊；都不传时发到当前会话。',
        parameters: {
          type: 'object',
          properties: {
            messages: {
              type: 'array',
              description: '合并转发里的各条，按先后排',
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string', description: '这一条的文字，按纯文字发出' },
                  messages: {
                    type: 'array',
                    items: { type: 'object' },
                    description: '嵌套的合并转发，写法同外层 messages；与 content 二选一',
                  },
                },
              },
            },
            group_id: { type: 'string', description: '可选：发到这个群。' },
            user_id: { type: 'string', description: '可选：发到这个 QQ 号的私聊。' },
            self_id: SELF_ID_PARAM,
          },
          required: ['messages'],
        },
      },
    },
    ...WINDOW_OPERATE,
    handler: async (args, callCtx) => {
      const { selfId, type, targetId } = sendTarget(caps, callCtx, args);
      // 发送人是账号与实例记下的它的昵称：各实现端对没写名字的节点各有缺省，这里写明。节点在交判定之前校验：写错的直接报错，
      // 不为它出卡
      const nickname =
        accountInstance(platform, selfId)
          .getConnections()
          .find(c => c.selfId === selfId && c.selfNickname)?.selfNickname ?? selfId;
      const messages = forwardNodes(args.messages, { userId: selfId, nickname });
      await approveWindow(sessionManager, callCtx, 'operate', selfId, type, targetId);
      callCtx.signal?.throwIfAborted();
      const group = type === 'group';
      const data = await callAction(
        platform,
        selfId,
        group ? 'send_group_forward_msg' : 'send_private_forward_msg',
        group ? { group_id: Number(targetId), messages } : { user_id: Number(targetId), messages },
      );
      return withMessageId(group ? `已在群 ${targetId} 发出合并转发` : `已在与 ${targetId} 的私聊里发出合并转发`, data);
    },
  });

  // ---- 原样转发一条已有的消息 ----
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_forward_single_msg',
        description:
          '把一条已有的消息原样转发到别处，同在 QQ 里点「转发」。别人让你把谁的话、图片或聊天记录转给谁时用它，不要自己抄成文字。' +
          '聊天记录里的发送人、图片与条数照原来的；单独一条转出去显示为你发的，看不出原来是谁说的，要对方知道就另说一句。你自己在私聊里发的转不了，重新发一次。' +
          '转哪条，message_id 与 forward_id 写一个。传 group_id 转到那个群，传 user_id 转到那个人的私聊；都不传时转到当前会话。',
        parameters: {
          type: 'object',
          properties: {
            forward_id: {
              type: 'string',
              description: '要转的是一份聊天记录时写它：<forward id="..."> 里的 id，转的是带着它的那条消息',
            },
            message_id: {
              type: 'string',
              description: '要转的消息的 ID：引用标记里的 id，或历史里那条的 messageId',
            },
            group_id: { type: 'string', description: '可选：转到这个群。' },
            user_id: { type: 'string', description: '可选：转到这个 QQ 号的私聊。' },
            self_id: SELF_ID_PARAM,
          },
          required: [],
        },
      },
    },
    policy: WINDOW_OPERATE.policy,
    touches: ['session:read', 'session:operate'],
    handler: async (args, callCtx) => {
      const messageArg = trimArg(args.message_id);
      const forwardId = trimArg(args.forward_id);
      if (!messageArg === !forwardId) throw new Error('参数错误：message_id 与 forward_id 要写一个，只写一个');
      const { selfId, type, targetId } = sendTarget(caps, callCtx, args);
      const { messageId, access } = messageArg
        ? { messageId: messageArg, ...(await locateMessage(caps, callCtx, selfId, messageArg)) }
        : await carrierOf(caps, callCtx, selfId, forwardId as string);
      // 两项一起交：转到别处照范围外的操作确认；消息在范围外的会话里时等于把那里的话拿出来给人看，要 owner 批
      const verdict = await callCtx.approveFor([
        access.ok && !access.inRange ? { ...access, ask: t('askForwardOut') } : access,
        accessOf(
          sessionManager,
          callCtx.sessionId,
          { platform: 'onebot', selfId, type, targetId, multiParty: type === 'group' },
          'operate',
        ),
      ]);
      if (!verdict.ok) throw new Error(toSource(verdict.reason));
      callCtx.signal?.throwIfAborted();
      const message = { message_id: oneBotMessageId(messageId) };
      const group = type === 'group';
      // 只写一个目标：NapCat 的两个动作是同一份实现，写了 user_id 就转到私聊
      const data = await callAction(
        platform,
        selfId,
        group ? 'forward_group_single_msg' : 'forward_friend_single_msg',
        group ? { ...message, group_id: Number(targetId) } : { ...message, user_id: Number(targetId) },
      );
      return withMessageId(
        `已把消息 ${messageId} 原样转发到${group ? `群 ${targetId}` : `与 ${targetId} 的私聊`}`,
        data,
      );
    },
  });

  logger.use.info('OneBot 特殊交互工具已注册');
}

/** 平台专属历史工具：查历史服务 + 平台适配器与会话管理定账号、找会话 */
type HistoryToolCaps = ToolCaps & Pick<Caps, 'sessionHistory'>;

interface OneBotSessionHistoryConfig {
  maxLimit: number;
  defaultLimit: number;
}

function resolveSessionTarget(caps: TargetCaps, callCtx: ToolCallContext, args: Record<string, unknown>) {
  const targetType = args.target_type as 'group' | 'private';
  const targetId = (args.target_id as string).trim();
  if (!targetId) throw new Error('target_id 不能为空');
  const { selfId } = resolveAccount(caps, callCtx, args);
  return { targetType, targetId, selfId } as const;
}

function registerSessionHistoryTools(
  caps: HistoryToolCaps,
  bundle: OneBotToolBundle,
  { maxLimit, defaultLimit }: OneBotSessionHistoryConfig,
): void {
  const { logger, sessionHistory, sessionManager } = caps;
  const { daily } = bundle;
  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_resolve_session_id',
        description:
          '按 OneBot 群号或 QQ 号查这个群或私聊的会话 ID（会话 ID 由系统给，不能按群号自己拼）。只查已有的会话：那里还没有会话时报错（会话在机器人收到那里的消息或通知时才建）。不读取历史。',
        parameters: {
          type: 'object',
          properties: {
            target_type: {
              type: 'string',
              enum: ['group', 'private'],
              description: 'group = 群聊，private = 私聊',
            },
            target_id: { type: 'string', description: '群号或 QQ 号' },
            self_id: SELF_ID_PARAM,
          },
          required: ['target_type', 'target_id'],
          additionalProperties: false,
        },
      },
    },
    ...WINDOW_READ,
    handler: async (args, callCtx) => {
      const { targetType, targetId, selfId } = resolveSessionTarget(caps, callCtx, args);
      await approveWindow(sessionManager, callCtx, 'read', selfId, targetType, targetId);
      return JSON.stringify({
        ok: true,
        sessionId: findRoomId(sessionManager, selfId, targetType, targetId),
        selfId,
        targetType,
        targetId,
      });
    },
  });

  daily.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_get_session_history',
        description: [
          '按 QQ 群号或 QQ 号读取对应 OneBot 会话最近若干条历史消息。',
          '适用场景：用户明确要求你回忆某个群/私聊最近说过什么，或需要核实另一个 OneBot 会话的原文上下文。',
          '截短了的一条带 at、total、to：用 session_read_message 带上结果的 sessionId 与它的 at，from 写它的 to，接着看后面的。',
          '能读哪些会话按会话管理的跨会话规则；如需语义搜索历史，请优先使用 memory_recall。',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            target_type: {
              type: 'string',
              enum: ['group', 'private'],
              description: 'group = 群聊（target_id 为群号），private = 私聊（target_id 为 QQ 号）',
            },
            target_id: { type: 'string', description: '群号或 QQ 号' },
            limit: {
              type: 'number',
              description: `读取最近多少条，默认 ${defaultLimit}，最多 ${maxLimit}`,
            },
            self_id: SELF_ID_PARAM,
          },
          required: ['target_type', 'target_id'],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 'owner', inScope: 1, confirm: false },
    touches: ['session:read'],
    parallel: true,
    handler: async (args, callCtx) => {
      const { targetType, targetId, selfId } = resolveSessionTarget(caps, callCtx, args);

      if (!sessionHistory.present) throw new Error('没有会话历史服务，请启用 @aalis/plugin-tool-session');
      const history = sessionHistory.use;

      const limit = Math.max(1, Math.min(maxLimit, Math.floor((args.limit as number | undefined) || defaultLimit)));
      const sessionId = findRoomId(sessionManager, selfId, targetType, targetId);

      let result: SessionHistoryReadResult;
      try {
        // 能不能读由 session-history 服务按会话管理的规则判。
        // includeArchived 故意不暴露：archived 是 memory 内部细节，被 summary 替代的老消息
        // 默认就不该再翻原文（会与 summary 内容双重计费）。如需查阅久远的记录，应另写一个独立工具。
        result = await history.getHistory({ sessionId, limit }, callCtx);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.use.warn(`onebot_get_session_history 失败 (${sessionId}): ${message}`);
        throw new Error(`读取 OneBot 会话历史失败：${message}`);
      }
      if ('error' in result) throw new Error(result.error);
      return JSON.stringify({
        ...result,
        sessionId,
        selfId,
        targetType,
        targetId,
      });
    },
  });

  logger.use.info('OneBot 会话历史工具已注册');
}

// ===== 请求处理工具（好友申请 / 群请求）=====

/** 能处理好友申请与群请求的 OneBot 适配器（非标准扩展，不在平台契约内）：申请按收到它的账号与申请类型认 */
type RequestAdapter = PlatformAdapter & {
  handleFriendRequest(selfId: string, userId: string, approve: boolean, remark?: string): Promise<string>;
  handleGroupRequest(
    selfId: string,
    subType: 'add' | 'invite',
    userId: string,
    groupId: string,
    approve: boolean,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<string>;
};

function registerRequestTools(caps: ToolCaps, bundle: OneBotToolBundle): void {
  const { platform, logger, sessionManager } = caps;
  const { group, personal } = bundle;
  /**
   * 处理申请的账号与 OneBot 适配器：申请挂在收到它的实例上，按当前会话记下的（或 self_id 写明的）账号找实例。
   * 申请的通知注入在收到它的账号的会话里，在那里调用即落到对的实例与账号
   */
  function requestHandler(
    callCtx: ToolCallContext,
    args: Record<string, unknown>,
  ): { selfId: string; adapter: RequestAdapter } {
    const { selfId } = resolveAccount(caps, callCtx, args);
    const adapter: Partial<RequestAdapter> = accountInstance(platform, selfId);
    if (typeof adapter.handleFriendRequest !== 'function' || typeof adapter.handleGroupRequest !== 'function') {
      throw new Error(
        `账号 ${selfId} 所在的 OneBot 适配器不支持处理申请（handleFriendRequest、handleGroupRequest 不在平台契约内，第三方适配器可不提供）`,
      );
    }
    return { selfId, adapter: adapter as RequestAdapter };
  }

  /** 两个群请求工具各认自己的申请类型：用审批加群申请的工具批不了入群邀请，反之亦然 */
  const handleGroupRequest =
    (subType: 'add' | 'invite') => async (args: Record<string, unknown>, callCtx: ToolCallContext) => {
      const { selfId, adapter } = requestHandler(callCtx, args);
      // 审批加群申请是对那个群做群管，按操作交判定；入群邀请是机器人账号自己的事，不对哪个会话做事
      if (subType === 'add') {
        await approveWindow(sessionManager, callCtx, 'operate', selfId, 'group', args.group_id as string);
      }
      callCtx.signal?.throwIfAborted();
      return adapter.handleGroupRequest(
        selfId,
        subType,
        args.user_id as string,
        args.group_id as string,
        args.approve as boolean,
        args.reason as string | undefined,
        callCtx.signal,
      );
    };

  personal.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_handle_friend_request',
        description: '处理 QQ 好友申请（别人加 bot 为好友），同意或拒绝。仅在收到好友申请通知后才有效。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '发起好友申请的用户 QQ 号' },
            approve: { type: 'boolean', description: 'true = 同意，false = 拒绝' },
            remark: { type: 'string', description: '同意后添加的备注（可选）' },
            self_id: SELF_ID_PARAM,
          },
          required: ['user_id', 'approve'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async (args, callCtx) => {
      const { selfId, adapter } = requestHandler(callCtx, args);
      return adapter.handleFriendRequest(
        selfId,
        args.user_id as string,
        args.approve as boolean,
        args.remark as string | undefined,
      );
    },
  });

  // 群相关请求拆成两个工具，对应 OneBot v11 set_group_add_request 的两种 sub_type：
  // - approve_join_request: sub_type=add 「别人申请加入 bot 管理的群」 → 群务
  // - handle_group_invite:  sub_type=invite 「别人邀请 bot 加入群」 → 个人/私聊
  // 底层共用同一个适配器方法，各自把要处理的申请类型交给它，类型不符就报错。
  group.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_approve_join_request',
        description:
          '审批「有人申请加入 bot 管理的群」的入群请求（OneBot v11 set_group_add_request, sub_type=add）。同意或拒绝。收到通知的加群申请与 onebot_get_group_join_requests 列出的都能处理。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '申请加群的用户 QQ 号' },
            group_id: { type: 'string', description: '相关群号' },
            approve: { type: 'boolean', description: 'true = 同意加群，false = 拒绝' },
            reason: { type: 'string', description: '拒绝理由（拒绝时有效，可选）' },
            self_id: SELF_ID_PARAM,
          },
          required: ['user_id', 'group_id', 'approve'],
        },
      },
    },
    ...GROUP_ADMIN,
    handler: handleGroupRequest('add'),
  });

  personal.register({
    definition: {
      type: 'function',
      function: {
        name: 'onebot_handle_group_invite',
        description:
          '处理「别人邀请 bot 加入某个群」的邀请（OneBot v11 set_group_add_request, sub_type=invite）。同意 = 接受加群；拒绝 = 不入群。邀请人与群号照入群邀请通知里写的。',
        parameters: {
          type: 'object',
          properties: {
            user_id: { type: 'string', description: '邀请发起人的 QQ 号' },
            group_id: { type: 'string', description: '被邀请加入的群号' },
            approve: { type: 'boolean', description: 'true = 接受邀请并加入群，false = 拒绝' },
            reason: { type: 'string', description: '拒绝理由（拒绝时有效，可选）' },
            self_id: SELF_ID_PARAM,
          },
          required: ['user_id', 'group_id', 'approve'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: handleGroupRequest('invite'),
  });

  logger.use.info('OneBot 请求处理工具已注册');
}
