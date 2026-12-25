// ----- Gateway 服务接口 -----
//
// Gateway 是 Aalis 的运行时编排中枢：
//   - 入站：监听 `inbound:message`，按 INBOUND_PHASE_ORDER 顺序运行
//           inbound:command → inbound:trigger → inbound:flow → inbound:dispatch
//           四个命名相位，dispatch 的默认动作是调用 agent.handleMessage。
//           dispatch 之前任一相位被 swallow（handler 不调用 next）即停止后续调度。
//   - 出站：提供 `dispatchOutbound()` 接口，运行 `outbound:dispatch` 钩子链，
//           默认动作是向 `outbound:message` 事件总线广播，平台插件接收并发送。
//
// 需要 gateway 的插件在 uses 里声明 `gateway` 描述符。core 无入站路由兜底：
// 不加载 gateway 则 `inbound:message` 无人消费、消息静默丢弃，按必需件对待。

import type { AgentService } from '@aalis/api-agent';
import type {} from '@aalis/api-events'; // declaration merging 锚点（下方 EventMap 增强）
import type {} from '@aalis/api-hooks'; // declaration merging 锚点（下方 HookContextMap 增强）
import { resolveSessionType, type SessionTypeDecl } from '@aalis/api-platform';
import { defineService } from '@aalis/core';
import type { SchemaField } from '@aalis/schema-config';
import type { IncomingMessage, OutgoingMessage } from '@aalis/schema-message';
import { t } from './texts.js';

/**
 * 入站相位共享数据结构
 *
 * 同一条消息在 `inbound:command` → `inbound:trigger` → `inbound:flow` → `inbound:dispatch`
 * 四个相位间被同一对象引用传递：中间件就地改它，不换成别的对象。交给 agent 的 arrive 与 handleMessage 的都是它（一到就记下的
 * 时间戳写在它上面，见 api-message-archive 的 recordArrival）；网关在指令相位里处理掉的上面标 takenAsCommand，处理完时还没标交接完的
 * 标上 handedOver（都见 schema-message）。
 */
export interface InboundPhaseData {
  message: IncomingMessage;
  metadata: Record<string, unknown>;
  /** 当前可用的 agent 服务（不在时为 undefined），每次读取时取当前的：相位之间与中间件等待期间可能换人 */
  readonly agent: AgentService | undefined;
  /**
   * 这条入站所在的聊天窗口：网关对没有 source 的入站按这个平台适配器的类型声明算一次（{@link chatScopeOf}），平台服务缺席时
   * 按没声明类型算；带 source 的内部注入没有。回复策略据它的多方标记判生效范围
   */
  chat?: ChatScope;
  /**
   * 在这个会话的入站先后里等前面的都处理完：排在这一条前面的都判完（交给了 agent，或被相位挡下、放掉），其中人说的都落定（所在的
   * 一轮结束；agent 停下时还没进一轮、交了回来的，等到它回来再交、答完，或回了没有 agent 服务的那句），再等 agent 那里这个会话空闲
   * （AgentService 的 idle）。交回这时会话是不是还是这一条到时的那一代（会话管理契约的 deletedSince；删除开始了为假，这时会话管理
   * 不在的为真）。只给在指令相位里处理掉这一条（不往下走）的一方用：调用即定下它的位置，它不记进聊天记录，后到的
   * 不再等它记；后到的照常记、照常判，到这一条的入站处理结束之后才交给 agent
   */
  preceding(): Promise<boolean>;
  /**
   * 指令相位里认得出这是指令的写法、登记里却没有它的一方写上，照常往下走（next）：agent 登记的指令随它停下撤回。agent 不在、宿主里还有
   * 插件在关或在起（它在重载，或宿主刚启动）时，网关等它回来、排在这一条前面的话都交给了它，去掉这一项、把指令相位从头再走一遍，由那时
   * 登记着的认。相位里谁处理掉了的、它一直在的、都落定了还没有它的、等满时限的（派发时等它也算在同一个时限里）不再走，当普通的话。
   * 清空消息历史只放掉话（见 GatewayService 的 clearing），等着的指令照样认
   */
  unknownCommand?: boolean;
  /**
   * 不往下走（不调 next）而这句话要留在历史里的一方在返回之前调：判下来她不回的，说话的人被封禁的。只登记；这个相位没走到底的，由网关
   * 在这条入站处理结束之前经消息存档的 archiveIncoming 记（哪些不落档由它定），走到底了的不算。记之前等同会话里更早到的都定了位置（见
   * GatewayService 的 placed），历史里照到达的先后。正在清消息历史的等清完，随清空放掉的（见 GatewayService 的 clearing）与会话删过的
   * 不记；存档、会话管理在重载的等它们回来，至多 30 秒，等不到存档的不记。写不进时网关告警
   */
  keep(): void;
}

