import { defineService } from '@aalis/core';
// ----- 权限服务接口 + 执行守卫契约（数字等级模型）-----
//
// 模型：操作能力（capability）+ 用户数字等级（level，整数，越大越高）+ 操作的权限声明（门槛与要不要确认）+ 权限组（具名的放行集合）。
//   - owner = ∞，可执行任意能力、可管理所有人的权限（不入等级表）。
//   - 裁决：deniedCapabilities（全局硬禁）> owner(∞) > 封禁（level < 0）> 用户 level >= 操作门槛 > 所属权限组覆盖；
//     门槛取操作声明的，owner 在 config.authorityOverrides 里改过的按改过的，组定义在 config.authorityGroups。
//   - 一轮带的是人（TurnPeople），不带等级：等级与组每次判时按名单里各人此刻的现查，人人都过才放行。
//   - 单 owner 终态：等级与组成员只由 owner 管理（无委托树 / 子委托）。
//
// 任何需要「执行前权限校验」的服务（工具、指令的提供者等）从本包导入
// ExecutionGuard / ExecutionGuardContext；消费权限服务的插件导入 AuthorityService。

import type {} from '@aalis/api-contributions'; // declaration merging 锚点（下方贡献点 authority:scope）
import { fingerprint, type TextRef } from '@aalis/schema-i18n';
import { type FromTurn, type IncomingMessage, oneSpeaker } from '@aalis/schema-message';

/** 细粒度能力标识，如 tool:file.write、command:shutdown */
export type CapabilityId = string;

/** 门槛：等级（整数），或只有 owner */
export type Threshold = number | 'owner';

/**
 * 一个操作（工具、指令）的权限声明，登记时给：
 * - level：普通门槛。这次碰的东西有在范围外的（由判定得出）按它；
 * - inScope：范围内门槛，只有动作可能落在某个范围（档位给的本机范围、别的会话的范围）里的工具有。这次碰的全部在范围内时改用它，
 *   没写的仍按普通门槛；
 * - confirm：不在范围外时要不要确认，即全部在范围内、或这次没碰有范围的东西（指令与不声明 touches 的工具一直是这种）。范围外
 *   一律要确认，不看它。确认是操作的属性，不分人：工具由模型调用，确认是一张够这次门槛的人能批的审批；指令由人亲手输入，
 *   确认是向发出者本人核对意图（{@link ExecutionGuardContext.confirmIntent}）。
 *
 * 各项 owner 都能在 config.authorityOverrides 里逐个改。
 */
export interface OperationPolicy {
  level: Threshold;
  inScope?: Threshold;
  confirm: boolean;
}

/** 没写权限声明的操作（今后新登记的、第三方的）按它：只有 owner、要确认 */
export const UNDECLARED_POLICY: OperationPolicy = Object.freeze({ level: 'owner', confirm: true });

/** 门槛比高低用的数：只有 owner 为正无穷 */
export function thresholdRank(threshold: Threshold): number {
  return threshold === 'owner' ? Number.POSITIVE_INFINITY : threshold;
}

/** 未登记外部身份的默认等级。 */
export const DEFAULT_AUTHORITY = 0;

/**
 * 按声明，默认等级的人不经权限插件用不了的操作：门槛高于默认等级，或要确认。没有权限插件时这类操作一律执行不了（等同人人都是
 * 默认等级、没人能确认）；有权限插件时它们可能要人批。工具执行器与指令表同一个判据
 */
export function needsAuthority(policy: OperationPolicy): boolean {
  return policy.confirm || thresholdRank(policy.level) > DEFAULT_AUTHORITY;
}

// ============================================================
// 执行守卫（跨切面：commands / tools 服务通过 setExecutionGuard 注入）
// ============================================================

/**
 * 调用所在的入站回合（只由 agent 工具循环填写，指令与其他调用方没有）。守卫据它判发起回合的类别，
 * 类别决定这次工具调用能不能出审批卡。
 */
export interface InboundTurn {
  /** 同 IncomingMessage.source：真人消息为 undefined，内部注入为注入方标识 */
  source?: string;
  /** 同 IncomingMessage.fromTurn：续做与子任务都带着发起它的那一轮，这一轮与它同一类别，主体按同一条判 */
  fromTurn?: FromTurn;
  /** 这一轮最近一条输入的平台消息 id（IncomingMessage.messageId）。转到后台的工具调用结束时，结束通知的回复据它引用这条消息 */
  messageId?: string;
}

