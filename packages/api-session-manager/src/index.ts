// ----- 会话管理服务接口（types + 描述符 + 事件 augmentation）-----
//
// 该包是会话管理的契约边界：类型、运行时描述符
// `sessionManager`，以及 session:* 事件 augmentation。
// 下游应 `import { sessionManager } from '@aalis/api-session-manager'`
// 写入 uses；不要依赖 impl 包，以免工作区依赖与编译循环。

import type {} from '@aalis/api-contributions'; // declaration merging 锚点（下方 ContributionPointMap 增强）
import type {} from '@aalis/api-events'; // declaration merging 锚点（下方 EventMap 增强）
import { defineService, type ServiceSelection } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import type { FromTurn, IncomingMessage } from '@aalis/schema-message';
import { t } from './texts.js';

/**
 * 会话种类：task 为子会话；room 为有出生平台的根会话（IM 房间，含 owner 自己的私聊）；其余为 owner
 * （owner 在 WebUI 与终端的会话，以及 `mcp-server`、工作流的锚会话等没有出生平台的根会话）。
 * 会话列表的分区、设置项的 appliesTo 与会话协议的会话种类都按它。与审批无关：出不出审批卡按这一轮从哪里来，
 * 不按会话种类
 */
export type SessionKind = 'owner' | 'room' | 'task';

/** 会话种类：有父会话为 task，有出生平台为 room，其余为 owner */
export function sessionKind(session: Pick<SessionInfo, 'parentId' | 'originPlatform'>): SessionKind {
  if (session.parentId) return 'task';
  return session.originPlatform === undefined ? 'owner' : 'room';
}

/** 场所按哪种会话算（如会话设置的场所层适用哪些项）：窗口按房间，工作区按 owner 的会话 */
export function placeKind(place: Pick<SessionPlace, 'kind'>): SessionKind {
  return place.kind === 'window' ? 'room' : 'owner';
}

/**
 * 场所：会话长期所在的地方，每个会话恰好一个，子会话取根会话的。场所管归属与插件按场所存的数据（如设置），也划出取别的会话的
 * 范围：同一个场所的会话互相在范围内（见 {@link SessionManagerService.canAccess}）
 */
export interface SessionPlace {
  /** window：IM 的群与私聊（含 owner 自己的）；workspace：本机的工作区（默认工作区、项目工作区） */
  kind: 'window' | 'workspace';
  /**
   * 场所键：窗口为 `平台:类型:目标`（api-gateway 的 windowKey，不含机器人账号）；工作区为 `workspace:<id>`
   * （id 是建工作区时随机生成的固定编号，不由路径算），默认工作区为 `workspace:default`
   */
  key: string;
}

/** 场所记录对外的样子：显示名、插件的扩展元数据与附加目录。工作区的目录经 {@link WorkspaceInfo} 取 */
export interface PlaceInfo extends SessionPlace {
  /**
   * 显示名：窗口取群名或对方昵称，随消息更新；项目工作区默认取文件夹名，允许重名；默认工作区没有。
   * 显示经 {@link placeLabel}
   */
  name?: string;
  /** 扩展元数据（供插件自由使用，与 {@link SessionInfo.metadata} 同一写法）：随场所记录落盘、随取消登记删除，经 updatePlace 改 */
  metadata?: Record<string, unknown>;
  /** 附加可写目录（真实路径，由调用方校验）：这个场所里的会话共用，没有时不写。只经 setExtraRoots 改 */
  extraRoots?: string[];
}

/** 场所的显示名：没有名字时为「默认工作区」（文字对象，按读者语言显示；交给模型的取它的 source） */
export function placeLabel(place: Pick<PlaceInfo, 'name'>): string | TextRef {
  return place.name ?? t('defaultWorkspace');
}

/** 工作区：默认工作区的 id 为 default，没有名字（显示经 {@link placeLabel}）。目录在不在由用到它的一方在用时检查，不存储 */
export interface WorkspaceInfo {
  id: string;
  name?: string;
  /** 目录的真实路径：只有项目工作区带 */
  root?: string;
  /**
   * 正在取消登记（从 removeWorkspace 开始到它落定）时为 true，其余时候不带：这期间照样列出，在它里面建根会话、再取消登记它、
   * 再登记它的目录都被拒
   */
  unregistering?: true;
}

/** IM 房间的聊天窗口：建档时记下，之后不变 */
export interface OriginChat {
  /** 平台类型名 */
  type: string;
  /** 多方标记：建档时按适配器的声明记下，之后不随声明改动。安全判断只认它，不认类型名 */
  multiParty: boolean;
  /** 机器人账号：找或建时地址里给了才有 */
  selfId?: string;
  /** 目标：多方为窗口 id（群号），一对一为对端账号；与窗口键第三段同口径 */
  targetId: string;
}

/**
 * IM 房间的地址：平台名，与聊天窗口里的机器人账号、类型名、目标。房间按它找（findRoom）、按它找或建（openRoom），不看会话 id
 */
export type RoomAddress = { platform: string } & Pick<OriginChat, 'selfId' | 'type' | 'targetId'>;

/**
 * IM 房间记下的地址：有出生平台与聊天窗口的根会话才有。子会话没有（子会话没有窗口，不按根会话推），会话不在表里、记录没有聊天
 * 窗口时也没有
 */
export function roomAddressOf(session: SessionInfo | undefined): RoomAddress | undefined {
  const chat = session?.originChat;
  if (!session || session.parentId || session.originPlatform === undefined || !chat) return undefined;
  const { type, selfId, targetId } = chat;
  return { platform: session.originPlatform, ...(selfId === undefined ? {} : { selfId }), type, targetId };
}