// ----- Gateway 域钩子声明 -----

declare module '@aalis/api-hooks' {
  interface HookContextMap {
    'inbound:command': InboundPhaseData;
    'inbound:flow': InboundPhaseData;
    'inbound:trigger': InboundPhaseData;
    'inbound:dispatch': InboundPhaseData;
    /**
     * Gateway 出站钩子链（洋葱模型）。
     * 由 `GatewayService.dispatchOutbound()` 发起。
     */
    'outbound:dispatch': {
      message: OutgoingMessage;
      metadata: Record<string, unknown>;
    };
  }
}

// ----- Gateway 域事件声明 -----

declare module '@aalis/api-events' {
  interface EventMap {
    /**
     * Gateway 某个入站相位执行完毕（无论是否被 swallow）。
     *
     * 遥测插件可订阅此事件以：
     *   - 记录每个相位耗时
     *   - 统计 swallow 率
     *   - 追踪消息在管道中的流转路径
     *
     * 对主流程零侵入：observer 的异常不会影响入站处理。
     */
    'gateway:phase:done': [
      data: {
        phase: string;
        /** true = 链走到底（未被 swallow）；false = 某 handler 未调用 next() 终止了链 */
        reachedEnd: boolean;
        durationMs: number;
        sessionId: string;
        platform: string;
      },
    ];
  }
}

/**
 * Gateway 服务 —— 消息流编排中枢
 */
export interface GatewayService {
  /**
   * 主动注入一条入站消息（用于 idle-trigger、webui 直发、内部自检等）。
   * 与直接 `emit('inbound:message')` 一样走 gateway 入站相位链，返回时这条输入已落定：在相位里被挡下，或交给 agent 之后它所在的
   * 一轮结束、它被放掉。注入方据此知道它没开轮（返回时还没认到这一轮的结局）。带 source 的在 agent 不在时留到它回来再交，gateway 在这
   * 期间停下过的，等它也回来，期间都不返回。
   * 收下时打上到达序号与收到的时刻（schema-message 的 arrival 与 receivedAt）：等过前面的指令、等过清空才记进历史的，消息存档也按
   * 收到的时刻记；补漏收消息的平台适配器据它们认出哪些收到过
   */
  ingressMessage(message: IncomingMessage): Promise<void>;

  /**
   * 派发一条出站消息：运行 `outbound:dispatch` 钩子链（脱敏、限速、审计等中间件挂在这里），默认动作 emit `outbound:message`。
   * 约定：发出方经本接口发出站消息，平台适配器监听 `outbound:message` 接收最终发送指令。以网关为可选依赖的发出方在网关不在时
   * 直接 emit `outbound:message`，这条路不经钩子链。
   *
   * 消息带文字对象（`text`）时，先按这条消息所在会话（`{ sessionId, platform }`）的语言把它渲染进 content，再走钩子链；
   * i18n 缺席或渲染抛错时按原文渲染。
   */
  dispatchOutbound(message: OutgoingMessage): Promise<void>;

