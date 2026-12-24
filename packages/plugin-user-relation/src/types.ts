/**
 * 人物关系图数据模型 —— 事件图 (Event-centric) 形态。
 *
 * 设计要点：
 * - 单层 global 视图（跨平台 / 跨群聚合）；按"来源"在 evidence 里记录细粒度溯源，
 *   不再做 group/platform 物理隔离，避免 UI 切层与多份冗余更新带来的混淆。
 * - Person 复用 plugin-user-profile 的 `platform:userId` 作为稳定身份。
 * - Event 是一阶节点：群里被讨论的事件、作品、行为、事故、合作等都作为节点，
 *   人通过 person-event 边参与其中。person-person 直连边只承载长期身份性关系
 *   （CP / 友 / 对手 / 师徒等），不承载临时事件参与。
 * - 所有边都带 evidence[]：quote + messageIds，用于 webui 溯源与未来审计。
 */

/**
 * 社群隶属度条目（支持重叠社区）。
 *
 * 一个节点可属于多个社群，每个隶属度 ∈ (0, 1]：
 * - louvain / leiden（硬划分算法）：始终单元素 `[{id: communityId, weight: 1.0}]`
 * - slpa（原生重叠算法）：可多元素，weight = 该 label 在 SLPA memory 中的相对频率
 *
 * 不变式：weight 之和 = 1.0；按 weight 降序排列；`memberships[0].id === communityId`。
 */
export interface CommunityMembership {
  /** 社群标签 id（c0, c1, ...）；与同批 `communityId` 同源，跨重算不稳定。 */
  id: string;
  /** 隶属度权重 ∈ (0, 1]。 */
  weight: number;
}

/** 通用：可溯源的证据条目 */
export interface EvidenceRef {
  /** 来源会话 ID */
  readonly sessionId: string;
  /** 引用的原平台消息 ID 列表 */
  readonly messageIds: readonly string[];
  /** 关键原文片段（截断后保存，便于无需回查原会话即可解释） */
  readonly quote?: string;
  /** 提取时间戳（毫秒） */
  readonly extractedAt: number;
}

/** 人物节点 —— 与 plugin-user-profile 的身份体系对齐 */
export interface PersonNode {
  /** 复合 ID：`${platform}:${userId}` */
  readonly id: string;
  readonly platform: string;
  readonly userId: string;
  /** 显示名（昵称），提取只补空名，已有名字由平台昵称同步（rename-watcher） */
  readonly displayName?: string;
  /** 节点首次出现时间 */
  readonly firstSeenAt: number;
  /** 最近一次被强化（提到 / 参与事件）时间 */
  readonly lastSeenAt: number;
  /**
   * displayName 取自的那一句的时间戳，有值时 displayName 就是这一句带的昵称。时间戳是存档把这句记进会话历史时取的，一到就记的话
   * 取它到达的时刻，附件识别完才发归档事件的那一句带的仍是这个时刻。改名同步每认下一句就记下这一句的；提取写上名字时记他这批里
   * 带昵称的最晚一句。改名同步不认时间戳早于它的一句：等附件识别的旧话，归档事件会在新话之后才到，它带的昵称已经过时。
   * 还没有名字，或名字是模型给的（这批里他没说过带昵称的话）时没有
   */
  readonly nicknameSeenAt?: number;
  /** 最近一次在对话中被提及的时间（含本人发言）。用于「最近发烫」排序 */
  readonly lastMentionedAt: number;
  /** 总共被提及次数（每次 extractor 命中该节点 +1） */
  readonly mentionCount: number;
  /**
   * 最近一次 evictByQuota 计算出的全图 PageRank 分数。
   * 个性化向量按 kind 偏置（人>物>事），反映该节点在关系网中的结构性重要性。
   * 由 `evictByQuota` 写入，注入的重要度标记、`user_relation_node_score` 与同社群成员、社群概览的排序读它。
   * **未跑过淘汰的实例可能为 undefined**。
   */
  readonly lastPageRank?: number;
  /** lastPageRank 的写入时间戳 */
  readonly lastPageRankAt?: number;
  /**
   * 最近一次社群发现得到的**主社群**标签（字符串 id，跨重算不稳定，只在同一批节点间可比）。
   * 由 `evictByQuota` 运行完 PageRank 后随即计算并写入。
   * 主社群查询使用此字段，社群概览按查询快照重新计算隶属度。
   * 未跑过的实例为 undefined。
   */
  readonly communityId?: string;
}