/**
 * 房间地址的键：各项都相同的地址才是同一个键（没给账号的与账号为空串的不是同一个）。按地址找房间、按聊天窗口记东西时作 Map 的
 * 键，与 findRoom 认的同一个地址同一口径
 */
export function roomKey({ platform, selfId, type, targetId }: RoomAddress): string {
  return JSON.stringify([platform, selfId ?? null, type, targetId]);
}

/**
 * 会话信息
 *
 * 代表一个独立的对话会话，可拥有独立配置和树形层级关系：派子代理时建它的子会话。
 *
 * 会话之间的差别一律按字段判（出生平台、聊天窗口、创建来源、所属工作区），不按会话 id 的写法，也不靠 id 里有没有
 * 冒号：这些字段在建档时记下，子会话不带，按根会话取（{@link rootSessionOf}）
 */
export interface SessionInfo {
  /** 会话唯一标识 */
  id: string;
  /**
   * 会话显示名称：建会话时给的，IM 房间取群名或对方昵称（取不到时不取名，之后的入站补上）。没取名的没有，
   * 显示经 {@link sessionLabel}
   */
  name?: string;
  /** 自动生成的会话标题（AI 总结，或父会话指定） */
  title?: string;
  /** 父会话 ID（根会话为 undefined） */
  parentId?: string;
  /** 子会话 ID 列表 */
  children: string[];
  /**
   * 会话状态。回合开始翻 active；最后一轮结束时仍为 active 的（根会话与子会话一样）按这一轮的结局收口：出错为 error，
   * 其余为 completed，被停下、被打断的从 {@link lastTurn} 看出
   */
  status: 'active' | 'waiting' | 'completed' | 'error' | 'archived';
  /** 创建时间戳 */
  createdAt: number;
  /** 最后更新时间戳 */
  updatedAt: number;
  /**
   * 创建来源：建这个会话的审批面的登记名（api-approval 的 registerSurface，如 webui）。只有会话服务的
   * session/create 经 createSession 的专用参数（{@link SessionCreation}）在建档时写；不收调用方经会话字段传值
   */
  createdFrom?: string;
  /** 父会话传入的指令/上下文（创建子会话时由父会话填写） */
  inputContext?: string;
  /** 最近一轮交回的结果摘要（子会话完成后填充，用于向父会话汇报），新一轮开始时去掉 */
  result?: string;
  /** 扩展元数据（供插件自由使用） */
  metadata?: Record<string, unknown>;
  /** 会话种类（{@link sessionKind}），由 session-manager 按 parentId 与出生平台推出，不收调用方传值 */
  kind: SessionKind;
  /**
   * id 由会话管理给（openRoom 与 createSession 建的：IM 房间、新建的根会话、子会话）的为 true，建档时写，之后不变；按调用方给的
   * id 建档的（ensureSession）没有。删掉之后算不算删过只据它定（{@link SessionManagerService.isRetired}），没有它的记录不算。
   * 不收调用方传值
   */
  idGenerated?: boolean;
  /**
   * 出生平台：IM 房间建档时（openRoom）记下，之后不变。只有有出生平台的根会话带（与 {@link originChat} 同时记下），
   * 读方不从会话 id 推；不收调用方传值
   */
  originPlatform?: string;
  /** 聊天窗口：与出生平台同时记下，只有 IM 房间的根会话带。不收调用方传值 */
  originChat?: OriginChat;
  /**
   * 所属工作区的 id（不带 `workspace:` 前缀）；缺省即默认工作区。只有根会话带，只在建档时经 {@link SessionCreation} 写
   */
  workspace?: string;
  /**
   * 当前目录（真实路径）：每个会话各带一份，没有值时为场所的主目录；子会话建时取父会话此刻的值。只经 setCurrentDir 改
   */
  currentDir?: string;
  /**
   * 有出生平台的房间：接管它的平台适配器的插件实例 id（api-platform 的 `resolvePlatformBySession`）。
   * 只供会话列表按实例分组，路由不读它；还没有适配器认领的为 undefined，下一条真人入站时补记，记下后不再重算。
   * 不收调用方传值
   */
  originInstance?: string;
  /** 她最近一次开口的时间：回合结局为 replied 时由 session-manager 写入。不收调用方传值 */
  lastReplyAt?: number;
  /**
   * 最近结束的一轮：结局（取值同 api-agent 的 agent:turn:after；被拦下、没有结局的一轮记为 silent，上一轮以 aborted、interrupted
   * 结束的不改）、结束时间，结局为 error 或 interrupted 时带 agent 给的一句原因（字符串或文字对象，交给模型的取 source）。结局为 interrupted 时另带
   * origin：这一轮的事实（由这一轮的输入经 api-authority 的 originTurnOf 拼出：平台、发言者、人、来源与发起它的那一轮），续做的
   * 一轮据此按这一轮算。每一轮结束时由 session-manager 写入，不收调用方传值
   */
  lastTurn?: {
    outcome: 'replied' | 'silent' | 'aborted' | 'interrupted' | 'error';
    endedAt: number;
    error?: string | TextRef;
    origin?: FromTurn;
  };
  /** 这个会话自己的模型调用累计的输入与输出 token（api-llm 的 llm:usage），不含子会话。由 session-manager 累加，不收调用方传值 */
  tokens?: { input: number; output: number };
  /**
   * 最近一次清成消息历史（memory:clear）的时刻，没清过的没有。发送时间比它早的不再往历史里补（见
   * {@link SessionManagerService.betweenClears}）。由 session-manager 写入，不收调用方传值
   */
  historyClearedAt?: number;
}

