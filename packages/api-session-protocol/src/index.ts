/// <reference types="@aalis/api-session-settings" preserve="true" />
// 上一行：设置行的字段带 session 声明，它的成员（SessionFieldSpec）由 api-session-settings 经 declaration merging 并入，
// 声明文件里要带上它
/**
 * @aalis/api-session-protocol — 会话协议（实验性）
 *
 * owner 的客户端（WebUI 与终端客户端）与守护进程之间的线上格式：JSON-RPC 2.0 帧、握手、错误码，会话列表与增量、工作区、
 * 工作区的目录与本机文件夹、订阅与条目、回合控制、改动、后台任务、在场与审批。帧与参数都写成 zod schema，类型由 schema 推导：服务端按它校验收到的帧，
 * 客户端照它实现。
 * 本包只有 schema、协议版本与服务描述符 `sessionProtocol`；实现由提供 `sessionProtocol` 的插件给出，
 * 传输（WebSocket 等）由宿主插件接到 `sessionProtocol.connect`。
 *
 * 标 experimental。协议号只跟协议自己的变化走，不跟包版本：没到 1.0 写成 0.x 三段，不兼容的修改升第二位，只做加法升第三位，
 * 握手比前两段；1.0 以后不兼容的修改升第一位，握手比第一段。对象 schema 不拒多余的键，旧客户端读到新加的字段照常解析。
 *
 * 给人看的文字字段写成产出方的形状：服务端交出字符串或文字对象（@aalis/schema-i18n 的 TextRef），发出前按全局层的
 * 语言（读者是 owner 自己）渲染成字符串，日期与时间按服务进程的时区，线上一律是字符串；读线上的一方（客户端）按
 * schema-i18n 的 Localized<…> 读。
 */

import type { ApprovalSurface } from '@aalis/api-approval';
import { SESSION_LAYERS, type SessionSettingsLayer, type SessionSource } from '@aalis/api-session-settings';
import { defineService } from '@aalis/core';
import type { SessionFieldSpec, WireSchemaField } from '@aalis/schema-config';
import { asText, isTextRef, type TextRef } from '@aalis/schema-i18n';
import { z } from 'zod';

/** 协议版本（0.x 三段，见文件头）：握手时比的部分不同即断开。0.20 那一代报两段的 1.0 */
export const SESSION_PROTOCOL_VERSION = '0.6.0';

/** 给人看的文字：服务端交出字符串或文字对象，发出前按全局层的语言渲染成字符串 */
const TextSchema = z.union([z.string(), z.custom<TextRef>(isTextRef)]);

// ════════════════════════════════════════════════════════════
// 帧（JSON-RPC 2.0）
// ════════════════════════════════════════════════════════════

const RpcIdSchema = z.union([z.string(), z.number().int()]);
/** 参数与结果一律是对象（按名传参） */
const RpcObjectSchema = z.looseObject({});

/** 客户端发来的请求：带 id，服务端必回一帧结果或错误 */
export const RequestFrameSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: RpcIdSchema,
  method: z.string(),
  params: RpcObjectSchema.optional(),
});

/** 成功的回应 */
export const ResultFrameSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: RpcIdSchema,
  result: RpcObjectSchema,
});

/**
 * 业务错误码，放在错误帧的 `error.data.code`：
 * - `not-found`：会话等对象不存在；
 * - `forbidden`：这条连接的身份不能做这件事；
 * - `conflict`：与当前状态冲突；
 * - `approval-settled`、`hash-mismatch`：审批已结算、应答的内容哈希对不上；
 * - `expected-turn-mismatch`：`turn/abort` 带的回合 id 不是正在跑的那一轮；
 * - `unsupported`：协议版本不兼容，或服务端不支持这项操作（如会话设置服务不在时的 session/config/*）。
 */
export const ErrorCodeSchema = z.enum([
  'not-found',
  'forbidden',
  'conflict',
  'approval-settled',
  'hash-mismatch',
  'expected-turn-mismatch',
  'unsupported',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/**
 * 错误帧的数值码。前五个是 JSON-RPC 的标准码，帧本身或参数不合时用；业务错误一律用 `applicationError`，
 * 具体原因看 `error.data.code`。认不出请求 id（不是 JSON、缺 id）时错误帧的 id 为 null。
 */
export const RPC_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  applicationError: -32000,
} as const;

/** 失败的回应 */
export const ErrorFrameSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: RpcIdSchema.nullable(),
  error: z.object({
    code: z.number().int(),
    message: z.string(),
    data: z.object({ code: ErrorCodeSchema }).optional(),
  }),
});

/** 服务端推送：不带 id，客户端不回 */
export const NotificationFrameSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string(),
  params: RpcObjectSchema,
});

const EmptySchema = z.object({});

// ════════════════════════════════════════════════════════════
// 握手
// ════════════════════════════════════════════════════════════

/** 连接所代表的身份（平台与用户 id），由传输层认证后给出 */
export const IdentitySchema = z.object({ platform: z.string(), userId: z.string() });
export type Identity = z.infer<typeof IdentitySchema>;

export const InitializeParamsSchema = z.object({
  // 两段的是 0.20 那一代（1.0）：收下好回写明两边版本的拒绝，不当参数不合
  protocolVersion: z.string().regex(/^\d+\.\d+(\.\d+)?$/),
  client: z.object({ name: z.string(), version: z.string() }),
});

/**
 * 功能位：发送、回滚、压缩、会话设置、登记工作区、改动，各看对话、检查点、压缩、会话设置、触及服务（登记工作区要它判目录）、
 * 检查点在不在。界面按它决定入口出现与否；服务上下线时推 features/changed。计划、审批、用量按数据出现，不在这里
 */
export const FeaturesSchema = z.object({
  send: z.boolean(),
  rewind: z.boolean(),
  compress: z.boolean(),
  settings: z.boolean(),
  workspaces: z.boolean(),
  changes: z.boolean(),
});
export type Features = z.infer<typeof FeaturesSchema>;

export const InitializeResultSchema = z.object({
  protocolVersion: z.string(),
  experimental: z.literal(true),
  server: z.object({ name: z.string() }),
  identity: IdentitySchema,
  /** 这条连接所在审批面的登记名（如 webui）；审计记的是登记身份 */
  surface: z.string(),
  features: FeaturesSchema,
});

// ════════════════════════════════════════════════════════════
// 会话与列表
// ════════════════════════════════════════════════════════════

/** 列表的分区：owner 是「我的」会话，rooms 是 IM 房间；子会话归在根会话的区里 */
export const SessionSectionSchema = z.enum(['owner', 'rooms']);

/** 回合的结局，取值同 api-agent 的 agent:turn:after */
export const TurnOutcomeSchema = z.enum(['replied', 'silent', 'aborted', 'interrupted', 'error']);