/** 事件类别（粗分类，仅供 UI 上色与过滤） */
export const EventCategories = [
  'discussion', // 群内讨论某话题 / 作品 / 观点
  'conflict', // 冲突 / 争执 / 对线
  'collaboration', // 合作 / 共同行动
  'incident', // 突发事件 / 事故
  'milestone', // 里程碑 / 成就
  'other',
] as const;
export type EventCategory = (typeof EventCategories)[number];

interface DecayingWeight {
  /** 首次衰减前的权重，每次强化或手动调整后重新取基准 */
  readonly decayBase?: number;
}

/** 事件节点（时间性事件：发生过一次的事） */
export interface EventNode extends DecayingWeight {
  /** UUID */
  readonly id: string;
  /** 事件简称（LLM 提取生成，限长，便于图上显示） */
  readonly title: string;
  /**
   * 会话作用域（取值 = 提取它的会话，建事件时由调用方给出）。
   * 作用：同名事件去重 / 强化匹配时的「硬隔离」键——
   * - 同 title + 同 scope → 强化（同一件事）
   * - 同 title + 不同 scope → 独立节点（避免「约定下周活动」跨群串线）
   * - 整理时模型确认同一件事后，同名会话事件并入 global 事件。涉及 global 的别名边也允许跨作用域合并。
   */
  readonly sessionScope: string;
  /** 别名 / 历史 title，rename 时原 title 自动落到此处供检索 */
  readonly aliases?: readonly string[];
  /** 一两句话的事件摘要 */
  readonly summary?: string;
  readonly category?: EventCategory;
  readonly firstSeenAt: number;
  readonly lastReinforcedAt: number;
  /** 提取该事件的证据列表 */
  readonly evidence: readonly EvidenceRef[];
  /**
   * 节点合并强度 0~1。按编号或标题强化时 += 0.3（clamp 到 1.0），用于淘汰排序。
   * **语义 = 被强化次数累计，不是"重要性"**；真正的结构性重要性看 `lastPageRank`。
   */
  readonly weight: number;
  /** 最近一次在对话窗口中被提及的时间 */
  readonly lastMentionedAt: number;
  /** 总共被提及次数 */
  readonly mentionCount: number;
  /** rename 审计：每次改名追加一条 */
  readonly nameHistory?: readonly NodeNameAudit[];
  /** 最近一次 evictByQuota 计算出的 PageRank 分数（结构性重要性）。 */
  readonly lastPageRank?: number;
  readonly lastPageRankAt?: number;
  /** 最近一次社群发现的主社群标签（同批可比，跨重算不稳定）。 */
  readonly communityId?: string;
  /**
   * fnv1a-64 + djb2-64(title + '\n' + summary)，32 位 hex；embedding 提供者声明了 modelId 时后缀 `@<modelId>`。
   * title/summary 变更或换模型后值变 → 触发重 embed。
   */
  readonly embeddingHash?: string;
}

/**
 * 实体节点（持续存在的"东西"：作品 / 游戏 / 兴趣 / 地点 / 物品 / 话题）。
 *
 * **与 EventNode 的区别**：
 * - EventNode 表示"发生过的一次事件"（有起止时间感）；
 * - EntityNode 表示"持续存在的对象"，多个人可以分别与同一个 entity 建立关系（如"喜欢/玩/拥有/创作/讨厌"）。
 *
 * 经典场景：群里有两人都喜欢游戏《三角洲》 → 应建模为一个 EntityNode (entityKind='work', name='三角洲')
 * 两人通过 person-entity 边（role='enthusiast'）共同指向它；而不是放入一个事件标题。
 */