/**
 * 会话的显示名称：没取名时根会话为「会话 <建档时间>」、子会话为「子会话 <建档时间>」（文字对象，按读者语言显示；
 * 交给模型的取它的 source）。标题另算，读者按「标题，没有时用它」取
 */
export function sessionLabel(session: Pick<SessionInfo, 'name' | 'parentId' | 'createdAt'>): string | TextRef {
  if (session.name !== undefined) return session.name;
  return session.parentId ? t('subtaskName', { t: session.createdAt }) : t('sessionName', { t: session.createdAt });
}

/**
 * 建会话时调用方能给的字段，只有这几个：会话的其余字段由会话管理推出或写入。标题与任务指令只认同名字段，metadata 原样存下、
 * 不当成这些字段读
 */
export type NewSessionFields = Partial<
  Pick<SessionInfo, 'name' | 'title' | 'parentId' | 'status' | 'inputContext' | 'metadata'>
>;

/**
 * 建档专用的参数：只在建档时生效，不并进 {@link NewSessionFields}。只有会话服务（owner 连接的 session/create）传
 */
export interface SessionCreation {
  /** 创建来源：建这个会话的审批面的登记名 */
  createdFrom: string;
  /** 所属工作区的 id：须是已有的工作区；不带（或带 default）即默认工作区 */
  workspace?: string;
}

/**
 * 会话树的根会话：沿父会话上溯；会话不在表里或某一级父会话不在表里时为 undefined
 */
export function rootSessionOf(
  info: SessionInfo | undefined,
  lookup: (id: string) => SessionInfo | undefined,
): SessionInfo | undefined {
  let session = info;
  while (session?.parentId) session = lookup(session.parentId);
  return session;
}

/**
 * 会话树里各会话的 id：根会话与它下面各级子会话。会话管理不在、会话不在会话表里或父会话链断了时只有它自己
 */
export function sessionTreeOf(
  sessionId: string,
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>,
): string[] {
  if (!sessionManager.present) return [sessionId];
  const sm = sessionManager.use;
  const root = rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id));
  if (!root) return [sessionId];
  const tree = [root];
  for (const { children } of tree) tree.push(...children.flatMap(id => sm.getSession(id) ?? []));
  return tree.map(session => session.id);
}

/** 没有聊天窗口的会话（WebUI、终端与项目会话）在「平台:类型」里的类型 */
export const SURFACE_TYPE = 'private';

/**
 * 会话的「平台:类型」，子会话取根会话的：IM 房间取出生平台与聊天窗口的类型（onebot:group），owner 的面取创建来源与
 * {@link SURFACE_TYPE}（webui:private）。判不出的没有：不在会话表里、父会话链断了、按 id 兜底建档的空记录、有出生平台却没有聊天窗口
 */
export function sessionTypeOf(
  info: SessionInfo | undefined,
  lookup: (id: string) => SessionInfo | undefined,
): string | undefined {
  const root = rootSessionOf(info, lookup);
  if (root?.originPlatform !== undefined) {
    return root.originChat && `${root.originPlatform}:${root.originChat.type}`;
  }
  return root?.createdFrom === undefined ? undefined : `${root.createdFrom}:${SURFACE_TYPE}`;
}

/**
 * 会话所在的聊天窗口：根会话建档时记下的（子会话取根会话的）。会话管理缺席、会话不在表里或根会话没有聊天窗口时没有
 */
export function originChatOf(
  sessionId: string,
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>,
): OriginChat | undefined {
  if (!sessionManager.present) return undefined;
  const sm = sessionManager.use;
  return rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id))?.originChat;
}

/**
 * 根会话是不是按 id 兜底建档留下的空记录：没有出生平台与创建来源（不在表里的父会话上开子会话、在会话表里没有的会话上
 * 写设置时建出）。对根会话问
 */
export function isUnfiled(session: Pick<SessionInfo, 'originPlatform' | 'createdFrom'>): boolean {
  return session.originPlatform === undefined && session.createdFrom === undefined;
}

/**
 * 房间类别：这个会话的受众里有谁。owner-only 是受众只有 owner 的会话，room 是受众里有别人的，internal 是没有受众的内部会话
 * 与判不出的。用在按受众定的行为上，如网关对受众只有 owner 的会话跳过触发与流控、摘要模板、检查点的默认范围、发送者前缀
 */
export type RoomClass = 'owner-only' | 'room' | 'internal';

/**
 * 按会话字段判房间类别，子会话取根会话的：有出生平台的，聊天窗口为多方的是 room，一对一而对端是 owner 身份的是
 * owner-only，其余一对一是 room（只认多方标记，不认类型名）；没有出生平台、带创建来源的是 owner-only；其余（不在会话表里的、
 * 按 id 建档的、MCP 服务端、工作流与定时任务的会话）一律 internal，失败关闭。isOwner 由调用方传入（如 authority 的 owner 判定）
 */
export function roomClass(
  info: SessionInfo | undefined,
  lookup: (id: string) => SessionInfo | undefined,
  isOwner: (platform: string, userId: string) => boolean,
): RoomClass {
  const root = rootSessionOf(info, lookup);
  if (root?.originPlatform !== undefined) {
    const chat = root.originChat;
    return chat && !chat.multiParty && isOwner(root.originPlatform, chat.targetId) ? 'owner-only' : 'room';
  }
  return root?.createdFrom !== undefined ? 'owner-only' : 'internal';
}