/** 会话摘要：列表一行所需的全部字段 */
export const SessionSummarySchema = z.object({
  id: z.string(),
  /** 标题，没有时是会话名 */
  title: TextSchema,
  parentId: z.string().optional(),
  childCount: z.number().int().nonnegative(),
  /**
   * 会话种类（api-session-manager 的 sessionKind）：task 是子会话，room 是 IM 房间（有出生平台的根会话，含 owner 自己的私聊），
   * owner 是其余（owner 在 WebUI、终端的会话等）。适用于这个会话的设置项按它选
   */
  kind: z.enum(['owner', 'room', 'task']),
  section: SessionSectionSchema,
  /** 根会话的出生平台；没有出生平台的（owner 在 WebUI、终端的会话等）没有 */
  platform: z.string().optional(),
  /** 房间：接管它的适配器实例（插件实例 id），列表按它分组；还没有适配器认领的没有 */
  instance: z.string().optional(),
  /** 根会话的聊天窗口里的机器人账号；同一实例带多个账号时界面据此标出 */
  account: z.string().optional(),
  /**
   * 根会话的聊天窗口：平台类型名（由平台自定，界面原样显示）与多方标记（受众里不止机器人与对端两方）。有聊天窗口（IM 的群与
   * 私聊）才有
   */
  chat: z.object({ type: z.string(), multiParty: z.boolean() }).optional(),
  /**
   * 根会话的场所：场所键、类别（window 是聊天平台上的群与私聊，workspace 是本机的工作区）与显示名。按层读写场所时层为
   * `{ scope: 'place', key }`。根会话是空记录（api-session-manager 的 isUnfiled，如按 id 兜底建出的）时没有：这类会话没有场所层
   */
  place: z.object({ key: z.string(), kind: z.enum(['window', 'workspace']), name: TextSchema }).optional(),
  createdAt: z.number(),
  /** 最后活动时间：会话档案最近一次变化 */
  updatedAt: z.number(),
  /** 她最近一次开口（回合结局为 replied）的时间 */
  lastReplyAt: z.number().optional(),
  /** 有回合在跑 */
  running: z.boolean(),
  /** 最近一轮出错 */
  error: z.boolean(),
  /** 最近一轮被打断、那之后没清过消息历史、现在没在跑：可以 turn/resume 接着做 */
  interrupted: z.boolean(),
  /** 只用于「我的」区：她最近一次开口晚于 owner 上次看过（session/markSeen）；房间恒为 false */
  unread: z.boolean(),
  archived: z.boolean(),
  /**
   * 在跑的后台工作数：本会话在跑的后台任务，加各级子会话里有回合在跑或有后台任务在跑的会话数。本会话自己的回合不算，
   * 那是 running
   */
  background: z.number().int().nonnegative(),
  /** 本会话与各级子会话的模型调用累计的输入与输出 token；都还没有时没有 */
  tokens: z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() }).optional(),
  /** 最近结束的一轮：结局与结束时间 */
  lastTurn: z.object({ outcome: TurnOutcomeSchema, endedAt: z.number() }).optional(),
  /** 出错或被打断（error 或 interrupted 为真）时最近一轮的一句原因；没有原因的没有 */
  reason: TextSchema.optional(),
  /** 子会话才有：各级父会话的 id 与标题，根会话在前 */
  ancestors: z.array(z.object({ id: z.string(), title: TextSchema })).optional(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** 房间的一组：一个适配器实例一组；还没记下实例的房间按平台成一组，没有 instance */
export const RoomGroupSchema = z.object({
  platform: z.string(),
  instance: z.string().optional(),
  /** 组名：实例的显示名（插件显示名，非默认实例另带实例名）；没有实例的组是平台名 */
  label: TextSchema,
  /** 组里的房间数 */
  rooms: z.number().int().nonnegative(),
  /** 组里房间涉及的机器人账号数 */
  accounts: z.number().int().nonnegative(),
});
export type RoomGroup = z.infer<typeof RoomGroupSchema>;

/** 工作区的一组：默认工作区在前，其后按登记先后 */
export const WorkspaceGroupSchema = z.object({
  /** 场所键：会话摘要 place.key 与它相同的根会话在这一组；没有场所的根会话算默认工作区 */
  key: z.string(),
  name: TextSchema,
  /** 项目工作区登记的目录（真实路径）；默认工作区没有 */
  root: z.string().optional(),
  /** 根会话记在它下面的会话树里的会话数，含各级子会话与已归档的：取消登记会删掉这么多 */
  sessions: z.number().int().nonnegative(),
  /** 这个工作区的目录：主目录与附加目录（附加目录是真实路径，这个工作区里的会话共用）；触及服务不在时没有 */
  dirs: z.object({ home: z.string(), extra: z.array(z.string()) }).optional(),
});
export type WorkspaceGroup = z.infer<typeof WorkspaceGroupSchema>;

/**
 * 不给 parentId 时列根会话：「我的」区在前，按状态（出错、被打断、完成未读、运行中）排在前面，其余按最后活动从新到旧；
 * 房间在后，按最后活动从新到旧。给 parentId 时列它的直接子会话，按最后活动从新到旧，不看 section。
 * - instance 只列这个适配器实例接管的房间，platform 只列这个平台还没记下实例的房间（groups 里没有 instance 的那一组），
 *   两者不同时给；房间表据此一次取全一组；
 * - archived 缺省不含已归档的会话，为 true 时只列已归档的，按最后一次对话从新到旧排（不分区、不看状态）；
 * - background 只列 background 大于 0 的会话，已归档的与没归档的都列，不与 archived 同时给；
 * - query 按名称、标题、id 匹配（不分大小写），也认「平台:群号」。cursor 取上一页的 nextCursor；
 * - from、to 按最后一次对话的时刻筛（最后一轮结束的时刻，没对话过的按建档时刻），from 含、to 不含。
 */
export const SessionsListParamsSchema = z
  .object({
    section: SessionSectionSchema.optional(),
    parentId: z.string().optional(),
    instance: z.string().optional(),
    platform: z.string().optional(),
    archived: z.boolean().optional(),
    background: z.literal(true).optional(),
    query: z.string().optional(),
    from: z.number().optional(),
    to: z.number().optional(),
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .refine(p => p.instance === undefined || p.platform === undefined, { error: 'instance 与 platform 不同时给' })
  .refine(p => p.background === undefined || p.archived === undefined, { error: 'background 与 archived 不同时给' });

/** 一个日历月：月（1–12）与这一组的范围 */
const DateMonthSchema = z.object({ month: z.number().int().min(1).max(12), from: z.number(), to: z.number() });

/**
 * 已归档的会话按最后一次对话的日子分的一组，日子按服务进程的时区：最后一次对话落在 [from, to) 的会话在这一组，today 没有 to。
 * today 今天，yesterday 昨天，last7 近 7 天里再早的，last30 近 30 天里再早的；更早的今年的一个月一组（month），往年的一年一组
 * （year，months 是这一年里有会话的各月，新的在前）。年与月都截到近 30 天的起点
 */
export const DateGroupSchema = z.discriminatedUnion('span', [
  z.object({ span: z.literal('today'), from: z.number() }),
  z.object({ span: z.enum(['yesterday', 'last7', 'last30']), from: z.number(), to: z.number() }),
  DateMonthSchema.extend({ span: z.literal('month') }),
  z.object({
    span: z.literal('year'),
    year: z.number().int(),
    from: z.number(),
    to: z.number(),
    months: z.array(DateMonthSchema),
  }),
]);
export type DateGroup = z.infer<typeof DateGroupSchema>;

export const SessionsListResultSchema = z.object({
  sessions: z.array(SessionSummarySchema),
  /** 还有下一页时给出 */
  nextCursor: z.string().optional(),
  /** 没归档的房间的分组，不受分区、搜索与分页影响 */
  groups: z.array(RoomGroupSchema),
  /** 工作区的各组，同样不受分区、搜索与分页影响 */
  workspaces: z.array(WorkspaceGroupSchema),
  /** archived 为真、不给 parentId 时才有：已归档的根会话的日期组，只列有会话的，新的在前；同样不受分区、搜索、时间范围与分页影响 */
  dates: z.array(DateGroupSchema).optional(),
  /**
   * archived 为真、不给 parentId 时才有：已归档的房间的分组，分法、排法与组名同 groups，rooms 与 accounts 数的是已归档的房间；
   * 同样不受分区、搜索、时间范围与分页影响
   */
  archivedGroups: z.array(RoomGroupSchema).optional(),
});

/** `sessions/watch` 之后的增量：变了的会话给完整摘要，删掉的给 id，另附最新的房间分组与工作区的各组 */
export const SessionsChangedParamsSchema = z.object({
  upserts: z.array(SessionSummarySchema),
  removes: z.array(z.string()),
  groups: z.array(RoomGroupSchema),
  workspaces: z.array(WorkspaceGroupSchema),
});

const SessionTargetSchema = z.object({ sessionId: z.string() });

/**
 * 新建会话：给 parentId 时建它的子会话，建立时把父会话此刻每一项适用于子会话的设置写进子会话自己那一层，之后父会话与上面各层
 * 再改都不影响它；会话设置服务不在时回 unsupported、不建。workspace 是工作区的场所键：根会话建在这个工作区里，不给即默认工作区，
 * 没有这个工作区回 not-found；子会话随根会话，不与 parentId 同时给
 */
export const SessionCreateParamsSchema = z
  .object({
    name: z.string().min(1).optional(),
    parentId: z.string().optional(),
    workspace: z.string().optional(),
  })
  .refine(p => p.parentId === undefined || p.workspace === undefined, {
    error: 'parentId 与 workspace 不同时给',
  });

export const SessionRenameParamsSchema = z.object({ sessionId: z.string(), title: z.string().min(1) });

/** 批量归档或删除；归档连同子会话。开始前就不存在的会话列进 failed */
export const SessionBatchParamsSchema = z.object({
  op: z.enum(['archive', 'delete']),
  ids: z.array(z.string()).min(1),
});

export const SessionBatchResultSchema = z.object({
  failed: z.array(z.object({ sessionId: z.string(), message: TextSchema })),
});

/**
 * 删之前看会一起停掉的：给会话（各连同下面各级子会话；开始前就不存在的跳过），或工作区的场所键（记在它下面的全部会话树）
 */
export const SessionHoldingsParamsSchema = z.union([
  z.object({ sessionIds: z.array(z.string()).min(1) }),
  z.object({ workspace: z.string() }),
]);

export const SessionHoldingsResultSchema = z.object({
  /** 给的会话（给工作区时为它下面的根会话）之外、会一起删掉的子会话个数 */
  children: z.number().int().nonnegative(),
  /** 会话名下在跑或排好要跑的各类，只列个数大于 0 的 */
  items: z.array(z.object({ label: TextSchema, count: z.number().int().positive() })),
});

// ----- 工作区、工作区的目录与本机文件夹 -----
// 本机的绝对路径（工作区登记的目录、工作区的主目录与附加目录、列出的文件夹）只在这条连接上给它的读者

/** 登记项目工作区：path 是人给的写法（绝对路径，或 ~ 开头） */
export const WorkspaceAddParamsSchema = z.object({ path: z.string() });

/** 给工作区加或去掉一个附加目录：key 是它的场所键，path 是人给的写法（绝对路径，或 ~ 开头） */
export const WorkspaceDirParamsSchema = z.object({ key: z.string(), path: z.string() });

/** 取消登记一个项目工作区：key 是它的场所键 */
export const WorkspaceRemoveParamsSchema = z.object({ key: z.string() });

/** 列一个本机文件夹下的子文件夹：path 是绝对路径，不给时是操作系统用户的主目录 */
export const DirsListParamsSchema = z.object({ path: z.string().optional() });

/**
 * 一个文件夹：path 是它的真实路径，parent 是上一级（根目录没有），dirs 是子文件夹的名字（不跟符号链接，不列点开头的与名字里带换行的），
 * 按名字排
 */
export const DirsListResultSchema = z.object({
  path: z.string(),
  parent: z.string().optional(),
  dirs: z.array(z.string()),
});

// ----- 会话设置 -----

/**
 * 设置项的字段：schema-config 的字段经 JSON 下发（没有函数成员），带可按会话覆盖的声明 session（词汇见
 * @aalis/api-session-settings 的 SessionFieldSpec：适用的会话种类、显眼程度、可选项依赖、没设时的含义、全局层由服务偏好承担等）
 */
const SettingFieldSchema = z.custom<WireSchemaField & { session: SessionFieldSpec }>(
  value =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string' &&
    asText((value as { label?: unknown }).label) !== undefined &&
    typeof (value as { session?: unknown }).session === 'object' &&
    (value as { session?: unknown }).session !== null,
  { error: '期望带 session 声明的 schema-config 字段（带 type 与 label）' },
);

/** 生效值出自哪一层：层表里的层名（称呼取自 `session/config/layers` 回包的层表 order）；default 是全局层的值缺失或不合法、按作者默认 */
export const SettingSourceSchema = z.enum([
  'default',
  ...SESSION_LAYERS.map(layer => layer.name),
]) satisfies z.ZodType<SessionSource>;

/**
 * 设置的一行，(plugin, key) 是身份。设置项来自插件 configSchema 上声明了 session 的字段，协议与客户端都不认识具体的键，按
 * field 渲染。一组行已排好：composer、common 在前，advanced 在后，同一显眼程度按 order 与登记的先后；composer 也出现在输入框
 * 旁的快捷切换，同一组最多三项，多出的已退到 common（prominence 是生效的那一档）
 */
export const SettingRowSchema = z.object({
  /** 声明它的插件实例 id：「高级」里按它分组 */
  plugin: z.string(),
  /** 字段名 */
  key: z.string(),
  field: SettingFieldSchema,
  prominence: z.enum(['composer', 'common', 'advanced']),
  /** 这一处自己写的原样值：会话的行里是本会话这一层，层的行里是这一层；全局层不合法的值也照样给出。没写的没有 */
  value: z.unknown().optional(),
  /** 解析到这一处为止的生效值（校验过）；哪一层都没有、字段又没有默认值时没有 */
  effective: z.unknown().optional(),
  /** 生效值出自哪一层；没有生效值时没有 */
  source: SettingSourceSchema.optional(),
  /** 没有生效值时，声明字段的插件给出的此刻实际在用的值（如没设模型时此刻用的模型）与它的称呼 */
  actual: z.object({ value: z.unknown(), label: TextSchema.optional() }).optional(),
});
export type SettingRow = z.infer<typeof SettingRowSchema>;

/** 一组行；会话的各行另带 platform：平台档按哪个平台取（房间是根会话的出生平台，其余是入口平台），层的各行没有 */
export const SettingRowsSchema = z.object({ items: z.array(SettingRowSchema), platform: z.string().optional() });

/**
 * 写一项之后的各行；写进宿主配置文档的几层（全局、平台档、平台类型档）已在运行态生效、落盘失败时另带 unsaved：
 * 与插件详情保存的回执同一句（拒写与其余写入失败两句不同）
 */
export const SettingUpdateResultSchema = SettingRowsSchema.extend({ unsaved: TextSchema.optional() });

/**
 * 会话之上能单独读写的一层：全局（插件配置）、平台档（按平台名，不区分适配器实例）、平台类型档（这个平台这种类型的聊天窗口）、
 * 场所（键取自会话摘要的 place）。各层的先后与称呼见 `session/config/layers`
 */
export const SettingLayerSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('global') }),
  z.object({ scope: z.literal('platform'), platform: z.string().min(1) }),
  z.object({ scope: z.literal('platformType'), platform: z.string().min(1), type: z.string().min(1) }),
  z.object({ scope: z.literal('place'), key: z.string().min(1) }),
]) satisfies z.ZodType<SessionSettingsLayer>;
export type SettingLayer = z.infer<typeof SettingLayerSchema>;

