/** 关系图的节点、边、证据处理与图算法。 */
import type {
  CommunityMembership,
  EntityEntityEdge,
  EntityNode,
  EventEntityEdge,
  EventEventEdge,
  EventNode,
  EvidenceRef,
  PersonEntityEdge,
  PersonEventEdge,
  PersonNode,
  PersonPersonEdge,
  RelationEdge,
  RelationGraphSnapshot,
} from './types.js';

export const stringifyErr = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const stringList = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string');

const EVIDENCE_SLOTS = 10; // 每条记录按时间保留最新的几条证据，见 trimEvidence
const MAX_ALIASES_PER_ENTITY = 20; // 单实体保留的 aliases 上限，防 prompt 注入塞爆

/**
 * 合并实体别名：
 * - 入参中空串/全空白/与 name 等价的项一律剔除（按 normalizeName 比较）
 * - 与已有 alias 也按 normalizeName 去重（大小写、全半角、标点都标准化后比较，保留首次写法）
 * - 总长度截断到 MAX_ALIASES_PER_ENTITY；超出部分**优先丢弃 incoming 里靠后的新加项**，
 *   保留稳定的旧别名顺序，避免 LLM 反复输出新别名挤掉真有用的旧别名
 *
 * 若 incoming 为 undefined：返回 existing 的去重 + 截断版（同时清掉历史脏数据）。
 * 返回值长度为 0 时返回 undefined（避免落库一个空数组）。
 */
export function mergeAliases(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
  primaryName?: string,
  mergedName?: string,
): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  const primaryKey = primaryName ? normalizeName(primaryName) : '';
  const tryPush = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    const key = normalizeName(trimmed);
    if (!key || key === primaryKey || seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const a of existing ?? []) tryPush(a);
  // 满额时为被合并实体的名称或改名前的名称让出最后一个位置。
  if (mergedName) {
    tryPush(mergedName);
    if (out.length > MAX_ALIASES_PER_ENTITY)
      out.splice(MAX_ALIASES_PER_ENTITY - 1, out.length - MAX_ALIASES_PER_ENTITY);
  }
  for (const a of incoming ?? []) {
    if (out.length >= MAX_ALIASES_PER_ENTITY) break;
    tryPush(a);
  }
  if (out.length === 0) return undefined;
  return out.slice(0, MAX_ALIASES_PER_ENTITY);
}

/** 人-事件角色强弱：发起者 > 参与者 > 被指向 > 转述者 > 旁观者 */
const PERSON_EVENT_ROLE_RANK: Record<PersonEventEdge['role'], number> = {
  initiator: 5,
  participant: 4,
  target: 3,
  reporter: 2,
  witness: 1,
};

/** 人-实体角色强弱：热爱 > 创作者 > 拥有者 > 批评者 > 参与者 > 访问者 > 仅提及 */
const PERSON_ENTITY_ROLE_RANK: Record<PersonEntityEdge['role'], number> = {
  enthusiast: 6,
  creator: 5,
  owner: 4,
  critic: 3,
  participant: 2,
  visitor: 1,
  mentioned: 0,
};

/** 人与事件、人与实体的角色边 */
export type RoleEdge = PersonEventEdge | PersonEntityEdge;

/**
 * 同一人对同一事件（或实体）几个角色并存时 role 并到哪个角色上，roles 是并存的全部角色（含 role）。建边、整理与合并共用这一条：
 * - 人与事件：participant 与 initiator 并存时并入 initiator；witness 只在没有别的角色时保留，否则并入其中最强的；
 *   initiator、target、reporter 与没有 initiator 时的 participant 各自保留，可以并存。
 * - 人与实体：只留最强的角色。
 * 并到的角色总在 roles 里，且它自己不再并到别处。
 */
export function roleOwner(kind: RoleEdge['kind'], role: string, roles: ReadonlySet<string>): string {
  if (kind === 'person-event' && role !== 'witness') {
    return role === 'participant' && roles.has('initiator') ? 'initiator' : role;
  }
  const rank: Record<string, number> = kind === 'person-event' ? PERSON_EVENT_ROLE_RANK : PERSON_ENTITY_ROLE_RANK;
  return [...roles].reduce((a, b) => (rank[b] > rank[a] ? b : a));
}

/**
 * 同一人对同一事件（或实体）的几条角色边按 roleOwner 并成每个角色一条；roles 是判定用的并存角色：整理与合并就是这几条的角色，
 * 建边时另加要写入的那个。并到同一角色的几条留一条：本来就是这个角色的第一条，没有就是第一条、改成这个角色；其余的经
 * mergeTwoEdges 并进来，留下的那条没有态度时带上被并的那条的。返回留下的边（并进过别的或
 * 改了角色的是新对象）与被并掉的边。
 */
export function foldRoleEdges<E extends RoleEdge>(
  edges: readonly E[],
  roles: ReadonlySet<string> = new Set(edges.map(e => e.role)),
): { kept: E[]; absorbed: E[] } {
  const groups = new Map<string, E[]>();
  for (const e of edges) {
    const owner = roleOwner(e.kind, e.role, roles);
    const group = groups.get(owner);
    if (group) group.push(e);
    else groups.set(owner, [e]);
  }
  const kept: E[] = [];
  const absorbed: E[] = [];
  for (const [role, group] of groups) {
    const keeper = group.find(e => e.role === role) ?? group[0];
    const others = group.filter(e => e !== keeper);
    let merged = keeper.role === role ? keeper : ({ ...keeper, role } as E);
    for (const e of others) merged = { ...mergeTwoEdges(merged, e), sentiment: merged.sentiment ?? e.sentiment };
    // 几条的证据放在一起裁：并好的那条与其中几条再并一遍时，留下的还是这几条证据
    if (others.length > 1) {
      const incoming = others.flatMap(e => e.evidence);
      merged = { ...merged, evidence: mergeEvidence(keeper.evidence, incoming) };
    }
    kept.push(merged);
    absorbed.push(...others);
  }
  return { kept, absorbed };
}

/**
 * 各类边的"按 role / relationType 区分"的首次建边默认权重表（保守档）。
 *
 * 设计意图：
 *  - 边语义有强弱（initiator 比 witness 重，enthusiast 比 mentioned 重，
 *    is-alias-of 是强声明），第一条 evidence 进来时就该体现差异，
 *    不要全部 0.5 一刀切。
 *  - 数值整体偏保守，给后续 `reinforceWeight(prev, 0.1)` 累积留出空间，
 *    避免高初始权 + 频繁 reinforce 把上限榨干（误差被反复放大）。
 *  - **仅作用于"首次建边"**。`reinforce` / agent `correctEdge` 路径不变。
 *  - 服务调用方可显式给出权重，模型提取的边使用默认值。
 *
 * 当前仅作为 `roleDefaultWeight()` 的内部查表，不对外 export；
 * 若将来需要让 agent 查"系统默认权是多少"，再考虑改 export。
 *
 * ─────────────────────────────────────────────────────────────
 * ⚠️ weight 字段的**双重语义**（**有意妥协**，非 bug）：
 *
 *   最终 weight = 初始 role 默认权（语义强弱 / 亲密度档位）
 *              ⊕ reinforceWeight 累积（频次：被反复提及的次数）
 *
 *   这意味着：一条初始 `mentioned`(0.1) 的边被频繁提及后，
 *   weight 可能累积到 0.95，超过一条初始 `friend`(0.5) 但只被提一次的边。
 *   此时按 weight 排序 ≠ 按"亲密度"排序，而是 ≈ "亲密度 × 关注度" 的混合。
 *
 *   为什么不拆？淘汰评分、强节点保护、相似度评分都需要的是这个混合量
 *   （"既亲又频"的关系才该保护，"虽亲但久不提"和"虽频但浅"都该降权），
 *   单独的 baseStrength 字段没有独立消费方，YAGNI。
 *
 *   消费方注意：**weight ≠ 纯亲密度**。如果要"按关系亲密度"分类，
 *   应该按 role/relationType（如 friend/cp/mentor）筛，**不要**按 weight 阈值切。
 * ─────────────────────────────────────────────────────────────
 */
const ROLE_DEFAULT_WEIGHT: Record<RelationEdge['kind'], Record<string, number>> = {
  /** person-event：发起 > 参与 ≈ 被指向 > 转述 > 旁观 */
  'person-event': {
    initiator: 0.5,
    participant: 0.4,
    target: 0.4,
    reporter: 0.25,
    witness: 0.15,
  } satisfies Record<PersonEventEdge['role'], number>,
  /** person-entity：热爱 > 创作 > 拥有 > 批评 > 参与 > 访问 > 仅提及 */
  'person-entity': {
    enthusiast: 0.55,
    creator: 0.5,
    owner: 0.45,
    critic: 0.4,
    participant: 0.3,
    visitor: 0.2,
    mentioned: 0.1,
  } satisfies Record<PersonEntityEdge['role'], number>,
  /** person-person：friend/cp/mentor 是稳态关系 */
  'person-person': {
    friend: 0.5,
    cp: 0.5,
    mentor: 0.5,
    colleague: 0.4,
    rival: 0.4,
    familiar: 0.35,
    admirer: 0.35,
    antagonist: 0.35,
  },
  /** event-event：part-of 是结构性，caused-by 是因果，其他弱 */
  'event-event': {
    'part-of': 0.5,
    'caused-by': 0.45,
  },
  /** event-entity：part-of 强 > about > related */
  'event-entity': {
    'part-of': 0.5,
    about: 0.35,
    related: 0.25,
  },
  /** entity-entity：is-alias-of 强声明 > part-of 结构 > 其他 */
  'entity-entity': {
    'is-alias-of': 0.6,
    'part-of': 0.45,
  },
};