/**
 * 这条入站是不是从别的平台发进房间的（owner 从 WebUI 往群里插话）：入口平台与房间（子会话取根会话）的出生平台不同。触发插件
 * 与流控对它直接放行。会话管理缺席、房间没有出生平台时判不出，按否
 */
export function fromElsewhere(
  message: Pick<IncomingMessage, 'sessionId' | 'platform'>,
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>,
): boolean {
  if (!sessionManager.present) return false;
  const sm = sessionManager.use;
  const room = rootSessionOf(sm.getSession(message.sessionId), id => sm.getSession(id));
  return room?.originPlatform !== undefined && room.originPlatform !== message.platform;
}

/** 对别的会话做的事：读它的东西（历史、媒体、资料），或对它做操作（往里送消息、对那个聊天窗口做群管、公告等） */
export type AccessAction = 'read' | 'operate';

/**
 * 一个聊天窗口的地址：平台名、机器人账号、类型名、目标（群号或对端账号）与多方标记。会话表里没有这个窗口时也判得出（按群号操作
 * 一个从没聊过的群）；多方标记由给地址的一方按适配器的声明给
 */
export type ChatAddress = RoomAddress & Pick<OriginChat, 'multiParty'>;

/** 要判的目标：会话 id，或聊天窗口的地址 */
export type AccessTarget = string | ChatAddress;

/**
 * 对别的会话做一件事的判定（{@link SessionManagerService.canAccess}）：判得出来历的，答在不在范围内与被动的取法（自动发生、
 * 不是有人要的，只对读）能不能取（passive）；判不出的拒绝，带一句原因，交给模型的取它的 source。范围外的不是拒，谁能做由门槛管
 */
export type AccessVerdict = { ok: true; inRange: boolean; passive: boolean } | { ok: false; reason: TextRef };

/** 判不出会话的来历时的原因：会话管理不在、会话不在会话表里或判不出窗口。包装函数与会话管理的实现共用 */
export const ACCESS_UNKNOWN = t('accessUnknown');

/**
 * 对别的会话做一件事：消费方一律调它，不直接调方法、不各写退路。会话管理在时转调 {@link SessionManagerService.canAccess}；
 * 不在时同一会话 id 在范围内，别的会话 id 判不出，聊天地址在范围外（判不出当前会话在哪个窗口）
 */
export function accessOf(
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>,
  currentId: string,
  target: AccessTarget,
  action: AccessAction,
): AccessVerdict {
  if (sessionManager.present) return sessionManager.use.canAccess(currentId, target, action);
  if (typeof target !== 'string') return { ok: true, inRange: false, passive: false };
  return currentId === target
    ? { ok: true, inRange: true, passive: action === 'read' }
    : { ok: false, reason: ACCESS_UNKNOWN };
}

/** 工具参数 `sessions` 的声明：一次搜很多会话的工具用它写明搜哪些，写法由 {@link sessionsToSearch} 认 */
export const SESSIONS_PARAM = {
  type: 'array',
  items: { type: 'string' },
  description:
    '搜哪些会话，可以写几项：auto 是能读到的会话（不写就按它），current 是本会话（连同派出它的与它派出的），' +
    '「平台:类型」（如 onebot:private）是这一类，会话 ID 是那一个，* 是全部。点到能读到的之外要人批',
} as const;

/** 一次搜很多会话时搜哪些（{@link sessionsToSearch}） */
export interface SessionSearch {
  /** 交给工具调用上下文的 approveFor：点名的各会话的判定；只搜 auto 与 current 时为空，写了 `*` 的总有一项在范围外 */
  judgments: AccessVerdict[];
  /** 写了 `*`：判不出来历的来源留不留由搜的一方定 */
  all: boolean;
  /** 这个会话搜不搜：点名的，或判得出来历、在范围内（写了 `*` 时不看范围）的 */
  includes(sessionId: string): boolean;
}

/**
 * 一次搜很多会话的工具按参数 `sessions`（{@link SESSIONS_PARAM}）定搜哪些，不写或是空列表按 auto。与读单个会话同一条规则：
 * 交判定（judgments）过守卫，全在范围内的照搜，点到范围外的要人批，批了才搜。写了会话表里没有的会话或类型时交回 error，不当成
 * 什么都没搜到
 */
export function sessionsToSearch(
  sessionManager: Pick<ServiceSelection<SessionManagerService>, 'present' | 'use'>,
  currentId: string,
  names: readonly string[] | undefined,
): SessionSearch | { error: string } {
  const wanted = new Set(names?.length ? names : ['auto']);
  const all = wanted.delete('*');
  const others = wanted.delete('auto') || all;
  const named = new Set(wanted.delete('current') ? sessionTreeOf(currentId, sessionManager) : []);
  const judgments: AccessVerdict[] = all ? [{ ok: true, inRange: false, passive: false }] : [];
  if (wanted.size > 0) {
    const sm = sessionManager.present ? sessionManager.use : undefined;
    const byType = new Map<string, string[]>();
    for (const session of sm?.listSessions() ?? []) {
      const type = sessionTypeOf(session, id => sm?.getSession(id));
      if (type === undefined) continue;
      const ids = byType.get(type);
      if (ids) ids.push(session.id);
      else byType.set(type, [session.id]);
    }
    for (const name of wanted) {
      const ids = byType.get(name) ?? (name === currentId || sm?.getSession(name) ? [name] : undefined);
      if (!ids) {
        const types = [...byType.keys()].sort().join('、') || '无';
        return {
          error: `会话表里没有「${name}」：sessions 写 auto、current、*、会话 ID 或一类会话（现有的类：${types}）`,
        };
      }
      for (const id of ids) {
        named.add(id);
        judgments.push(accessOf(sessionManager, currentId, id, 'read'));
      }
    }
  }
  return {
    judgments,
    all,
    includes(sessionId) {
      if (named.has(sessionId)) return true;
      if (!others) return false;
      const verdict = accessOf(sessionManager, currentId, sessionId, 'read');
      return verdict.ok && (all || verdict.inRange);
    },
  };
}