/**
 * 只指一条登记的写法：名字接下划线与 source 的 FNV-1a 32 位散列（按 UTF-16 码元）的前 4 位十六进制，不依赖运行环境。工具与指令的
 * source 是登记方的实例 id，技能是贡献的全局键；限场所的另接 `\0` 与场所键。所以重启、重新登记后不变，换了场所（提升）后变
 */
export function hashedName(name: string, source: string): string {
  return `${name}_${fingerprint(source).slice(0, 4)}`;
}

/** 执行守卫上下文 —— 操作执行前权限检查的最小信息 */
export interface ExecutionGuardContext {
  /** 操作名称（指令名 / 工具名） */
  name: string;
  /**
   * 只指这一条登记（指令是跑的那一层）的写法（{@link hashedName}）。能力串有两种写法：`<type>:<name>` 管所有叫这个名字的，
   * `<type>:<alias>` 只管这一条；全局禁用与权限组放行任一个命中即算，门槛覆盖带 hash 的压过不带的
   */
  alias: string;
  /** 操作类型 */
  type: 'command' | 'tool';
  /** 操作的权限声明（没写的已按 {@link UNDECLARED_POLICY} 补上）；owner 在 config.authorityOverrides 里改的由守卫叠上 */
  policy: OperationPolicy;
  /** 会话 ID */
  sessionId: string;
  /** 来源平台（会话语义；等级判定见 people） */
  platform: string;
  /** 用户 ID（物理发言者；等级判定见 people） */
  userId?: string;
  /**
   * 这一轮的人：入站回合里由 {@link originTurnOf} 拼，指令一路是发出者，不在入站回合里的调用方填它代谁执行的名单，没有人的是空名单；
   * 等级裁决（authorize）、免确认与审批都按它，每次判时现查
   */
  people: TurnPeople;
  /** 工具所属的工具分组（工具一路由执行器填，指令没有）：原样转给 authorize，权限组的 `tool-group:` 条目按它覆盖 */
  toolGroups?: readonly string[];
  /** 操作参数 */
  args?: Record<string, unknown>;
  /**
   * 系统/受信源（如定时任务，无人能点交互确认）：仍走 authorize 评估调用者能力，**不**绕过它（防提权）。
   * 已授权时跳过确认；只在这一轮的人都是 owner 的账号时生效。
   */
  skipConfirm?: boolean;
  /** 调用所在回合的 id（工具调用由 agent 工具循环填写）；审批随回合结束撤销 */
  turnId?: string;
  /** 这次工具调用的 id（同 ToolCallContext.callId）；审批卡据它挂到工具卡上 */
  callId?: string;
  /** 调用所在的入站回合；缺省 = 调用不在由入站消息驱动的回合里（编排的节点、MCP 服务端等） */
  inbound?: InboundTurn;
  /**
   * 向发出者本人核对意图（指令用）：调用方能在同一会话里当面问到发出者时提供，resolve true 为发出者确认。
   * 需要确认的指令没有它（定时任务、编排注入的指令）就无从确认，按拒绝处理
   */
  confirmIntent?: () => Promise<boolean>;
  /** 调用方的中止信号（回合中止、工具撤回登记等）：守卫等审批期间断开，审批即撤销 */
  signal?: AbortSignal;
  /** 调用里写的原因（工具参数 `_approval` 的 `reason`，执行器取出、不交给处理函数）：出审批卡要它，写在卡上 */
  reason?: string;
  /** 调用里写的出沙箱申请（`_approval` 的 `request`，原样）：没写原因、出不了卡时，回的写法照它填 */
  request?: Readonly<Record<string, unknown>>;
  /**
   * 声明了 touches 的工具这次调用要碰的全部目标各自的判定（经工具调用上下文的 approveFor 交来）：取别的会话的东西，或碰本机。
   * 没给的不是这种调用。有拒的按第一个拒的原因拒、不出卡；全部在范围内（{@link withinScope}）时按范围内门槛（没写的按普通门槛）
   * 与 confirm 判；有在范围外的按普通门槛、一律要确认；有带 ask 的要 owner 批（受信来源也不免），卡上写各项的 ask
   */
  judgments?: readonly Judgment[];
}