/**
 * 给定边类型 + role/relationType，返回首次建边的默认权重。
 * 未列出的关系词在人际边上取 0.4，其余边取 0.3。
 */
export function roleDefaultWeight(kind: 'person-event', role: PersonEventEdge['role']): number;
export function roleDefaultWeight(kind: 'person-entity', role: PersonEntityEdge['role']): number;
export function roleDefaultWeight(
  kind: 'person-person' | 'event-event' | 'event-entity' | 'entity-entity',
  relationType: string,
): number;
export function roleDefaultWeight(kind: RelationEdge['kind'], key: string): number {
  const table = ROLE_DEFAULT_WEIGHT[kind];
  if (Object.hasOwn(table, key)) return table[key];
  return kind === 'person-person' ? 0.4 : 0.3;
}

const incidentEdges = new WeakMap<readonly RelationEdge[], ReadonlyMap<string, readonly RelationEdge[]>>();

/** 每个节点连着的边，两端都查得到，各照边表的次序。边表只读，同一份只排一次：写入不碰边的，之后接着用；边表没人用了随它放掉 */
export function edgesByNode(edges: readonly RelationEdge[]): ReadonlyMap<string, readonly RelationEdge[]> {
  const known = incidentEdges.get(edges);
  if (known) return known;
  const index = new Map<string, RelationEdge[]>();
  for (const e of edges) {
    for (const id of edgeEndpoints(e)) {
      const list = index.get(id);
      if (list) list.push(e);
      else index.set(id, [e]);
    }
  }
  incidentEdges.set(edges, index);
  return index;
}

/** 这条边从 to 端也走得到 from 端：人与事件、人与实体、事件与实体的边两头都走得，同类之间的只有无向的才行 */
export const isTwoWay = (edge: RelationEdge) => !('directed' in edge) || edge.kind === 'event-entity' || !edge.directed;

/** 从节点 id 沿连着它的 edges 走一步能到的节点，按边权从大到小；同样重的先人、再事件、后实体，再照 edges 的次序 */
export function neighborsOf(id: string, edges: readonly RelationEdge[]): string[] {
  const steps: Array<{ next: string; weight: number; order: number }> = [];
  const order = (kind: NodeKind) => ['person', 'event', 'entity'].indexOf(kind);
  for (const edge of edges) {
    const { weight } = edge;
    const [from, to] = edgeEndpoints(edge);
    const [fromKind, toKind] = EDGE_ENDPOINT_KINDS[edge.kind];
    if (from === id) steps.push({ next: to, weight, order: order(toKind) });
    else if (isTwoWay(edge)) steps.push({ next: from, weight, order: order(fromKind) });
  }
  return steps.sort((a, b) => b.weight - a.weight || a.order - b.order).map(({ next }) => next);
}

// ----- 辅助函数 -----

/**
 * 按名去重与别名匹配使用 NFKC 和小写形式。全名各处的空白、书名号、引号、括号、反引号、
 * 下划线、间隔号和连字符均按下方字符集删除。规整结果相同不能证明指代相同。
 */