/** 读一层的各行；newSession 只用于场所，见 `session/config/layer/get` */
export const SettingLayerTargetSchema = z
  .object({ layer: SettingLayerSchema, newSession: z.boolean().optional() })
  .refine(({ layer, newSession }) => !newSession || layer.scope === 'place', {
    error: 'newSession 只用于场所',
  });

/** 写入的值：给值即写入这一处（按字段校验），null 删掉这一处（全局层恢复默认，其余层恢复继承）；不能不给 */
const SettingValueSchema = z.custom<unknown>(value => value !== undefined, { error: '要给出 value，null 即恢复' });

/** 写本会话这一层的一项 */
export const SettingUpdateParamsSchema = z.object({
  sessionId: z.string(),
  plugin: z.string(),
  key: z.string(),
  value: SettingValueSchema,
});

/** 写一层的一项 */
export const SettingLayerUpdateParamsSchema = z.object({
  layer: SettingLayerSchema,
  plugin: z.string(),
  key: z.string(),
  value: SettingValueSchema,
});

/**
 * 一个实例的设置项在全局之外写过的各处，按项分组：每处是一层，或某个会话的本会话层（带标题，子会话另带父会话）
 */
export const SettingOverridesSchema = z.object({
  items: z.array(
    z.object({
      key: z.string(),
      entries: z.array(
        z.object({
          target: z.union([
            z.object({ layer: SettingLayerSchema }),
            z.object({
              sessionId: z.string(),
              title: TextSchema,
              parent: z.object({ sessionId: z.string(), title: TextSchema }).optional(),
            }),
          ]),
          value: z.unknown(),
        }),
      ),
    }),
  ),
});

// ════════════════════════════════════════════════════════════
// 订阅与条目
// ════════════════════════════════════════════════════════════

const AttachmentKindSchema = z.enum(['image', 'audio', 'video', 'file']);

/**
 * 条目里的附件：图片、音频、视频的 src 是媒体地址（存储地址或网址），其他文件的 src 是网址，或会话服务签发的不透明句柄。
 * 句柄绑定这个会话与文件，只在签发它的那次启动（同一个 epoch）内有效，客户端不解析它，按传输层给的下载入口取。
 * 取不到可下载的来源时没有 src，只有名字（如入站时只有内联数据、没有落盘的上传，存在插件状态目录里的文件）。
 * description 是附件的描述（识别出的、发出时带的），没有的不带；用了同一内容以前识别存下的带 descriptionReused
 */
export const ItemAttachmentSchema = z.object({
  kind: AttachmentKindSchema,
  src: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  descriptionReused: z.literal(true).optional(),
});

/**
 * 客户端随消息发出的附件：data 是 base64 的 data URL。种类与类型由服务端按内容判定，浏览器报的类型靠扩展名猜（.ts 报成
 * video/mp2t），不随附件发
 */
export const OutgoingAttachmentSchema = z.object({
  data: z.string().regex(/^data:[^,]*;base64,/, '不是 base64 的 data URL'),
  name: z.string().optional(),
});

/** 说话的人；source 是内部注入的来源（定时任务、子代理等），真人发言没有 */
export const SpeakerSchema = z.object({
  platform: z.string(),
  userId: z.string().optional(),
  nickname: z.string().optional(),
  source: z.string().optional(),
  owner: z.boolean(),
});

const ApprovalStateSchema = z.enum(['pending', 'approved', 'denied', 'expired', 'cancelled']);
/** 结算之后的四种结局 */
const SettledStateSchema = ApprovalStateSchema.exclude(['pending']);

/**
 * 审批的结算，与 @aalis/api-approval 的 ApprovalSettlement 对应：结局、从哪里来（有人应答、没人在场、子会话里不出卡、超时、
 * 卡在等时来了别的消息、会话的档位、审批设置或权限变了而撤卡、回合中止、服务停止）、结算的时刻，有人应答的带上应答人（说话人的写法，客户端据 owner 判是不是 owner 批的）；
 * 按「这一轮都批」批准的（点的那一张，与之后因它免卡的调用，来源都是有人应答、应答人是点的人）带 forTurn
 */
export const ApprovalSettlementSchema = z.object({
  state: SettledStateSchema,
  source: z.enum([
    'answer',
    'unqualified',
    'absent',
    'subtask',
    'timeout',
    'next-message',
    'settings-changed',
    'turn-ended',
    'shutdown',
  ]),
  at: z.number(),
  by: SpeakerSchema.optional(),
  forTurn: z.literal(true).optional(),
});