/**
 * 一个目标的判定：取别的会话的一样东西（会话管理的取用规则给），或碰本机的一个目标（触及凭据给）。放行的带在不在范围内（取用
 * 范围；碰本机的看档位许不许可这一项），归人所有的东西（如定时任务，建它的那一轮的人都是主人）带主人；要 owner 批的带 ask，写这一项与原因；判不出
 * 或不可申请的拒绝，带一句原因
 */
export type Judgment =
  | { ok: true; inRange: boolean; holders?: readonly [UserIdentity, ...UserIdentity[]]; ask?: string | TextRef }
  | { ok: false; reason: string | TextRef };

/**
 * 对一个目标做的事对这一轮的人在不在范围内：有主人的，这一轮的人都在主人里（平台与账号相同）才算，不看判定的 inRange；夹着主人
 * 以外的人的不算，没有人的一轮也不算。没主人的，按判定的 inRange
 */
export function withinScope(people: TurnPeople, judgment: Extract<Judgment, { ok: true }>): boolean {
  const { holders } = judgment;
  if (holders === undefined) return judgment.inRange;
  return (
    people.length > 0 &&
    people.every(who => holders.some(holder => holder.platform === who.platform && holder.userId === who.userId))
  );
}

/**
 * 一种范围的说明：判这种范围、给判定写 inRange 的插件交给贡献点 `authority:scope`，贡献的 id 写成「对象:动作」（如 local:read、
 * session:read），工具登记的 touches 引用它；权限的实现照登记列给 owner 看。field 是交它的插件实例自己的一个会话设置字段，
 * 范围随它变的给：列出它现在在各层的值
 */
export interface ScopeContribution {
  /** 这种范围管的是什么，如本机文件、别的会话的东西 */
  label: string | TextRef;
  /** 怎么算在范围内 */
  rule: string | TextRef;
  field?: string;
  /** 去哪改 */
  where?: string | TextRef;
}

declare module '@aalis/api-contributions' {
  interface ContributionPointMap {
    'authority:scope': ScopeContribution;
  }
}

/**
 * 一次判定：放行，或带一句原因拒绝（原因可以是文字对象，指令一路作为回复交给发出者、由出口按读者语言渲染，工具一路交给模型、
 * 取 toSource）
 */
export type Verdict = { ok: true } | { ok: false; reason: string | TextRef };

/**
 * 发起回合的类别，按这一轮从哪里来算，不看会话类型与受众，也不判是不是 owner（不按这一轮的人算：owner 建的定时任务会把创建者写成
 * 这一轮的人）：
 * - `hand`：有人的、人亲手发来的消息（不带来源，含群里没点名、被频率触发挑中的插话），不论在哪个会话、是不是 owner；还有沿发起它
 *   的那一轮回到这样一轮的续做，以及它派出的子任务；
 * - `autonomous`：定时任务、编排、空闲与主动发言、开话题、平台请求事件等其余注入与它们的续做、派出的子任务，没有人的一轮（她自己
 *   开口），以及不在入站回合里的调用（含编排的工具节点、MCP 服务端派出的子任务）。
 *
 * 只有 `hand` 的一轮能出审批卡，由执行守卫判
 */
export type OriginKind = 'hand' | 'autonomous';

/**
 * 一轮的事实：执行守卫上下文的这几项，调用方按同样的口径填（由入站消息拼时用 {@link originTurnOf}）。判发起回合的类别只用 people 与
 * inbound；sessionId、platform、userId 是这一轮的事实，给工具调用上下文、触及与子任务用
 */
export type OriginTurn = Pick<ExecutionGuardContext, 'sessionId' | 'platform' | 'userId' | 'people' | 'inbound'>;

/**
 * 一条输入的人：带发起它的那一轮的（续做与子任务）取那一轮的名单，没有时取它自己带的名单（定时任务等注入方写的），再没有时是
 * 发言者（插话不带名单，就是发言者），没有发言者的是空名单
 */
export function peopleOf(message: IncomingMessage): TurnPeople {
  return (
    message.fromTurn?.people ??
    message.people ??
    (message.userId ? [{ platform: message.platform, userId: message.userId }] : [])
  );
}