export function normalizeName(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[《》「」『』【】〈〉()[\]"'`_\u00b7\s-]+/g, '');
}

/** 计算两字符串的最长公共前缀（按 UTF-16 code unit，对中文足够稳定）。 */
export function commonPrefix(a: string, b: string): string {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return a.slice(0, i);
}

/** weight 累积：增量按 (1 - weight) * delta 收敛，避免无限增长 */
export function reinforceWeight(prev: number, delta: number): number {
  return prev + (1 - prev) * delta;
}

export function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

/**
 * 衰减和下限都按最近一次强化或调整时的权重计算，回写不改变计时起点。
 * 强化从已衰减的权重累加，再以强化结果为基准。
 */
export interface WeightDecayCfg {
  halfLifeDays: number;
  floor: number;
}

export function effectiveWeight(
  raw: number,
  lastReinforcedAt: number,
  now: number,
  cfg: WeightDecayCfg,
  base = raw,
): number {
  if (cfg.halfLifeDays <= 0) return raw;
  const days = Math.max(0, (now - lastReinforcedAt) / 86400000);
  return clamp01(Math.max(base * cfg.floor, base * 0.5 ** (days / cfg.halfLifeDays)));
}

/** 证据条数：最多按 EVIDENCE_SLOTS 算，来源会话多、留下的超过它时，算分与显示不随会话数上涨 */
export const countEvidence = (list: readonly unknown[]) => Math.min(list.length, EVIDENCE_SLOTS);

/** 每条记录保留的 evidence：同 key 去重，按 extractedAt 从新到旧留最新的 EVIDENCE_SLOTS 条，另留每个来源会话最新的一条（按来源
 *  会话取图时，别处再提多少次，本会话提过的也不会一条不剩）。按 extractedAt 从新到旧排。
 *  去重双键：
 *    1) `sessionId|sorted(messageIds).join(',')` — 精确判同：同会话同批 messageIds 视为重复。
 *    2) 内容合并：同 sessionId + 同 quote 且 messageIds **存在交集** → 合并为一条
 *       （messageIds 取并集，extractedAt 取较新者）。这覆盖「滑动窗口对同句重复抽取」场景，
 *       但不会把完全不相交的同句条目（可能是不同时段不同人重复说）错误合并。
 */
export function trimEvidence(list: readonly EvidenceRef[]): EvidenceRef[] {
  // 1) 按 sessionId|quote 分桶，桶内按 messageIds 是否相交进行合并。桶里的是拷贝，合并时改它们
  type Merging = { -readonly [K in keyof EvidenceRef]: EvidenceRef[K] };
  const buckets = new Map<string, Merging[]>(); // key = sessionId|q:quote
  // 合并后的各条，按在 list 里头一次出现的先后：同一时刻的先留在前的，留下的与裁掉的再裁一遍还是这几条
  const merges = new Set<EvidenceRef>();
  for (const e of list) {
    const qk = quoteKey(e);
    if (!qk) {
      merges.add(e); // 无 quote → 不参与内容合并，仅走 evidenceKey 兜底
      continue;
    }
    const arr = buckets.get(qk) ?? [];
    if (!arr.length) buckets.set(qk, arr);
    // 桶内各组已经两两不交。新证据可能同时连通多组，保留最先命中的位置。
    const ids = new Set(e.messageIds);
    let merged: Merging | undefined;
    for (let i = 0; i < arr.length; i++) {
      const cur = arr[i];
      if (!cur.messageIds.some(id => ids.has(id))) continue;
      if (!merged) merged = cur;
      else {
        arr.splice(i--, 1);
        merges.delete(cur);
      }
      for (const id of cur.messageIds) ids.add(id);
      merged.extractedAt = Math.max(merged.extractedAt, cur.extractedAt, e.extractedAt);
    }
    if (merged) merged.messageIds = [...ids];
    else {
      const copy = { ...e, messageIds: [...ids] };
      arr.push(copy);
      merges.add(copy);
    }
  }
  // 2) 合并后做 messageIds-key 兜底去重并截断
  const sorted = [...merges].sort((a, b) => b.extractedAt - a.extractedAt);
  const seen = new Set<string>();
  const sessions = new Set<string>();
  const kept: EvidenceRef[] = [];
  for (const e of sorted) {
    const k = evidenceKey(e);
    if (seen.has(k)) continue;
    seen.add(k);
    if (kept.length < EVIDENCE_SLOTS || !sessions.has(e.sessionId)) kept.push(e);
    sessions.add(e.sessionId);
  }
  return kept;
}

/**
 * 把被并的证据并进留下的一方，一起裁；两边都是裁过的。被并的每一条，引的消息都已在留下的同一会话某一条里、又不比它新，或加进来也会被
 * 裁掉的，留下的原样不动。
 *
 * 并好的再并一遍因此什么都不变：当初一起裁时，被并的每一条都归到了某一条（合进引文相同的，或按消息去重；它的消息都在那一条里，也不比
 * 那一条新）。那一条留下了，是前一种；那一条被裁掉了，留下的里就有 EVIDENCE_SLOTS 条不比它旧、同一会话也有一条不比它旧，引文相同的又都
 * 与它没有共同的消息（有的话当初就并在一起了），是后一种
 */
export function mergeEvidence(kept: readonly EvidenceRef[], incoming: readonly EvidenceRef[]): readonly EvidenceRef[] {
  const oldest = kept[EVIDENCE_SLOTS - 1]?.extractedAt ?? Number.NEGATIVE_INFINITY;
  const present = (e: EvidenceRef) => {
    const quote = quoteKey(e);
    const newer = kept.filter(k => k.sessionId === e.sessionId && k.extractedAt >= e.extractedAt);
    const joins = (k: EvidenceRef) => quoteKey(k) === quote && k.messageIds.some(id => e.messageIds.includes(id));
    return (
      newer.some(k => e.messageIds.every(id => k.messageIds.includes(id))) ||
      (oldest >= e.extractedAt && newer.length > 0 && !(quote && kept.some(joins)))
    );
  };
  return incoming.every(present) ? kept : trimEvidence([...kept, ...incoming]);
}

/** 两条 evidence 是否识别为「同一条」（来自同会话 + 同批 messageIds）。 */
export function evidenceKey(e: EvidenceRef): string {
  return `${e.sessionId}|${[...e.messageIds].sort().join(',')}`;
}

/** quote 归一化去重键：仅当 quote 存在且非空时返回 `${sessionId}|q:${stripped}`；否则返回 undefined。 */
function quoteKey(e: EvidenceRef): string | undefined {
  const normalized = e.quote?.replace(/\s+/g, '').toLowerCase();
  if (!normalized) return undefined;
  return `${e.sessionId}|q:${normalized}`;
}

/** incoming 是否被 existing 完全覆盖（同一批消息已记过）。
 *  成立时调用方可跳过 reinforce，避免同事实被重复计权。
 *  双键判定：
 *   - 精确：incoming.evidenceKey ∈ existing.evidenceKey
 *   - 内容：存在同 sessionId+quote 的 existing 条目，且 messageIds 有交集
 *  incoming 为空时返回 false（保留原有「无 evidence 仍允许动作」语义）。
 */
export function isEvidenceFullyCovered(incoming: readonly EvidenceRef[], existing: readonly EvidenceRef[]): boolean {
  if (incoming.length === 0) return false;
  const evKeys = new Set(existing.map(evidenceKey));
  const byQuote = new Map<string, EvidenceRef[]>();
  for (const e of existing) {
    const qk = quoteKey(e);
    if (!qk) continue;
    const arr = byQuote.get(qk);
    if (arr) arr.push(e);
    else byQuote.set(qk, [e]);
  }
  return incoming.every(e => {
    if (evKeys.has(evidenceKey(e))) return true;
    const qk = quoteKey(e);
    if (!qk) return false;
    const peers = byQuote.get(qk);
    if (!peers) return false;
    const ids = new Set(e.messageIds);
    return peers.some(p => p.messageIds.some(id => ids.has(id)));
  });
}

/** 关系类型只做格式规整（去首尾空白、小写、空白转指定分隔符），不改词义：模型写的自创词原样保存 */
export function normalizeRelationType(input: string, separator: '_' | '-' = '_'): string {
  return input.trim().toLowerCase().replace(/\s+/g, separator);
}

/** event-event 边的方向性默认：有向的常见关系 */
const DIRECTED_EVENT_EVENT_RELATIONS = new Set<string>(['caused-by', 'follows', 'part-of']);
export function isDirectedEventEventRelation(relationType: string): boolean {
  return DIRECTED_EVENT_EVENT_RELATIONS.has(relationType);
}

/** entity-entity 边的方向性默认：「part-of / contains / variant-of / is-alias-of」有向；「related / opposite」无向 */
const DIRECTED_ENTITY_ENTITY_RELATIONS = new Set<string>(['part-of', 'contains', 'variant-of', 'is-alias-of']);
export function isDirectedEntityEntityRelation(relationType: string): boolean {
  return DIRECTED_ENTITY_ENTITY_RELATIONS.has(relationType);
}

export function truncate(s: string, n: number): string {
  const chars = Array.from(s);
  return chars.length > n ? `${chars.slice(0, n).join('')}…` : s;
}

/** description 裁剪：去首尾空白、限长 40 字，空串返回 undefined */
export function trimDescription(d: string | undefined): string | undefined {
  if (!d) return undefined;
  const t = d.trim();
  if (!t) return undefined;
  return truncate(t, 40);
}

// ============================================================
//  Alias merge helpers
// ============================================================

/** 别名合并的标记边：实体之间、事件之间的 is-alias-of。人物之间没有别名 */
export function isAliasMarkerEdge(
  e: RelationEdge,
): e is (EntityEntityEdge | EventEventEdge) & { relationType: 'is-alias-of' } {
  return (e.kind === 'entity-entity' || e.kind === 'event-event') && e.relationType === 'is-alias-of';
}

/** 按节点类型和 id 判断边是否引用该节点。 */
export function edgeReferences(e: RelationEdge, id: string, kind: NodeKind): boolean {
  return edgeEndpoints(e).some((v, i) => v === id && EDGE_ENDPOINT_KINDS[e.kind][i] === kind);
}

type RelationIdentity =
  | Pick<PersonPersonEdge, 'kind' | 'fromPersonId' | 'toPersonId' | 'relationType' | 'directed'>
  | Pick<EventEventEdge, 'kind' | 'fromEventId' | 'toEventId' | 'relationType' | 'directed'>
  | Pick<EntityEntityEdge, 'kind' | 'fromEntityId' | 'toEntityId' | 'relationType' | 'directed'>
  | Pick<EventEntityEdge, 'kind' | 'fromEventId' | 'toEntityId' | 'relationType' | 'directed'>;

/** 边的 [from, to] 端点 id（覆盖 6 种 edge kind） */
export function edgeEndpoints(e: RelationIdentity | RoleEdge): [string, string] {
  switch (e.kind) {
    case 'person-event':
      return [e.fromPersonId, e.toEventId];
    case 'person-person':
      return [e.fromPersonId, e.toPersonId];
    case 'person-entity':
      return [e.fromPersonId, e.toEntityId];
    case 'event-event':
      return [e.fromEventId, e.toEventId];
    case 'event-entity':
      return [e.fromEventId, e.toEntityId];
    case 'entity-entity':
      return [e.fromEntityId, e.toEntityId];
  }
}

/** 只留一个会话作用域的事件：别的会话作用域的事件与连着它们的边都去掉，人与实体照留；不给作用域时原样返回 */
export function withinScope(graph: RelationGraphSnapshot, sessionScope: string | undefined): RelationGraphSnapshot {
  if (!sessionScope) return graph;
  const dropped = new Set(graph.events.filter(e => e.sessionScope !== sessionScope).map(e => e.id));
  return {
    ...graph,
    events: graph.events.filter(e => !dropped.has(e.id)),
    edges: graph.edges.filter(e => !edgeEndpoints(e).some(id => dropped.has(id))),
  };
}

/** 一条证据取不取得到：按它记在哪个会话里判，同一会话只判一次 */
function evidenceJudge(takes: (sourceSessionId: string) => boolean) {
  const verdicts = new Map<string, boolean>();
  return ({ sessionId }: EvidenceRef) => {
    let allowed = verdicts.get(sessionId);
    if (allowed === undefined) {
      allowed = takes(sessionId);
      verdicts.set(sessionId, allowed);
    }
    return allowed;
  };
}

/**
 * 事件、实体与边按证据来源筛选：证据只留过得了的（都过得了的原样留下，原图不动），一条也不剩的不留。删除缺端点的边与没有可见边的
 * 人物。只看一个人周围时用 {@link takenView}，不必先筛整张图
 */
export function takenGraph(
  snapshot: RelationGraphSnapshot,
  takes: (sourceSessionId: string) => boolean,
): RelationGraphSnapshot {
  const taken = evidenceJudge(takes);
  function keep<T extends { evidence: readonly EvidenceRef[] }>(items: readonly T[]) {
    const kept: T[] = [];
    for (const item of items) {
      const evidence = item.evidence.filter(taken);
      if (evidence.length === 0) continue;
      kept.push(evidence.length === item.evidence.length ? item : { ...item, evidence });
    }
    return kept;
  }
  const events = keep(snapshot.events);
  const entities = keep(snapshot.entities);
  const nodes = indexNodes({ persons: snapshot.persons, events, entities });
  const linked = { person: new Set<string>() };
  const edges = keep(snapshot.edges).filter(e => markLiveEndpoints(e, nodes, linked));
  return { persons: snapshot.persons.filter(p => linked.person.has(p.id)), events, entities, edges };
}

/** 图里取得到哪些，用到哪一条才判哪一条，判出来的与 {@link takenGraph} 留下的一样 */
export function takenView(graph: RelationGraphSnapshot, takes: (sourceSessionId: string) => boolean) {
  const taken = evidenceJudge(takes);
  const nodes = indexNodes(graph);
  const incident = edgesByNode(graph.edges);
  /** 事件、实体与边取得到的证据里最晚的提取时间，一条也取不到的为 undefined */
  const seenAt = ({ evidence }: { evidence: readonly EvidenceRef[] }) => {
    let latest: number | undefined;
    for (const e of evidence) if (taken(e) && (latest === undefined || e.extractedAt > latest)) latest = e.extractedAt;
    return latest;
  };
  const edge = (e: RelationEdge) => {
    if (!e.evidence.some(taken)) return false;
    const kinds = EDGE_ENDPOINT_KINDS[e.kind];
    return edgeEndpoints(e).every((id, i) => {
      const kind = kinds[i];
      return kind === 'person' ? nodes.person.has(id) : !!nodes[kind].get(id)?.evidence.some(taken);
    });
  };
  /** 人物没有自己的证据，看有没有取得到的边连着他 */
  const person = (id: string) => !!incident.get(id)?.some(edge);
  return { seenAt, edge, person };
}

export type NodeKind = 'person' | 'event' | 'entity';

/** 各 edge kind 的 [from 端, to 端] 节点类别 */
export const EDGE_ENDPOINT_KINDS: Record<RelationEdge['kind'], readonly [NodeKind, NodeKind]> = {
  'person-event': ['person', 'event'],
  'person-person': ['person', 'person'],
  'person-entity': ['person', 'entity'],
  'event-event': ['event', 'event'],
  'event-entity': ['event', 'entity'],
  'entity-entity': ['entity', 'entity'],
};

export function indexNodes(snap: Omit<RelationGraphSnapshot, 'edges'>) {
  return {
    person: new Map(snap.persons.map(p => [p.id, p])),
    event: new Map(snap.events.map(e => [e.id, e])),
    entity: new Map(snap.entities.map(e => [e.id, e])),
  };
}

function markLiveEndpoints(
  edge: RelationEdge,
  nodes: ReturnType<typeof indexNodes>,
  linked: Partial<Record<NodeKind, Set<string>>>,
) {
  const [from, to] = edgeEndpoints(edge);
  const [a, b] = EDGE_ENDPOINT_KINDS[edge.kind];
  if (!nodes[a].has(from) || !nodes[b].has(to)) return false;
  linked[a]?.add(from);
  linked[b]?.add(to);
  return true;
}

/**
 * 孤儿判定（`pruneOrphans` 与 `/relation orphans` 共用同一口径，后者在这一轮取得到的那部分图上判）：
 * - 悬空边：任一端点指向不存在的节点（节点被绕过级联删除时可能残留）；
 * - 孤儿节点：不被任何存活边的端点引用，6 种 edge kind 一视同仁。只数存活边：
 *   只被悬空边引用的节点同样是孤儿，否则清理一趟后还得再跑一次才收敛。
 */
export function findOrphans(snap: RelationGraphSnapshot): {
  danglingEdges: RelationEdge[];
  persons: PersonNode[];
  events: EventNode[];
  entities: EntityNode[];
} {
  const existing = indexNodes(snap);
  const referenced: Record<NodeKind, Set<string>> = { person: new Set(), event: new Set(), entity: new Set() };
  const danglingEdges = snap.edges.filter(e => !markLiveEndpoints(e, existing, referenced));
  return {
    danglingEdges,
    persons: snap.persons.filter(p => !referenced.person.has(p.id)),
    events: snap.events.filter(e => !referenced.event.has(e.id)),
    entities: snap.entities.filter(e => !referenced.entity.has(e.id)),
  };
}

/**
 * 给定一条边和"我方 nodeId"，解析出"对端 id + 对端 kind + 我方是否为 to 端（incoming）"。
 * 不匹配（边不引用 nodeId）时返回 null。
 *
 * 用途：聚合邻居（区分人物/事件/实体）、计算入边权重时复用统一逻辑，
 * 避免各处用 `(e as any).to ?? (e as any).toId` 这类基于"虚构字段名"的脆弱访问
 * （RelationEdge 的字段都有 kind 后缀，如 fromPersonId/toEventId，没有裸 to/from/toId/fromId）。
 */
export function getEdgeOtherEnd(
  e: RelationEdge,
  nodeId: string,
): { otherId: string; otherKind: 'person' | 'event' | 'entity'; isIncoming: boolean } | null {
  const [from, to] = edgeEndpoints(e);
  const [fromKind, toKind] = EDGE_ENDPOINT_KINDS[e.kind];
  if (from === nodeId) return { otherId: to, otherKind: toKind, isIncoming: false };
  if (to === nodeId) return { otherId: from, otherKind: fromKind, isIncoming: true };
  return null;
}

/** 把边中任一等于 aliasId 的字段替换为 canonicalId，返回浅拷贝 */
export function rewriteEdgeIds(e: RelationEdge, aliasId: string, canonicalId: string): RelationEdge {
  const swap = (v: string) => (v === aliasId ? canonicalId : v);
  switch (e.kind) {
    case 'person-event':
      return { ...e, fromPersonId: swap(e.fromPersonId), toEventId: swap(e.toEventId) };
    case 'person-person':
      return { ...e, fromPersonId: swap(e.fromPersonId), toPersonId: swap(e.toPersonId) };
    case 'person-entity':
      return { ...e, fromPersonId: swap(e.fromPersonId), toEntityId: swap(e.toEntityId) };
    case 'event-event':
      return { ...e, fromEventId: swap(e.fromEventId), toEventId: swap(e.toEventId) };
    case 'event-entity':
      return { ...e, fromEventId: swap(e.fromEventId), toEntityId: swap(e.toEntityId) };
    case 'entity-entity':
      return { ...e, fromEntityId: swap(e.fromEntityId), toEntityId: swap(e.toEntityId) };
  }
}

export function isEdgeSelfLoop(e: RelationEdge): boolean {
  const [from, to] = edgeEndpoints(e);
  const [a, b] = EDGE_ENDPOINT_KINDS[e.kind];
  return a === b && from === to;
}

export const pairKeyOf = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** 建边与合并共用的去重键。无向边按字典序排列端点，账号与关系词可含分隔符。角色边按 foldRoleEdges 折叠。 */
export function edgeDedupKey(e: RelationIdentity): string {
  const ends = edgeEndpoints(e);
  if (!e.directed) ends.sort();
  return JSON.stringify([e.kind, ...ends, e.relationType, e.directed]);
}

export function findEdge<T extends RelationIdentity>(snap: RelationGraphSnapshot, query: T) {
  const key = edgeDedupKey(query);
  return snap.edges.find(
    (e): e is Extract<RelationEdge, { kind: T['kind'] }> => e.kind === query.kind && edgeDedupKey(e) === key,
  );
}

/**
 * 合并两条边（同 dedupKey 的，或并到同一角色的角色边）：保留 keeper.id，合并 evidence、时间取较新。weight 在证据多出新的时按强化累加，
 * 没有多出时取大的：已经并过、还没删掉的那条再并一遍不再累加。时间不重新起算，累加的是两条衰减之前的权重；较新的那条写回过衰减的，
 * 并好的照它衰减到的比例算出此刻的权重，累加出的那个留作基准，与并好之后再写回一遍得到的相同
 */
export function mergeTwoEdges<T extends RelationEdge>(keeper: T, incoming: T): T {
  const evidence = mergeEvidence(keeper.evidence, incoming.evidence);
  const known = new Set(keeper.evidence.map(evidenceKey));
  const [kept, added] = [keeper, incoming].map(e => e.decayBase ?? e.weight);
  const base = evidence.every(e => known.has(evidenceKey(e)))
    ? Math.max(kept, added)
    : clamp01(reinforceWeight(kept, added));
  const newer = incoming.lastReinforcedAt > keeper.lastReinforcedAt ? incoming : keeper;
  const faded = newer.decayBase && newer.weight * (base / newer.decayBase);
  const firstSeenAt = Math.min(keeper.firstSeenAt, incoming.firstSeenAt);
  const description = keeper.description ?? incoming.description;
  return {
    ...keeper,
    weight: faded ?? base,
    decayBase: newer.decayBase && base,
    lastReinforcedAt: newer.lastReinforcedAt,
    firstSeenAt,
    description,
    evidence,
  } as T;
}

/** PageRank 个性化向量按类别给的种子权：人、物、事依次是 2、1.5、1 */
const PAGERANK_SEEDS = { person: 2, entity: 1.5, event: 1 } as const;

/**
 * person→event / person→entity 单向边另加反向虚拟边的权重系数：不加时没有 person-person 边的人 PR 退化到种子常数；
 * 取 0.5 让"参与重要事件 / 关注热门实体"的人 PR 拉开差距，同时避免事件 hub 过度反哺导致 PR 被少数几个红人垄断
 */
const REVERSE_EDGE_FACTOR = 0.5;

/**
 * 标准 PageRank（带个性化向量），用于淘汰打分。
 *
 * - 把所有节点（人/事件/实体）放进同一张图；边权重取 `edge.weight`（最低 0.05）。
 * - 无向边（is-alias-of 之外的 person-person/entity-entity directed=false）双向传播；
 *   directed=true 边只按 from→to 传播，person→event / person→entity 另加反向虚拟边（见 REVERSE_EDGE_FACTOR）。
 * - 个性化向量按 kind 分配种子权重（见 PAGERANK_SEEDS），从而"重要性 人>物>事"
 *   不需要硬编码到打分，而是体现在 PR 的偏置上：人物附近的事件/实体 PR 更高。
 * - 迭代到 L1 误差 < epsilon 或达到 maxIter 终止。
 * - 再按连通分量大小缩放（Component-weighted Personalized PageRank），见函数末尾。
 */
export function computePageRank(
  snap: RelationGraphSnapshot,
  opts: { damping: number; maxIter: number; epsilon: number },
): Map<string, number> {
  const allIds: string[] = [];
  const kindOf = new Map<string, 'person' | 'event' | 'entity'>();
  for (const p of snap.persons) {
    allIds.push(p.id);
    kindOf.set(p.id, 'person');
  }
  for (const e of snap.events) {
    allIds.push(e.id);
    kindOf.set(e.id, 'event');
  }
  for (const en of snap.entities) {
    allIds.push(en.id);
    kindOf.set(en.id, 'entity');
  }
  const n = allIds.length;
  if (n === 0) return new Map();

  // 出向加权邻接 + 节点出度权和
  const outAdj = new Map<string, Array<{ to: string; w: number }>>();
  const outWeightSum = new Map<string, number>();
  const addOut = (from: string, to: string, w: number) => {
    if (!kindOf.has(from) || !kindOf.has(to) || from === to) return;
    if (!outAdj.has(from)) outAdj.set(from, []);
    outAdj.get(from)!.push({ to, w });
    outWeightSum.set(from, (outWeightSum.get(from) ?? 0) + w);
  };
  for (const e of snap.edges) {
    const w = Math.max(e.weight, 0.05);
    const [from, to] = edgeEndpoints(e);
    const directed = !('directed' in e) || e.directed;
    addOut(from, to, w);
    if (!directed) {
      addOut(to, from, w);
    } else if (e.kind === 'person-event' || e.kind === 'person-entity') {
      // 反向虚拟边：让事件/实体的 PR 反哺参与者，避免人节点 PR 退化为种子常数。
      addOut(to, from, w * REVERSE_EDGE_FACTOR);
    }
  }

  // 个性化向量（归一化）
  const seed = new Map<string, number>();
  let seedTotal = 0;
  for (const id of allIds) {
    const s = PAGERANK_SEEDS[kindOf.get(id)!];
    seed.set(id, s);
    seedTotal += s;
  }
  for (const [id, v] of seed) seed.set(id, v / Math.max(seedTotal, 1));

  // 初始化 PR = 个性化向量
  let pr = seed;
  const d = opts.damping;
  for (let iter = 0; iter < opts.maxIter; iter++) {
    const next = new Map<string, number>();
    let danglingMass = 0;
    for (const id of allIds) {
      const w = outWeightSum.get(id);
      if (!w) danglingMass += pr.get(id) ?? 0;
    }
    for (const id of allIds) {
      // teleport + dangling 均匀按 seed 分布
      next.set(id, (1 - d) * (seed.get(id) ?? 0) + d * danglingMass * (seed.get(id) ?? 0));
    }
    for (const [from, neighbors] of outAdj) {
      const ws = outWeightSum.get(from) ?? 1;
      const share = ((pr.get(from) ?? 0) * d) / ws;
      for (const { to, w } of neighbors) {
        next.set(to, (next.get(to) ?? 0) + share * w);
      }
    }
    // L1 收敛判断
    let delta = 0;
    for (const id of allIds) delta += Math.abs((next.get(id) ?? 0) - (pr.get(id) ?? 0));
    pr = next;
    if (delta < opts.epsilon) break;
  }

  // Component-weighted Personalized PageRank 后处理：反向虚拟边 + 闭环让"1 人 1 物 1 事"这类孤立小子图（如三角）在 PR 上
  // 被相对高估——几个节点的 mass 内循环、外面没有大节点稀释；淘汰打分 / profile 注入排序里这种小圈子不应被当成重要节点。
  // 在无向连通分量内 BFS 求 size，每个节点 PR *= sqrt(componentSize / n)，再归一化 sum=1：只改变分量之间的相对权重，
  // 分量内部的 PR 比例完全保留。
  const undirAdj = buildUndirectedAdj(snap);
  const compSize = new Map<string, number>();
  const visited = new Set<string>();
  for (const start of allIds) {
    if (visited.has(start)) continue;
    const queue: string[] = [start];
    visited.add(start);
    const members: string[] = [];
    while (queue.length > 0) {
      const u = queue.shift() as string;
      members.push(u);
      const nbrs = undirAdj.get(u);
      if (!nbrs) continue;
      for (const v of nbrs.keys()) {
        if (!visited.has(v)) {
          visited.add(v);
          queue.push(v);
        }
      }
    }
    const size = members.length;
    for (const m of members) compSize.set(m, size);
  }
  let scaledSum = 0;
  const scaled = new Map<string, number>();
  for (const id of allIds) {
    const s = compSize.get(id) ?? 1;
    const v = (pr.get(id) ?? 0) * Math.sqrt(s / n);
    scaled.set(id, v);
    scaledSum += v;
  }
  if (scaledSum > 0) {
    for (const id of allIds) scaled.set(id, (scaled.get(id) ?? 0) / scaledSum);
    pr = scaled;
  }

  return pr;
}

/**
 * 把 RelationGraphSnapshot 收成无向加权邻接表（self-loop 跳过）。
 * 有向边与对称边都在两个方向各计一次权重。
 */
type LouvainAdj = Map<string, Map<string, number>>;
function buildUndirectedAdj(snap: RelationGraphSnapshot): LouvainAdj {
  const adj: LouvainAdj = new Map();
  const ensure = (id: string) => {
    if (!adj.has(id)) adj.set(id, new Map());
  };
  for (const p of snap.persons) ensure(p.id);
  for (const e of snap.events) ensure(e.id);
  for (const en of snap.entities) ensure(en.id);
  const addUndirected = (a: string, b: string, w: number) => {
    if (a === b || !adj.has(a) || !adj.has(b)) return;
    const ma = adj.get(a)!;
    ma.set(b, (ma.get(b) ?? 0) + w);
    const mb = adj.get(b)!;
    mb.set(a, (mb.get(a) ?? 0) + w);
  };
  for (const e of snap.edges) {
    const w = Math.max(e.weight, 0.05);
    const [from, to] = edgeEndpoints(e);
    addUndirected(from, to, w);
  }
  return adj;
}

/**
 * 计算 modularity Q ∈ [-0.5, 1)。Q > 0.3 通常认为社群结构清晰；Q < 0.1 几乎是随机划分。
 *
 * 公式：Q = (1/2m) Σ_ij [A_ij - k_i k_j / 2m] · δ(c_i, c_j)
 * 实现：按社群内边权和 Σ_in 和社群总度 Σ_tot 聚合，等价为
 *   Q = Σ_c [ Σ_in(c) / 2m  -  (Σ_tot(c) / 2m)^2 ]
 */
export function computeModularity(snap: RelationGraphSnapshot, communityMap: Map<string, string>): number {
  const adj = buildUndirectedAdj(snap);
  let twoM = 0;
  const ki = new Map<string, number>();
  for (const [id, nbrs] of adj) {
    let s = 0;
    for (const w of nbrs.values()) s += w;
    ki.set(id, s);
    twoM += s;
  }
  if (twoM === 0) return 0;
  const sigmaIn = new Map<string, number>();
  const sigmaTot = new Map<string, number>();
  for (const [u, nbrs] of adj) {
    const cu = communityMap.get(u);
    if (cu === undefined) continue;
    sigmaTot.set(cu, (sigmaTot.get(cu) ?? 0) + (ki.get(u) ?? 0));
    for (const [v, w] of nbrs) {
      if (communityMap.get(v) === cu) {
        // 内部边权重计入两次（u→v + v→u），公式系数已含 1/2m，无需修正
        sigmaIn.set(cu, (sigmaIn.get(cu) ?? 0) + w);
      }
    }
  }
  let q = 0;
  for (const c of sigmaTot.keys()) {
    const sin = sigmaIn.get(c) ?? 0;
    const stot = sigmaTot.get(c) ?? 0;
    q += sin / twoM - (stot / twoM) ** 2;
  }
  return q;
}

/**
 * 按人物数 n 自适应选择 Louvain 和 Leiden 的分辨率。无人时用标准值 1。
 * 有人时 γ = clamp(0.6, 2.5, 0.5 + log10(n / 30))。
 * n = 30 时为 0.6，n = 750 时约为 1.90，n ≥ 3000 时为 2.5。
 */
export function computeAdaptiveResolution(snap: RelationGraphSnapshot): number {
  const n = snap.persons.length;
  if (n === 0) return 1.0;
  const raw = 0.5 + Math.log10(n / 30);
  return Math.max(0.6, Math.min(2.5, raw));
}

/**
 * Louvain 在无向加权图上按邻接表插入顺序做局部移动，再把社群缩成节点做第二轮。
 * 分辨率 γ 越大划分越细，取值范围为 0.01 到 100。
 */
export function computeLouvain(snap: RelationGraphSnapshot, gamma: number): Map<string, string> {
  return louvainPartition(buildUndirectedAdj(snap), gamma);
}

function louvainPartition(adj: LouvainAdj, gamma: number): Map<string, string> {
  // 单轮局部移动的最大扫描次数与最小 ΔQ 改进阈值
  const maxIter = 10;
  const minImp = 1e-6;

  const allIds = Array.from(adj.keys());
  if (allIds.length === 0) return new Map();

  /** 对当前图（adj + 节点 ki = 邻居权之和）跑一轮局部移动，返回 nodeId→communityIdx */
  const runLocalMove = (graph: LouvainAdj): Map<string, number> => {
    const ids = Array.from(graph.keys());
    const ki = new Map<string, number>();
    let twoM = 0;
    for (const id of ids) {
      let s = 0;
      for (const w of graph.get(id)!.values()) s += w;
      ki.set(id, s);
      twoM += s;
    }
    if (twoM === 0) {
      // 所有节点都孤立，每个自成一社群
      const m = new Map<string, number>();
      for (let i = 0; i < ids.length; i++) m.set(ids[i], i);
      return m;
    }
    // 初始：每个节点自成一社群
    const node2com = new Map<string, number>();
    const comTotalK = new Map<number, number>(); // 社群总度数 Σ_tot
    for (let i = 0; i < ids.length; i++) {
      node2com.set(ids[i], i);
      comTotalK.set(i, ki.get(ids[i])!);
    }

    for (let iter = 0; iter < maxIter; iter++) {
      let improved = 0;
      for (const i of ids) {
        const ci = node2com.get(i)!;
        const kii = ki.get(i)!;
        // 邻居社群权 Σ_in
        const neighborWeightToCom = new Map<number, number>();
        for (const [j, w] of graph.get(i)!) {
          const cj = node2com.get(j)!;
          neighborWeightToCom.set(cj, (neighborWeightToCom.get(cj) ?? 0) + w);
        }
        // 把 i 移出 ci
        const wToCi = neighborWeightToCom.get(ci) ?? 0;
        comTotalK.set(ci, comTotalK.get(ci)! - kii);
        // 计算移入每个候选社群的 ΔQ：2*(wToC - γ * ki * sigma_tot(C) / 2m)
        // 等价比较：argmax_c { wToC - γ * ki * sigma_tot(C) / 2m }
        // γ > 1：放大对 sigma_tot 大社群的惩罚 → 倾向多个小社群
        // γ < 1：缩小惩罚 → 倾向少数大社群
        let bestCom = ci;
        let bestGain = wToCi - (gamma * (kii * comTotalK.get(ci)!)) / twoM;
        for (const [c, wToC] of neighborWeightToCom) {
          if (c === ci) continue;
          const gain = wToC - (gamma * (kii * comTotalK.get(c)!)) / twoM;
          if (gain > bestGain + minImp) {
            bestGain = gain;
            bestCom = c;
          }
        }
        // 把 i 加入 bestCom
        comTotalK.set(bestCom, comTotalK.get(bestCom)! + kii);
        if (bestCom !== ci) {
          node2com.set(i, bestCom);
          improved++;
        }
      }
      if (improved === 0) break;
    }
    return node2com;
  };

  // 阶段 1：原图局部移动
  const firstPass = runLocalMove(adj);

  // 阶段 2：用 firstPass 的社群作为超节点，构造新图再跑一轮
  const superAdj: LouvainAdj = new Map();
  for (const id of allIds) {
    const c = firstPass.get(id)!;
    const key = `c${c}`;
    if (!superAdj.has(key)) superAdj.set(key, new Map());
  }
  for (const [u, neighbors] of adj) {
    const cu = `c${firstPass.get(u)!}`;
    for (const [v, w] of neighbors) {
      const cv = `c${firstPass.get(v)!}`;
      if (cu === cv) continue; // 社群内部边在 modularity 公式里已通过 ki 反映，不必显式加（其实标准实现要保留，但我们只用 superAdj 做第二轮聚类，self-loop 无影响）
      const m = superAdj.get(cu)!;
      m.set(cv, (m.get(cv) ?? 0) + w);
    }
  }
  const secondPass = runLocalMove(superAdj);

  // 合成最终 nodeId → 最终社群字符串
  const result = new Map<string, string>();
  // 把 secondPass 的 community idx 规范化为连续 c0..cN（避免暴露原始 idx）
  const finalRemap = new Map<number, string>();
  let counter = 0;
  for (const id of allIds) {
    const inter = `c${firstPass.get(id)!}`;
    const finalIdx = secondPass.get(inter)!;
    if (!finalRemap.has(finalIdx)) finalRemap.set(finalIdx, `c${counter++}`);
    result.set(id, finalRemap.get(finalIdx)!);
  }
  return result;
}

/**
 * Leiden 社群发现（实用简化版：Louvain local-move + connectivity-based refinement）。
 *
 * ⚠️ **不是论文版完整 Leiden**：论文版 Leiden（Traag et al. 2019）含三阶段——
 *   1. local move（同 Louvain）
 *   2. refinement：在每个社群内部跑 modularity-weighted singleton subset move（随机走子集）
 *   3. aggregation 时只压缩 refinement 后的子集
 * 论文版能保证「γ-separation」+「γ-connection」严格性质，但实现 ~300 行。
 *
 * **本实现简化为**：
 *   1. local move（同 Louvain）
 *   2. refinement：对每个 Louvain 社群做 BFS 连通分量检测，把内部不连通的社群拆成多个子社群
 *   3. （省略 aggregation 第二轮，直接返回 refined 结果）
 *
 * **解决了 Louvain 最大的诟病**——社群内部可能不连通（"badly connected communities"）。
 * 在我们这种密度较高、规模 < 1000 的关系图上，质量提升足够明显，又不需要论文版的复杂度。
 *
 * Agent 视角：当怀疑 Louvain 把两群明显没交集的人分到同一社群时，换 leiden 跑一次能看到更细的划分。
 */
export function computeLeiden(snap: RelationGraphSnapshot, gamma: number): Map<string, string> {
  // Step 1: 先跑 Louvain
  const adj = buildUndirectedAdj(snap);
  const louvain = louvainPartition(adj, gamma);
  if (louvain.size === 0) return louvain;

  // Step 2: 按 Louvain 社群分组，组内做 BFS 连通分量
  const groups = new Map<string, string[]>();
  for (const [id, c] of louvain) {
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c)!.push(id);
  }

  const result = new Map<string, string>();
  let nextIdx = 0;
  for (const [, members] of groups) {
    const inGroup = new Set(members);
    const visited = new Set<string>();
    // 对该社群内的节点做多次 BFS，每次拿到一个连通分量
    for (const seed of members) {
      if (visited.has(seed)) continue;
      const stack = [seed];
      visited.add(seed);
      const componentId = `c${nextIdx++}`;
      while (stack.length > 0) {
        const u = stack.pop()!;
        result.set(u, componentId);
        const nbrs = adj.get(u);
        if (!nbrs) continue;
        for (const v of nbrs.keys()) {
          // 只在同一 Louvain 社群内部走
          if (!inGroup.has(v) || visited.has(v)) continue;
          visited.add(v);
          stack.push(v);
        }
      }
    }
  }
  return result;
}