/**
 * 统一差异的一块：lines 依次是两侧共有的上下文行、删的行与加的行，一行的文字不含 `\n`；oldStart、newStart 是这一块在改前、
 * 改后两侧的起始行号（从 1 起），知道才有
 */
export const DiffHunkSchema = z.object({
  oldStart: z.number().int().optional(),
  newStart: z.number().int().optional(),
  lines: z.array(z.object({ op: z.enum(['context', 'removed', 'added']), text: z.string() })),
});
export type DiffHunk = z.infer<typeof DiffHunkSchema>;

/**
 * 工具卡的展示：会话服务按工具定义上声明的展示种类，从参数里逐字取出各字段的值。种类是宿主维护的封闭集合，
 * 以后按加法加：command 是命令与工作目录，结果里的退出码（工具声明了取自结果的哪个键、调用已结束且取得到时才有），以及
 * 没用在命令与目录上的其他参数（params，逐字，没有时不带；命令写在工具定义里的，参数全在这里），
 * file-change 是路径与删、加两侧按行求出的差异：两侧共有的行作上下文，整段一块（两侧都没有行时没有块）；工具声明了起始行
 * 取自结果的哪个键、调用已结束且取得到时，两侧都从这一行编号。差异无损：上下文行与删的行依次用 `\n` 接起来是删的一侧，
 * 上下文行与加的行接起来是加的一侧
 */
export const ToolDisplaySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('command'),
    command: z.string(),
    cwd: z.string().optional(),
    exitCode: z.number().int().optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    kind: z.literal('file-change'),
    path: z.string(),
    hunks: z.array(DiffHunkSchema),
  }),
]);

/** 指令回复的 notice 的 topic（见 {@link SessionItemSchema}） */
export const COMMAND_REPLY_TOPIC = 'command-reply';

/** 进了一轮的输入（提问与通知）怎么进的，只有带 turnId 的有：开轮的（opened）还是插进在跑的一轮的（joined） */
const inputBase = {
  entry: z.enum(['opened', 'joined']).optional(),
};

const itemBase = {
  /** 会话里唯一；tool-call 的 itemId 就是工具调用的 callId（存档里没记 callId 的旧数据与没有执行的调用除外） */
  itemId: z.string(),
  /**
   * 所在回合的 id：进了某一轮的输入（提问与通知）带它；进一轮之前就记下的输入（群里的话一到就记，agent 停下时还没进一轮的那时记）、被吞掉的、被放掉的输入与回合外的宿主事件没有
   */
  turnId: z.string().optional(),
  at: z.number(),
};

/**
 * 一轮的模型与 token：promptTokens 是这一轮最后一次做完的调用的上下文，cachedPromptTokens 是其中命中服务商缓存的部分（同一次调用
 * 报的，没报时没有），completionTokens 是这一轮各次调用的输出合计
 */
const TurnModelSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  promptTokens: z.number().optional(),
  cachedPromptTokens: z.number().optional(),
  completionTokens: z.number().optional(),
});

/**
 * 时间线上的一个条目。推送分 item/started、item/delta、item/completed，completed 里的全文是唯一正本；
 * 一次成形的条目不经 started 直接 completed，同一条目可以再次 completed（如送达结果晚到），按 itemId 覆盖：
 * - user-message：说话人自己写的话与附件（给模型看的发送者前缀、引用与附件描述不在文字里；存档没记发言人写的话的旧提问，文字是
 *   存档正文原样）；随这条提问转发来的聊天记录在 forwards，每项带给界面的事实（条数、参与者、转发的文字，界面画成单独的块；
 *   获取失败、展开出错或适配器关掉了展开的没有事实），文字里没有它们的占位；进了一轮的带 turnId 与 entry（见 inputBase），
 *   与通知一样，进一轮之前就记下的不带、按到的先后单独出现；平台适配器补存档补回的（存档记了 schema-message 的 Backfilled）
 *   带 backfilled；
 * - agent-message：她的文字与附件（可以只有附件）、模型与这一轮的 token。一轮的回复写发往平台的正文：回复经结构化输出时
 *   模型交出的是整串信封，流式时照原样推、带 pending（还不是给人看的正文），回复发出时换成平台收到的正文、去掉 pending，没成为
 *   回复的收起时去掉 pending、留原样；历史里取 agent 记下的可见正文（schema-message 的 VisibleContent）；记了可见正文的回复
 *   另带 raw（存档里的信封原样）；聊天平台的房间里，她的话定了（成了回复或收起）之后，正文里的 @ 与引用标记（schema-message 的
 *   AT_MARKUP、REPLY_MARKUP）写成 Markdown：@ 是「@名字」，引用是一行块引用，流式期间是原文；房间里没发出去的
 *   （工具调用之前说的、没过定稿校验的那一版、没回复就收尾的一轮里说的、平台没收下的）带 undelivered，reason 写原因，历史里
 *   同样标出（没回复就收尾的一轮从 agent 记在回合记录上的时间线还原）；
 * - reasoning：思考文字，服务商不给文字的是空串。想完（流式收尾）时带 durationMs：第一个到最后一个思考增量到的间隔，不给文字的是
 *   从开始到结束；这次模型调用里思考用的 token 服务商报了、这次调用只有一段思考的另带 tokens，调用结束才知道，那时已想完的再推
 *   一次。历史里同样还原，存档没记的（旧数据）没有；
 * - tool-call：工具名、参数、状态、流式输出（exec 等）、结果摘要、耗时；display 是按工具声明解析好的展示，没声明的没有，
 *   界面逐字列出参数；sentToRoom 标出房间里经平台工具发出、平台收下的消息；batch 是它所在的一批，模型同一次回复里发出的调用
 *   相同、别的不同（不透明的标识，界面只比相不相同），还在生成参数的、生成了却没有执行的、存档里没记调用 id 的没有；lookup
 *   标出只为找工具、本身不做事的调用（工具登记时声明，生成参数时就带上），界面可以不单独显示它。模型还在
 *   生成参数时先推一次，状态是 generating，只有工具名、args 为空；之后同一个 itemId 换成要执行的参数、带上 batch：排在同一步里
 *   前面几次后面（见 api-tools 的 RegisteredTool.parallel）的先是 queued，轮到了转为 running，不用排的直接是 running。at 与耗时
 *   从轮到算起。结果带 error、或展示里的退出码不为 0 的是 failed。
 *   回合被停止时还没结束的调用（包括生成了还没执行的）是 aborted，停止之后工具照样返回了结果也不改；生成了却没有执行、
 *   回合不是被停止的（达到工具调用上限、回合出错）在回合结束时以 failed 收尾。生成了却没有执行的调用带 notExecuted、没有
 *   result（界面据此写出没有执行）；它们不落库，历史里没有。历史里没有结果的调用（重启或被打断）是 aborted。
 *   这次调用要人批准、审批推给了审批面时带 approvalId，再推一次 item/started；结算后带 approvalId 与 settlement，
 *   再推一次，发起时就结算、没推给审批面的（没人在场等）同样带；没批准的（拒绝、
 *   没人应答、撤销）状态是 denied。结果不带 error、或展示里有退出码的（命令跑完之后才问的：沙箱里它新建的受保护文件留不留）
 *   与转到后台之后才问的，没批准也照结果算。转到后台的调用带 taskId（后台任务的 id），结果是转后台时回给模型的那段，任务的状态、
 *   最后一行与输出看后台任务。sentToRoom、approvalId、settlement、taskId 与停止时还没结束随工具结果落库，历史里同样还原；
 *   可转后台的工具（api-tools 的 RegisteredTool.background）在前台跑着的调用带 canBackground，可以经 background/move 转到
 *   后台，返回（含转到后台）、没批准与停止时不再带，历史里没有；
 * - notice：宿主事件（会话里的一步、插件发的宿主通知、工具调用达到上限等），topic 区分种类，canContinue 表示可以 turn/continue。
 *   房间里没过定稿校验、什么也没说的一版是 topic 为 rejected 的一条，text 写原因，历史里同样还原。
 *   会话里的一步（schema-message 的 session:step，如识别附件、压缩）从开始推到结束：topic 是它的 kind，text 是报的一方给的那句，
 *   带 step，在做的为 running，做完、出错后为 ended、text 换成结果那一句；kind 与别的通知种类同名时同样按 step 认它是一步。
 *   在某一轮里、这一轮报出结局之前开始的带这一轮的 turnId。它只在实时推送与在做时的快照里，不进历史：排在开始时这个会话里写下的
 *   最后一条之后，快照里同样。客户端收到 ended 就拿掉这一行：刷新之后没有它，结果在聊天记录里的另有一条（如压缩的分隔线）。
 *   宿主通知（schema-message 的 hostNotice）的 topic 是它的 kind，另带 noticeId（hostNotice.id）与 facts（hostNotice.facts，
 *   给界面的事实，键由定义这个 kind 的契约约定）；text 是给人看的那句（hostNotice.text），通知没给时是写给模型的正文。
 *   界面认得的 kind 按事实画成状态、不显示 text，如后台任务的结束通知（api-tools 的 BACKGROUND_TASK_NOTICE，noticeId
 *   是任务 id）。平台事件合成或转成的入站（带 schema-message 的 IncomingMessage.text，如好友申请、戳一戳）不是谁的发言，
 *   同样是 notice：topic 是它的通知子类型（IncomingMessage.noticeType，如 poke），没有时是它的来源（IncomingMessage.source，
 *   如好友申请的），text 是给人看的那句。压缩分隔线的 topic 是 schema-message 的 WellKnownKinds.EventMarker。不是她回复的
 *   外发消息（schema-message 的 OutgoingMessage.source 不是 agent）也是 notice：指令的回复（source 为 command）的 topic 是
 *   {@link COMMAND_REPLY_TOPIC}，text 是整段回复，其余（宿主提示等）的 topic 是 WellKnownKinds.EventMarker；它们在发出时推出，
 *   送达之后才记进存档（schema-message 的 outboundMarkerMessage），送达之前订阅的快照里没有，送达之后的历史里同样还原；平台
 *   没收下时、房间没装 message-archive 时不落库，只在实时推送里。撤回通知在存档里找到了原文的带 target：被撤回的那一条的
 *   itemId（存档记的 schema-message 的 RecallTarget 按存档消息的 itemId 同一种算法换算），它指的那一条在平台上被撤回了，读者
 *   据此标出；那一条可能在还没翻出的更早历史里；
 * - plan：待办，整份替换；每个会话一条，itemId 固定为 plan；
 * - usage：最近一次的 token 用量与分项；每个会话一条，itemId 固定为 usage。它不是时间线上的一条，界面画在会话头部；
 *   parts 是产出方给的拆分表，显示名与次序照它，界面不认分项；compressAt 是实际压缩的使用率（会话服务由压缩服务给的
 *   自动压缩线与裁剪预算算出），没有压缩服务或不自动压缩时没有；
 * - turn：回合开始与结束（outcome）。source 是这一轮的来源（开轮那条输入的 source），真人消息开的没有；没有回复的一轮收尾时带
 *   模型与 token（model、unfinishedRequest，取 agent 写的回合记录那一条）。历史里由回合记录还原，排在记着它的那一条（这一轮最后
 *   落库的那条）之后，带 outcome；没写回合记录的（旧存档、第三方 agent）历史里没有。
 *   实时与在跑时的快照里同一个位置：写下回合记录之前它在这一轮的最下面，之后推出的条目排在它之前（见条目推送的 insertBefore），写下
 *   时就落在那里；
 * - queue：这个会话排着的输入（排着与待插入、已过逐条处理的，按入队先后；进了一轮的补完或记进聊天记录才移走），整份替换；每个会话
 *   一条，itemId 固定为 queue。它不是时间线上的一条，界面画在输入框上方；各条写说话人、给人看的那句（宿主通知与平台事件合成的
 *   入站是它们的文字对象，同通知）与附件个数。会话服务重启之后，到下一次排队变化之前没有；
 * - rewind：这个会话里能回滚的回合（有检查点的，按开始的时刻新到旧），各写改没改过文件、记没记下对话、文件回滚过还没撤销；整份
 *   替换，每个会话一条，itemId 固定为 rewind。它不是时间线上的一条，界面据此给回合出回滚入口与菜单项。快照里没有能回滚的回合时
 *   不带，检查点服务不在时没有。
 */