export const EntityKinds = ['topic', 'place', 'thing', 'work'] as const;
export type EntityKind = (typeof EntityKinds)[number];

export interface EntityNode extends DecayingWeight {
  /** UUID */
  readonly id: string;
  readonly entityKind: EntityKind;
  /** 实体名（图上显示，<=20字） */
  readonly name: string;
  /** 别名 / 同义词，用于去重匹配 */
  readonly aliases?: readonly string[];
  /** 一两句话的描述 */
  readonly summary?: string;
  readonly firstSeenAt: number;
  readonly lastReinforcedAt: number;
  readonly evidence: readonly EvidenceRef[];
  /**
   * 节点合并强度 0~1。按编号或类别与名称强化时 += 0.3（clamp 到 1.0），用于淘汰排序。
   * **语义 = 被强化次数累计，不是"重要性"**；真正的结构性重要性看 `lastPageRank`。
   */
  readonly weight: number;
  /** 最近一次 evictByQuota 计算出的 PageRank 分数（结构性重要性）。 */
  readonly lastPageRank?: number;
  readonly lastPageRankAt?: number;
  /** 最近一次社群发现的主社群标签（同批可比，跨重算不稳定）。 */
  readonly communityId?: string;
  /** 最近一次在对话窗口中被提及的时间 */
  readonly lastMentionedAt: number;
  /** 总共被提及次数 */
  readonly mentionCount: number;
  /** rename 审计：每次改名追加一条 */
  readonly nameHistory?: readonly NodeNameAudit[];
  /**
   * fnv1a-64 + djb2-64(entityKind + '\n' + name + '\n' + (summary ?? ''))，32 位 hex；embedding 提供者声明了
   * modelId 时后缀 `@<modelId>`。任一文本字段变更或换模型后值变 → 触发重 embed。
   */
  readonly embeddingHash?: string;
  /** 整理里经模型核验真合并后留下、摘要待重写：重写写成时去掉；没写成的（中止、模型失败或回空）留着，下次整理补写 */
  readonly summaryStale?: true;
}

/**
 * 节点改名审计记录（仅 Event/Entity 可改名；Person.name 与 platform displayName 绑定，禁改）。
 *
 * 每次 `renameNode()` 调用追加一条；老 name 同步追加到 `aliases`，所以即便回滚成本也很低。
 */
export interface NodeNameAudit {
  /** 改名前的 name / title */
  readonly from: string;
  /** 改名后的 name / title */
  readonly to: string;
  /** 时间戳 ms */
  readonly at: number;
  /** 触发来源标识：'llm' / 'manual' / 'consolidate' / 系统其它 */
  readonly by?: string;
  /** 改名理由（≤80 字，由 LLM 或调用方提供） */
  readonly reason?: string;
}

/**
 * 边权 audit：correctEdge 修改 weight 时写入 edge.weightHistory[]。
 * 物理删除的边随边一起销毁，不留 audit（避免脏数据堆积）。
 */
export interface EdgeWeightAudit {
  readonly from: number;
  readonly to: number;
  readonly action: 'weaken' | 'strengthen';
  readonly at: number;
  readonly by?: string;
  readonly reason?: string;
}

/** 人 → 事件 的参与角色 */
export const PersonEventRoles = ['initiator', 'participant', 'witness', 'target', 'reporter'] as const;
export type PersonEventRole = (typeof PersonEventRoles)[number];

export const Sentiments = ['positive', 'negative', 'neutral', 'mixed'] as const;
export type Sentiment = (typeof Sentiments)[number];