/**
 * SLPA — Speaker-Listener Label Propagation Algorithm（原生重叠社区发现）。
 *
 * 论文：Xie, Szymanski, Liu (2011) "SLPA: Uncovering Overlapping Communities in
 * Social Networks via a Speaker-Listener Interaction Dynamic Process"。
 *
 * **与 Louvain/Leiden 的关键差别**：Louvain 是硬划分（每个节点恰好属于一个社群），
 * SLPA 是软划分（节点可同时属于多个社群，按隶属度排序）。适合社交图里"残龙在全性基地+Aalis 周边
 * 都活跃"这种跨群人物——硬划分会丢失次社群信息，SLPA 直接给出 `{c2: 0.62, c4: 0.31, c1: 0.07}`。
 *
 * 算法骨架（论文原版，未做加权扩展时）：
 *   1. 每个节点初始化一个 label memory：`{自身id: 1}`
 *   2. 共 T 轮迭代；每轮按节点顺序：
 *        a. 选当前节点为 listener
 *        b. 它的每个邻居都作为 speaker，按 speaker 自己 memory 中的频率分布**随机抽**一个 label 吐出
 *        c. listener 收齐所有邻居吐的 label，按"票数最高"挑一个加进自己 memory（计数 +1）
 *   3. 后处理：每个节点 memory 中频率 ≥ r·(T+1) 的 label 才保留为它的社群隶属；
 *      然后按"出现次数"归一化为权重 ∈ (0, 1]，按 weight 降序排列。
 *
 * **本实现的加权扩展**：仅 listener 计票按边权加权，speaker 抽样不受边权影响。
 * - listener 计票时：每张票按边权计数（不是 +1 而是 +w），让重边邻居有更高影响力
 * - 这与本仓库带权图（edge.weight ∈ [0.05, 1.0]）天然契合；纯无权图退化为论文原版
 *
 * **复杂度**：O(N · avgDeg · T)。对 400 节点 + T=20 几乎 instant；< 1000 节点都可放心用。
 *
 * **确定性**：内置 mulberry32 伪随机种子（按邻接表插入顺序从节点编号导出），跨进程同一 snapshot 输出
 * 完全可复现；避免 Math.random 让 evictByQuota 每次结果都漂移。
 *
 * **不做**：
 * - 不做社群间合并 / 拆分（论文里的 post-merge 步骤）；阈值 r 已控制粒度
 * - 不返回 modularity（重叠社区的 modularity 没有标准定义；想看质量看 `bridges` 跨社群占比）
 *
 * @returns nodeId → CommunityMembership[]（按 weight 降序）；空图返回空 Map
 */