  /**
   * 清一个会话（sessionId 不给即全部会话）的消息历史时，由发起清理的一方包着整条清理调；clear 交回消息历史清成了没有，抛的错照样
   * 交给调用方、算没清成。从调用到清完，这些会话里还没交给 agent 的输入都先不往历史里写、不交，agent 在不在都一样；调用时已经在判的，判完也
   * 等清完。清成了的，比发起清空的那条入站早到的放掉、标上 cleared（schema-message），不再往下走，也不回没有 agent 服务的那句：人说的与
   * 宿主注入（带 source）、走到哪一步的都一样，排在没做完的指令后面的、等 agent 回来的、agent 停下时交回来的都算。晚到的与没清成的照到达的
   * 先后记、判、交。指令不是历史里的话，早到的也照样执行；它交回来接着走的那段话算话。在处理入站时调的按那条入站认早晚，不在的（那条处理完之后才到点的定时器也算）把调用时已经
   * 到了的都算早到。清空途中网关重载过也一样。会话管理在时（在重载的先等它回来，至多 30 秒），整次清空包在它的 clearing 里：往历史里补写旧消息的
   * 一方、agent 停下时还在写的收尾（它的 betweenClears）据此与清空错开。在跑的一轮与已交给 agent 的由它自己停下、按住（AgentService 的 clearing），两样都要调。
   * 删会话不用经它：删掉的会话按代号认
   */
  clearing(sessionId: string | undefined, clear: () => Promise<boolean>): Promise<void>;

  /**
   * 叫停这个会话此刻还没落定的话：人说的与宿主注入（带 source），走到哪一步的都一样，agent 停下时交回来、等着再交的也算。它们不再交给
   * agent，也不回没有 agent 服务的那句，经消息存档的 archiveIncoming 记进历史（不带回合；正在清消息历史的等清完，清成了的不记；判下来不用
   * 回的由挡下它的一方记）；存档也在重载的等它回来，从叫停起至多 30 秒。指令照样执行，它交回来接着走的那段话算话；调用之后到的照常。在跑的一轮与已交给 agent 的由它自己停
   * （AgentService 的 abort）：叫停连排着的一起放掉时两样都要调，agent 在不在都一样。返回这个会话里有没有这样的话，还没认出是不是指令的
   * 不算
   */
  abort(sessionId: string): boolean;

  /**
   * 此刻之前到这个会话的各条入站都定了位置时落定：记进了聊天记录，或处理到此为止、不一到就记（指令、被挡下、放掉、agent 不在）。往历史里
   * 补写旧消息的一方写之前等它，先收到的才排得到补的前面。前面的指令跑多久、清空按住多久、等 agent 回来等多久，就等多久；不能在会话管理的
   * betweenClears 的那一步里等：清空等那一步做完，按住的等清空
   */
  placed(sessionId: string): Promise<void>;
}

// ----- Gateway 入站生命周期相位 -----

/**
 * Gateway 入站消息生命周期相位（按下面的顺序串行执行）。
 *
 * 每个相位是一个独立的命名钩子键，对应一个职责清晰的拦截点。
 * 同一相位内部的多个 handler 按 **登记方的位次** 执行洋葱模型 (next 语义)，
 * 跨相位则由 gateway 的提供者顺序调度，无需任何优先级数字。
 *
 *   COMMAND  → 指令解析与执行（由指令服务的提供者占据）。指令的意图确认也在这里：发出者对确认提示的回复
 *              命中即吞掉、不进入后续相位，不会被当成插进在跑的一轮的输入
 *   TRIGGER  → 要不要开口：禁言关键词、点名识别与判定，结果写入 message.triggerType（由生效的触发插件
 *              占据，即 trigger 服务胜者）。预设了 immediate 的真人消息是已定为点名她的（只有指令服务的接着走
 *              会这样预设，平台适配器仍不设）：不再判要不要开口，禁言期与禁言关键词照查
 *   FLOW     → 节流硬闸：禁言期一律吞；回复后冷却与限速只挡非 immediate 触发，其中带 source 的
 *              内部注入不过冷却、仍受限速（由流控服务的提供者占据）
 *   DISPATCH → 默认派发到 agent.handleMessage（gateway 的提供者给出 default action）
 *
 * 任一相位的 handler 不调用 next() 即视为"我已处理"，
 * 整个入站管道立即停止（不再进入后续相位）。
 *
 * 第三方插件可以注册到任一相位以获得清晰的语义位置，
 * 无需理解优先级数字、无需与其他插件协商占位。
 *
 * @note 入站相位是 gateway 的概念，放在网关的契约里，core 不知道它。
 */