/** 人 → 事件 边 */
export interface PersonEventEdge extends DecayingWeight {
  /** UUID */
  readonly id: string;
  readonly kind: 'person-event';
  readonly fromPersonId: string;
  readonly toEventId: string;
  readonly role: PersonEventRole;
  /** 该人对该事件的态度倾向（如有可识别） */
  readonly sentiment?: Sentiment;
  /** 强度 0~1，反复强化累积：`reinforceWeight(prev, delta) = prev + (1-prev) × delta`，并受 weightDecayHalfLifeDays 时间衰减回写 */
  readonly weight: number;
  /** 可选人可读注释（LLM 提取时输出，<=40 字）。例：「发起讨论后被反驳」 */
  readonly description?: string;
  readonly firstSeenAt: number;
  readonly lastReinforcedAt: number;
  readonly evidence: readonly EvidenceRef[];
  /** weight 调整审计（correctEdge 写入） */
  readonly weightHistory?: readonly EdgeWeightAudit[];
}

/**
 * 人 → 人 关系类型 —— **半开放词表**。
 *
 * LLM 提取时会被推荐优先使用下列高频词，必要时可自创新词；落库前只做大小写与空白规整，自创词原样保存。
 * 人物之间没有别名：提取时规整后是 `is-alias-of`、`alt-account-of` 的边不落库，人物不合并。
 */
export const RecommendedPersonRelationTypes = [
  'friend',
  'cp',
  'rival',
  'mentor',
  'colleague',
  'familiar',
  'antagonist',
  'admirer',
] as const;

/**
 * 人际层级维度 —— 与 `directed` 正交。
 *
 * `directed` 描述"A 声明与 B 的关系"（reporter 语义）；`hierarchy` 单独描述
 * 角色高低，避免把"上下/平级"放入 relationType 文本里污染语义。
 *
 * - `superior`：from 视 to 为上级、师父或长辈
 * - `subordinate`：from 视 to 为下属、徒弟或晚辈
 * - `peer`：明确平级（同学、同事、朋友）
 * - `unknown`：未知或不适用（默认）
 */
export const PersonHierarchyValues = ['superior', 'peer', 'subordinate', 'unknown'] as const;
export type PersonHierarchy = (typeof PersonHierarchyValues)[number];

/** 人 → 人 边 */
export interface PersonPersonEdge extends DecayingWeight {
  /** UUID */
  readonly id: string;
  readonly kind: 'person-person';
  readonly fromPersonId: string;
  readonly toPersonId: string;
  /** 关系类型；推荐使用 RecommendedPersonRelationTypes 之一，但允许自创 */
  readonly relationType: string;
  /** 是否有向：默认 true（单向声明）；仅调用方显式传 false 时视为对称 */
  readonly directed: boolean;
  /**
   * 人际层级（与 directed 正交）。未填视为 'unknown'。
   *
   * 注意：取值是 **from 视角**。例如 from 是徒、to 是师时填 `superior`，
   * from 是师、to 是徒时填 `subordinate`。
   */
  readonly hierarchy?: PersonHierarchy;
  readonly weight: number;
  /** 可选人可读注释（<=40 字） */
  readonly description?: string;
  readonly firstSeenAt: number;
  readonly lastReinforcedAt: number;
  readonly evidence: readonly EvidenceRef[];
  /** weight 调整审计（correctEdge 写入） */
  readonly weightHistory?: readonly EdgeWeightAudit[];
}

export type RelationEdge =
  | PersonEventEdge
  | PersonPersonEdge
  | PersonEntityEdge
  | EventEventEdge
  | EventEntityEdge
  | EntityEntityEdge;