export function computeSlpa(snap: RelationGraphSnapshot): Map<string, CommunityMembership[]> {
  /** 迭代轮数 T。论文实测 20 已对 < 1000 节点稳定收敛；增大无明显收益。 */
  const T = 20;
  /** 频率阈值 r：频率 < r·(T+1) 的 label 会被剔除（噪声过滤）；r 越大社群越纯，重叠越少。 */
  const r = 0.1;

  const adj = buildUndirectedAdj(snap);
  const ids = Array.from(adj.keys());
  if (ids.length === 0) return new Map();

  // label memory：每个节点 → (labelId → 累计出现次数)
  const memory = new Map<string, Map<string, number>>();
  for (const id of ids) memory.set(id, new Map([[id, 1]]));

  // 确定性 PRNG：mulberry32，种子由所有 node id 串聚合而成，保证同一 snapshot 输出一致
  let seed = 0x9e3779b9;
  for (const id of ids) {
    for (let i = 0; i < id.length; i++) seed = (Math.imul(seed, 31) + id.charCodeAt(i)) >>> 0;
  }
  const rand = (): number => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  /** speaker 按 memory 频率分布抽一个 label */
  const speakerSample = (mem: Map<string, number>): string => {
    // 频率分布抽样：边权不影响抽样概率（speaker 的"个人意志"），只影响 listener 计票
    let total = 0;
    for (const c of mem.values()) total += c;
    let pick = rand() * total;
    for (const [label, c] of mem) {
      pick -= c;
      if (pick <= 0) return label;
    }
    // 浮点误差兜底：返回最后一个 key
    let last = '';
    for (const k of mem.keys()) last = k;
    return last;
  };

  // T 轮 listener-speaker 交互
  for (let iter = 0; iter < T; iter++) {
    for (const listener of ids) {
      const neighbors = adj.get(listener)!;
      if (neighbors.size === 0) continue;
      const votes = new Map<string, number>();
      for (const [speaker, w] of neighbors) {
        const speakerMem = memory.get(speaker)!;
        const label = speakerSample(speakerMem);
        if (label === '') continue;
        // 加权计票：边重的邻居票更重
        votes.set(label, (votes.get(label) ?? 0) + w);
      }
      // 选票数最高的 label，加进 listener.memory（票数并列时取字典序最小的 label，稳定可复现）
      let bestLabel = '';
      let bestVote = -1;
      for (const [label, v] of votes) {
        if (v > bestVote || (v === bestVote && label < bestLabel)) {
          bestVote = v;
          bestLabel = label;
        }
      }
      if (bestLabel !== '') {
        const mem = memory.get(listener)!;
        mem.set(bestLabel, (mem.get(bestLabel) ?? 0) + 1);
      }
    }
  }

  // 后处理：阈值过滤 + 归一化 + raw label → c0/c1/... 重命名
  // raw label 是 node id，对外暴露会泄漏 id 细节且不像社群名；统一映射为 c{idx}
  const minCount = r * (T + 1);
  const pending = new Map<string, Array<{ rawLabel: string; freq: number }>>();
  for (const id of ids) {
    const mem = memory.get(id)!;
    const keep: Array<{ rawLabel: string; freq: number }> = [];
    for (const [label, c] of mem) {
      if (c >= minCount) keep.push({ rawLabel: label, freq: c });
    }
    // 兜底：阈值过严导致全部被剔除时，至少保留频率最高的一个 label
    if (keep.length === 0) {
      let bestLabel = id;
      let bestC = 0;
      for (const [label, c] of mem) {
        if (c > bestC) {
          bestC = c;
          bestLabel = label;
        }
      }
      keep.push({ rawLabel: bestLabel, freq: bestC });
    }
    // 归一化到 weight ∈ (0, 1] 且 Σweight = 1
    let sum = 0;
    for (const k of keep) sum += k.freq;
    for (const k of keep) k.freq /= sum;
    keep.sort((a, b) => b.freq - a.freq || a.rawLabel.localeCompare(b.rawLabel));
    pending.set(id, keep);
  }

  // raw label → c{idx} 命名：按 node id 字典序首次出现顺序分配，保证稳定
  const labelRemap = new Map<string, string>();
  let counter = 0;
  const sortedIds = [...ids].sort();
  for (const id of sortedIds) {
    for (const m of pending.get(id)!) {
      if (!labelRemap.has(m.rawLabel)) labelRemap.set(m.rawLabel, `c${counter++}`);
    }
  }

  const result = new Map<string, CommunityMembership[]>();
  for (const id of ids) {
    result.set(
      id,
      pending.get(id)!.map(m => ({ id: labelRemap.get(m.rawLabel)!, weight: m.freq })),
    );
  }
  return result;
}