export const SessionItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user-message'),
    ...itemBase,
    ...inputBase,
    text: z.string(),
    attachments: z.array(ItemAttachmentSchema),
    forwards: z
      .array(
        z.object({
          facts: z
            .object({
              count: z.number(),
              participants: z.array(z.string()),
              unlisted: z.number().optional(),
              text: z.string(),
              cutOff: z.literal(true).optional(),
            })
            .optional(),
        }),
      )
      .optional(),
    speaker: SpeakerSchema,
    backfilled: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal('agent-message'),
    ...itemBase,
    text: TextSchema,
    /** 经结构化输出的回复：模型交出的信封原样（text 是发往平台的正文），存档记了可见正文的才有，实时与历史是同一份 */
    raw: z.string().optional(),
    attachments: z.array(ItemAttachmentSchema),
    /** 生成这条回复的模型与这一轮的 token */
    model: TurnModelSchema.optional(),
    undelivered: z.object({ reason: TextSchema }).optional(),
    /**
     * 结构化输出的一轮里她说的话还没定：text 是模型交出的信封原样，不是给人看的正文。回复发出时换成正文、去掉这一项；没成为回复的
     * （工具调用之前说的、没过定稿校验的、没回复就收尾的一轮里说的）收起时去掉这一项，text 留原样
     */
    pending: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal('reasoning'),
    ...itemBase,
    text: z.string(),
    durationMs: z.number().optional(),
    tokens: z.number().optional(),
  }),
  z.object({
    kind: z.literal('tool-call'),
    ...itemBase,
    name: z.string(),
    args: z.record(z.string(), z.unknown()),
    status: z.enum(['generating', 'queued', 'running', 'completed', 'failed', 'denied', 'aborted']),
    output: z.string().optional(),
    result: z.string().optional(),
    notExecuted: z.literal(true).optional(),
    durationMs: z.number().optional(),
    display: ToolDisplaySchema.optional(),
    sentToRoom: z.boolean().optional(),
    batch: z.string().optional(),
    lookup: z.literal(true).optional(),
    approvalId: z.string().optional(),
    settlement: ApprovalSettlementSchema.optional(),
    taskId: z.string().optional(),
    canBackground: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal('notice'),
    ...itemBase,
    ...inputBase,
    topic: z.string(),
    text: TextSchema,
    attachments: z.array(ItemAttachmentSchema),
    canContinue: z.boolean().optional(),
    /** 会话里的一步：在做的为 running，做完、出错后为 ended；别的通知没有 */
    step: z.enum(['running', 'ended']).optional(),
    noticeId: z.string().optional(),
    facts: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    target: z.string().optional(),
  }),
  z.object({
    kind: z.literal('plan'),
    ...itemBase,
    entries: z.array(
      z.object({ id: z.number(), title: z.string(), status: z.enum(['not-started', 'in-progress', 'completed']) }),
    ),
  }),
  z.object({
    kind: z.literal('usage'),
    ...itemBase,
    contextWindow: z.number(),
    maxTokens: z.number(),
    tokenBudget: z.number(),
    used: z.number(),
    usageRatio: z.number(),
    /**
     * 不含为回复预留（maxTokens）。injectors 是这一项按注入者的明细：键是注入者的全局键「插件实例 id/局部 id」，
     * 界面按实例前缀合并到插件
     */
    parts: z.array(
      z.object({ label: TextSchema, tokens: z.number(), injectors: z.record(z.string(), z.number()).optional() }),
    ),
    /** 自动压缩的使用率（0 到 1，与 usageRatio 同一口径） */
    compressAt: z.number().optional(),
  }),
  z.object({
    kind: z.literal('turn'),
    ...itemBase,
    turnId: z.string(),
    source: z.string().optional(),
    outcome: TurnOutcomeSchema.optional(),
    /** 没有回复的一轮的模型与 token；回复了的标在回复上 */
    model: TurnModelSchema.optional(),
    /** 收尾时最后一次模型请求没做完，它的用量没有计入 model */
    unfinishedRequest: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('queue'),
    ...itemBase,
    entries: z.array(
      z.object({
        speaker: SpeakerSchema,
        text: TextSchema,
        attachments: z.number().int().nonnegative(),
      }),
    ),
  }),
  z.object({
    kind: z.literal('rewind'),
    ...itemBase,
    turns: z.array(z.object({ turnId: z.string(), files: z.boolean(), chat: z.boolean(), undo: z.boolean() })),
  }),
]);
export type SessionItem = z.infer<typeof SessionItemSchema>;

// ════════════════════════════════════════════════════════════
// 审批
// ════════════════════════════════════════════════════════════

/**
 * 审批对象，与 @aalis/api-approval 的 Approval 同形。卡片显示 facts 之前一律经 api-approval 的 sanitizeForCard 清洗：
 * facts 是逐字的参数，可能带控制符、双向控制符与零宽字符
 */
export const ApprovalSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  turnId: z.string().optional(),
  callId: z.string().optional(),
  tool: z.string(),
  facts: z.object({
    command: z.string().optional(),
    cwd: z.string().optional(),
    diff: z.object({ path: z.string(), patch: z.string() }).optional(),
    params: z.record(z.string(), z.unknown()),
  }),
  /** 要什么人批：几级以上，或只有 owner */
  approver: z.union([z.number().int(), z.literal('owner')]),
  /** 调用里写的原因 */
  reason: z.string(),
  /** 申请的项：判定要问的各项与原因 */
  asks: z.array(z.string()).optional(),
  /** 可选的应答：批准、这一轮都批（这一回合里同一条登记之后的调用免卡；请求带回合、没有要问的项时才有）、拒绝 */
  options: z.array(z.enum(['approve', 'approve-turn', 'deny'])),
  /** 应答时原样带回 */
  contentHash: z.string(),
  /** 到期的时刻（毫秒时间戳） */
  expiresAt: z.number(),
  state: ApprovalStateSchema,
});