export const INBOUND_PHASE = {
  COMMAND: 'inbound:command',
  TRIGGER: 'inbound:trigger',
  FLOW: 'inbound:flow',
  DISPATCH: 'inbound:dispatch',
} as const;

/** 默认相位执行顺序（gateway 内部调度使用）。 */
export const INBOUND_PHASE_ORDER = [
  INBOUND_PHASE.COMMAND,
  INBOUND_PHASE.TRIGGER,
  INBOUND_PHASE.FLOW,
  INBOUND_PHASE.DISPATCH,
] as const;

export type InboundPhase = (typeof INBOUND_PHASE_ORDER)[number];

// ----- 回复策略的生效范围 -----
//
// 回复策略（触发判定、流控）只管房间：生效范围是一个可按会话设的字段，三个回复策略插件各自展开它，再写上自己的按会话声明
// （api-gateway 不依赖会话设置的契约）。取值：不生效、多方房间（默认）、一对一房间、全部房间；多方与否取聊天窗口的多方标记。

/** 「生效范围」字段：插件写 `audience: { ...REPLY_AUDIENCE_FIELD, session: { appliesTo: ['room'], prominence: 'common' } }` */
export const REPLY_AUDIENCE_FIELD = {
  type: 'select',
  label: t('audienceLabel'),
  description: t('audienceDescription'),
  default: 'multiParty',
  options: [
    { label: t('audienceOff'), value: 'off' },
    { label: t('audienceMultiParty'), value: 'multiParty' },
    { label: t('audienceOneToOne'), value: 'oneToOne' },
    { label: t('audienceAll'), value: 'all' },
  ],
} satisfies SchemaField;

/** 聊天窗口（多方标记 multiParty）在不在生效范围 audience 里；不认识的取值按不生效 */
export function audienceIncludes(audience: string, multiParty: boolean): boolean {
  return audience === 'all' || audience === (multiParty ? 'multiParty' : 'oneToOne');
}

/** 入站消息所在的聊天窗口：窗口键 `平台:类型:目标` 的三段与多方标记 */
export interface ChatScope {
  platform: string;
  /** 平台类型名 */
  type: string;
  /** 多方为 true，一对一为 false；安全判断只认它，不认类型名 */
  multiParty: boolean;
  /** 目标：多方为窗口 id（群号），一对一为对端账号；消息上没有时为空串 */
  targetId: string;
}

/**
 * 入站消息所在的聊天窗口，types 是这个平台的类型（api-platform 的 sessionTypesOf）：平台取 message.platform，
 * 类型名与多方标记经 resolveSessionType，目标按多方标记取（多方取 groupId，一对一取 userId：OneBot 的临时会话在私聊消息上
 * 也带群号，所以按类型取，不按有没有 groupId 取）
 */
export function chatScopeOf(
  message: Pick<IncomingMessage, 'platform' | 'sessionType' | 'groupId' | 'userId'>,
  types: readonly SessionTypeDecl[],
): ChatScope {
  const { name, multiParty } = resolveSessionType(types, message.sessionType);
  const targetId = (multiParty ? message.groupId : message.userId) ?? '';
  return { platform: message.platform, type: name, multiParty, targetId };
}

/** 窗口键的三段：平台、类型名、目标 */
type WindowParts = Pick<ChatScope, 'platform' | 'type' | 'targetId'>;

/** 键的前两段里的 `%` 与 `:` 按百分号转义：不合写法的名字（带 `:`）拼出来也不与别的窗口撞键 */
const escapeSegment = (segment: string) => segment.replace(/[%:]/g, char => (char === '%' ? '%25' : '%3A'));
const unescapeSegment = (segment: string) => segment.replace(/%25|%3A/g, code => (code === '%25' ? '%' : ':'));

/**
 * 聊天窗口的键 `平台:类型:目标`（场所的窗口键）。不含机器人账号，同一个群里几个账号的会话是同一个窗口。
 * 平台名与类型名按约定不含 `:`；适配器发出不合约定的名字时，前两段里的 `%` 与 `:` 转义成 `%25`、`%3A`，不同的窗口不会拼成
 * 同一个键。目标可以含 `:`（如频道的 `<guild>:<channel>`），原样放在最后
 */