// ─── 别名簇并查集 + canonical 挑选（consolidate 宽召回 P1 范式） ───

/**
 * 把若干个"语义同一对象"的 pair 按并查集合并成簇。
 *
 * 输入：LLM 已判 yes 的 pair 列表（{aId, bId}）。
 * 输出：`Map<rootId, Set<memberId>>`；同一 root 下所有 id 在同一簇。
 *
 * 自然解决传递闭包：A↔B yes & B↔C yes ⇒ {A,B,C} 一簇。
 * size<2 的簇（孤立 id）也会出现（如果某 id 只出现在自身），调用方按需过滤。
 *
 * 实现：路径压缩 + 按 rank 启发式合并，O(α(n)) 近似常数。
 */
export function clusterEntitiesByPairs(
  yesPairs: ReadonlyArray<{ aId: string; bId: string }>,
): Map<string, Set<string>> {
  const parent = new Map<string, string>();
  const rank = new Map<string, number>();
  const find = (x: string): string => {
    let cur = x;
    while (parent.get(cur) !== cur) cur = parent.get(cur)!;
    // 路径压缩
    let p = x;
    while (parent.get(p) !== cur) {
      const next = parent.get(p)!;
      parent.set(p, cur);
      p = next;
    }
    return cur;
  };
  const union = (x: string, y: string) => {
    const rx = find(x);
    const ry = find(y);
    if (rx === ry) return;
    const ra = rank.get(rx) ?? 0;
    const rb = rank.get(ry) ?? 0;
    if (ra < rb) parent.set(rx, ry);
    else if (ra > rb) parent.set(ry, rx);
    else {
      parent.set(ry, rx);
      rank.set(rx, ra + 1);
    }
  };
  for (const p of yesPairs) {
    if (!parent.has(p.aId)) parent.set(p.aId, p.aId);
    if (!parent.has(p.bId)) parent.set(p.bId, p.bId);
    union(p.aId, p.bId);
  }
  const clusters = new Map<string, Set<string>>();
  for (const id of parent.keys()) {
    const r = find(id);
    if (!clusters.has(r)) clusters.set(r, new Set());
    clusters.get(r)!.add(id);
  }
  return clusters;
}