/** 改会话时调用方能给的字段：metadata 合并式改（顶层键整键替换） */
export type SessionUpdates = Partial<Pick<SessionInfo, 'name' | 'status' | 'metadata'>>;

/**
 * 记下 before（当时的 {@link SessionManagerService.generationOf}）之后，这个会话删过没有：两次都读得出、后一次更大的算。此刻读不出的、
 * 更小的（换了后端）不算；记下时读不出的（没有 before）无从比，只认删过、不会再回来的（{@link SessionManagerService.isRetired}）
 */
export function deletedSince(
  sessions: Pick<SessionManagerService, 'generationOf' | 'isRetired'>,
  sessionId: string,
  before: number | undefined,
): boolean {
  if (before === undefined) return sessions.isRetired(sessionId);
  const now = sessions.generationOf(sessionId);
  return now !== undefined && now > before;
}

/**
 * 会话管理服务
 *
 * 负责会话的创建、查询、场所与树形管理。
 *
 * 设计要点：
 * - 会话管理不认识设置：插件按会话、按场所存的数据放在两种记录的 metadata 里（如会话设置）
 * - 对别的会话做事（读历史、媒体，操作那个窗口）只有一条规则，就是 {@link canAccess}，提供者必须实现；消费方经 {@link accessOf} 调
 * - 树形结构通过 parentId/children 维护
 * - 会话生命周期事件通过 EventBus 广播
 */
export interface SessionManagerService {
  // ---- CRUD ----

  /**
   * 创建新会话，返回完整的 SessionInfo。给了 parentId 时父会话必须已在表里，否则抛错。
   * creation 是建档专用的参数（创建来源、所属工作区），只给根会话：带 parentId
   * 时抛错；工作区没有记录时抛错。建档不写当前目录（没有值即场所的主目录）；
   * 子会话的当前目录取父会话此刻的值。自生成的 id 与平台、窗口无关（子会话一样，不带父会话的 id）：适配器按会话记下的
   * 字段认领窗口与出站，子会话没有窗口
   */
  createSession(opts?: NewSessionFields, creation?: SessionCreation): Promise<SessionInfo>;
  /** 获取指定会话（不存在返回 undefined）。openRoom 建的房间从发 session:created 起才取得到 */
  getSession(id: string): SessionInfo | undefined;
  /** 列出会话（可按 parentId 过滤）。openRoom 建的房间从发 session:created 起才列出 */
  listSessions(filter?: { parentId?: string | null }): SessionInfo[];
  /** 更新会话属性：metadata 与原有的合并（顶层键整键替换），发 `session:updated` */
  updateSession(id: string, updates: SessionUpdates): Promise<SessionInfo>;
  /**
   * 按精确 id 幂等 upsert 会话。
   * - 已存在 → 合并式 update（emit `session:updated`）
   * - 不存在 → 以传入 id（**不自生成**）建记录（emit `session:created`）；`status` 缺省时，这个会话有回合在跑为
   *   `active`（回合结束时收口），否则为 `waiting`
   *
   * 用于按固定 id 落档：在会话表里没有的会话上写设置等。createSession 会自生成 id、updateSession
   * 缺记录会抛错，故需要本方法。按 id 建出的记录没有出生平台与创建来源（{@link isUnfiled} 的空记录），不会成为 IM 房间：
   * 房间只由 openRoom 建档。
   * id 删过（{@link isRetired}，从开始删除那一步起）时抛错、不建档：删掉的会话不再回到会话表里，建回来的记录收不到入站。
   */
  ensureSession(id: string, patch?: SessionUpdates): Promise<SessionInfo>;
  /**
   * 删除会话，连同下面各级子会话：先从表里摘掉，停下在跑的一轮，删各级子会话，再调 `session:holdings` 登记的各份的 stop 停下这个
   * 会话名下的事、全部落定才往下（没有上限），然后发 `session:deleted`，最后经 memory:clear 清它的消息历史与各插件按会话存的数据。
   * 一份 stop 抛错只记成出错，不拦住别的与之后各步，删完之后交给调用方。有要删的会话而贡献点服务不在时抛错，什么都不动。删除前后的
   * 两代见 {@link generationOf}
   */
  deleteSession(id: string): Promise<void>;