/**
 * 订阅一律先回快照：最近一页历史、在途回合已产出的条目（还在流式的另列 itemId）、会话当前的计划与用量，以及未结的审批。之后的推送带 epoch 与 seq：
 * seq 在一个 epoch 内递增，客户端丢掉 seq 不大于快照 seq 的推送；epoch 变了（会话服务重启过）就重新订阅。
 * 快照回应发出之前，这条连接收不到这个会话的推送。before 是更早一页历史的游标。
 */
export const SessionSnapshotSchema = z.object({
  epoch: z.string(),
  seq: z.number().int().nonnegative(),
  session: SessionSummarySchema,
  items: z.array(SessionItemSchema),
  /** 这个会话已推给审批面、还没结算的审批 */
  approvals: z.array(ApprovalSchema),
  /** 在途条目里还在流式的（思考与她说的话）的 itemId：之后还有它们的增量与收尾推来 */
  streaming: z.array(z.string()),
  before: z.string().optional(),
});

/**
 * 订阅一个会话。env 是客户端进程的环境变量，完整给出，只收 owner 的连接给的：换掉这个会话树此前收到的那一份，本机执行命令时
 * 以它代替 owner 的登录环境；不给不动
 */
export const SessionSubscribeParamsSchema = z.object({
  sessionId: z.string(),
  env: z.record(z.string(), z.string()).optional(),
});

/**
 * 历史一页：before 取上一页（或快照）的 before，缺省是最新一页。limit 是计划归并的存档消息条数（缺省 100）。
 * 页首向前扩到页里各轮的开头，即使隔着其他消息，向前扩入的回合也要读全，实际条数可能超过 limit。往前找开头最多读到页尾之前
 * 8 × (limit + 1) 条，开头在这之前的一轮拆在两页里。在途条目由快照与推送给出
 */
export const SessionHistoryParamsSchema = z.object({
  sessionId: z.string(),
  before: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const SessionHistoryResultSchema = z.object({
  items: z.array(SessionItemSchema),
  before: z.string().optional(),
});

const pushBase = { sessionId: z.string(), epoch: z.string(), seq: z.number().int().nonnegative() };

/**
 * 条目的开始与完成。insertBefore 只在客户端第一次放入这个条目时起作用：排在这个 itemId 的条目之前，客户端没有那个条目时接在
 * 最后；已经有同一 itemId 的照旧原地覆盖。她一轮里这一步的输出（思考、正文、工具卡）还没写进聊天记录时，这期间新出现的别的条目
 * 带它、指向这一步的第一条：这一步留在最下面，写进聊天记录时就落在那里。这一轮还没写下回合记录时，她的输出带它、指向回合条目，
 * 没有还没写进聊天记录的输出时新出现的别的条目同样指向回合条目：回合条目留在这一轮的最下面，写下回合记录时落在那里。都与按记下
 * 的先后排的历史同序。replace 为真的只换掉客户端
 * 已有的同一 itemId，没有就不放：落了库的消息被改写（补完识别结果、写回图片描述）时按同一个 itemId 重推，客户端没有的在还没翻出
 * 或已裁掉的更早部分里
 */
export const ItemPushParamsSchema = z.object({
  ...pushBase,
  item: SessionItemSchema,
  insertBefore: z.string().optional(),
  replace: z.literal(true).optional(),
});

/** 流式增量：text 接在这个条目的流式文字后面（消息与思考的正文，tool-call 的输出） */
export const ItemDeltaParamsSchema = z.object({ ...pushBase, itemId: z.string(), text: z.string() });

/** 会话的历史被改写（如回滚删了这一轮的对话）：之前收到的条目作废，客户端重新 session/subscribe 取快照 */
export const SessionResyncParamsSchema = z.object(pushBase);

// ════════════════════════════════════════════════════════════
// 回合控制
// ════════════════════════════════════════════════════════════

/**
 * 发一条消息：会话空闲时开一轮，有一轮在跑时怎么进由 agent 按这个会话的设置定。只有附件、没写文字的照常发出。answering 是发的人
 * 看着的那张审批卡（同 approval/respond 的 approvalId 与 contentHash）：只有文字、是应答词的，这条就是对它的应答
 */
export const TurnSendParamsSchema = z
  .object({
    sessionId: z.string(),
    content: z.string(),
    attachments: z.array(OutgoingAttachmentSchema).optional(),
    answering: z.object({ approvalId: z.string(), contentHash: z.string() }).optional(),
  })
  .refine(p => p.content.trim() !== '' || (p.attachments?.length ?? 0) > 0, { error: '文字与附件不能都为空' });

/**
 * 输入框的指令菜单：指令的前缀，与这条连接的身份在这个会话里能用的指令（过滤同 /help），按名字排。name 是照着敲的写法（不带
 * 前缀，各级之间空格隔开），summary 是说明的第一句，按这个会话的语言渲染好
 */
export const CommandsListResultSchema = z.object({
  prefix: z.string(),
  commands: z.array(z.object({ name: z.string(), summary: z.string() })),
});

/** 停止：带 turnId 时只停那一轮，不是正在跑的那一轮回 expected-turn-mismatch */
export const TurnAbortParamsSchema = z.object({ sessionId: z.string(), turnId: z.string().optional() });

/**
 * 回滚一轮：code 只回滚文件，chat 只删这一轮的对话，code-and-chat 两样都做。带 expectedRevision（turn/rewind/preview 给的
 * revision）的是范围回滚：从这一轮回滚到会话末尾，只限 owner 自己的会话
 */
export const TurnRewindParamsSchema = z.object({
  sessionId: z.string(),
  turnId: z.string(),
  scope: z.enum(['code', 'chat', 'code-and-chat']),
  expectedRevision: z.string().optional(),
});

/** 范围回滚的预览：执行时要交回的修订号、牵涉的回合、文件数、消息数、能不能执行，同 api-checkpoint 的 RangePreview */
export const TurnRewindPreviewResultSchema = z.object({
  revision: z.string(),
  turnIds: z.array(z.string()),
  fileCount: z.number().int().nonnegative(),
  messageCount: z.number().int().nonnegative(),
  complete: z.boolean(),
});

/**
 * 回滚与撤销回滚的结果，含义同 api-checkpoint 的 RollbackResult（删掉的各条不上线）；删掉的输入里有 owner 发的提问时另有 prompt：
 * 它们的文字（同时间线上提问条目的文字），空行连起来，客户端放回输入框。范围回滚与它的撤销同 RangeRollbackResult：另带 turnIds
 * 与存下了恢复记录时的 rangeId（撤销没做完、能再撤销的也带），ok 要 errors 与 conflicts 都为空，prompt 只取目标那一轮的。撤销被另一轮
 * 挡着、什么都没动的带 blockedBy：先撤销（undo）或先回滚（rollback）那一轮，再来撤销
 */
export const TurnRewindResultSchema = z.object({
  ok: z.boolean(),
  restored: z.array(z.string()),
  deleted: z.array(z.string()),
  errors: z.array(z.object({ path: z.string(), reason: TextSchema })),
  conflicts: z.array(z.string()),
  blockedBy: z.object({ turnId: z.string(), first: z.enum(['undo', 'rollback']) }).optional(),
  deletedMessages: z.number().int().nonnegative(),
  prompt: z.string().optional(),
  rangeId: z.string().optional(),
  turnIds: z.array(z.string()).optional(),
});

// ════════════════════════════════════════════════════════════
// 改动
// ════════════════════════════════════════════════════════════

/**
 * 这个会话经文件工具改过的文件（检查点记下的，命令的改动不在其中），每个文件一行：status 按它最早的一次改动，覆盖已有的是
 * modified、新建是 added、删除是 deleted、改名或移动是 renamed（path 是目标路径，from 是原路径）
 */
export const ChangesListResultSchema = z.object({
  files: z.array(
    z.object({
      path: z.string(),
      status: z.enum(['added', 'modified', 'deleted', 'renamed']),
      from: z.string().optional(),
    }),
  ),
});

/** 一个改过的文件，path 是 changes/list 给的那个 */
export const ChangesFileParamsSchema = z.object({ sessionId: z.string(), path: z.string() });

/**
 * 一个文件改动前与现在的差异：text 是按行求出的差异，两侧从第 1 行编号，各块带上下文，与改动前相同时没有块；binary 是任一侧
 * 含 NUL 或不是合法 UTF-8；unavailable 是看不了，reason 写明原因（没留改动前的备份、读不了现在的内容、差异太大等）
 */
export const ChangesFileResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), hunks: z.array(DiffHunkSchema) }),
  z.object({ kind: z.literal('binary') }),
  z.object({ kind: z.literal('unavailable'), reason: TextSchema }),
]);

// ════════════════════════════════════════════════════════════
// 后台任务
// ════════════════════════════════════════════════════════════