export function windowKey({ platform, type, targetId }: WindowParts): string {
  return `${escapeSegment(platform)}:${escapeSegment(type)}:${targetId}`;
}

/** 拆开 {@link windowKey} 拼出的键：前两段还原转义，目标取第二个 `:` 之后的全部；不到三段时为 undefined */
export function parseWindowKey(key: string): WindowParts | undefined {
  const first = key.indexOf(':');
  const second = key.indexOf(':', first + 1);
  if (second < 0) return undefined;
  return {
    platform: unescapeSegment(key.slice(0, first)),
    type: unescapeSegment(key.slice(first + 1, second)),
    targetId: key.slice(second + 1),
  };
}

/** 要转义的码元：小写字母、数字与连字符以外的。不带 u 标志，代理项（含孤立的）逐个码元匹配 */
const ESCAPED_UNIT = /[^a-z0-9-]/g;
/** Windows 的保留设备名（不分大小写，转义之后只剩小写的会撞上） */
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

const escaped = (code: number) => `_${code.toString(16).padStart(4, '0')}`;

/** 窗口键的一段转成文件夹名，见 {@link windowDirSegments} */
function dirSegment(segment: string): string {
  if (segment === '') return '_';
  const name = segment.replace(ESCAPED_UNIT, unit => escaped(unit.charCodeAt(0)));
  return RESERVED_NAME.test(name) ? escaped(name.charCodeAt(0)) + name.slice(1) : name;
}

/**
 * 聊天窗口的文件夹在场所目录下的三段路径（平台、类型名、目标），每段各自转义：空段写 `_`；其余按 UTF-16 码元，小写字母、数字与
 * 连字符原样，别的码元写成 `_` 加四位小写十六进制（`_` 自己是 `_005f`，`.` 是 `_002e`，大写字母也转，汉字一个码元五个字符）；
 * 整段是 Windows 的保留设备名时第一个字符也写成 `_xxxx`。由此保证三件事：
 * - 结果只含 `[a-z0-9_-]`：没有分隔符、点、`..`，也没有尾随的点与空格；
 * - 可逆（单独的 `_` 是空段，`_xxxx` 还原一个码元，孤立的代理项也一样），所以不同的段不会得出同一个名字；
 * - 没有大写，所以在不分大小写的卷上也不撞。
 * 名字的长度不设上限：要转义的码元多的长段可能超过文件系统单段名字的上限，建文件夹的一方遇到时报错。
 * 目标为空的窗口照样有文件夹：按窗口键它们本来就是同一个场所
 */
export function windowDirSegments({ platform, type, targetId }: WindowParts): [string, string, string] {
  return [dirSegment(platform), dirSegment(type), dirSegment(targetId)];
}

/** 各键的队尾：一个键在途的最后一件；都交完时摘掉 */
export type Tails = Map<string, Promise<unknown>>;

/**
 * 同一个键的各件按调用的先后交付，交回这一件交付的结果。prepare 从调用时就开始、各件同时做，做完交回轮到它时要做的那一步；这一步
 * 排队：前面几件都做完了（成败不论）、这一件也备好了才做。不同的键互不等待。备的时候或那一步里抛的错以交回的 Promise 拒绝，不拦
 * 后面的；没有在途的键不留在 tails 里。收到入站的一方（平台适配器、会话服务）用它让同一个会话里收到的按收到的先后交给网关：附件
 * 落盘等准备同时做，网关打的到达序号与收到的先后一致
 */
export function inOrder<T>(tails: Tails, key: string, prepare: () => Promise<() => Promise<T>>): Promise<T> {
  const delivered = (tails.get(key) ?? Promise.resolve()).then(() => prepared).then(deliver => deliver());
  const tail: Promise<unknown> = delivered
    .catch(() => {})
    .finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
  tails.set(key, tail);
  // 先占好队尾，再立即准备。同步抛错也转成拒绝，轮到这一件时由交付链交给调用方。
  const prepared = (async () => prepare())();
  prepared.catch(() => {});
  return delivered;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const gateway = defineService<GatewayService>('gateway');