  /**
   * 入站的收录，可等待，交回这条入站要不要往下交：不按消息带的 id 建档（IM 房间由适配器经 openRoom 建档），按 id 建出的空记录
   * 也不因入站成为房间。带着删过、不会再回来的 id（{@link isRetired}，id 由会话管理给的会话从开始删除那一步起就是）的入站都是
   * 删除之前的一代，交回 false、不往下交，删除期间与删完之后一样，会话管理重新激活、宿主重启之后也一样，带 source 的也一样：
   * 往下交的话这一轮与存档记在删掉的 id 下，没有谁再清它；没记成删过的会话正在删除时等删除做完，其中按固定 id 建档、删掉之后
   * 照常补建的会话之后的是新的一代。openRoom 建的档还没落定的先等它落定（见 {@link roomSettled}，带 source 的
   * 一样），没能落盘、落定之前开始删除的交回 false。落在会话表里有的会话上的真人入站（不带 source），出生平台自己的给还没取名的
   * 房间补名、更新窗口的显示名，不等这些。不会拒绝。网关在入站相位之前等它，交回 false 的放掉，入站管道里的读取方看到的都是建档落定的会话
   */
  recordInbound(message: IncomingMessage): Promise<boolean>;
  /**
   * 按地址找 IM 房间：会话表里记下的地址（{@link roomAddressOf}）各项都相同的根会话。同一地址有几条记录时取建档最早的
   * （createdAt 最小，相同时 id 按字典序最小的）；没有时为 undefined。按会话表此刻的记录找：删除会话从开始删除那一步起不算，
   * 换后端读表之后按新表，openRoom 建的房间从发 session:created 起才算
   */
  findRoom(address: RoomAddress): SessionInfo | undefined;
  /**
   * 按地址找 IM 房间，没有就建：以自生成的 id 建档（与 createSession 的一样，不由地址拼出），记下出生平台与聊天窗口（多方标记
   * 按这个平台适配器的类型声明；声明里没有的类型名按多方记下），状态为 waiting，不取名（之后由出生平台的入站补上）。同步登记：
   * 返回时已记进会话表，同一地址之后的找或建（同一拍里的也一样）交回的就是它；建档在返回之后落定（见 {@link roomSettled}）。
   * 发 session:created 之前它不对外：getSession、listSessions、findRoom 都没有它，也不收 session:updated；没能落定而撤回的
   * 房间从没对外出现过，撤回时不发事件。
   * 会话表没读出来时（读表失败，读出来之前会话的改动不落盘）不建，抛错：建了的记录落不了盘，读出来之后按地址找到的是后端里原来的
   * 房间，记在新 id 下的东西找不回。这个平台的适配器不在时（停用、重载期间）同样不建、抛错：不知道它的类型声明，多方标记建档时
   * 记下、之后不改，猜错的一直按猜的算。平台适配器收到消息与通知、别的插件要往一个聊天窗口发消息时用它取会话，抛错的按没取到
   */
  openRoom(address: RoomAddress): SessionInfo;
  /**
   * openRoom 建的房间落定时兑现：记录写进了会话表所在的后端，session:created、窗口的场所记录与所属实例随后落定，交回 true。
   * 记录没能写进后端的（写盘失败；换后端时兑现之前读进来的新表里没有它）撤回这个房间，交回 false，之后同一地址的找或建
   * 另建；落定之前开始删除的同样交回 false。交回 true 说的是记录写进了兑现时会话表所在的后端：落定期间开始换后端、新表在兑现之后
   * 才读完的，与之后的任何一次换后端一样，新表里没有它（换后端不跨后端合并）。不是 openRoom 正在建的会话立即兑现为 true。往
   * openRoom 交回的会话里写东西（存附件、入档、交出入站、往里发消息）之前，在交回之后接着等它：记录没落盘的会话 id 重启之后找
   * 不回，写下的东西成了孤儿。
   * 兑现之后、写进去之前（如存附件期间）这个会话开始删除的：交出的入站在 {@link recordInbound} 里放掉；自己存下的东西与不经
   * 收录的写入（附件、通知入档）由写的一方处理：开始存之前记下 {@link generationOf}，写之前用 {@link deletedSince} 判，删过的
   * 不写、已存下的自己删掉（删除时的清理可能在存完之前就跑过，之后没有谁会清它们）
   */
  roomSettled(sessionId: string): Promise<boolean>;
  /**
   * 这个会话开始删除的次数，分删除前后的两代：开始删除这个会话时（与收录从此放掉带着这个房间 id 的入站、让别的会话新来的入站在
   * recordInbound 里等着同一步，同步地，带子会话的先于删子会话）加一；其余时候不变，删过的 id 之后再建档也不变；没删过的为 0。
   * 所有会话都记，跟会话表存在同一个后端里：会话管理重新激活、宿主重启之后照样；换后端时跟会话表一样，换成新后端里记下的。
   * 会话表读不出来时交回 undefined，与没删过的 0 分得开。记下之后这个会话删没删过一律由 {@link deletedSince} 判，读不出的照样记下，
   * 不当成 0。据它判的有三类：网关每个前置相位之前与交给 agent 的 arrive、handleMessage 之前，agent 在 arrive 记下与交给通道之前（按住期间
   * 等着的放开之后），放掉删除开始之前已收录的旧一代（见 api-agent 的 arrive 与 handleMessage）；拿到会话 id 之后、写进去之前自己先存东西的一方
   * （平台适配器存附件与通知入档；网页端存上传的附件），怎么比见 {@link roomSettled}；按会话 id 记着往后要做的事的一方，记下时连同
   * 它一起记，之后判成删过的即记下之后删的：删除那一刻自己不在、没被叫停的，回来时据此认出并清掉。
   * 会话管理不在时没有删除：记下时不在的同读不出来，判的时候不在的按没删过
   */
  generationOf(sessionId: string): number | undefined;
  /**
   * 这个 id 是不是删过、之后不会再回来的会话。记录上带着 {@link SessionInfo.idGenerated} 的会话（id 由会话管理给：IM 房间、新建的
   * 根会话、子会话）从开始删除那一步起就是（找或建与新建会话都不再交出这个 id，按 id 建档的 ensureSession 抛错），之后一直是：
   * 跟会话表存在同一个后端里，会话管理重新激活、宿主重启之后照样是；换后端时跟会话表一样，换成新后端里记下的；会话表读不出来时
   * 认不出之前删的，读出来之后照样认得。记录上没有这个标记的会话不是（按调用方给的 id 建档的 ensureSession 没有它，删掉之后照常
   * 按同一个 id 补建）。收录据它放掉入站（见 {@link recordInbound}）
   */
  isRetired(sessionId: string): boolean;
  /**
   * 清一个会话（sessionId 不给即全部会话）的消息历史，clear 是整次清空：连同停下并按住 agent、清完再放开；交回它的结果，抛的错照样
   * 交出。先等管到的会话在做的各步（{@link betweenClears}）落定才清，等着的时候新来的步照做、也等它，每个会话只让一回，不会一直轮不到。
   * 经网关的 clearing 清的由网关调它，发起清空的一方不必另调；删会话清数据由会话管理自己包着
   */
  clearing<T>(sessionId: string | undefined, clear: () => Promise<T>): Promise<T>;
  /**
   * 在两次清消息历史之间做一步，交回它的结果：正在清这个会话的（含清全部会话的；还在等各步的不算），等整次清空（{@link clearing}）做完
   * 再做，清成了的这时记好了 {@link SessionInfo.historyClearedAt}；做着时开始的清空，等这一步落定（抛错也算）才清，不设时限。所以这一步
   * 要短，里面不能等清空（会互相等死）。往历史里写旧消息的一方经它写：取之前与写的这一步里各读一次 historyClearedAt，不同就重新取；取的过程放在外面。
   * 早就在做、停不下来等清空的（agent 停下时在写的收尾），step 给它的 Promise：当场算在做的，不等正在清的那一次；那一次不等它，之后的
   * 清空（含已经登记、还在等各步的）都等它落定才清
   */
  betweenClears<T>(sessionId: string, step: Promise<T> | (() => Promise<T>)): Promise<T>;
  /**
   * 此刻正在清这个会话的消息历史（含清全部会话的）：这时调 {@link betweenClears} 要等整次清空做完。一个接一个补几个会话的一方轮到写时先问
   * 它，正在清的先放下，别让后面的会话跟着等
   */
  isClearing(sessionId: string): boolean;

