/**
 * 内存里的关系图，与改图的几步：记人物、事件、实体，写边，合并，删除。
 *
 * 改图都是同步的：从查到写之间插不进别的，改过的几条由 RelationStore.update 一次提交。
 */
import type { MetadataOp } from '@aalis/api-memory';
import type { Logger } from '@aalis/core';
import { identityKey } from '@aalis/schema-message';
import type {
  EntityNode,
  EventEntityEdge,
  EventNode,
  EvidenceRef,
  PersonNode,
  PersonPersonEdge,
  RelationEdge,
  RelationGraphSnapshot,
} from './types.js';
import {
  clamp01,
  EDGE_ENDPOINT_KINDS,
  edgeEndpoints,
  edgeReferences,
  evidenceKey,
  findEdge,
  foldRoleEdges,
  hash64x2,
  isDirectedEntityEntityRelation,
  isDirectedEventEventRelation,
  isEdgeSelfLoop,
  isEvidenceFullyCovered,
  mergeAliases,
  mergeTwoEdges,
  type NodeKind,
  normalizeName,
  normalizeRelationType,
  pairKeyOf,
  type RoleEdge,
  reinforceWeight,
  rewriteEdgeIds,
  roleDefaultWeight,
  roleOwner,
  trimDescription,
  trimEvidence,
} from './utils.js';

/** 图：键是 `person:{platform}:{userId}`、`event:{uuid}`、`entity:{uuid}`、`edge:{uuid}` 与 `merge-reject:…` */
export const RELATION_NAMESPACE = 'user-relation';
/** 向量单独放：一条几十 KB，整理时才逐条取，不随图留在内存里。键是 `{kind}:{nodeId}` */
export const RELATION_VECTOR_NAMESPACE = 'user-relation-vec';

/** 整理时模型判否（不是同一个，或不从属）的一对，双方的名称、类别与证据都没变时不再问 */
export interface MergeRejectRecord {
  /** 排序后的较小 id */
  aId: string;
  /** 排序后的较大 id */
  bId: string;
  aEvidenceHash: string;
  bEvidenceHash: string;
  /** 模型给出的理由 */
  reason: string;
  decidedAt: number;
  /** strict-equiv：名称相同的一对；wide-recall：名称或向量相近的一对；hierarchy：层级推断判了不从属 */
  decidedBy: 'strict-equiv' | 'wide-recall' | 'hierarchy';
  kind: 'entity' | 'event';
}

/** 「是不是同一个」与「是不是从属」各记各的：不从属的两个仍可能是同一个 */
const rejectKey = (aId: string, bId: string, partOf: boolean) =>
  `merge-reject:${pairKeyOf(aId, bId)}${partOf ? '|part-of' : ''}`;

interface Items {
  person: PersonNode;
  event: EventNode;
  entity: EntityNode;
  edge: RelationEdge;
}
type Item = Items[keyof Items];

/** 库里的一条能不能用：编号与键相符，事件、实体与边的证据是数组，边的两端是文字 */
function isUsable(kind: keyof Items, id: string, data: Record<string, unknown>) {
  if (data.id !== id || (kind !== 'person' && !Array.isArray(data.evidence))) return false;
  if (kind !== 'edge') return true;
  const edge = data as unknown as RelationEdge;
  return Object.hasOwn(EDGE_ENDPOINT_KINDS, edge.kind) && edgeEndpoints(edge).every(end => typeof end === 'string');
}

export class Graph {
  readonly person = new Map<string, PersonNode>();
  readonly event = new Map<string, EventNode>();
  readonly entity = new Map<string, EntityNode>();
  readonly edge = new Map<string, RelationEdge>();
  readonly rejects = new Map<string, MergeRejectRecord>();
  /** 交给别处用的列表，按 id 升序，用到时才排。这一类有写入就作废，已经交出去的不变 */
  private readonly lists: Partial<Record<keyof Items, readonly Item[]>> = {};
  /** 改过、还没交去提交的，同一条只留最后一次 */
  private readonly ops = new Map<string, MetadataOp>();