/**
 * 由一轮的输入拼这一轮，拼一轮的唯一函数：agent 据它填工具调用上下文，调用方不各自拼。不查权限服务、不算等级、不判 owner。一轮的
 * 输入可以出自几个人：
 * - 这一轮的人：各条输入的 {@link peopleOf} 按输入先后接起来，平台与账号都相同的只留第一个（owner 的几个账号按字面算几个人）；有一条
 *   输入的人为空时整轮是空名单
 * - 发言者：各条输入的物理发言者相同时是他，不同时没有；缺省时取发起它的那一轮的（续做的通知不带发言者，工具眼里是发起它的人在调）
 * - 入站回合：来源与发起它的那一轮取第一条（同一轮的输入来源相同，带来源的注入各自成一轮），平台消息 id 取最近一条
 */
export function originTurnOf(inputs: readonly [IncomingMessage, ...IncomingMessage[]]): OriginTurn {
  const [first] = inputs;
  const { sessionId, platform, source, fromTurn } = first;
  const lists = inputs.map(peopleOf);
  const people: UserIdentity[] = [];
  if (lists.every(list => list.length > 0)) {
    for (const who of lists.flat()) {
      if (!people.some(seen => seen.platform === who.platform && seen.userId === who.userId)) people.push(who);
    }
  }
  return {
    sessionId,
    platform,
    userId: oneSpeaker(inputs) ? (first.userId ?? fromTurn?.userId) : undefined,
    people,
    inbound: { source, fromTurn, messageId: inputs[inputs.length - 1].messageId },
  };
}

/** 执行守卫函数。由权限服务的提供者通过 setExecutionGuard() 注入，停用时摘掉。 */
export type ExecutionGuard = (ctx: ExecutionGuardContext) => Promise<Verdict>;

// ============================================================
// 能力统一闸
// ============================================================

/**
 * 能力统一闸请求：一次敏感操作在边界处声明它触达的能力。
 *
 * tools / commands 的执行守卫在操作边界调用 authorize 过这道闸。
 */
export interface AuthorizeRequest {
  /** 操作主能力（tool:<name> / command:<name> / setting:<实例 id>/<键>） */
  capability: CapabilityId;
  /**
   * 只指一条登记的能力串（`<type>:<alias>`，见 {@link ExecutionGuardContext.alias}）：给了的只判那一条，两种写法都认，全局禁用与
   * 权限组放行任一个命中即算，门槛覆盖带 hash 的压过不带的。不给时问的是 capability 这个名字：它此刻登记着的每一条各按自己的
   * alias 这样判，全部过了才算过（同名的几条里收紧了任何一条都不过）；一条登记都没有的只按 capability 判
   */
  alias?: CapabilityId;
  /** 操作声明的门槛（工具与指令是权限声明的普通门槛，会话设置项是字段声明的）；owner 在 config.authorityOverrides 里改过的按改过的 */
  level: Threshold;
  /** 被裁决的工具所属的工具分组（工具一路由执行器填，指令没有）：权限组的 `tool-group:` 条目按它覆盖，权限服务不反查工具表 */
  toolGroups?: readonly string[];
}

// ============================================================
// 用户身份
// ============================================================

/** 跨平台用户身份标识：一个人 */
export interface UserIdentity {
  platform: string;
  userId: string;
}

/**
 * 这一轮的人：按进这一轮的先后排，平台与账号都相同的只留第一个，账号不为空串；空列表即没有人。不带等级、组，也不带是不是
 * owner：权限服务每次判时现查
 */
export type TurnPeople = readonly UserIdentity[];

/** listUsers 返回的用户记录 */
export interface AuthorityUserEntry {
  platform: string;
  userId: string;
  /** owner = ∞，拥有一切 */
  isOwner: boolean;
  /** 用户等级（整数，越大越高；owner 不入表，此处为非 owner 外部身份的登记等级；缺省 0，封禁=负数） */
  level: number;
  /** 可选备注（这人是谁） */
  note?: string;
}

// ============================================================
// 权限服务接口
// ============================================================

export interface AuthorityService {
  /** 是否为 owner（owners 配置命中 → 拥有 `*`） */
  isOwner(platform: string, userId?: string): boolean;

  /**
   * owner 在这个平台登记的账号：配置 owners 里这个平台的第一个，没有时为 undefined。本机控制台（webui 的 console）
   * 恒为 owner，但不是登记的账号，不算
   */
  ownerOn(platform: string): UserIdentity | undefined;