  // ---- 对别的会话做事 ----

  /**
   * 当前会话 current 对目标 target（会话 id 或聊天地址）做一件事（读或操作）：只看两边，不看是谁要做。依次：
   * 1. 同一会话 id、两边都找得到根会话（都在会话表里、父会话链没断）且是同一个（同一棵会话树；根会话是下一条里判不出的空记录
   *    或缺聊天窗口的记录也算），或目标地址就是当前会话所在的聊天窗口（窗口键相同：平台、类型、目标，不比机器人账号）：在范围内；
   *    被动的取法读时能取
   * 2. 目标是会话 id、任一边的根会话判不出（不在会话表里、父会话链断了、按 id 兜底建档的空记录、有出生平台却没有聊天窗口）：拒绝。
   *    目标是聊天地址、当前会话判不出：在范围外，不拒
   * 3. 目标是会话 id、与当前会话在同一个场所（{@link SessionManagerService.placeOf}）：读与操作都在范围内
   * 4. 别的场所：读时目标是多方的会话（群）、它的「平台:类型」在当前会话的读范围里才在范围内，一对一窗口与 owner 的面在范围外；
   *    操作一律在范围外
   * 5. 被动的取法（第 1 条之外）：读时看目标的「平台:类型」在不在当前会话的「自动带进来的会话」里，与读范围各管各的；操作恒为否。
   *    「平台:类型」：IM 房间取出生平台与聊天窗口的类型，owner 的面（WebUI、终端与项目会话）取创建来源与 private，聊天地址取它
   *    自己的。两项都是提供者的按会话字段，`*` 是全部，读不到或写坏了的按一项不勾
   * 同步给出，不抛错
   */
  canAccess(currentId: string, target: AccessTarget, action: AccessAction): AccessVerdict;

  // ---- 树形操作 ----
  // 会话的消息历史被清空（memory:clear 没指定类型或类型含 context，且消息历史那一行清成功）时，它的子会话一并删除：
  // 范围为 session 删这个会话的，为 all 删全部子会话

  /** 创建子会话；父会话还没建档时先按 id 兜底建档（没有名字、不带来源字段），父会话的 id 删过时抛错（见 ensureSession） */
  createChildSession(parentId: string, opts?: Omit<NewSessionFields, 'parentId'>): Promise<SessionInfo>;
  /** 获取直接子会话列表 */
  getChildren(parentId: string): SessionInfo[];

  // ---- 当前目录与附加目录 ----
  // 当前目录是每个会话自己的，附加目录写在场所上（见 setExtraRoots）。当前目录随会话表持久化、删除会话时随记录删除，
  // 附加目录随场所记录持久化、删除会话不删；任何清空都不清。会话不存在、给的目录不是绝对路径时抛错；改了发 session:updated

  /** 改这个会话自己的当前目录（真实路径，由调用方校验）：全部会话都有 */
  setCurrentDir(sessionId: string, dir: string): Promise<void>;
  /**
   * 整份替换一个场所的附加可写目录（真实路径，由调用方校验）；给空列表即去掉。记在场所记录上，场所里的会话共用，给场所
   * 是它的根会话各发一次 session:updated。窗口还没有场所记录时建上；工作区没有记录（键对不上任何工作区、已取消登记）、
   * 种类与键或与已有的记录对不上时抛错。收场所而不收会话 id：没有会话的工作区也要能写。新值在第一次等待之前就改好：读了场所的附加目录、不等待就调它的，
   * 中间插不进别的改动
   */
  setExtraRoots(place: SessionPlace, extraRoots: readonly string[]): Promise<void>;