/**
 * 一个后台任务，取自后台任务登记（api-tools 的 backgroundTasks）。kind 是宿主维护的封闭集合，以后按加法加：现在只有
 * tool-call，即转到后台的工具调用。界面按通用字段画，不认种类以外的细节。不下发模型给的参数与工具的结果；display 是
 * 会话服务按工具声明的展示种类从参数解析好的，同工具卡，不带退出码（在 exitCode）与其他参数
 */
export const BackgroundTaskSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  kind: z.enum(['tool-call']),
  /** 显示名：工具调用是工具名 */
  label: z.string(),
  /** tool-call 才有：发起它的那次工具调用的工具名、所在回合与调用的 id（即工具卡的 itemId） */
  call: z.object({ tool: z.string(), turnId: z.string(), callId: z.string() }).optional(),
  /** 在跑、完成、失败（结果带 error 或退出码不为 0）、被停下、被打断（工具撤回、停用、重启） */
  status: z.enum(['running', 'completed', 'failed', 'stopped', 'interrupted']),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  /** 输出的最后一行 */
  lastLine: z.string().optional(),
  /** 最后一次有输出的时刻 */
  lastOutputAt: z.number().optional(),
  /** 失败或被打断的一句原因 */
  reason: TextSchema.optional(),
  /** 命令的退出码：工具声明了 command 种类的展示、结束时取得到才有；取自登记，工具撤回登记、Aalis 重启之后照样在 */
  exitCode: z.number().int().optional(),
  display: ToolDisplaySchema.optional(),
});
export type BackgroundTask = z.infer<typeof BackgroundTaskSchema>;

const TaskTargetSchema = z.object({ taskId: z.string() });

/** 转到后台的工具调用：会话与它的工具卡的 itemId（callId） */
const BackgroundMoveParamsSchema = z.object({ sessionId: z.string(), itemId: z.string() });

/** 取输出：after 是上次回的 end，只取之后新增的；缺省取留着的末尾，至多 64 KiB */
export const BackgroundOutputParamsSchema = z.object({
  taskId: z.string(),
  after: z.number().int().nonnegative().optional(),
});

/**
 * 一段输出：text 是 after 之后的部分，end 是至今的输出总字数，下次带作 after。after 之后的给不全时（一次至多给末尾 64 KiB，
 * 或有没留下的，如 Aalis 重启之前没存下）truncated 为真，text 是给得出的最后一段、不接在 after 后面，一点没留下时是空串
 */