/**
 * 人 → 实体 的关系角色。
 *
 * 关系图记录「结构性连接」——帮助发现「多人通过共同对象形成的社会连接」。
 * 判断原则：有行为性证据才建边；纯态度/声明交给 plugin-user-profile。
 *
 * - `enthusiast`：**深度行为性卷入**（规律参与、制作内容、购买、直播等），
 *   多人共同 enthusiast 同一实体可揭示隐性社会连接。
 *   ⚠️ 不是"单句喜欢声明"，那是 user-profile 的画像属性。
 * - `participant`：参与/使用（"玩三角洲"、"用了这个工具"）
 * - `owner`：拥有（"有 PS5"、"买了这张专辑"）
 * - `creator`：创作者（"画了那个表情包"、"做了 mod"）
 * - `critic`：**主动行为性批评**（写评测、公开对抗、反复表达负面互动），
 *   不是单次"我不喜欢 X"的吐槽声明。
 * - `visitor`：去过 / 到访（适用于 place）
 * - `mentioned`：仅被提及，态度不明；可搭配 sentiment 字段
 *
 * 纯态度信号（好感/反感/兴趣）请用 `sentiment` 字段附加在任意角色边上，
 * 不要为此单独选择 enthusiast/critic 角色。
 */
export const RecommendedPersonEntityRoles = [
  'enthusiast',
  'participant',
  'owner',
  'creator',
  'critic',
  'visitor',
  'mentioned',
] as const;

export type PersonEntityRole = (typeof RecommendedPersonEntityRoles)[number];

/** 人 → 实体 边 */
export interface PersonEntityEdge extends DecayingWeight {
  readonly id: string;
  readonly kind: 'person-entity';
  readonly fromPersonId: string;
  readonly toEntityId: string;
  readonly role: PersonEntityRole;
  readonly sentiment?: Sentiment;
  readonly weight: number;
  /** 可选人可读注释（<=40 字）。例：「主机玩家，每晚直播」 */
  readonly description?: string;
  readonly firstSeenAt: number;
  readonly lastReinforcedAt: number;
  readonly evidence: readonly EvidenceRef[];
  /** weight 调整审计（correctEdge 写入） */
  readonly weightHistory?: readonly EdgeWeightAudit[];
}

/**
 * 事件 → 事件 的关联类型（推荐词表，允许自创小写英文短词）。
 *
 * - `caused-by`：A 由 B 引起（有方向）
 * - `follows`：A 紧随 B 发生（有方向）
 * - `related`：相关联（无方向）
 * - `contradicts`：互相矛盾 / 抵消（无方向）
 * - `part-of`：A 是 B 的一部分（有方向）
 */
export const RecommendedEventEventRelationTypes = [
  'caused-by',
  'follows',
  'related',
  'contradicts',
  'part-of',
] as const;

export interface EventEventEdge extends DecayingWeight {
  readonly id: string;
  readonly kind: 'event-event';
  readonly fromEventId: string;
  readonly toEventId: string;
  readonly relationType: string;
  readonly directed: boolean;
  readonly weight: number;
  /** 可选人可读注释（<=40 字） */
  readonly description?: string;
  readonly firstSeenAt: number;
  readonly lastReinforcedAt: number;
  readonly evidence: readonly EvidenceRef[];
  /** weight 调整审计（correctEdge 写入） */
  readonly weightHistory?: readonly EdgeWeightAudit[];
}

/**
 * 事件 → 实体 的关联类型（推荐词表，允许自创小写英文短词）。
 *
 * - `about`：事件讨论/关于该实体（如「讨论三角洲新赛季」 about 《三角洲》）
 * - `uses`：事件使用该实体（如「直播」 uses 《三角洲》）
 * - `located-at`：事件发生在某地点 / 场所
 * - `produced`：事件产生了该实体（作品 / 产品）
 */
export const RecommendedEventEntityRelationTypes = ['about', 'uses', 'located-at', 'produced', 'part-of'] as const;

export interface EventEntityEdge extends DecayingWeight {
  readonly id: string;
  readonly kind: 'event-entity';
  readonly fromEventId: string;
  readonly toEntityId: string;
  readonly relationType: string;
  /** 事件→实体 始终有向（directed=true），保留字段以便与其他边签名一致 */
  readonly directed: boolean;
  readonly weight: number;
  /** 可选人可读注释（<=40 字） */
  readonly description?: string;
  readonly firstSeenAt: number;
  readonly lastReinforcedAt: number;
  readonly evidence: readonly EvidenceRef[];
  /** weight 调整审计（correctEdge 写入） */
  readonly weightHistory?: readonly EdgeWeightAudit[];
}