/**
 * 在一个簇内挑选 canonical（合并后保留的代表）。
 *
 * 打分公式（"合并专用"，**不复用 compositeScore**，因为后者含 recency 偏向新节点）：
 *   `mergeScore = 0.5·weightSum + 0.3·edgeCount + 0.2·evidenceCount`，
 *   三项各自按"簇内 max"归一化到 [0,1]。
 *
 * 语义：信息越丰富（关系密、权值高、evidence 多）越当代表。
 * 平局规则：分数并列时取 id 字典序最小者（稳定可复现）。
 *
 * @param members 簇内成员 id 集合
 * @param nodeById 节点 id → 节点映射（实体或事件；只用于查 evidence 数量）
 * @param edgeStats 节点 id → {weightSum, edgeCount}（由调用方一次扫边表得到）
 * @returns canonical 的 id；簇为空时返回 ''（调用方应过滤 size<2 簇，不应触发）
 */
export function pickCanonicalByMergeScore(
  members: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, { evidence?: readonly unknown[] }>,
  edgeStats: ReadonlyMap<string, { weightSum: number; edgeCount: number }>,
): string {
  // 簇内 max 归一化基准
  let maxW = 0;
  let maxE = 0;
  let maxEv = 0;
  for (const id of members) {
    const stat = edgeStats.get(id) ?? { weightSum: 0, edgeCount: 0 };
    const node = nodeById.get(id);
    const evCount = countEvidence(node?.evidence ?? []);
    if (stat.weightSum > maxW) maxW = stat.weightSum;
    if (stat.edgeCount > maxE) maxE = stat.edgeCount;
    if (evCount > maxEv) maxEv = evCount;
  }
  let canonicalId = '';
  let bestScore = -Infinity;
  for (const id of members) {
    const stat = edgeStats.get(id) ?? { weightSum: 0, edgeCount: 0 };
    const node = nodeById.get(id);
    const evCount = countEvidence(node?.evidence ?? []);
    const wN = maxW > 0 ? stat.weightSum / maxW : 0;
    const eN = maxE > 0 ? stat.edgeCount / maxE : 0;
    const vN = maxEv > 0 ? evCount / maxEv : 0;
    const score = wN * 0.5 + eN * 0.3 + vN * 0.2;
    if (score > bestScore || (score === bestScore && (canonicalId === '' || id < canonicalId))) {
      bestScore = score;
      canonicalId = id;
    }
  }
  return canonicalId;
}