export const BackgroundOutputSchema = z.object({
  text: z.string(),
  end: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

/** `background/watch` 之后的增量：变了的任务给完整的一份，删掉的给 id */
export const BackgroundChangedParamsSchema = z.object({
  upserts: z.array(BackgroundTaskSchema),
  removes: z.array(z.string()),
});

// ════════════════════════════════════════════════════════════
// 在场与审批的方法与推送
// ════════════════════════════════════════════════════════════

export const PresenceUpdateParamsSchema = z.object({ active: z.boolean() });

export const ApprovalRespondParamsSchema = z.object({
  approvalId: z.string(),
  /** 审批对象的 options 里有的一项 */
  decision: z.enum(['approve', 'approve-turn', 'deny']),
  contentHash: z.string(),
  /** 说明：拒绝时回给模型 */
  note: z.string().optional(),
});

/** 有审批要处理：连接级推送，按在场推给在场的连接，不要求这条连接订阅了那个会话 */
export const ApprovalRequestedParamsSchema = z.object({ approval: ApprovalSchema });

/** 审批结算了：推给拿到过 approval/requested 的连接 */
export const ApprovalSettledParamsSchema = ApprovalSettlementSchema.extend({ approvalId: z.string() });

/** 功能位变了（对话、检查点、压缩、会话设置或触及服务上线或下线）：给出最新的功能位 */
export const FeaturesChangedParamsSchema = z.object({ features: FeaturesSchema });

// ════════════════════════════════════════════════════════════
// 方法与通知表
// ════════════════════════════════════════════════════════════

/** 客户端可调的方法：名字 → 参数与结果的 schema。没有参数的方法传 {} 或不传 */
export const sessionMethods = {
  initialize: { params: InitializeParamsSchema, result: InitializeResultSchema },
  'sessions/list': { params: SessionsListParamsSchema, result: SessionsListResultSchema },
  'sessions/watch': { params: EmptySchema, result: EmptySchema },
  'session/create': {
    params: SessionCreateParamsSchema,
    result: z.object({ session: SessionSummarySchema }),
  },
  'session/rename': { params: SessionRenameParamsSchema, result: EmptySchema },
  /** 归档会话连同子会话 */
  'session/archive': { params: SessionTargetSchema, result: EmptySchema },
  /** 恢复归档的会话连同子会话 */
  'session/unarchive': { params: SessionTargetSchema, result: EmptySchema },
  /** 删除会话连同子会话，并清空它们的消息历史与长期记忆 */
  'session/delete': { params: SessionTargetSchema, result: EmptySchema },
  'session/batch': { params: SessionBatchParamsSchema, result: SessionBatchResultSchema },
  /**
   * 删之前看会一起停掉的（只读）：子会话个数，与会话名下在跑或排好要跑的各类各有几个（按会话管理的 session:holdings 登记数）。
   * 一类数的时候出错只少它那一行。没有这个工作区回 not-found；登记处不在回 unsupported
   */
  'sessions/holdings': { params: SessionHoldingsParamsSchema, result: SessionHoldingsResultSchema },
  /**
   * 登记项目工作区：写法经触及服务判目录（不看会话），不能用的回参数错误、消息是它给的原因；这个目录的工作区正在取消登记时
   * 同样回参数错误。同一个真实路径已登记的回已有的那一组。触及服务不在时回 unsupported
   */
  'workspace/add': { params: WorkspaceAddParamsSchema, result: z.object({ workspace: WorkspaceGroupSchema }) },
  /**
   * 取消登记项目工作区：删掉根会话记在它下面的全部会话树（含已归档的，停下在跑的回合），再删工作区记录；文件夹里的文件不动。
   * 收到 internalError 时工作区可能还在。有会话要删却缺少贡献点服务时一个会话都不删，删除开始后清理出错仍取消登记。
   * 以随后 sessions/changed 推送的工作区列表为准。默认工作区回参数错误，没有这个工作区回 not-found。做完之前
   * workspaces 里照样列着它，会话数随删除递减；这期间在它里面建会话、再取消登记它，都回 not-found
   */
  'workspace/remove': { params: WorkspaceRemoveParamsSchema, result: EmptySchema },
  /** 列一个本机文件夹下的子文件夹，给界面逐层选目录；相对路径、不存在、不是文件夹、读不了回参数错误 */
  'dirs/list': { params: DirsListParamsSchema, result: DirsListResultSchema },
  /**
   * 给工作区加一个附加目录（这个工作区里的会话共用）：交给触及服务的 addDir；不能用的回参数错误，消息是它给的原因。触及服务
   * 不在回 unsupported；键不是登记着的工作区（含聊天窗口的键），或它正在取消登记、等的期间被取消登记，回 not-found。改了的
   * 经 sessions/changed 推出最新的各组
   */
  'workspace/dirs/add': { params: WorkspaceDirParamsSchema, result: EmptySchema },
  /** 去掉工作区的一个附加目录：交给触及服务的 removeDir，没有对得上的回参数错误；其余同 workspace/dirs/add */
  'workspace/dirs/remove': { params: WorkspaceDirParamsSchema, result: EmptySchema },
  // 会话设置：会话设置服务不在时这几个方法都回 unsupported。写入不合字段、不适用于这一处、没登记的项回参数错误，什么都不改
  /** 适用于这个会话的设置项（只能设到场所为止的不列），各带本会话这一层的值、生效值与来源 */
  'session/config/get': { params: SessionTargetSchema, result: SettingRowsSchema },
  /** 写本会话这一层的一项，回最新的各行 */
  'session/config/update': { params: SettingUpdateParamsSchema, result: SettingUpdateResultSchema },
  /**
   * 可以设的各层，按层的先后：全局；各平台档（已装适配器的平台加配置里写过的）；各平台类型档（每个平台声明的类型加配置里写过的，
   * 没声明类型的平台不单列；声明了显示名的称呼是它）；全部场所（工作区在前，先后同列表里的 workspaces；称呼不带平台：取了名的
   * 工作区写「工作区「名字」」，窗口写类型的显示名（没声明时写类型名）与窗口名，另带平台与类型名）。
   * order 是层表：全部层的名字与称呼，按先后（后面的压过前面的），界面的来源文字、先后说明与选层都按它
   */
  'session/config/layers': {
    params: EmptySchema,
    result: z.object({
      layers: z.array(
        z.object({
          layer: SettingLayerSchema,
          label: TextSchema.optional(),
          platform: z.string().optional(),
          type: z.string().optional(),
        }),
      ),
      order: z.array(z.object({ name: z.string(), label: TextSchema })),
    }),
  },
  /**
   * 一层的各行（只列在这一层可写的项），形状与会话的相同，各带解析到这一层为止的生效值与来源。newSession 为真时给的是这条连接
   * 在这个工作区新建的会话（`session/create` 带上它建出的）此刻会有的各行：只列适用于它的项，没有本会话这一层的值，生效值与来源
   * 按它会走的链解析（全局、入口平台档、工作区场所），另带 platform；入口平台是这条连接身份的平台。这时 layer 只能是场所，
   * 不是登记着的工作区（含聊天窗口）的回 not-found
   */
  'session/config/layer/get': { params: SettingLayerTargetSchema, result: SettingRowsSchema },
  /**
   * 写一层的一项，回最新的各行。全局层就是插件配置；写了 preference 的字段，全局层是声明它的插件的本插件偏好。全局、平台档与
   * 平台类型档写进宿主的配置文档，场所写进场所记录
   */
  'session/config/layer/update': { params: SettingLayerUpdateParamsSchema, result: SettingUpdateResultSchema },
  /** 一个插件实例的设置项在全局之外写过的各处，按项分组；子会话逐个列出 */
  'session/config/overrides': { params: z.object({ plugin: z.string() }), result: SettingOverridesSchema },
  /** 记下 owner 看过这个会话，用于「我的」区的完成未读 */
  'session/markSeen': { params: SessionTargetSchema, result: EmptySchema },
  'session/subscribe': { params: SessionSubscribeParamsSchema, result: SessionSnapshotSchema },
  'session/unsubscribe': { params: SessionTargetSchema, result: EmptySchema },
  'session/history': { params: SessionHistoryParamsSchema, result: SessionHistoryResultSchema },
  'turn/send': { params: TurnSendParamsSchema, result: EmptySchema },
  /** 工具调用达到上限后继续 */
  'turn/continue': { params: SessionTargetSchema, result: EmptySchema },
  /**
   * 接着做被打断的最近一轮：以那一轮的事实（它的人、平台与类别）开一轮，不按发起请求的连接算。正在跑、上一次接着做还没
   * 落定、最近一轮没有被打断或那之后清过消息历史时回 conflict。交出就回，进展经条目推送
   */
  'turn/resume': { params: SessionTargetSchema, result: EmptySchema },
  'turn/abort': { params: TurnAbortParamsSchema, result: EmptySchema },
  /**
   * 手动压缩，压完才回。没有压缩服务回 unsupported，压缩失败回 internalError，时间线上的压缩通知同样写明失败。
   * 同一会话经本服务发起的压缩尚未完成时再次请求，直接回 conflict，时间线上没有新的通知
   */
  'session/compress': { params: SessionTargetSchema, result: EmptySchema },
  'turn/rewind': { params: TurnRewindParamsSchema, result: TurnRewindResultSchema },
  'turn/rewind/preview': { params: TurnRewindParamsSchema, result: TurnRewindPreviewResultSchema },
  /** 撤销这一轮上一次回滚对文件做的改动，带 rangeId 时撤销那次范围回滚；没有可撤销的回滚时结果里写原因 */
  'turn/rewind/undo': {
    params: z.object({ sessionId: z.string(), turnId: z.string(), rangeId: z.string().optional() }),
    result: TurnRewindResultSchema,
  },
  /** 清空待办 */
  'plan/clear': { params: SessionTargetSchema, result: EmptySchema },
  /** 指令菜单的列表；没有指令服务回 unsupported。指令随插件上下线增减，没有变更通知，要用时现取 */
  'commands/list': { params: SessionTargetSchema, result: CommandsListResultSchema },
  /** 这个会话改过的文件；没有检查点服务回 unsupported */
  'changes/list': { params: SessionTargetSchema, result: ChangesListResultSchema },
  /**
   * 一个改过的文件的差异：改动前的内容取检查点的备份，现在的内容经这条连接的身份签的触及凭据开本机文件视图读；不在 changes/list
   * 里的路径回 not-found，没有检查点服务回 unsupported
   */
  'changes/file': { params: ChangesFileParamsSchema, result: ChangesFileResultSchema },
  /**
   * 在场上报：active 为真表示页面可见且刚有键盘或指针活动，为假表示页面转到后台、即刻不在场。
   * 最近一次为真的上报在 10 分钟内即算在场；客户端在有活动时按需重报
   */
  'presence/update': { params: PresenceUpdateParamsSchema, result: EmptySchema },
  /**
   * 应答一个审批：先答先得，后到的回 approval-settled；应答人须能批这一张（canAnswer，这一轮的那个人拒绝自己这张除外），
   * 内容哈希须一致
   */
  'approval/respond': { params: ApprovalRespondParamsSchema, result: EmptySchema },
  /** 全部会话在跑的与保留的结束的后台任务；没有后台任务登记时回 unsupported */
  'background/list': { params: EmptySchema, result: z.object({ tasks: z.array(BackgroundTaskSchema) }) },
  /** 之后推 background/changed；后台任务登记晚些上线时照样推 */
  'background/watch': { params: EmptySchema, result: EmptySchema },
  /** 不认识的任务回 not-found，没有后台任务登记时回 unsupported */
  'background/output': { params: BackgroundOutputParamsSchema, result: BackgroundOutputSchema },
  /** 停一个后台任务：等它落定（最多几秒）才回，之后的状态经 background/changed 推出。被停止的不通知她 */
  'background/stop': { params: TaskTargetSchema, result: EmptySchema },
  /**
   * 把一张带 canBackground 的工具卡上的调用当场转到后台，与等满让出时限转后台结果相同：卡片以转后台的那段收尾、带 taskId，
   * 任务经 background/changed 推出。在等审批的到批准时才转。不是这个会话里在前台跑的可转后台调用回 not-found，没有后台任务
   * 登记时回 unsupported
   */
  'background/move': { params: BackgroundMoveParamsSchema, result: EmptySchema },
  /**
   * 停掉这个会话下面的全部后台工作：它自己的后台任务、各级子会话的回合与它们的后台任务。不停它自己的回合（那是 turn/abort）
   */
  'background/stopAll': { params: SessionTargetSchema, result: EmptySchema },
} as const;

/** 服务端推送：名字 → 参数的 schema */
export const sessionNotifications = {
  'features/changed': FeaturesChangedParamsSchema,
  'sessions/changed': SessionsChangedParamsSchema,
  /**
   * 会话设置变了：设置项随插件启停增减、场所或会话这一层被改写、会话增删、工作区登记与取消登记（层的列表变了），或宿主配置文档
   * 变了（插件配置、平台档、平台类型档等）。不带参数，客户端重取打开着的设置
   */
  'session/config/changed': EmptySchema,
  'item/started': ItemPushParamsSchema,
  'item/delta': ItemDeltaParamsSchema,
  'item/completed': ItemPushParamsSchema,
  'session/resync': SessionResyncParamsSchema,
  'approval/requested': ApprovalRequestedParamsSchema,
  'approval/settled': ApprovalSettledParamsSchema,
  /** 后台任务变了：开始、结束、停止与删除立即推；只有最后一行与最后输出时间变了的合并起来，每秒至多一次 */
  'background/changed': BackgroundChangedParamsSchema,
} as const;

export type SessionMethod = keyof typeof sessionMethods;
export type SessionMethodParams<M extends SessionMethod> = z.infer<(typeof sessionMethods)[M]['params']>;
export type SessionMethodResult<M extends SessionMethod> = z.infer<(typeof sessionMethods)[M]['result']>;
export type SessionNotification = keyof typeof sessionNotifications;
export type SessionNotificationParams<N extends SessionNotification> = z.infer<(typeof sessionNotifications)[N]>;

// ════════════════════════════════════════════════════════════
// 服务
// ════════════════════════════════════════════════════════════

/** 一条连接的对端，由传输层在认证之后给出 */
export interface SessionPeer {
  identity: Identity;
  /**
   * 这条连接所在的审批面：传输层经 approvals 的 registerSurface 登记得到的句柄。连接上的在场上报与应答都记在它的
   * 登记身份名下，连接自己报不了别的面
   */
  surface: ApprovalSurface;
  /** 服务端要断开这条连接（握手版本不合、会话服务停止）时调用，传输层据此关闭底层连接 */
  disconnect(reason: string): void;
}

/** 服务端这一侧的连接 */
export interface SessionConnection {
  /** 收到一帧文本。返回的 Promise 在这一帧处理完、回应已发出时落定，不会被拒 */
  receive(frame: string): Promise<void>;
  /** 底层连接已关闭：撤掉这条连接上的订阅，此后不再发送 */
  close(): void;
}

export interface SessionProtocolService {
  /** 接入一条连接；send 发出一帧文本 */
  connect(peer: SessionPeer, send: (frame: string) => void): SessionConnection;
  /**
   * 核验条目附件里的文件句柄：是这次启动内为这个会话签发的，回它指向的存储地址与文件名；伪造的、改动过的、
   * 别的会话的、会话服务重启之前签发的回 undefined。传输层据此读出文件，一律当附件下发
   */
  resolveFile(sessionId: string, handle: string): { uri: string; name: string } | undefined;
}

export const sessionProtocol = defineService<SessionProtocolService>('session-protocol');