  /** entries 是库里图命名空间的全部条目 */
  constructor(entries: ReadonlyArray<{ key: string; data: Record<string, unknown> }>, logger: Pick<Logger, 'warn'>) {
    for (const { key, data } of entries) {
      const at = key.indexOf(':');
      const kind = key.slice(0, at);
      const id = key.slice(at + 1);
      if (kind === 'merge-reject') this.rejects.set(key, data as unknown as MergeRejectRecord);
      else if (kind === 'person' || kind === 'event' || kind === 'entity' || kind === 'edge') {
        if (isUsable(kind, id, data)) this.items(kind).set(id, stripInlineVector(data) as unknown as Item);
        else logger.warn(`[user-relation] 跳过损坏的关系图记录 ${key}`);
      }
    }
  }

  private items(kind: keyof Items) {
    return this[kind] as Map<string, Item>;
  }

  get empty() {
    return this.person.size + this.event.size + this.entity.size + this.edge.size === 0;
  }

  /** 整张图，各类按 id 升序；之后的写入不改已经交出去的 */
  snapshot(): RelationGraphSnapshot {
    const list = <K extends keyof Items>(kind: K) => {
      this.lists[kind] ??= [...this.items(kind).values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      return this.lists[kind] as readonly Items[K][];
    };
    return { persons: list('person'), events: list('event'), entities: list('entity'), edges: list('edge') };
  }

  /** 新写或换掉一条；item 之后不能再改 */
  put<T extends Item>(kind: keyof Items, item: T): T {
    this.items(kind).set(item.id, item);
    this.lists[kind] = undefined;
    this.write(`${kind}:${item.id}`, item);
    return item;
  }

  /** 删几条。事件与实体连同它们的向量与判否的记录；节点的边不跟着删，见 {@link removeNode} */
  delete(kind: keyof Items, ids: readonly string[]) {
    if (!ids.length) return;
    for (const id of ids) {
      this.items(kind).delete(id);
      this.write(`${kind}:${id}`);
      if (kind === 'event' || kind === 'entity') this.write(`${kind}:${id}`, undefined, RELATION_VECTOR_NAMESPACE);
    }
    this.lists[kind] = undefined;
    if (kind !== 'event' && kind !== 'entity') return;
    const gone = new Set(ids);
    for (const [key, { aId, bId }] of this.rejects) {
      if (!gone.has(aId) && !gone.has(bId)) continue;
      this.rejects.delete(key);
      this.write(key);
    }
  }

  reject(aId: string, bId: string, partOf = false) {
    return this.rejects.get(rejectKey(aId, bId, partOf));
  }

  putReject(record: MergeRejectRecord) {
    const key = rejectKey(record.aId, record.bId, record.decidedBy === 'hierarchy');
    this.rejects.set(key, record);
    this.write(key, record);
  }

  putVector(kind: 'event' | 'entity', id: string, vector: number[], hash: string) {
    this.write(`${kind}:${id}`, { v: vector, h: hash }, RELATION_VECTOR_NAMESPACE);
  }

  private write(key: string, data?: object, namespace = RELATION_NAMESPACE) {
    this.ops.set(
      `${namespace}/${key}`,
      data ? { op: 'put', namespace, key, data: data as Record<string, unknown> } : { op: 'del', namespace, key },
    );
  }

  /**
   * 取走改过、还没提交的几条，按提交的次序：先写后删，写的时候先节点后边，删的时候节点最后。有的后端停在半路会留下前一段，照这个次序
   * 证据至少在一处，没删完的节点下次整理还看得到
   */
  takeOps(): MetadataOp[] {
    const rank = ({ op, namespace, key }: MetadataOp) => {
      const node = namespace === RELATION_NAMESPACE && /^(person|event|entity):/.test(key);
      return op === 'put' ? (node ? 0 : 1) : node ? 3 : 2;
    };
    const ops = [...this.ops.values()].sort((a, b) => rank(a) - rank(b));
    this.ops.clear();
    return ops;
  }
}

/** 旧格式的事件与实体带着向量，读出来就剥掉：几千条各几十 KB 的向量随图留在内存里，能把进程撑爆 */
function stripInlineVector(data: Record<string, unknown>) {
  delete data.embeddingVector;
  return data;
}

// ----- 节点 -----

export function nodeName(node: EntityNode | EventNode) {
  return 'title' in node ? node.title : node.name;
}

/** 强化或调整重新计时，下一次衰减从此刻的 weight 起算 */
export function restartDecay(lastReinforcedAt = Date.now()) {
  return { lastReinforcedAt, decayBase: undefined };
}

/** 又提到一个已有的事件或实体 */
function reinforced(node: EventNode | EntityNode, incoming: readonly EvidenceRef[]) {
  const now = Date.now();
  return {
    weight: clamp01(node.weight + 0.3),
    ...restartDecay(now),
    lastMentionedAt: now,
    mentionCount: node.mentionCount + 1,
    evidence: trimEvidence([...incoming, ...node.evidence]),
  };
}

function freshNode(evidence: readonly EvidenceRef[]) {
  const now = Date.now();
  return {
    id: globalThis.crypto.randomUUID(),
    firstSeenAt: now,
    lastReinforcedAt: now,
    lastMentionedAt: now,
    mentionCount: 1,
    evidence: trimEvidence(evidence),
    weight: 0.5,
  };
}

type Described = 'summary' | 'evidence';
export type EventInput = Pick<EventNode, 'title' | 'sessionScope' | 'category' | Described>;
export type EntityInput = Pick<EntityNode, 'name' | 'entityKind' | 'aliases' | Described>;

/**
 * 提到一个人：图里没有的新建，有的计一次提及。还没有名字的人写上 displayName，连同它取自的那一句的时间戳 nicknameSeenAt（名字取自
 * 他自己说的一句时才给，见 PersonNode.nicknameSeenAt）；已有名字的不改名字，也不动 nicknameSeenAt
 */
export function addPerson(
  graph: Graph,
  platform: string,
  userId: string,
  displayName?: string,
  nicknameSeenAt?: number,
): PersonNode {
  const now = Date.now();
  const id = identityKey(platform, userId);
  const existing = graph.person.get(id);
  return graph.put('person', {
    ...(existing ?? { id, platform, userId, firstSeenAt: now }),
    ...(!existing?.displayName && displayName ? { displayName, nicknameSeenAt } : undefined),
    lastSeenAt: now,
    lastMentionedAt: now,
    mentionCount: (existing?.mentionCount ?? 0) + 1,
  });
}

/** 记一件事：同一会话作用域里规整后同名的就是同一件，强化它；没有就新建 */
export function addEvent(graph: Graph, { title, sessionScope, summary, category, evidence }: EventInput): EventNode {
  const same = findEvent(graph, title, sessionScope);
  if (same) return reinforceEvent(graph, same, { summary, category, evidence });
  return graph.put('event', { ...freshNode(evidence), title, summary, category, sessionScope });
}

export function findEvent(graph: Graph, title: string, sessionScope: string) {
  const name = normalizeName(title);
  if (!name) return undefined;
  for (const e of graph.event.values())
    if (e.sessionScope === sessionScope && normalizeName(e.title) === name) return e;
}

/**
 * 名称说的是不是这个节点：与主名规整后相同时交回这次的写法，等于某个别名时交回主名；都对不上时记一行、交回 undefined，编号指的不是它
 * （模型拿已有编号写了另一个，多是后来的事）
 */
export function matchName(node: EventNode | EntityNode, input: string, logger: Pick<Logger, 'warn'>) {
  const primary = nodeName(node);
  const key = normalizeName(input);
  if (key === normalizeName(primary)) return input;
  if (node.aliases?.some(alias => normalizeName(alias) === key)) return primary;
  const reason = 'title' in node ? '不是这件事' : '不是这个实体';
  logger.warn(`[user-relation] ${reason}，不强化：id=${node.id} 名称="${primary}" 收到名称="${input}"`);
  return undefined;
}

export function reinforceEvent(
  graph: Graph,
  event: EventNode,
  { evidence, ...patch }: Partial<Pick<EventInput, 'title' | 'summary' | 'category'>> & Pick<EventInput, 'evidence'>,
): EventNode {
  return graph.put('event', {
    ...event,
    title: patch.title ?? event.title,
    summary: patch.summary ?? event.summary,
    category: patch.category ?? event.category,
    ...reinforced(event, evidence),
  });
}

/** 记一个实体：同类里规整后同名的就是同一个（不看别名，同名不同类的是两个），强化它；没有就新建 */
export function addEntity(graph: Graph, { name, entityKind, aliases, summary, evidence }: EntityInput): EntityNode {
  const same = findEntity(graph, entityKind, name);
  if (same) return reinforceEntity(graph, same, { aliases, summary, evidence });
  return graph.put('entity', {
    ...freshNode(evidence),
    entityKind,
    name,
    aliases: mergeAliases(undefined, aliases, name),
    summary,
  });
}

export function findEntity(graph: Graph, entityKind: EntityNode['entityKind'], input: string) {
  const name = normalizeName(input);
  if (!name) return undefined;
  for (const e of graph.entity.values()) if (e.entityKind === entityKind && normalizeName(e.name) === name) return e;
}

export function reinforceEntity(
  graph: Graph,
  entity: EntityNode,
  { evidence, ...patch }: Partial<Pick<EntityInput, 'name' | 'aliases' | 'summary'>> & Pick<EntityInput, 'evidence'>,
): EntityNode {
  const name = patch.name ?? entity.name;
  return graph.put('entity', {
    ...entity,
    name,
    aliases: mergeAliases(entity.aliases, patch.aliases, name),
    summary: patch.summary ?? entity.summary,
    ...reinforced(entity, evidence),
  });
}

// ----- 判过「不是」 -----

/** 判的是当时的名字、实体的类别与证据，有一样变了就要重新判。权重与次数不算 */
function evidenceHash(node: EntityNode | EventNode) {
  const kind = 'title' in node ? undefined : node.entityKind;
  return hash64x2(JSON.stringify([nodeName(node), kind, node.evidence.map(e => [evidenceKey(e), e.quote])]));
}

export function rejectionEvidence(a: EntityNode | EventNode, b: EntityNode | EventNode) {
  const [first, second] = a.id < b.id ? [a, b] : [b, a];
  return { aId: first.id, bId: second.id, aEvidenceHash: evidenceHash(first), bEvidenceHash: evidenceHash(second) };
}

/** 这一对判过不是同一个（partOf 时是不从属），判过之后双方都没变 */
export function standingReject(graph: Graph, a: EntityNode | EventNode, b: EntityNode | EventNode, partOf = false) {
  const past = graph.reject(a.id, b.id, partOf);
  if (!past) return undefined;
  const { aEvidenceHash, bEvidenceHash } = rejectionEvidence(a, b);
  return past.aEvidenceHash === aEvidenceHash && past.bEvidenceHash === bEvidenceHash ? past : undefined;
}

// ----- 边 -----

type EdgeKind = RelationEdge['kind'];
type EdgeOf<K extends EdgeKind> = Extract<RelationEdge, { kind: K }>;
type Kept = 'weight' | 'evidence' | 'directed';
/** 写一条边要给的：不给权重时按角色或关系词取默认的，不给方向时按关系词定 */
export type EdgeInput<K extends EdgeKind = EdgeKind> = K extends EdgeKind
  ? Omit<EdgeOf<K>, Kept | 'id' | 'firstSeenAt' | 'lastReinforcedAt' | 'decayBase'> &
      Partial<Pick<EdgeOf<K>, Kept & keyof EdgeOf<K>>>
  : never;

/** 又提到一条已有的关系：给的证据都已记过时不再强化 */
function reinforcedEdge(edge: RelationEdge, input: Partial<Pick<RelationEdge, 'weight' | 'description' | 'evidence'>>) {
  const incoming = input.evidence ?? [];
  return {
    ...(!isEvidenceFullyCovered(incoming, edge.evidence) && {
      weight: clamp01(reinforceWeight(edge.weight, input.weight ?? 0.1)),
      ...restartDecay(),
    }),
    description: trimDescription(input.description) ?? edge.description,
    evidence: trimEvidence([...incoming, ...edge.evidence]),
  };
}

function freshEdge(
  kind: EdgeKind,
  label: string,
  input: Partial<Pick<RelationEdge, 'weight' | 'description' | 'evidence'>>,
) {
  const now = Date.now();
  return {
    id: globalThis.crypto.randomUUID(),
    weight: clamp01(input.weight ?? roleDefaultWeight(kind, label)),
    description: trimDescription(input.description),
    firstSeenAt: now,
    lastReinforcedAt: now,
    evidence: trimEvidence(input.evidence ?? []),
  };
}

/** 写一条边：图里已有同一条的强化它，没有就新建 */
export function addEdge<K extends EdgeKind>(graph: Graph, input: EdgeInput<K>): EdgeOf<K> {
  const edge: EdgeInput = input;
  const written =
    edge.kind === 'person-event' || edge.kind === 'person-entity' ? addRole(graph, edge) : addRelation(graph, edge);
  return written as EdgeOf<K>;
}

function addRelation(graph: Graph, input: Exclude<EdgeInput, { role: string }>): RelationEdge {
  if (input.kind === 'person-person' && !graph.person.has(input.toPersonId))
    throw new Error(`人物 ${input.toPersonId} 不在图里，不写这条边`);
  const relationType = normalizeRelationType(input.relationType, input.kind === 'person-person' ? '_' : '-');
  // 人际关系默认是单方的说法；事件与实体之间从事件指向实体
  const directed =
    input.directed ??
    (input.kind === 'event-event'
      ? isDirectedEventEventRelation(relationType)
      : input.kind !== 'entity-entity' || isDirectedEntityEntityRelation(relationType));
  const relation = { ...input, relationType, directed };
  if (isEdgeSelfLoop(relation)) throw new Error('边的两端不能是同一个节点');
  if (relation.kind === 'person-person' && !['familiar', 'is-alias-of', 'alt-account-of'].includes(relationType))
    dropFamiliar(graph, relation);
  const existing = findEdge(graph.edge.values(), relation);
  if (!existing)
    return graph.put('edge', { ...relation, ...freshEdge(input.kind, relationType, input) } as RelationEdge);
  const hierarchy =
    existing.kind === 'person-person' && input.kind === 'person-person' ? hierarchyFrom(existing, input) : undefined;
  return graph.put('edge', { ...existing, ...reinforcedEdge(existing, input), ...(hierarchy && { hierarchy }) });
}

/** 两人有了具体关系，「只是眼熟」（familiar）的不论方向都去掉；说是别名、小号的不算 */
function dropFamiliar(graph: Graph, { fromPersonId, toPersonId }: EdgeInput<'person-person'>) {
  const pair = [fromPersonId, toPersonId];
  for (const e of graph.edge.values())
    if (e.kind === 'person-person' && e.relationType === 'familiar' && edgeEndpoints(e).every(id => pair.includes(id)))
      graph.delete('edge', [e.id]);
}

/**
 * 写一条同类之间的边。说两端是同一个（is-alias-of）的不写边，当场把 from 并进 to、不交回边；两件事分在不同会话里各记各的，同名也不是
 * 同一件，只记成 related（有一端是全局的可以并）
 */
export function addLink(
  graph: Graph,
  input: EdgeInput<'event-event' | 'entity-entity'>,
  logger: Pick<Logger, 'warn'>,
): RelationEdge | undefined {
  if (normalizeRelationType(input.relationType, '-') !== 'is-alias-of') return addEdge(graph, input);
  if (input.kind === 'entity-entity') {
    merge(graph, 'entity', input.fromEntityId, input.toEntityId);
    return undefined;
  }
  const { fromEventId, toEventId } = input;
  const [from, to] = [fromEventId, toEventId].map(id => graph.event.get(id)?.sessionScope);
  if (from === to || from === 'global' || to === 'global') {
    merge(graph, 'event', fromEventId, toEventId);
    return undefined;
  }
  logger.warn(
    `[user-relation] 不同会话的两件事不合并，记成 related：${fromEventId}(scope=${from}) ↔ ${toEventId}(scope=${to})`,
  );
  return addEdge(graph, { ...input, relationType: 'related', directed: undefined });
}

/** 上下级照已有那条边的方向记；新的说不准时照旧 */
function hierarchyFrom(existing: PersonPersonEdge, input: EdgeInput<'person-person'>) {
  const { hierarchy } = input;
  if (!hierarchy || hierarchy === 'unknown') return existing.hierarchy ?? hierarchy;
  if (existing.fromPersonId === input.fromPersonId) return hierarchy;
  return ({ superior: 'subordinate', subordinate: 'superior', peer: 'peer' } as const)[hierarchy];
}

function addRole(graph: Graph, input: EdgeInput<RoleEdge['kind']>): RelationEdge {
  const link = roleLink(graph, input);
  const roles = new Set<string>([...link.map(e => e.role), input.role]);
  const role = roleOwner(input.kind, input.role, roles);
  const kept = foldRoles(graph, link, roles);
  const existing = kept.find(e => e.role === role);
  if (!existing) return graph.put('edge', { ...input, ...freshEdge(input.kind, input.role, input) } as RelationEdge);
  // 并入更强的角色时，那条自己的说明与态度不换，缺的才补上
  const own = input.role === role;
  return graph.put('edge', {
    ...existing,
    sentiment: own ? (input.sentiment ?? existing.sentiment) : (existing.sentiment ?? input.sentiment),
    ...reinforcedEdge(existing, {
      ...input,
      description: own || !existing.description ? input.description : undefined,
    }),
  });
}

/** 图里与 edge 同一人、同一事件（实体）的角色边 */
function roleLink(graph: Graph, edge: EdgeInput<RoleEdge['kind']>) {
  const [from, to] = edgeEndpoints(edge);
  return [...graph.edge.values()].filter((e): e is RoleEdge => {
    const [person, target] = edgeEndpoints(e);
    return e.kind === edge.kind && person === from && target === to;
  });
}

/** 同一人与同一事件（实体）之间的几条角色边按建边规则折叠，交回留下的 */
export function foldRoles(graph: Graph, link: readonly RoleEdge[], roles?: ReadonlySet<string>): RoleEdge[] {
  const { kept, absorbed } = foldRoleEdges(link, roles);
  for (const e of kept) if (!link.includes(e)) graph.put('edge', e);
  graph.delete(
    'edge',
    absorbed.map(e => e.id),
  );
  return kept;
}

/** 整理时把同一件事对同一实体的几条关系折成最强的一条（part-of > related > about），证据并进来；交回折了几组 */
export function foldEventEntities(graph: Graph): number {
  const links = new Map<string, EventEntityEdge[]>();
  for (const e of graph.edge.values()) {
    if (e.kind !== 'event-entity') continue;
    const key = pairKeyOf(e.fromEventId, e.toEntityId);
    links.set(key, [...(links.get(key) ?? []), e]);
  }
  const strength = (e: EventEntityEdge) => ['about', 'related', 'part-of'].indexOf(e.relationType);
  const groups = [...links.values()].filter(link => link.length > 1);
  for (const link of groups) {
    const [kept, ...absorbed] = link.sort((a, b) => strength(b) - strength(a) || b.weight - a.weight);
    const weight = Math.max(...link.map(e => e.weight));
    graph.put('edge', { ...kept, weight, ...restartDecay(), evidence: trimEvidence(link.flatMap(e => e.evidence)) });
    graph.delete(
      'edge',
      absorbed.map(e => e.id),
    );
  }
  return groups.length;
}

// ----- 合并与删除 -----

/**
 * 把 aliasId 并进 canonicalId：名字、别名与证据归主节点；边改指过去，成了自环的删掉，与主节点上已有的是同一条的并成一条；最后删掉它。
 * 交回改指、并掉、删掉各几条边；有一个不在图里时什么都不做，交回 undefined
 */
export function merge(graph: Graph, kind: 'event' | 'entity', aliasId: string, canonicalId: string) {
  if (aliasId === canonicalId || !graph[kind].has(aliasId) || !graph[kind].has(canonicalId)) return undefined;
  const counts = { rewritten: 0, merged: 0, deleted: 0 };
  // 判过「不是同一个」、双方都没变的跟到主节点上：合并带来的证据不算新的，被并的那个也没有变成别的东西
  const both = [aliasId, canonicalId];
  const apart = [...graph.rejects.values()].flatMap(({ aId, bId }) => {
    const [mine, otherId] = both.includes(aId) ? [aId, bId] : [bId, aId];
    const [node, other] = [mine, otherId].map(id => graph[kind].get(id));
    if (!node || !other || !both.includes(mine) || both.includes(otherId)) return [];
    const past = standingReject(graph, node, other);
    return past ? [{ past, other }] : [];
  });
  if (kind === 'event') {
    const [alias, canonical] = [aliasId, canonicalId].map(id => graph.event.get(id)!);
    const names = new Set([...(canonical.aliases ?? []), alias.title, ...(alias.aliases ?? [])]);
    names.delete(canonical.title);
    const evidence = trimEvidence([...canonical.evidence, ...alias.evidence]);
    graph.put(kind, { ...canonical, aliases: [...names], evidence });
  } else {
    const [alias, canonical] = [aliasId, canonicalId].map(id => graph.entity.get(id)!);
    const aliases = mergeAliases(canonical.aliases, alias.aliases, canonical.name, alias.name);
    const evidence = trimEvidence([...canonical.evidence, ...alias.evidence]);
    graph.put(kind, { ...canonical, aliases, evidence });
  }
  /** 改指过来的角色边，按人 */
  const movedRoles = new Map<string, RoleEdge[]>();
  for (const edge of [...graph.edge.values()]) {
    if (!edgeReferences(edge, aliasId, kind)) continue;
    const moved = rewriteEdgeIds(edge, aliasId, canonicalId);
    if (isEdgeSelfLoop(moved)) {
      graph.delete('edge', [edge.id]);
      counts.deleted++;
    } else if (moved.kind === 'person-event' || moved.kind === 'person-entity') {
      movedRoles.set(moved.fromPersonId, [...(movedRoles.get(moved.fromPersonId) ?? []), graph.put('edge', moved)]);
    } else {
      const same = findEdge(graph.edge.values(), moved);
      if (same) graph.delete('edge', [edge.id]);
      graph.put('edge', same ? mergeTwoEdges<RelationEdge>(same, moved) : moved);
      counts[same ? 'merged' : 'rewritten']++;
    }
  }
  for (const moved of movedRoles.values()) {
    const ids = new Set(moved.map(e => e.id));
    // 主节点原有的在前：并成一条时留它的
    const link = [...roleLink(graph, moved[0]).filter(e => !ids.has(e.id)), ...moved];
    const kept = foldRoles(graph, link);
    counts.merged += link.length - kept.length;
    counts.rewritten += kept.filter(e => ids.has(e.id)).length;
  }
  graph.delete(kind, [aliasId]);
  const canonical = graph[kind].get(canonicalId)!;
  for (const { past, other } of apart) graph.putReject({ ...past, ...rejectionEvidence(canonical, other) });
  return counts;
}

/** 删一个节点，连同它的边；交回删掉几条边 */
export function removeNode(graph: Graph, kind: NodeKind, id: string): number {
  const edges = [...graph.edge.values()].filter(e => edgeReferences(e, id, kind)).map(e => e.id);
  graph.delete('edge', edges);
  graph.delete(kind, [id]);
  return edges.length;
}