/** 一簇里除 canonicalId 外的各成员，从它起沿 yesPairs 一圈圈往外：直接与它成对的在前，隔着别的成员才连上的在后 */
export function nearestFirst(canonicalId: string, yesPairs: ReadonlyArray<{ aId: string; bId: string }>): string[] {
  const reached = new Set([canonicalId]);
  for (const id of reached)
    for (const { aId, bId } of yesPairs) {
      if (aId === id) reached.add(bId);
      if (bId === id) reached.add(aId);
    }
  return [...reached].slice(1);
}

/** 一次遍历按指定类型汇总端点的权重和边数，同类边的两端都计入。 */
export function computeEdgeStats(
  kind: 'entity' | 'event',
  edges: readonly RelationEdge[],
): Map<string, { weightSum: number; edgeCount: number }> {
  const stats = new Map<string, { weightSum: number; edgeCount: number }>();
  const bump = (id: string, w: number) => {
    const cur = stats.get(id) ?? { weightSum: 0, edgeCount: 0 };
    cur.weightSum += w;
    cur.edgeCount += 1;
    stats.set(id, cur);
  };
  for (const e of edges) {
    edgeEndpoints(e).forEach((id, i) => {
      if (EDGE_ENDPOINT_KINDS[e.kind][i] === kind) bump(id, e.weight);
    });
  }
  return stats;
}

/**
 * 余弦相似度。两个向量长度必须一致，返回 [-1, 1]；任一为 0 向量返回 0。
 * consolidate event 阶段用于 embedding-based 文本相似度。
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * 事件两两比文本：标题与摘要各按规整后（normalizeName）的字符集合算 Jaccard（|A∩B| / |A∪B|，规整后为空的算 0）。双方都有摘要时
 * 标题占 0.6、摘要占 0.4，否则只看标题。对中文友好，不靠分词，没有向量时用它。
 *
 * 每个事件的规整与字符集合只在这里算一次。eventJaccard(events)(i)(j) 是第 i 与第 j 个的分数：第 i 个的字符记在标记数组上，
 * 与它比的各个事件只数命中了几个标记
 */
export function eventJaccard(events: ReadonlyArray<{ title: string; summary?: string }>) {
  const charIds = new Map<string, number>();
  const charsOf = (text: string) =>
    Array.from(new Set(normalizeName(text)), char => {
      const id = charIds.get(char) ?? charIds.size;
      charIds.set(char, id);
      return id;
    });
  const texts = events.map(({ title, summary }) => ({
    title: charsOf(title),
    summary: summary?.trim() ? charsOf(summary) : undefined,
  }));
  const against = (chars: number[]) => {
    const marks = new Uint8Array(charIds.size);
    for (const id of chars) marks[id] = 1;
    return (others: number[]) => {
      let shared = 0;
      for (const id of others) shared += marks[id];
      return shared === 0 ? 0 : shared / (chars.length + others.length - shared);
    };
  };
  return (i: number) => {
    const title = against(texts[i].title);
    const summary = texts[i].summary && against(texts[i].summary);
    return (j: number) => {
      const other = texts[j];
      const titleScore = title(other.title);
      return summary && other.summary ? 0.6 * titleScore + 0.4 * summary(other.summary) : titleScore;
    };
  };
}

/**
 * embedding 指纹：fnv1a-64 与 djb2-64 各 16 hex 拼接，共 32 位 hex
 * （避免在浏览器/node 都依赖 crypto；第二段用于提高抗碰撞性）。
 */
export function hash64x2(input: string): string {
  // fnv1a-64
  let h1 = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < input.length; i++) {
    h1 ^= BigInt(input.charCodeAt(i));
    h1 = (h1 * prime) & 0xffffffffffffffffn;
  }
  // djb2-64
  let h2 = 5381n;
  for (let i = 0; i < input.length; i++) {
    h2 = ((h2 << 5n) + h2 + BigInt(input.charCodeAt(i))) & 0xffffffffffffffffn;
  }
  return h1.toString(16).padStart(16, '0') + h2.toString(16).padStart(16, '0');
}

/**
 * 计算 EventNode embedding 的指纹（title + summary 的 fnv1a-64 + djb2-64，32 位 hex）。
 * 当节点的 title/summary 发生变化时，hash 自动变 → consolidate 阶段触发重新 embed。
 */
export function computeEventEmbeddingHash(title: string, summary?: string): string {
  return hash64x2(`${title.trim()}\n${(summary || '').trim()}`);
}

/**
 * 计算 EntityNode embedding 的指纹（entityKind + name + summary 的 fnv1a-64 + djb2-64，32 位 hex）。
 * 当 entityKind / name / summary 任一变化时，hash 自动变 → consolidate 阶段触发重新 embed。
 * entityKind 加入 hash 是有意为之：同名跨 kind 视为不同实体，各自独立 embed。
 */
export function computeEntityEmbeddingHash(name: string, summary?: string, entityKind?: string): string {
  return hash64x2(`${entityKind ?? ''}\n${name.trim()}\n${(summary || '').trim()}`);
}

/**
 * 节点 embeddingHash 的完整取值：文本指纹并入 embedding 提供者的 `modelId`（向量空间标识）。
 * 换模型后值变 → 库里旧模型的向量视为缺失并重算，不会跨向量空间算余弦。
 * 提供者不声明 `modelId` 时退化为纯文本指纹。
 */
export function embeddingHashFor(textHash: string, modelId: string | undefined): string {
  return modelId ? `${textHash}@${modelId}` : textHash;
}

/** 提取器和手动压缩共用的配额。 */
export interface EvictionConfig {
  /** 人物节点总数上限；超过则按 (age/mentionCount/PR) 排序删除老旧低活跃节点。0=不限。 */
  maxPersons: number;
  /** 事件节点总数上限；按裸事件优先级、年龄、有效权重、证据数与 PageRank 排序。0=不限。 */
  maxEvents: number;
  /** 实体节点总数上限。0=不限。 */
  maxEntities: number;
  /** 边总数上限（按有效权重乘两端 PageRank 均值排序）。0=不限。 */
  maxEdges: number;
  /** PageRank 阻尼系数，淘汰打分用。默认 0.85 */
  pagerankDamping: number;
  /** PageRank 最大迭代次数。默认 20（图较大时可调大） */
  pagerankIterations: number;
  /** PageRank 收敛阈值（L1 误差），达到即提前停止。默认 1e-4 */
  pagerankEpsilon: number;
  /** 淘汰滞回：count >= ceil(quota * (1+pct)) 才触发；用以避免每写一条都裁。默认 0.2 */
  evictHysteresisPct: number;
  /** 触发后裁到 floor(quota × pct)。默认 0.8，配合 hysteresis=0.2 → 单次清理 ~40% quota */
  evictTargetPct: number;
  /** 权重衰减半衰期，默认 180 天，非正值关闭衰减。计算见 effectiveWeight。 */
  weightDecayHalfLifeDays: number;
  /** 权重衰减下限因子，默认 0.3。 */
  weightDecayFloor: number;
  /**
   * evictByQuota 之后运行的社群发现算法。默认 'louvain'。
   * - 'louvain' / 'leiden'：硬划分，每个节点恰好属于一个社群（leiden 额外保证社群内部连通）
   * - 'slpa'：Speaker-Listener Label Propagation，原生重叠社区；跨群人物能获得多个社群隶属度
   */
  communityAlgorithm: 'louvain' | 'leiden' | 'slpa';
}

export function buildEvictQuota(ev: EvictionConfig) {
  return {
    maxPersons: ev.maxPersons,
    maxEvents: ev.maxEvents,
    maxEntities: ev.maxEntities,
    maxEdges: ev.maxEdges,
    pagerankDamping: ev.pagerankDamping,
    pagerankIterations: ev.pagerankIterations,
    pagerankEpsilon: ev.pagerankEpsilon,
    hysteresisPct: ev.evictHysteresisPct,
    targetPct: ev.evictTargetPct,
    decay: {
      halfLifeDays: ev.weightDecayHalfLifeDays,
      floor: ev.weightDecayFloor,
    },
    communityAlgorithm: ev.communityAlgorithm,
  };
}

export function hasGraphQuota(q: { maxPersons: number; maxEvents: number; maxEntities: number; maxEdges: number }) {
  return q.maxPersons > 0 || q.maxEvents > 0 || q.maxEntities > 0 || q.maxEdges > 0;
}