  // ---- 场所与工作区 ----
  // 场所记录存在记忆后端里（跟随胜者，与会话表同一套），删除会话不删场所。默认工作区的记录激活时就在；窗口的记录在 IM 房间
  // 建档时建（这之前写附加目录的先建上），显示名随入站消息更新；工作区的记录在添加工作区时建

  /**
   * 会话的场所，子会话取根会话的：有出生平台的为窗口（聊天窗口缺失或目标为空的坏数据同样是窗口，键里缺的段按空串拼，日志
   * 点名）；没有出生平台的按记下的工作区，没记的、记下的没有记录（坏数据，日志点名）的为默认工作区。
   * 不在会话表里的 id 为默认工作区
   */
  placeOf(sessionId: string): SessionPlace;
  /** 场所记录；没有这个键的记录时为 undefined */
  getPlace(key: string): PlaceInfo | undefined;
  /** 全部场所记录：默认工作区在前，其余按键排 */
  listPlaces(): PlaceInfo[];
  /** 合并式改场所记录的 metadata（顶层键整键替换），随会话表落盘；没有这个键的记录时抛错 */
  updatePlace(key: string, updates: Pick<PlaceInfo, 'metadata'>): Promise<PlaceInfo>;
  /**
   * 登记项目工作区：root 是已校验的真实路径（调用方做目录校验），不是绝对路径时抛错。同一个真实路径只登记一个，已登记的
   * 返回那一个（existed 为 true），它正在取消登记时抛错；否则生成随机的固定编号，显示名取文件夹名
   */
  addWorkspace(root: string): { workspace: WorkspaceInfo; existed: boolean };
  /** 全部工作区：默认工作区在前，其后按登记先后；正在取消登记的照样列出，带 unregistering */
  listWorkspaces(): WorkspaceInfo[];
  /**
   * 取消登记项目工作区：场所是它的会话树整棵删掉（含归档的，与 deleteSession 相同），再删工作区记录（连同它的
   * metadata）；文件一律不动。取消登记期间在这个工作区里建根会话、再登记它的目录都被拒；删会话抛错时工作区照样取消
   * 登记，错交给调用方（一处原样交出，几处合成一个 AggregateError）。默认工作区、没有记录的与正在取消登记的 id 抛错；有要删的会话而
   * 贡献点服务不在时同 deleteSession，抛错，什么都不动
   */
  removeWorkspace(id: string): Promise<void>;

  // ---- 生命周期 ----

  /** 标记会话完成（触发 session:completed 事件，通知父会话） */
  completeSession(id: string, result?: string): Promise<void>;

  // ---- 标题管理 ----

  /** 手动更新会话标题 */
  updateSessionTitle(sessionId: string, title: string): Promise<void>;
}

declare module '@aalis/api-events' {
  /** 会话生命周期事件 */
  interface EventMap {
    /** 新会话建档之后发。openRoom 建的房间在落定之内发、落定等监听器跑完：监听器里等这个房间的落定或它的入站收录会互相等着 */
    'session:created': [session: SessionInfo];
    /** 会话档案变了；建、删子会话时父会话的子会话列表也变了，父会话随后发一次 */
    'session:updated': [session: SessionInfo];
    'session:completed': [session: SessionInfo];
    /**
     * 会话 sessionId 下面的各级子会话（below）要一起停下：停它们的回合之前发，发的一方等监听器做完再停。监听方据此不再把停下的结果
     * 告诉 sessionId 与它们彼此，免得刚停下又因此开一轮
     */
    'session:stopping': [sessionId: string, below: readonly string[]];
    /**
     * 会话已从表里摘掉、登记了的各方已停下它名下的事（见 {@link SessionHoldings}）、它的数据还没清时发：监听方在这里忘掉按会话记的
     * 状态，清理按会话存的东西也可以在这里做。删除等监听器跑完：监听器里等这次删除做完才兑现的东西（如按固定 id 建档的这个会话的
     * 入站收录）会互相等着
     */
    'session:deleted': [sessionId: string];
  }
}

/**
 * 会话名下的一类在跑或排好要跑的事（如在跑的一轮、后台任务、定时任务）：删会话会把它停下或撤掉的，由手里有它的插件经贡献点
 * `session:holdings` 登记一份，随登记它的激活撤回。删除确认按 count 列出，删除按 stop 停下。按会话存的数据、插件自己的内部
 * 状态不在此列
 */
export interface SessionHoldings {
  /** 局部 id（贡献点的约定） */
  id: string;
  /** 这一类的称呼：确认里写「<称呼> N 个」，可以是文字对象 */
  label: string | TextRef;
  /** 这些会话名下此刻有几个：只数给的这几个会话，子会话由调用方展开。同步给出 */
  count(sessionIds: readonly string[]): number;
  /**
   * 停下或撤掉这些会话名下的这一类，等它们收尾再兑现，没有上限。删会话时由会话管理调：这时会话已从表里摘掉、被按住，不能等这些
   * 会话的入站与回合（它们在等这次删除做完）。抛错只算这一类没停好
   */
  stop(sessionIds: readonly string[]): Promise<void>;
}

declare module '@aalis/api-contributions' {
  interface ContributionPointMap {
    'session:holdings': SessionHoldings;
  }
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const sessionManager = defineService<SessionManagerService>('session-manager');