/**
 * 实体 → 实体 的关联类型（推荐词表，允许自创）。常用于表达实体间的属于 / 包含 / 变体 / 对立 关系。
 *
 * - `part-of`：A 是 B 的一部分（有向），如「绝巴 part-of 三角洲」
 * - `contains`：A 包含 B（有向，与 part-of 互为逆）
 * - `variant-of`：A 是 B 的变体 / 资料片（有向）
 * - `related`：相关（无向）
 * - `opposite`：对立 / 互斥（无向）
 */
export const RecommendedEntityEntityRelationTypes = [
  'part-of',
  'contains',
  'variant-of',
  'related',
  'opposite',
  'is-alias-of', // 「《绝巴》 is-alias-of 《绝密公司上巴谷》」（有向）
] as const;

export interface EntityEntityEdge extends DecayingWeight {
  readonly id: string;
  readonly kind: 'entity-entity';
  readonly fromEntityId: string;
  readonly toEntityId: string;
  readonly relationType: string;
  readonly directed: boolean;
  readonly weight: number;
  /** 可选人可读注释（<=40 字）。例：「绝巴是三角洲的高难度关卡」 */
  readonly description?: string;
  readonly firstSeenAt: number;
  readonly lastReinforcedAt: number;
  readonly evidence: readonly EvidenceRef[];
  /** weight 调整审计（correctEdge 写入） */
  readonly weightHistory?: readonly EdgeWeightAudit[];
}

/**
 * scoreBetween 模式：
 * - `'symmetric'`（默认）= **联系紧密度**。a→b、b→a 两个方向各算一次取 max。
 *   "这两个节点之间存在任意方向的关系连通"。人际单方面声明（A 把 B 当朋友、B 不知）会从一侧贡献。
 * - `'directed'` = **关注/影响传播度**。只跑 from→to。
 *   "从 A 出发能通过主动声明触达 B 的强度"。
 *
 * 方向约束（两种模式共同遵守）：
 * - 桥型边（person-event / person-entity / event-entity）：事件/实体是中介无主观能动 → 邻接表里总是双向
 * - 主体间边（person-person / event-event / entity-entity）：按 edge.directed 决定单/双向遍历
 *   - person-person 默认 directed=true（人有主观能动，不可单方面假设双向）
 */
export type ScoreMode = 'symmetric' | 'directed';

/** 关系图：整张，或其中一部分。各类都按 id 升序。整张的那份各处共用，只读 */
export interface RelationGraphSnapshot {
  readonly persons: readonly PersonNode[];
  readonly events: readonly EventNode[];
  readonly entities: readonly EntityNode[];
  readonly edges: readonly RelationEdge[];
}

/** 一次 consolidate() 的各项计数；带 LLM 增强时另有 llm 一项 */
export interface ConsolidateCounts {
  aliasCandidates: number;
  aliasEdgesCreated: number;
  eventEdgesNormalized: number;
  entityHierarchyCandidates: number;
  entityHierarchyEdgesCreated: number;
  lateralParentCandidates: number;
  lateralParentsCreated: number;
  lateralEdgesCreated: number;
  eventDuplicateCandidates: number;
  eventDuplicatesMerged: number;
  /** 找重复事件时结构分的扩展上限用完了，有的对没看全，候选可能没列全 */
  eventDuplicatesPartial: boolean;
  llm?: { verified: number; rejected: number; cacheHits: number; summariesRewritten: number };
}

/** 最近一次 consolidate()：完成的时刻（ms）、触发来源与各项计数 */
export interface LastConsolidate {
  at: number;
  trigger: 'manual' | 'eviction' | 'api';
  counts: ConsolidateCounts;
}