  /**
   * 统一权限闸 —— tools / commands 的执行守卫在操作边界调用本方法。全局硬禁拒；名单里有人被封禁（level < 0）拒；名单里每个人
   * 各自过（是 owner，或等级不低于门槛，或所属权限组覆盖这个操作），人人都过才放行。空名单按一个查不到记录的人算（0 级、没有组、
   * 不是 owner）。等级与组每次判时现查。
   * 门槛取 config.authorityOverrides 里这个能力的 level（带 hash 的那条压过不带的；不带 alias 的按这个名字登记着的每一条各判一遍，
   * 见 {@link AuthorizeRequest.alias}），没有时取 request.level，组的放行条目取自 config.authorityGroups。
   * 门槛不够时拒绝语的当前等级写没过的人里最低的；门槛为只有 owner 时拒绝语写只限 owner，不写 Infinity。
   * @returns null 放行；否则为拒绝原因，可以是文字对象（读法同 {@link ExecutionGuard} 的返回值）
   */
  authorize(people: TurnPeople, request: AuthorizeRequest): string | TextRef | null;

  /**
   * 名单里每个人的等级都够这个门槛：owner 恒过，封禁（等级为负数）恒不过，其余等级不低于门槛才过；空名单按 0 级。不看能力、
   * 权限组与硬禁（那些归 authorize），给按层固定的门槛用。`meetsLevel(people, 'owner')` 即这一轮的人都是 owner 的账号
   */
  meetsLevel(people: TurnPeople, threshold: Threshold): boolean;

  /**
   * 读一次 owner 在 config.authorityOverrides 里写的覆盖，交回按这一份查生效声明的函数：一条登记的生效声明是 declared（插件的声明）
   * 叠上覆盖，capability 是不带 hash 的写法、alias 是只指这一条的写法，带 hash 的那条的各项压过不带的。执行守卫判门槛与确认按的是
   * 同一种叠法；工具执行器每次取声明取一个，据它定交给模型的声明里补不补申请参数。交回的函数是调用这一刻的快照，配置之后改了要重新取
   */
  policies(): (capability: CapabilityId, declared: OperationPolicy, alias: CapabilityId) => OperationPolicy;

  /**
   * 设置 target 外部身份的等级（覆盖式整数；level=0 默认值且记录里没有备注等别的内容则清记录）。
   * 单 owner 终态：权限只由 owner 管理。调用方（WebUI action、指令）自行确保仅 owner 可达（防自授）。
   */
  setUserLevel(target: UserIdentity, level: number): void;

  /** 删除用户记录（等级一并清除，回退默认 0） */
  removeUser(platform: string, userId: string): void;

  save(): void;
  listUsers(): AuthorityUserEntry[];
}

// ============================================================
// ConfigDocument declaration merging —— authority 域业务字段
// ============================================================
//
// 配置文档契约只声明宿主层字段；authority 域业务字段经 declaration merging 注入，
// 让文档契约不知晓任何权限语义。
declare module '@aalis/core' {
  interface ConfigDocument {
    /** owner 列表（owner = `*`，拥有一切） */
    owners?: UserIdentity[];
    /**
     * 全局能力封禁（glob）：命中即拒，连 owner 都压过（系统级硬禁用，慎用）。工具与指令写名字的管所有叫这个名字的，写名字加 hash
     * （{@link hashedName}）的只管那一条
     */
    deniedCapabilities?: string[];
    /**
     * owner 对单条操作的权限声明的覆盖（能力键 `type:name`，如 `tool:weather`、`setting:<实例 id>/<键>`）：写了的那几项代替
     * 插件的声明，门槛可以写成只有 owner，也可以把只有 owner 调低；确认的覆盖不分人，对所有会话生效。工具与指令的键写名字的管
     * 所有叫这个名字的，写名字加 hash 的只管那一条，两条都有时带 hash 的那条的各项压过不带的
     */
    authorityOverrides?: Record<string, Partial<OperationPolicy>>;
    /**
     * 权限组：组名 → 放行条目。条目写成 `tool:<名或通配>`、`command:<名或通配>`（名字加 hash 的只放那一条，通配同
     * deniedCapabilities）或 `tool-group:<工具分组名>`（工具的分组里有它即覆盖）；裸 `*` 与别的前缀不命中任何操作。组只加放行：
     * 等级不够的操作，所属组里有一条覆盖它即放行；硬禁与封禁照旧先拒，确认照旧。成员记在实现的用户数据里，指向没定义的组不放行。
     */
    authorityGroups?: Record<string, string[]>;
  }
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const authority = defineService<AuthorityService>('authority');
