/**
 * RelationService —— 关系图的应用层 API。
 *
 * 职责：
 * - 本插件的工具、指令、提示词注入与关系图页共用的查询接口
 * - 处理"upsert 时合并 evidence + 衰减/强化 weight"的语义
 * - 生成稳定的 ID（事件 / 边）
 *
 * 不处理：
 * - LLM 提取本身 → extractor.ts
 * - WebUI 端点 → webui.ts
 */

import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { EmbeddingService } from '@aalis/api-embedding';
import type { LLMModel, ModelRef } from '@aalis/api-llm';
import type { MemoryService, MetadataEntry } from '@aalis/api-memory';
import type { Logger, ServiceSelection } from '@aalis/core';
import { getSenderLabel, identityKey, parseIdentityKey } from '@aalis/schema-message';

import {
  HIERARCHY_BATCH,
  inferEntityHierarchy,
  inferMissingParent,
  type PairScores,
  resolveConsolidateModel,
  rewriteEntitySummary,
  verifyAliasPair,
  verifyEventPair,
} from './consolidate-llm.js';
import type { MergeRejectRecord, RelationStore } from './store.js';
import type {
  CommunityMembership,
  ConsolidateCounts,
  EdgeWeightAudit,
  EntityEntityEdge,
  EntityKind,
  EntityNode,
  EventEntityEdge,
  EventEventEdge,
  EventNode,
  EvidenceRef,
  LastConsolidate,
  NodeNameAudit,
  PersonEntityEdge,
  PersonEventEdge,
  PersonNode,
  PersonPersonEdge,
  RelationEdge,
  RelationGraphSnapshot,
  ScoreMode,
} from './types.js';

import {
  buildAdjacency,
  clamp01,
  clusterEntitiesByPairs,
  commonPrefix,
  computeAdaptiveResolution,
  computeEdgeStats,
  computeEntityEmbeddingHash,
  computeEventEmbeddingHash,
  computeLeiden,
  computeLouvain,
  computeModularity,
  computePageRank,
  computeSlpa,
  cosineSimilarity,
  countEvidence,
  type EvictionConfig,
  edgeDedupKey,
  edgeEndpoints,
  edgeReferences,
  effectiveWeight,
  embeddingHashFor,
  eventJaccard,
  evidenceKey,
  findEdge,
  findOrphans,
  foldRoleEdges,
  getEdgeOtherEnd,
  hash64x2,
  indexNodes,
  isAliasMarkerEdge,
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
  pickCanonicalByMergeScore,
  type RoleEdge,
  reinforceWeight,
  rewriteEdgeIds,
  roleDefaultWeight,
  roleOwner,
  stringifyErr,
  trimDescription,
  trimEvidence,
  type WeightDecayCfg,
  withinScope,
} from './utils.js';

interface EventPairScores {
  sessionScope: string;
  cosineScore: number | null;
  jaccardScore: number;
  structuralScore: number;
  fusedScore: number | null;
}

interface EventDuplicateCandidate extends EventPairScores {
  aId: string;
  bId: string;
  aTitle: string;
  bTitle: string;
  llmVerdict?: { isSame: boolean; reason: string };
  cacheHit?: boolean;
}

type TopPath = {
  direction: 'forward' | 'backward';
  nodes: Array<PersonNode | EventNode | EntityNode>;
  edges: RelationEdge[];
  length: number;
  weightProduct: number;
  contribution: number;
};
type CommunityBridge = {
  id: string;
  displayName: string;
  /** 该 person 自身的主社群（SLPA 下即权重最高的 label） */
  communityId: string;
  /** SLPA 下该 person 的全部社群隶属度（按 weight 降序）；louvain/leiden 永远单元素 */
  communityMemberships: CommunityMembership[];
  /**
   * 按"外社群"分组的邻居边权累计（按 weight 降序）。weight = ∑(邻居边权 × 邻居在该外社群的隶属度)。
   * 用这个字段判断桥梁人物在每个跨群方向上的强度分布。
   */
  communityWeights: Array<{ communityId: string; weight: number }>;
};

type CommonNeighbor = { node: PersonNode | EventNode | EntityNode; degree: number; aaContribution: number };

interface NodeScore {
  nodeId: string;
  kind: NodeKind;
  name: string;
  relatedPeople: number;
  relatedEvents: number;
  relatedEntities: number;
  maxIncomingEdgeWeight: number;
  avgIncomingEdgeWeight: number;
  pagerank: number;
  pagerankFresh: boolean;
  evidenceCount: number;
  daysSinceLastReinforced: number;
  compositeScore: number;
}

type AliasCandidate = {
  aId: string;
  bId: string;
  reason: string;
};

type DirectionStats = Record<
  string,
  {
    count: number;
    totalWeight: number;
    top: Array<{ otherId: string; otherName: string; weight: number; kind: NodeKind }>;
  }
>;

function nodeName(node: EntityNode | EventNode) {
  return 'title' in node ? node.title : node.name;
}

const sameRecord = <T extends { firstSeenAt: number }>(node: T, live: T | null | undefined): live is T =>
  !!live && live.firstSeenAt === node.firstSeenAt;

// 核验的是当时的名称。即使改名后仍满足召回条件，模型的结论也不再适用。
function sameName<T extends EventNode | EntityNode>(expected: T, live: T | undefined): live is T {
  return sameRecord(expected, live) && nodeName(live) === nodeName(expected);
}

function evidenceHash(node: EntityNode | EventNode) {
  // 名称与实体的类别也算：核验的是当时的名称与类别，更正之后旧的否决不再适用。衰减不影响证据。证据满额后替换一条仍要重新核验。
  const kind = 'title' in node ? undefined : node.entityKind;
  return hash64x2(JSON.stringify([nodeName(node), kind, node.evidence.map(e => [evidenceKey(e), e.quote])]));
}

function rejectionEvidence(a: EntityNode | EventNode, b: EntityNode | EventNode) {
  const [first, second] = a.id < b.id ? [a, b] : [b, a];
  return { aId: first.id, bId: second.id, aEvidenceHash: evidenceHash(first), bEvidenceHash: evidenceHash(second) };
}

function matchesEvidence(cached: MergeRejectRecord, pair: ReturnType<typeof rejectionEvidence>) {
  return cached.aEvidenceHash === pair.aEvidenceHash && cached.bEvidenceHash === pair.bEvidenceHash;
}

function evidenceQuotes(node: EntityNode | EventNode) {
  return node.evidence
    .slice(0, 3)
    .map(ev => (ev.quote ?? '').trim())
    .filter(Boolean);
}

type EdgeObservation = Partial<Pick<RoleEdge, 'weight' | 'description' | 'evidence' | 'sentiment'>>;
type RoleInput<E extends RoleEdge> = Pick<E, 'fromPersonId' | 'role'> & EdgeObservation;

// 强化或调整重新计时，下一次衰减从此刻的 weight 起算。
function restartDecay(lastReinforcedAt = Date.now()) {
  return { lastReinforcedAt, decayBase: undefined };
}

function reinforcedFields(edge: RelationEdge, input: EdgeObservation) {
  const incoming = input.evidence ?? [];
  const evidence = trimEvidence([...incoming, ...edge.evidence]);
  if (!input.description && input.sentiment === undefined && isEvidenceFullyCovered(incoming, edge.evidence)) {
    // 同句证据即使仍是一组，也可能补充消息编号或提取时间。只保存变化，不重复强化。
    return isDeepStrictEqual(evidence, edge.evidence) ? undefined : { evidence };
  }
  return {
    weight: clamp01(reinforceWeight(edge.weight, input.weight ?? 0.1)),
    ...restartDecay(),
    description: trimDescription(input.description) ?? edge.description,
    evidence,
  };
}

function reinforceNode(node: EventNode | EntityNode, now: number) {
  return {
    weight: clamp01(node.weight + 0.3),
    ...restartDecay(now),
    lastMentionedAt: now,
    mentionCount: node.mentionCount + 1,
  };
}

const cutoffForDays = (days = 0) => (days > 0 ? Date.now() - days * 86400_000 : 0);

const queryLimit = (limit: number | undefined, fallback: number) => (limit && limit > 0 ? limit : fallback);

function nodeLookup(snapshot: RelationGraphSnapshot) {
  const { person, event, entity } = indexNodes(snapshot);
  return (id: string) => person.get(id) ?? event.get(id) ?? entity.get(id);
}

function pathAdjacency(edges: RelationEdge[]) {
  const adj = new Map<string, Array<{ next: string; edge: RelationEdge }>>();
  const add = (from: string, next: string, edge: RelationEdge) => {
    const list = adj.get(from);
    if (list) list.push({ next, edge });
    else adj.set(from, [{ next, edge }]);
  };
  for (const edge of edges) {
    const [from, to] = edgeEndpoints(edge);
    add(from, to, edge);
    if (!('directed' in edge) || edge.kind === 'event-entity' || !edge.directed) add(to, from, edge);
  }
  return adj;
}

/** 节点综合分用的图索引：节点按类别与 id 查，边按两端的 id 查、照图里的次序。只读，同一张图上评多个节点时建一次、共用 */
function nodeScoreIndex(snapshot: RelationGraphSnapshot) {
  const edges = new Map<string, RelationEdge[]>();
  for (const edge of snapshot.edges) {
    for (const id of edgeEndpoints(edge)) {
      const list = edges.get(id);
      if (list) list.push(edge);
      else edges.set(id, [edge]);
    }
  }
  return { nodes: indexNodes(snapshot), edges };
}

/** 联系评分用的图索引：节点查找、路径邻接，与算共同邻居用的无向邻居集。只读，同一张图上评多对节点时建一次、共用 */
function scoreIndex(snapshot: RelationGraphSnapshot) {
  const adj = pathAdjacency(snapshot.edges);
  // AA 衡量"两端共同接触的第三方"，是无方向概念（A 关注 C / D 关注 A 都让 A 与 C/D 相邻）。
  // 用 出邻居 ∪ 入邻居 构造无向邻居集；度数也取无向度，避免与 Katz 方向语义混淆。
  const undirectedAdj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (!undirectedAdj.has(a)) undirectedAdj.set(a, new Set());
    undirectedAdj.get(a)!.add(b);
  };
  for (const [a, arcs] of adj) {
    for (const { next } of arcs) {
      link(a, next);
      link(next, a);
    }
  }
  return { nodeOf: nodeLookup(snapshot), adj, undirectedAdj };
}

/**
 * 两节点的 Adamic-Adar 共同邻居，按贡献降序。两端相同或有一端不在图里时只给空的共同邻居与 self（两端相同且在图里）；
 * 否则另交回索引里的 adj 与 nodeOf，评分接着用
 */
function pairNeighborsIn(
  { nodeOf, adj, undirectedAdj }: ReturnType<typeof scoreIndex>,
  fromNodeId: string,
  toNodeId: string,
) {
  const commonNeighbors: CommonNeighbor[] = [];
  if (fromNodeId === toNodeId) return { self: !!nodeOf(fromNodeId), commonNeighbors };
  if (!nodeOf(fromNodeId) || !nodeOf(toNodeId)) return { self: false, commonNeighbors };
  const nFrom = undirectedAdj.get(fromNodeId) ?? new Set<string>();
  const nTo = undirectedAdj.get(toNodeId) ?? new Set<string>();
  let commonNeighborsScore = 0;
  for (const c of nFrom) {
    if (!nTo.has(c) || c === fromNodeId || c === toNodeId) continue;
    const node = nodeOf(c);
    if (!node) continue;
    const deg = undirectedAdj.get(c)!.size;
    const aa = 1 / Math.log(deg + 1.7);
    commonNeighborsScore += aa;
    commonNeighbors.push({ node, degree: deg, aaContribution: aa });
  }
  commonNeighbors.sort((a, b) => b.aaContribution - a.aaContribution);
  return { adj, nodeOf, commonNeighbors, commonNeighborsScore };
}

/**
 * 联系评分（scoreBetween）枚举路径时一次最多扩展几次。路径数随深度指数增长，评分又是同步算的，不设上限时深一点的一次评分
 * 能占住进程十几秒。推荐与事件查重一次给多对节点评分，整次合计用一份。值按实测定：默认配额满载（人物 1500、事件 2500、实体 1500、
 * 边约一万）、活跃度偏斜的图上，一次扩展约 80 纳秒，深度 6 用满上限的一次评分约 90 毫秒
 */
export const SCORE_EXPANSION_LIMIT = 1_000_000;

/** 整张图上的循环连着占住进程这么多毫秒时，让出同样长的一段 */
const SLICE_MS = 50;

/**
 * 整张图上的循环（两两比、合并、逐条回写与删除）里反复调：离上次让出满 SLICE_MS 时让出 SLICE_MS，别的会话的收发与定时器先跑；
 * 没满时没有要等的。让出一段而不是只转一圈：收一条消息要十几次磁盘来回，每转一圈只够走一次。占住多久看事件循环忙了多久，等向量
 * 服务与存储回来的时间不算。在写入队列里的，让出期间别的写入照样排着，清空图不排队、读图的看得到写到一半的。
 * signal 在让出时已断开的（停用、停机）抛中止原因，循环停在这里；不给 signal 的不停：停在半路会留下半截的那几步
 */
export function timeSlice(signal: AbortSignal | undefined) {
  let resumed = performance.eventLoopUtilization();
  return () => {
    if (performance.eventLoopUtilization(resumed).active < SLICE_MS) return;
    return new Promise<void>(resolve => setTimeout(resolve, SLICE_MS)).then(() => {
      signal?.throwIfAborted();
      resumed = performance.eventLoopUtilization();
    });
  };
}

function discoverCommunities(
  snap: RelationGraphSnapshot,
  algorithm: 'louvain' | 'leiden' | 'slpa',
  requested?: number | 'auto',
) {
  let memberships: Map<string, CommunityMembership[]>;
  let effectiveResolution: number | null = null;
  if (algorithm === 'slpa') memberships = computeSlpa(snap);
  else {
    const raw = requested === 'auto' ? computeAdaptiveResolution(snap) : (requested ?? 1);
    effectiveResolution = Math.max(0.01, Math.min(raw, 100));
    const partition = algorithm === 'leiden' ? computeLeiden : computeLouvain;
    memberships = new Map();
    for (const [id, cid] of partition(snap, effectiveResolution)) memberships.set(id, [{ id: cid, weight: 1 }]);
  }
  const primary = new Map<string, string>();
  for (const [id, list] of memberships) primary.set(id, list[0].id);
  return { memberships, primary, effectiveResolution };
}

/** 节点上记的 PageRank 与主社群：取算出时的值，记下算出的时刻 */
function rankFields(pr: Map<string, number>, primary: Map<string, string>, at: number) {
  return (id: string) => ({ lastPageRank: pr.get(id)!, lastPageRankAt: at, communityId: primary.get(id) });
}

/**
 * 在 snap 上现算 PageRank 与主社群（算法与参数同按配额清理写回节点的那一次），换进三类节点的副本，边与原图不动。只取到图的一部分时
 * 用：社群与分数只由这一部分定，取不到的部分里的往来不从节点上记的值漏出来
 */
export function withRanks(
  snap: RelationGraphSnapshot,
  cfg: Pick<EvictionConfig, 'pagerankDamping' | 'pagerankIterations' | 'pagerankEpsilon' | 'communityAlgorithm'>,
): RelationGraphSnapshot {
  const pr = computePageRank(snap, {
    damping: cfg.pagerankDamping,
    maxIter: cfg.pagerankIterations,
    epsilon: cfg.pagerankEpsilon,
  });
  const fields = rankFields(pr, discoverCommunities(snap, cfg.communityAlgorithm).primary, Date.now());
  const ranked = <T extends { id: string }>(node: T): T => ({ ...node, ...fields(node.id) });
  return {
    persons: snap.persons.map(ranked),
    events: snap.events.map(ranked),
    entities: snap.entities.map(ranked),
    edges: snap.edges,
  };
}

function quotaTrigger(hysteresisPct = 0.2) {
  const factor = 1 + Math.max(hysteresisPct, 0);
  return (cap: number) => Math.ceil(cap * factor);
}

function graphWrite<A extends unknown[], T>(method: (this: RelationService, ...args: A) => Promise<T>) {
  return function (this: RelationService, ...args: A) {
    return this.withGraph(() => method.apply(this, args), true);
  };
}

export class RelationService {
  withGraph<T>(work: (memory: MemoryService) => Promise<T>, write = false, cancelled?: () => boolean): Promise<T> {
    return this.store.operation(work, write, cancelled);
  }

  /** 不看外层操作的取消判定跑 work，见 {@link RelationStore.detached} */
  detached<T>(work: () => Promise<T>): Promise<T> {
    return this.store.detached(work);
  }

  get cleared() {
    return this.store.cleared;
  }

  /** 最近一次 consolidate()；本次运行以来没跑过为 undefined */
  private _lastConsolidate?: LastConsolidate;
  /**
   * 在途的长操作（整理、事件查重：网络调用之后写图；权重回写、淘汰与孤儿清理：/relation maintain 接在整理之后；改名同步：先读再写人物
   * 节点）：本插件关闭时清理等它们落定
   */
  private readonly running = new Set<Promise<unknown>>();

  constructor(
    private readonly store: RelationStore,
    /** 审计与 consolidate 过程日志 */
    private readonly logger: Logger,
    /** 相似度召回用；省略或提供者缺席时 consolidate 自动降级为纯文本路径 */
    private readonly embedding?: ServiceSelection<EmbeddingService>,
    /**
     * 本插件这次激活的中止信号：整理（consolidate 与事件查重）里的模型调用与向量化接它，两两比与合并的循环在让出处看它（见
     * timeSlice），停用、停机时停在当前这一步、抛中止原因，之前做完的写入留着。写图都在这一步的网络调用之后，中间没有别的中止
     * 点，两两比的循环不写图、合并的循环在两次合并之间让出，每一步的写入要么做完要么没做。它断开之后不再发起新的长操作（见 track）
     */
    private readonly signal?: AbortSignal,
  ) {}

  // 在写入队列内重读，清空或同键重建都使快照失效。
  private isLive<T extends { firstSeenAt: number }>(node: T, live: T | null | undefined): live is T {
    return sameRecord(node, live) && !this.cleared;
  }

  async livePerson(node: PersonNode): Promise<PersonNode | undefined> {
    const live = await this.store.getPerson(node.platform, node.userId);
    return this.isLive(node, live) ? live : undefined;
  }

  @graphWrite
  private async writeBackEntityIfLive(
    node: Pick<EntityNode, 'id' | 'firstSeenAt' | 'summary' | 'aliases'>,
    patch: Partial<EntityNode>,
  ): Promise<boolean> {
    const live = await this.store.getEntity(node.id);
    if (!this.isLive(node, live)) return false;
    // 重写成功才会清除标记。等待模型期间摘要或别名有变化时留给下一轮：新摘要是照原来的别名写的。
    if (
      'summaryStale' in patch &&
      !patch.summaryStale &&
      (live.summary !== node.summary || !isDeepStrictEqual(live.aliases, node.aliases))
    )
      return false;
    await this.store.upsertEntity({ ...live, ...patch });
    return true;
  }

  private async writeBackEventIfLive(
    node: Pick<EventNode, 'id' | 'firstSeenAt'>,
    patch: Partial<EventNode>,
  ): Promise<boolean> {
    const live = await this.store.getEvent(node.id);
    if (!this.isLive(node, live)) return false;
    await this.store.upsertEvent({ ...live, ...patch });
    return true;
  }

  private async loadEmbedding(
    embedding: EmbeddingService,
    kind: 'entity' | 'event',
    node: EntityNode | EventNode,
    name: string,
    contentHash: string,
  ) {
    const hash = embeddingHashFor(contentHash, embedding.modelId);
    if (node.embeddingHash === hash) {
      const vector = await this.store.getVector(kind, node.id, hash);
      if (vector) return { vector, computed: false };
    }
    const text = `${name.trim()}\n${(node.summary || '').trim()}`.trim();
    if (!text || this.cleared) return;
    try {
      const vector = await embedding.embed(text, { signal: this.signal });
      if (!Array.isArray(vector) || !vector.length) return;
      if (await this.saveEmbedding(kind, node, vector, hash)) return { vector, computed: true };
    } catch (err) {
      this.signal?.throwIfAborted();
      if (this.cleared) return;
      this.logger.warn(
        `[user-relation] consolidate ${kind} embed 失败 ${node.id} (${name.slice(0, 20)}): ${stringifyErr(err)}`,
      );
    }
  }

  // 在写入队列内先更新存活节点的哈希，再保存向量，避免删除后留下孤立向量。
  @graphWrite
  private async saveEmbedding(
    kind: 'entity' | 'event',
    node: EntityNode | EventNode,
    vector: number[],
    embeddingHash: string,
  ) {
    const saved =
      kind === 'entity'
        ? await this.writeBackEntityIfLive(node, { embeddingHash })
        : await this.writeBackEventIfLive(node, { embeddingHash });
    if (saved) await this.store.upsertVector(kind, node.id, vector, embeddingHash);
    return saved;
  }

  /**
   * 发起一次长操作并记下，落定时移出。本插件这次激活已中止（已开始关）时不再发起、抛中止原因：清理只等此前发起的，几步连着做的
   * （/relation maintain 的整理接淘汰、提取接老化）停在已发起的那一步
   */
  private track<T>(start: () => Promise<T>): Promise<T> {
    if (this.signal?.aborted) return Promise.reject(this.signal.reason);
    const work = this.withGraph(start);
    const done: Promise<unknown> = work.then(
      () => this.running.delete(done),
      () => this.running.delete(done),
    );
    this.running.add(done);
    return work;
  }

  /** 等在途的长操作都落定（等待期间开始的也等）：本插件关闭时由清理调 */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  /** 最近一次 consolidation 的运行时间、触发源与各项计数；本次运行以来没跑过为 undefined */
  getLastConsolidateInfo(): LastConsolidate | undefined {
    return this._lastConsolidate;
  }

  // ----- Person -----

  /**
   * 提取记下这个人被提到一次。还没有名字的人写上 displayName，连同它取自的那一句的时间戳 nicknameSeenAt（名字取自他自己说的一句
   * 时才给，见 PersonNode.nicknameSeenAt）；已有名字的不改名字，也不动 nicknameSeenAt
   */
  @graphWrite
  async observePerson(
    platform: string,
    userId: string,
    displayName?: string,
    nicknameSeenAt?: number,
  ): Promise<PersonNode> {
    const now = Date.now();
    const existing = await this.store.getPerson(platform, userId);
    const named = !existing?.displayName && displayName ? { displayName, nicknameSeenAt } : undefined;
    const node: PersonNode = existing
      ? {
          ...existing,
          ...named,
          lastSeenAt: now,
          lastMentionedAt: now,
          mentionCount: existing.mentionCount + 1,
        }
      : {
          id: identityKey(platform, userId),
          platform,
          userId,
          ...named,
          firstSeenAt: now,
          lastSeenAt: now,
          lastMentionedAt: now,
          mentionCount: 1,
        };
    await this.store.upsertPerson(node);
    return node;
  }

  /**
   * 把这个人一句话（时间戳 at）带的平台昵称同步到 Person 节点。只同步已有的节点（不建新节点，避免水群幽灵）；at 早于
   * nicknameSeenAt 的是比名字取自的那一句更早的话（等附件识别，归档事件晚到了），不同步。昵称不同时改名、刷新 lastSeenAt，并记下
   * at；相同时只把更新的 at 记进 nicknameSeenAt。不动 mentionCount / firstSeenAt / lastMentionedAt（与「显式提及」语义区分）。
   *
   * 调用方：rename-watcher（订阅 inbound:message:archived，从 metadata.nickname 同步）。在途时记着，本插件关闭时清理等它落定
   */
  syncDisplayName(platform: string, userId: string, displayName: string, at: number): Promise<void> {
    return this.track(() => this.runSyncDisplayName(platform, userId, displayName, at));
  }

  @graphWrite
  private async runSyncDisplayName(platform: string, userId: string, displayName: string, at: number): Promise<void> {
    const existing = await this.store.getPerson(platform, userId);
    if (!existing || this.cleared) return;
    const seen = existing.nicknameSeenAt ?? 0;
    if (at < seen) return;
    if (existing.displayName === displayName) {
      if (at > seen) await this.store.upsertPerson({ ...existing, nicknameSeenAt: at });
      return;
    }
    await this.store.upsertPerson({
      ...existing,
      displayName,
      lastSeenAt: Date.now(),
      nicknameSeenAt: at,
    });
  }

  /**
   * 清理指令与原始数据页删一个节点，连同它的边：在写入队列里核到这种节点再删，交回它的名字与删掉几条边；没有这个节点、种类不对时
   * 不删，交回 undefined。删除本身对不存在的节点什么也不做，不核就会把找不到当成已删除
   */
  @graphWrite
  async removeNode(kind: NodeKind, id: string): Promise<{ name: string; deletedEdges: number } | undefined> {
    if (kind === 'person') {
      const key = parseIdentityKey(id);
      const person = key && (await this.store.getPerson(key.platform, key.userId));
      if (!person) return undefined;
      const { deletedEdges } = await this.store.deletePersonCascade(person.platform, person.userId);
      return { name: person.displayName ?? person.id, deletedEdges };
    }
    if (kind === 'event') {
      const event = await this.store.getEvent(id);
      return event && { name: event.title, ...(await this.store.deleteEventCascade(id)) };
    }
    const entity = await this.store.getEntity(id);
    return entity && { name: entity.name, ...(await this.store.deleteEntityCascade(id)) };
  }

  // ----- Event -----

  /**
   * 新建事件。严格按 normalized title 去重：若已存在同名事件，**强制合并**到旧节点
   * （追加 evidence、累加权重 += 0.3），返回旧节点。这样保证「同一件事被反复提及」不会产生重复 event。
   */
  @graphWrite
  async createEvent(
    input: Omit<
      EventNode,
      'id' | 'firstSeenAt' | 'lastReinforcedAt' | 'weight' | 'decayBase' | 'lastMentionedAt' | 'mentionCount'
    >,
  ): Promise<EventNode> {
    const now = Date.now();
    const dup = await this.findEventByTitle(input.title, input.sessionScope);
    if (dup) {
      const merged: EventNode = {
        ...dup,
        summary: input.summary ?? dup.summary,
        category: input.category ?? dup.category,
        ...reinforceNode(dup, now),
        evidence: trimEvidence([...input.evidence, ...dup.evidence]),
      };
      await this.store.upsertEvent(merged);
      return merged;
    }
    const node: EventNode = {
      id: globalThis.crypto.randomUUID(),
      title: input.title,
      summary: input.summary,
      category: input.category,
      sessionScope: input.sessionScope,
      firstSeenAt: now,
      lastReinforcedAt: now,
      lastMentionedAt: now,
      mentionCount: 1,
      evidence: trimEvidence(input.evidence),
      weight: 0.5,
    };
    await this.store.upsertEvent(node);
    return node;
  }

  /**
   * 按 normalizeName 规整后的标题精确匹配已有事件。
   * 用于 createEvent 入口去重。遵循「同名 + 同 scope 才是同事件」原则，只接受 scope 相同的事件。
   */
  async findEventByTitle(title: string, scope: string): Promise<EventNode | undefined> {
    const target = normalizeName(title);
    if (!target) return undefined;
    const snap = await this.store.loadAll();
    return snap.events.find(e => normalizeName(e.title) === target && e.sessionScope === scope);
  }

  /** 提取归组与按编号强化共用，传入的名称已去除首尾空白。 */
  matchNodeName(node: EventNode | EntityNode, input: string): string | undefined {
    const primary = nodeName(node);
    const key = normalizeName(input);
    if (key === normalizeName(primary)) return input;
    if (node.aliases?.some(alias => normalizeName(alias) === key)) return primary;
    const reason = 'title' in node ? '不是这件事' : '不是这个实体';
    this.logger.warn(`[user-relation] ${reason}，不强化：id=${node.id} 名称="${primary}" 收到名称="${input}"`);
    return undefined;
  }

  /**
   * 强化已有事件：追加 evidence、更新 lastReinforcedAt，可选更新 summary/category。
   *
   * 认事件：patch.title 与这件事的标题规整后相同时把展示写法换成给的；等于某个别名时照常强化、标题不变；与标题、别名
   * 都对不上时编号指的不是这件事（模型拿已有编号写了另一件，多是后来的事），记审计、不写入、交回 undefined，由调用方另建。
   */
  @graphWrite
  async reinforceEvent(
    eventId: string,
    patch: { title?: string; summary?: string; category?: EventNode['category']; evidence?: EvidenceRef[] },
  ): Promise<EventNode | undefined> {
    const existing = await this.store.getEvent(eventId);
    if (!existing) return undefined;

    const patchTitle = patch.title?.trim();
    const finalTitle = patchTitle ? this.matchNodeName(existing, patchTitle) : existing.title;
    if (finalTitle === undefined) return undefined;

    const now = Date.now();
    const merged: EventNode = {
      ...existing,
      ...reinforceNode(existing, now),

      title: finalTitle,
      summary: patch.summary ?? existing.summary,
      category: patch.category ?? existing.category,
      evidence: trimEvidence([...(patch.evidence ?? []), ...existing.evidence]),
    };
    await this.store.upsertEvent(merged);
    return merged;
  }

  getEvent(eventId: string) {
    return this.store.getEvent(eventId);
  }

  // ----- Entity -----

  /**
   * 新建实体。严格按 (entityKind, normalized name) 去重：若已存在同 kind 同名实体，
   * **强制合并**到旧节点（追加 evidence、合并 aliases、累加权重 += 0.3），返回旧节点。
   */
  @graphWrite
  async createEntity(
    input: Omit<
      EntityNode,
      'id' | 'firstSeenAt' | 'lastReinforcedAt' | 'weight' | 'decayBase' | 'lastMentionedAt' | 'mentionCount'
    >,
    graph?: RelationGraphSnapshot,
  ): Promise<EntityNode> {
    const now = Date.now();
    const dup = await this.findEntityByKindAndName(input.entityKind, input.name, graph);
    if (dup) {
      const merged: EntityNode = {
        ...dup,
        aliases: mergeAliases(dup.aliases, input.aliases, dup.name),
        summary: input.summary ?? dup.summary,
        ...reinforceNode(dup, now),
        evidence: trimEvidence([...input.evidence, ...dup.evidence]),
      };
      await this.store.upsertEntity(merged);
      return merged;
    }
    const node: EntityNode = {
      id: globalThis.crypto.randomUUID(),
      entityKind: input.entityKind,
      name: input.name,
      aliases: mergeAliases(undefined, input.aliases, input.name),
      summary: input.summary,
      firstSeenAt: now,
      lastReinforcedAt: now,
      lastMentionedAt: now,
      mentionCount: 1,
      evidence: trimEvidence(input.evidence),
      weight: 0.5,
    };
    await this.store.upsertEntity(node);
    return node;
  }

  /**
   * 强化已有实体：追加 evidence、更新 lastReinforcedAt，可选更新字段。
   *
   * **静默改 kind / 改 name 已被禁用**（详见 patch 字段注释），LLM 反复输出"重名异 kind"
   * 时不会把已有节点偷偷翻转身份，只会留下 audit 日志。如确需 rename/换 kind，请走
   * renameNode / changeEntityKind（agent 工具 user_relation_rename_node / user_relation_change_entity_kind）。
   */
  @graphWrite
  async reinforceEntity(
    entityId: string,
    patch: {
      /**
       * 核对编号指的是不是这个实体，reinforceEntity **不会**通过此字段改名。与 existing.name normalize 后等价时，允许把
       * display 写法换成 patch 写法（洗写法）；与某个别名等价时照常强化、名字不变；与名字、别名都不等价时，编号指的不是这个
       * 实体（模型拿已有编号写了另一个对象），记审计、不写入、交回 undefined，由调用方按名字另找或新建。
       */
      name?: string;
      aliases?: string[];
      summary?: string;
      /**
       * 仅作 audit 比对；reinforceEntity **不会**通过此字段改 kind。
       * topic/work/place/thing 是底层分类，改 kind 等于换实体，必须显式调用 changeEntityKind
       * （agent 工具 user_relation_change_entity_kind）。
       */
      entityKind?: EntityNode['entityKind'];
      evidence?: EvidenceRef[];
    },
  ): Promise<EntityNode | undefined> {
    const existing = await this.store.getEntity(entityId);
    if (!existing) return undefined;

    // 锁 entityKind —— LLM 传不同 kind 时 audit 后忽略
    if (patch.entityKind && patch.entityKind !== existing.entityKind) {
      this.logger.warn(
        `[user-relation] reinforceEntity 忽略 entityKind 改动：entity=${entityId} name="${existing.name}" ` +
          `existing.kind="${existing.entityKind}" 收到 patch.kind="${patch.entityKind}"；kind 静默翻转已被禁止，` +
          `改 kind 请走 changeEntityKind（工具 user_relation_change_entity_kind）`,
      );
    }

    const patchName = patch.name?.trim();
    const finalName = patchName ? this.matchNodeName(existing, patchName) : existing.name;
    if (finalName === undefined) return undefined;

    const now = Date.now();
    const merged: EntityNode = {
      ...existing,
      ...reinforceNode(existing, now),

      name: finalName,
      aliases: mergeAliases(existing.aliases, patch.aliases, finalName),
      summary: patch.summary ?? existing.summary,
      // entityKind 锁死：无视 patch.entityKind
      evidence: trimEvidence([...(patch.evidence ?? []), ...existing.evidence]),
    };
    await this.store.upsertEntity(merged);
    return merged;
  }

  getEntity(entityId: string) {
    return this.store.getEntity(entityId);
  }

  /**
   * 按 (entityKind, normalized name) 精确匹配查找已有实体；用于 createEntity 入口去重。
   * 要求 kind 一致且只比对 name（不看 aliases），避免「同名不同类」误合并（如游戏《北京》vs 地点北京）。
   */
  async findEntityByKindAndName(
    kind: EntityNode['entityKind'],
    name: string,
    graph?: RelationGraphSnapshot,
  ): Promise<EntityNode | undefined> {
    const target = normalizeName(name);
    if (!target) return undefined;
    const { entities } = graph ?? (await this.store.loadAll());
    return entities.find(e => e.entityKind === kind && normalizeName(e.name) === target);
  }

  // ----- Edge: person → entity -----

  @graphWrite
  async addPersonEntityEdge(input: RoleInput<PersonEntityEdge> & { toEntityId: string }): Promise<PersonEntityEdge> {
    const snapshot = await this.store.loadAll();
    const sameLink = snapshot.edges.filter(
      (e): e is PersonEntityEdge =>
        e.kind === 'person-entity' && e.fromPersonId === input.fromPersonId && e.toEntityId === input.toEntityId,
    );
    return this.addRoleEdge('person-entity', sameLink, input, fields => ({
      ...fields,
      kind: 'person-entity',
      toEntityId: input.toEntityId,
      role: input.role,
      weight: clamp01(input.weight ?? roleDefaultWeight('person-entity', input.role)),
    }));
  }

  private async addRoleEdge<E extends RoleEdge>(
    kind: E['kind'],
    sameLink: E[],
    input: RoleInput<E>,
    create: (fields: Omit<RoleEdge, 'kind' | 'role' | 'weight'>) => E,
  ): Promise<E> {
    const roles = new Set<string>([...sameLink.map(e => e.role), input.role]);
    const { kept, absorbed } = foldRoleEdges(sameLink, roles);
    const role = roleOwner(kind, input.role, roles);
    const target = kept.find(e => e.role === role);
    let written: E;
    if (!target) {
      const now = Date.now();
      written = create({
        id: globalThis.crypto.randomUUID(),
        fromPersonId: input.fromPersonId,
        sentiment: input.sentiment,
        description: trimDescription(input.description),
        firstSeenAt: now,
        lastReinforcedAt: now,
        evidence: trimEvidence(input.evidence ?? []),
      });
    } else {
      const fields = reinforcedFields(target, input);
      const sentiment =
        input.role === role ? (input.sentiment ?? target.sentiment) : (target.sentiment ?? input.sentiment);
      written = fields ? { ...target, sentiment, ...fields } : target;
    }
    await this.writeRoleFold(
      sameLink,
      target ? kept.map(e => (e === target ? written : e)) : [...kept, written],
      absorbed,
    );
    return written;
  }

  /** 角色边折叠的结果落库：并掉的删掉，留下的里不是 stored 里原来那个对象的（新建、改过的）写入 */
  private async writeRoleFold(
    stored: readonly RoleEdge[],
    kept: readonly RoleEdge[],
    absorbed: readonly RoleEdge[],
  ): Promise<void> {
    for (const e of absorbed) await this.store.deleteEdge(e.id);
    for (const e of kept) if (!stored.includes(e)) await this.store.upsertEdge(e);
  }

  /**
   * 同一事件对同一实体的几条关系折成一条：留关系最强的（part-of > related > about，别的都更弱），一样强的留权重大的；证据都并进来，
   * 权重取几条里最大的。整理与合并共用。交回并掉的边，一组一个数组
   */
  private async foldEventEntityEdges(edges: Iterable<RelationEdge>): Promise<EventEntityEdge[][]> {
    const links = new Map<string, EventEntityEdge[]>();
    for (const e of edges) {
      if (e.kind !== 'event-entity') continue;
      const k = `${e.fromEventId}|${e.toEntityId}`;
      if (!links.has(k)) links.set(k, []);
      links.get(k)!.push(e);
    }
    const strength = (e: EventEntityEdge) => ['about', 'related', 'part-of'].indexOf(e.relationType);
    const folded: EventEntityEdge[][] = [];
    for (const link of links.values()) {
      if (link.length < 2) continue;
      const [keep, ...absorbed] = link.sort((a, b) => strength(b) - strength(a) || b.weight - a.weight);
      const evidence = trimEvidence(link.flatMap(e => e.evidence));
      const weight = Math.max(...link.map(e => e.weight));
      for (const e of absorbed) await this.store.deleteEdge(e.id);
      if (!isDeepStrictEqual(evidence, keep.evidence) || weight !== keep.weight)
        await this.store.upsertEdge({ ...keep, evidence, weight, ...restartDecay() });
      folded.push(absorbed);
    }
    return folded;
  }

  private async updateRelation<E extends Exclude<RelationEdge, RoleEdge>>(
    existing: E,
    input: EdgeObservation,
    layer?: Pick<PersonPersonEdge, 'hierarchy'>,
  ): Promise<E> {
    const fields = reinforcedFields(existing, input);
    if (!fields && !layer) return existing;
    const merged = { ...existing, ...fields, ...layer };
    await this.store.upsertEdge(merged);
    return merged;
  }

  // ----- Edge: event → event -----

  @graphWrite
  async addEventEventEdge(input: {
    fromEventId: string;
    toEventId: string;
    relationType: string;
    directed?: boolean;
    weight?: number;
    description?: string;
    evidence?: EvidenceRef[];
  }): Promise<EventEventEdge> {
    let normalizedType = normalizeRelationType(input.relationType, '-');
    // 跨 sessionScope 的 event 严禁通过 is-alias-of 合并：例如「群A 聊三角洲」与「群B 聊三角洲」
    // 标题撞车不代表是同一件事。允许 global hub 与任意 scope 别名挂接（global 表示已显式跨会话）。
    // 触发条件：两端 scope 都已知 / 都非 global / 且不相等 → 降级为 'related'（弱关联仍保留）+ 审计。
    if (normalizedType === 'is-alias-of') {
      const fromEv = await this.store.getEvent(input.fromEventId);
      const toEv = await this.store.getEvent(input.toEventId);
      const fromScope = fromEv?.sessionScope;
      const toScope = toEv?.sessionScope;
      const isCrossScope =
        fromScope !== undefined &&
        toScope !== undefined &&
        fromScope !== 'global' &&
        toScope !== 'global' &&
        fromScope !== toScope;
      if (isCrossScope) {
        this.logger.warn(
          `[user-relation] 拒绝跨 sessionScope 的 event is-alias-of 合并：` +
            `${input.fromEventId}(scope=${fromScope}) ↔ ${input.toEventId}(scope=${toScope})，已降级为 'related'`,
        );
        normalizedType = 'related';
      }
    }
    const directed = input.directed ?? isDirectedEventEventRelation(normalizedType);
    const existing = await this.findEventEventEdge(input.fromEventId, input.toEventId, normalizedType, directed);
    if (existing) return this.updateRelation(existing, input);
    const now = Date.now();
    const fresh: EventEventEdge = {
      id: globalThis.crypto.randomUUID(),
      kind: 'event-event',
      fromEventId: input.fromEventId,
      toEventId: input.toEventId,
      relationType: normalizedType,
      directed,
      weight: clamp01(input.weight ?? roleDefaultWeight('event-event', normalizedType)),
      description: trimDescription(input.description),
      firstSeenAt: now,
      lastReinforcedAt: now,
      evidence: trimEvidence(input.evidence ?? []),
    };
    await this.store.upsertEdge(fresh);
    if (normalizedType === 'is-alias-of') {
      // 合并整步做完，不随提取会话的删除停在两步写之间
      await this.detached(() =>
        this.mergeAlias({ aliasId: fresh.fromEventId, canonicalId: fresh.toEventId, kind: 'event' }),
      );
    }
    return fresh;
  }

  async findEventEventEdge(fromEventId: string, toEventId: string, relationType: string, directed: boolean) {
    const snapshot = await this.store.loadAll();
    return findEdge(snapshot, { kind: 'event-event', fromEventId, toEventId, relationType, directed });
  }

  // ----- Edge: event → entity -----

  @graphWrite
  async addEventEntityEdge(input: {
    fromEventId: string;
    toEntityId: string;
    relationType: string;
    weight?: number;
    description?: string;
    evidence?: EvidenceRef[];
  }): Promise<EventEntityEdge> {
    const normalizedType = normalizeRelationType(input.relationType, '-');
    const existing = await this.findEventEntityEdge(input.fromEventId, input.toEntityId, normalizedType);
    if (existing) return this.updateRelation(existing, input);
    const now = Date.now();
    const fresh: EventEntityEdge = {
      id: globalThis.crypto.randomUUID(),
      kind: 'event-entity',
      fromEventId: input.fromEventId,
      toEntityId: input.toEntityId,
      relationType: normalizedType,
      directed: true,
      weight: clamp01(input.weight ?? roleDefaultWeight('event-entity', normalizedType)),
      description: trimDescription(input.description),
      firstSeenAt: now,
      lastReinforcedAt: now,
      evidence: trimEvidence(input.evidence ?? []),
    };
    await this.store.upsertEdge(fresh);
    return fresh;
  }

  async findEventEntityEdge(fromEventId: string, toEntityId: string, relationType: string) {
    const snapshot = await this.store.loadAll();
    return findEdge(snapshot, { kind: 'event-entity', fromEventId, toEntityId, relationType, directed: true });
  }

  // ----- Edge: entity → entity -----

  @graphWrite
  async addEntityEntityEdge(
    input: {
      fromEntityId: string;
      toEntityId: string;
      relationType: string;
      directed?: boolean;
      weight?: number;
      description?: string;
      evidence?: EvidenceRef[];
    },
    graph?: RelationGraphSnapshot,
  ): Promise<EntityEntityEdge> {
    if (input.fromEntityId === input.toEntityId) {
      throw new Error('addEntityEntityEdge: 不允许实体自环');
    }
    const normalizedType = normalizeRelationType(input.relationType, '-');
    const directed = input.directed ?? isDirectedEntityEntityRelation(normalizedType);
    const existing = await this.findEntityEntityEdge(
      input.fromEntityId,
      input.toEntityId,
      normalizedType,
      directed,
      graph,
    );
    if (existing) return this.updateRelation(existing, input);
    return this.insertEntityEdge({ ...input, relationType: normalizedType, directed });
  }

  // 调用方在写入队列里确认边不存在。别名核验已查过两个方向，直接写入。
  private async insertEntityEdge(
    input: Parameters<RelationService['addEntityEntityEdge']>[0] & { directed: boolean },
  ): Promise<EntityEntityEdge> {
    const now = Date.now();
    const fresh: EntityEntityEdge = {
      id: globalThis.crypto.randomUUID(),
      kind: 'entity-entity',
      fromEntityId: input.fromEntityId,
      toEntityId: input.toEntityId,
      relationType: input.relationType,
      directed: input.directed,
      weight: clamp01(input.weight ?? roleDefaultWeight('entity-entity', input.relationType)),
      description: trimDescription(input.description),
      firstSeenAt: now,
      lastReinforcedAt: now,
      evidence: trimEvidence(input.evidence ?? []),
    };
    await this.store.upsertEdge(fresh);
    if (input.relationType === 'is-alias-of') {
      // 合并整步做完，不随提取会话的删除停在两步写之间
      await this.detached(() =>
        this.mergeAlias({ aliasId: fresh.fromEntityId, canonicalId: fresh.toEntityId, kind: 'entity' }),
      );
    }
    return fresh;
  }

  async findEntityEntityEdge(
    fromEntityId: string,
    toEntityId: string,
    relationType: string,
    directed: boolean | 'either',
    graph?: RelationGraphSnapshot,
  ) {
    const snapshot = graph ?? (await this.store.loadAll());
    if (directed === 'either')
      return snapshot.edges.find(
        (e): e is EntityEntityEdge =>
          e.kind === 'entity-entity' &&
          e.relationType === relationType &&
          edgeReferences(e, fromEntityId, 'entity') &&
          edgeReferences(e, toEntityId, 'entity'),
      );
    return findEdge(snapshot, { kind: 'entity-entity', fromEntityId, toEntityId, relationType, directed });
  }

  // ----- Edge: person → event -----

  @graphWrite
  async addPersonEventEdge(input: RoleInput<PersonEventEdge> & { toEventId: string }): Promise<PersonEventEdge> {
    const snapshot = await this.store.loadAll();
    const sameLink = snapshot.edges.filter(
      (e): e is PersonEventEdge =>
        e.kind === 'person-event' && e.fromPersonId === input.fromPersonId && e.toEventId === input.toEventId,
    );
    return this.addRoleEdge('person-event', sameLink, input, fields => ({
      ...fields,
      kind: 'person-event',
      toEventId: input.toEventId,
      role: input.role,
      weight: clamp01(input.weight ?? roleDefaultWeight('person-event', input.role)),
    }));
  }

  // ----- Edge: person → person -----

  @graphWrite
  async addPersonPersonEdge(input: {
    fromPersonId: string;
    toPersonId: string;
    relationType: string;
    directed?: boolean;
    hierarchy?: PersonPersonEdge['hierarchy'];
    weight?: number;
    description?: string;
    evidence?: EvidenceRef[];
  }): Promise<PersonPersonEdge> {
    const normalizedType = normalizeRelationType(input.relationType);
    // 人际关系默认是单方声明，显式指定 false 时对称。
    const directed = input.directed ?? true;

    // 防孤儿：to 必须已存在 PersonNode（避免指向"被提及但从未发言"的幽灵 id）
    const snapshot = await this.store.loadAll();
    const toExists = snapshot.persons.some(p => p.id === input.toPersonId);
    if (!toExists) {
      throw new Error(`addPersonPersonEdge: toPersonId ${input.toPersonId} 不存在为 PersonNode（防止孤儿边）`);
    }

    // 复用上面「防孤儿」那次读：两者之间只有纯比较，零写操作。
    const existing = await this.findPersonPersonEdge(
      input.fromPersonId,
      input.toPersonId,
      normalizedType,
      directed,
      snapshot,
    );
    // ── familiar 占位自动废除 ──
    // 'familiar' 是行为观察兜底标签（"两人常一起说话但不知道具体关系"）；
    // 一旦同一对人之间出现任何**身份性**关系（friend/cp/mentor/colleague/rival/...），
    // familiar 就不再有信息量。在新建或加强非 familiar 关系时同时删除同对的 familiar 边，
    // 避免视觉冗余。
    if (normalizedType !== 'familiar') {
      for (const e of snapshot.edges) {
        if (e.kind !== 'person-person') continue;
        if (e.relationType !== 'familiar') continue;
        const sameDyad =
          (e.fromPersonId === input.fromPersonId && e.toPersonId === input.toPersonId) ||
          (e.fromPersonId === input.toPersonId && e.toPersonId === input.fromPersonId);
        if (!sameDyad) continue;
        await this.store.deleteEdge(e.id);
      }
    }
    if (existing) {
      let hierarchy = input.hierarchy;
      if (!hierarchy || hierarchy === 'unknown') hierarchy = existing.hierarchy ?? hierarchy;
      else if (existing.fromPersonId !== input.fromPersonId) {
        if (hierarchy === 'superior') hierarchy = 'subordinate';
        else if (hierarchy === 'subordinate') hierarchy = 'superior';
      }
      return this.updateRelation(existing, input, hierarchy === existing.hierarchy ? undefined : { hierarchy });
    }
    const now = Date.now();
    const fresh: PersonPersonEdge = {
      id: globalThis.crypto.randomUUID(),
      kind: 'person-person',
      fromPersonId: input.fromPersonId,
      toPersonId: input.toPersonId,
      relationType: normalizedType,
      directed,
      hierarchy: input.hierarchy,
      weight: clamp01(input.weight ?? roleDefaultWeight('person-person', normalizedType)),
      description: trimDescription(input.description),
      firstSeenAt: now,
      lastReinforcedAt: now,
      evidence: trimEvidence(input.evidence ?? []),
    };
    await this.store.upsertEdge(fresh);
    return fresh;
  }

  // ----- 边查询 -----

  /**
   * 查找等价的人-人边。对于对称关系 (directed=false)，(A→B, friend) 与 (B→A, friend)
   * 视为同一条边；只看其中一种方向即可命中。
   *
   * @param snap 调用方已有的全图快照。给了就复用，不再自己读一次——`addPersonPersonEdge`
   *   为「防孤儿」本就刚读过一遍，同一方法里再读一次是纯浪费（生产图上单次 listMetadata
   *   中位 177ms）。**只在调用方能保证两次读之间无写操作时传**。
   */
  async findPersonPersonEdge(
    fromPersonId: string,
    toPersonId: string,
    relationType: string,
    directed: boolean,
    snap?: RelationGraphSnapshot,
  ) {
    const snapshot = snap ?? (await this.store.loadAll());
    return findEdge(snapshot, { kind: 'person-person', fromPersonId, toPersonId, relationType, directed });
  }

  // ----- 图查询 -----

  loadAll(): Promise<RelationGraphSnapshot> {
    return this.store.loadAll();
  }

  /**
   * 清空整个关系图，返回删除的记录条数（节点 + 边 + 合并否决缓存）。
   *
   * 走 store 的单次批量提交（原子性按后端分档，见 RelationStore.clearAll），全程只读一次全图。
   * 读不出的条目一并删除并计入条数，由 logger 记下（见 RelationStore.clearAll）。
   */
  clearAll(logger: Pick<Logger, 'info'>): Promise<number> {
    return this.store.clearAll(logger);
  }

  /**
   * 廉价预判：图中任一类节点 / 边的当前数量是否已达到 `evictByQuota` 的滞回触发阈值
   * （`count >= ceil(cap × (1 + hysteresisPct))`）。实际删除数还取决于清理后的数量与目标数量。
   *
   * 用于 extractor 的"写后随即老化"路径节流：避免每次提取都跑 PageRank / consolidate。
   * 公式与 {@link evictByQuota} 内部判定一致；任一类超阈即返回 true（与 evict 的分类独立判定对齐）。
   *
   * `cap <= 0` 的类视为不限，跳过检查；`evictionEnabled` 由调用方负责。
   */
  async isOverQuota(quota: {
    maxPersons?: number;
    maxEvents?: number;
    maxEntities?: number;
    maxEdges?: number;
    hysteresisPct?: number;
  }): Promise<boolean> {
    const triggerCount = quotaTrigger(quota.hysteresisPct);
    const snap = await this.store.loadAll();
    if ((quota.maxPersons ?? 0) > 0 && snap.persons.length >= triggerCount(quota.maxPersons!)) return true;
    if ((quota.maxEvents ?? 0) > 0 && snap.events.length >= triggerCount(quota.maxEvents!)) return true;
    if ((quota.maxEntities ?? 0) > 0 && snap.entities.length >= triggerCount(quota.maxEntities!)) return true;
    if ((quota.maxEdges ?? 0) > 0 && snap.edges.length >= triggerCount(quota.maxEdges!)) return true;
    return false;
  }

  /**
   * 清理孤儿节点：删除所有"没有任何边引用"的 person / event / entity。
   *
   * 设计原则（v3，最简）：
   * - **没有任何边端点引用 = 孤儿**，三类节点一视同仁。边的 6 种 kind 中只要节点
   *   出现在任一 from/to 字段上就算"被引用"。
   * - 提取器下次提取到涉及被删人物的有效关系时，才调用 observePerson 重新建档。
   * - **零保护**：weight/evidence 门槛属于配额淘汰阶段的事，与孤儿无关；
   *   孤儿的语义就是"没人指向"，无条件清。
   * - **零参数**：刻意不暴露任何 opts，避免重新引入误用。
   *
   * 判定口径见 `findOrphans`（与 `/relation orphans` 共用）；先删悬空边再删孤儿节点。在途时记着，本插件关闭时清理等它落定
   */
  pruneOrphans(): ReturnType<RelationService['runPruneOrphans']> {
    return this.track(() => this.runPruneOrphans());
  }

  @graphWrite
  private async runPruneOrphans() {
    const rejects: MetadataEntry[] = [];
    const orphans = findOrphans(await this.store.loadAll(rejects));
    const {
      counts: { deletedEdges, ...nodes },
    } = await this.removeBatch(orphans, rejects);
    return { ...nodes, deletedDanglingEdges: deletedEdges };
  }

  // 在写队列内核对整批，端点已变时不能只删它的边。清空独立于队列，逐次提交前仍要检查代次。停用、停机时照样删完：停在半路，有的
  // 节点没了边、自己还在。
  private async removeBatch(batch: ReturnType<typeof findOrphans>, rejects: MetadataEntry[]) {
    const breathe = timeSlice(undefined);
    const counts = { deletedPersons: 0, deletedEvents: 0, deletedEntities: 0, deletedEdges: 0 };
    const skipped = { counts, complete: false };
    const { persons, events, entities, danglingEdges: edges } = batch;
    for (const p of persons) {
      await breathe();
      if (!isDeepStrictEqual(p, await this.store.getPerson(p.platform, p.userId))) return skipped;
    }
    for (const e of events) {
      await breathe();
      if (!isDeepStrictEqual(e, await this.store.getEvent(e.id))) return skipped;
    }
    for (const e of entities) {
      await breathe();
      if (!isDeepStrictEqual(e, await this.store.getEntity(e.id))) return skipped;
    }
    for (const e of edges) {
      await breathe();
      if (!isDeepStrictEqual(e, await this.store.getEdge(e.id))) return skipped;
    }
    for (const edge of edges) {
      await breathe();
      if (this.cleared) return skipped;
      await this.store.deleteEdge(edge.id);
      counts.deletedEdges++;
    }
    for (const p of persons) {
      await breathe();
      if (this.cleared) return skipped;
      await this.store.deletePerson(p.platform, p.userId);
      counts.deletedPersons++;
    }
    for (const e of events) {
      await breathe();
      if (this.cleared) return skipped;
      await this.store.deleteEvent(e.id);
      counts.deletedEvents++;
    }
    for (const e of entities) {
      await breathe();
      if (this.cleared) return skipped;
      await this.store.deleteEntity(e.id);
      counts.deletedEntities++;
    }
    const removed = new Set([...events, ...entities].map(e => e.id));
    if (removed.size) await this.store.deleteMergeRejects(removed, rejects);
    return { counts, complete: true };
  }

  /** 回写有效权重，保留强化时刻和首次衰减前的权重。 */
  async rewriteWeights(decay: WeightDecayCfg): Promise<{ events: number; entities: number; edges: number }> {
    return this.track(() => this.rewriteSnapshot(decay));
  }

  private async rewriteSnapshot(
    decay: WeightDecayCfg,
    breathe = timeSlice(this.signal),
    snapshot?: RelationGraphSnapshot,
  ) {
    if (decay.halfLifeDays <= 0) {
      return { events: 0, entities: 0, edges: 0 };
    }
    const now = Date.now();
    const snap = snapshot ?? (await this.store.loadAll());
    // 快照只决定衰减基准。写入时保留并发编辑，跳过已删除或已重新强化的记录。
    const rewrite = async <T extends EventNode | EntityNode | RelationEdge>(
      items: T[],
      get: (id: string) => Promise<T | null | undefined>,
      put: (item: T) => Promise<void>,
    ) => {
      let count = 0;
      for (const item of items) {
        await breathe();
        if (this.cleared) break;
        const weight = effectiveWeight(item.weight, item.lastReinforcedAt, now, decay, item.decayBase);
        if (Math.abs(weight - item.weight) < 1e-6) continue;
        await this.withGraph(async () => {
          const live = await get(item.id);
          if (
            !this.isLive(item, live) ||
            live.lastReinforcedAt !== item.lastReinforcedAt ||
            live.weight !== item.weight
          )
            return;
          const updated = { ...live, weight, decayBase: live.decayBase ?? live.weight };
          await put(updated);
          Object.assign(item, updated);
          count++;
        }, true);
      }
      return count;
    };
    const events = await rewrite(
      snap.events,
      id => this.store.getEvent(id),
      v => this.store.upsertEvent(v),
    );
    const entities = await rewrite(
      snap.entities,
      id => this.store.getEntity(id),
      v => this.store.upsertEntity(v),
    );
    const edges = await rewrite(
      snap.edges,
      id => this.store.getEdge(id),
      v => this.store.upsertEdge(v),
    );
    return { events, entities, edges };
  }

  /**
   * 自动老化：按配额淘汰过多节点。模仿 profile 的"写后随即扫描"风格，不开独立调度器。
   *
   * 优先级（每次仅在超额时执行）：
   *   1. **孤儿节点**先删（无任何边引用的 person / event / entity）。孤儿清理与配额无关，遗留噪声任何时候都清。
   *   2. 事件和实体按年龄除以有效权重、PageRank 和证据加权因子，裸事件另加偏移。
   *   3. 人物按距上次提及的时间除以提及次数和 PageRank。节点均按分数降序删除。
   *   4. **滞回（hysteresis）**：仅当 count >= ceil(quota * (1+hysteresisPct)) 时才触发，
   *      触发后一次性裁到 floor(quota·targetPct)。默认 hysteresis=0.2, target=0.8 ——
   *      quota=500 时会在 600 触发并裁到 400，相当于一次清理 ~200 条；不会每写一条就裁。
   *   5. 边也按配额删——保留 `有效权重 × 端点PR平均` 最高的，让"弱权但连接重要节点"的边受保护。
   *
   * 删完把 PageRank 写回三类节点的 `lastPageRank` / `lastPageRankAt`（读取方见该字段）；
   * 这一批没删完或图已清空时不写。
   *
   * PageRank 个性化向量按 kind 加权（person=2 / entity=1.5 / event=1），从而"重要性 人>物>事"
   * 直接体现为分数偏置：人物附近的事件/实体更难被淘汰。
   * 另外 utils.computePageRank 在 person→event / person→entity 单向边上加了半权反向虚拟边（系数 0.5），
   * 让"参与重要事件 / 关注热门实体"的人 PR 能拉开差距，避免无 person-person 边的人退化到 seed 常数。
   *
   * 返回各类删除计数，便于日志/测试断言。在途时记着，本插件关闭时清理等它落定
   */
  evictByQuota(
    quota: Parameters<RelationService['runEvictByQuota']>[0],
  ): ReturnType<RelationService['runEvictByQuota']> {
    return this.track(() => this.runEvictByQuota(quota));
  }

  @graphWrite
  private async runEvictByQuota(quota: {
    /** 人物节点总数上限。0 = 不限（允许人物无限增长）。 */
    maxPersons?: number;
    maxEvents: number;
    maxEntities: number;
    maxEdges: number;
    /** PageRank 阻尼，默认 0.85 */
    pagerankDamping?: number;
    /** PageRank 最大迭代次数，默认 20 */
    pagerankIterations?: number;
    /** PageRank 收敛阈值（L1 误差），默认 1e-4 */
    pagerankEpsilon?: number;
    /** 滞回百分比；count >= ceil(quota * (1+hysteresisPct)) 才触发淘汰。默认 0.2 */
    hysteresisPct?: number;
    /** 触发后裁到 floor(quota·targetPct)。默认 0.8 */
    targetPct?: number;
    /** 时间衰减配置：用于把 raw weight 折算成有效 weight。halfLifeDays<=0 时退化为原 raw 行为。 */
    decay?: WeightDecayCfg;
    /**
     * 社群发现算法；默认 'louvain'。
     * - 'louvain'：标准硬划分，快、主社群清晰；每人恒为 1 个社群。
     * - 'leiden'：Louvain + 内部连通性 refinement；修复 Louvain 社区内部可能不连通的问题。
     * - 'slpa'：Speaker-Listener Label Propagation，**原生重叠社区**；跨群人物能获得多个社群隶属度。
     */
    communityAlgorithm?: 'louvain' | 'leiden' | 'slpa';
  }): Promise<{
    deletedPersons: number;
    deletedEvents: number;
    deletedEntities: number;
    deletedEdges: number;
  }> {
    const damping = quota.pagerankDamping ?? 0.85;
    const maxIter = quota.pagerankIterations ?? 20;
    const epsilon = quota.pagerankEpsilon ?? 1e-4;
    const triggerCount = quotaTrigger(quota.hysteresisPct);
    const targetPct = quota.targetPct ?? 0.8;
    const decayCfg: WeightDecayCfg = quota.decay ?? { halfLifeDays: 0, floor: 0.3 };
    const breathe = timeSlice(this.signal);
    // 从同一张图扣掉两轮孤儿、配额节点和它们的关联边，每条记录只进入一次删除清单。
    const rejects: MetadataEntry[] = [];
    const snap = await this.store.loadAll(rejects);
    await this.rewriteSnapshot(decayCfg, breathe, snap);
    const removed: ReturnType<typeof findOrphans> = { persons: [], events: [], entities: [], danglingEdges: [] };
    const drop = <T>(items: T[], batch: T[], deleted: T[]) => {
      if (!batch.length) return items;
      for (const item of batch) deleted.push(item);
      const set = new Set(batch);
      return items.filter(item => !set.has(item));
    };
    const prune = () => {
      const orphans = findOrphans(snap);
      snap.persons = drop(snap.persons, orphans.persons, removed.persons);
      snap.events = drop(snap.events, orphans.events, removed.events);
      snap.entities = drop(snap.entities, orphans.entities, removed.entities);
      snap.edges = drop(snap.edges, orphans.danglingEdges, removed.danglingEdges);
    };
    prune();

    // 2) 超额：用 PageRank 评估节点重要性，把"老旧 + 低权 + PR 边缘"的优先丢
    //    PageRank 个性化向量给人/物/事不同的种子权重，让"重要性 人>物>事"直接体现在分数偏置上。
    //    无需 sqrt(degree+1) 之类启发式 —— 全图 PR 同时反映"度"和"被高重要节点引用"。
    const now = Date.now();
    const pr = computePageRank(snap, { damping, maxIter, epsilon });
    const ageScore = (n: EventNode | EntityNode): number => {
      // 权重从最近一次强化或调整起衰减，分母随之减小，老节点更早进入淘汰候选。
      // evidence count 作为软加权：证据越多越不易淘汰，但不是硬豁免。
      const evBoost = 1 + Math.log1p(countEvidence(n.evidence));
      const w = Math.max(effectiveWeight(n.weight, n.lastReinforcedAt, now, decayCfg, n.decayBase), 0.05);
      const p = Math.max(pr.get(n.id)!, 1e-6);
      return (now - n.lastReinforcedAt) / (w * p * evBoost);
    };

    // Person 的 ageScore：无 weight/evidence，依靠 mentionCount / lastMentionedAt / PR。
    // PR 种子权 person seed=2 会让人在排序里自然偏位保护，但不豁免。
    const personAgeScore = (p: PersonNode): number => {
      // mentionCount 起到"软 weight"作用；下限 1 防除零。
      const mc = Math.max(p.mentionCount, 1);
      const pr0 = Math.max(pr.get(p.id)!, 1e-6);
      return (now - p.lastMentionedAt) / (mc * pr0);
    };

    const eventOrder = () => {
      // 仅淘汰事件时建索引。无实体锚点且参与人之间没有直连边的事件优先淘汰。
      const nakedTier = Number.MAX_SAFE_INTEGER / 2;
      const anchoredEvents = new Set<string>();
      const personPersonPairs = new Set<string>();
      const eventParticipants = new Map<string, Set<string>>();
      for (const e of snap.edges) {
        if (e.kind === 'event-entity' && e.relationType === 'part-of') {
          anchoredEvents.add(e.fromEventId);
        } else if (e.kind === 'person-event') {
          if (!eventParticipants.has(e.toEventId)) eventParticipants.set(e.toEventId, new Set());
          eventParticipants.get(e.toEventId)!.add(e.fromPersonId);
        } else if (e.kind === 'person-person') {
          personPersonPairs.add(pairKeyOf(e.fromPersonId, e.toPersonId));
        }
      }
      const isNakedEvent = (ev: EventNode): boolean => {
        if (anchoredEvents.has(ev.id)) return false;
        const parts = [...(eventParticipants.get(ev.id) ?? [])];
        for (let i = 0; i < parts.length; i++) {
          for (let j = i + 1; j < parts.length; j++) {
            if (personPersonPairs.has(pairKeyOf(parts[i], parts[j]))) return false;
          }
        }
        return true;
      };
      return oldest((ev: EventNode) => ageScore(ev) + (isNakedEvent(ev) ? nakedTier : 0));
    };

    let changed = false;
    const evict = <T>(items: T[], cap: number, deleted: T[], order: () => (a: T, b: T) => number) => {
      const count = items.length - Math.floor(cap * targetPct);
      if (cap <= 0 || items.length < triggerCount(cap) || count === 0) return items;
      changed = true;
      return drop(items, [...items].sort(order()).slice(0, count), deleted);
    };
    const oldest =
      <T extends { id: string }>(score: (item: T) => number) =>
      (a: T, b: T) =>
        score(b) - score(a) || a.id.localeCompare(b.id);
    snap.persons = evict(snap.persons, quota.maxPersons ?? 0, removed.persons, () => oldest(personAgeScore));
    snap.events = evict(snap.events, quota.maxEvents, removed.events, eventOrder);
    snap.entities = evict(snap.entities, quota.maxEntities, removed.entities, () => oldest(ageScore));
    if (changed) snap.edges = drop(snap.edges, findOrphans(snap).danglingEdges, removed.danglingEdges);

    // 关联边不再参与边配额，剩下的按有效权重与端点排名均值的乘积从低到高删除。
    const edgeScore = (e: RelationEdge) => {
      const [a, b] = edgeEndpoints(e);
      const prAvg = (pr.get(a)! + pr.get(b)!) / 2;
      return effectiveWeight(e.weight, e.lastReinforcedAt, now, decayCfg, e.decayBase) * Math.max(prAvg, 1e-6);
    };
    snap.edges = evict(snap.edges, quota.maxEdges, removed.danglingEdges, () => (a, b) => edgeScore(a) - edgeScore(b));
    if (changed) prune();
    const { counts, complete } = await this.removeBatch(removed, rejects);
    if (!complete || this.cleared) return counts;

    // 4) 把 PageRank 写回三类节点；同时运行社群发现（Louvain / Leiden / SLPA 可切换），把主社群 communityId 一并写回
    //    （同一批 snapshot 保证可比）。逐条核对完一次提交：标签只在同一批内可比，写到一半就让出，读图的会把两批的混在一起。
    //    sqlite、inmemory 上一次提交对读图的是一下子换上的；mongodb、files 按序一条条写，写的那一段里仍读得到混着的
    //    （见 MemoryService.commitMetadata）。
    {
      const alg: 'louvain' | 'leiden' | 'slpa' = quota.communityAlgorithm ?? 'louvain';
      const { memberships, primary } = discoverCommunities(snap, alg);
      const allCommIds = new Set<string>();
      for (const list of memberships.values()) for (const m of list) allCommIds.add(m.id);
      const q = computeModularity(snap, primary);
      this.logger.info(
        `[user-relation] community algorithm=${alg} Q=${q.toFixed(4)} communities=${allCommIds.size} (nodes=${snap.persons.length + snap.events.length + snap.entities.length})`,
      );
      const fields = rankFields(pr, primary, now);
      const ranked = async <T extends { id: string; firstSeenAt: number }>(
        nodes: T[],
        get: (node: T) => Promise<T | undefined>,
      ) => {
        const written: T[] = [];
        for (const node of nodes) {
          await breathe();
          const live = await get(node);
          if (this.isLive(node, live)) written.push({ ...live, ...fields(node.id) });
        }
        return written;
      };
      await this.store.upsertNodes({
        persons: await ranked(snap.persons, p => this.store.getPerson(p.platform, p.userId)),
        events: await ranked(snap.events, e => this.store.getEvent(e.id)),
        entities: await ranked(snap.entities, e => this.store.getEntity(e.id)),
      });
    }

    return counts;
  }

  /** 查询某人涉及的所有事件 + 实体 + 直连人际关系（深度 1 快捷方法） */
  getNeighborhood(
    personId: string,
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    snapshot: RelationGraphSnapshot,
  ): {
    person: PersonNode | undefined;
    events: EventNode[];
    entities: EntityNode[];
    edges: RelationEdge[];
  } {
    const person = snapshot.persons.find(p => p.id === personId);
    const relatedEdges = snapshot.edges.filter(e => edgeReferences(e, personId, 'person'));
    const eventIds = new Set(
      relatedEdges.filter((e): e is PersonEventEdge => e.kind === 'person-event').map(e => e.toEventId),
    );
    const entityIds = new Set(
      relatedEdges.filter((e): e is PersonEntityEdge => e.kind === 'person-entity').map(e => e.toEntityId),
    );
    const events = snapshot.events.filter(ev => eventIds.has(ev.id));
    const entities = snapshot.entities.filter(ent => entityIds.has(ent.id));
    return { person, events, entities, edges: relatedEdges };
  }

  /**
   * 按 BFS 抽取以指定 person 为起点的子图。
   *
   * - **maxDepth**：探求层数（0 = 仅起点；1 = 起点 + 直接邻居；以此类推）。
   *   人 → 事件 / 人 → 人 各算 1 跳；事件 → 人也算 1 跳，因此 depth=2 可触达"同事件其他参与者"。
   * - **maxBreadth**：单个节点在 BFS 中最多展开的邻居数，按边 weight 降序选取。
   * - **visited**：以 nodeId 集合去重，防止环 / 重复展开（同一节点最多被加入队列一次）。
   *
   * 返回子图包含访问过的节点之间的全部已存在边（不仅 BFS 树边），便于上层渲染完整局部结构。
   */
  traverseSubgraph(opts: {
    /** 起点节点 id 列表，按 snapshot 自动推断 kind（person / event / entity） */
    startNodeIds: string[];
    maxDepth: number;
    maxBreadth: number;
    /** 只在这个会话作用域的事件上展开（见 withinScope）；不传走全图 */
    sessionScope?: string;
    /** 在这张图上展开：全图，或这一轮取得到的那部分 */
    graph: RelationGraphSnapshot;
  }): { persons: PersonNode[]; events: EventNode[]; entities: EntityNode[]; edges: RelationEdge[] } {
    const empty = { persons: [], events: [], entities: [], edges: [] };
    const starts = opts.startNodeIds;
    if (opts.maxDepth < 0 || opts.maxBreadth < 0 || starts.length === 0) return empty;
    const effectiveBreadth = opts.maxBreadth === 0 ? Number.MAX_SAFE_INTEGER : opts.maxBreadth;

    const snapshot = withinScope(opts.graph, opts.sessionScope);
    const {
      peByPerson,
      ppByPerson,
      peByEvent,
      pentByPerson,
      pentByEntity,
      eeByEvent,
      eentByEvent,
      eentByEntity,
      ententByEntity,
    } = buildAdjacency(snapshot.edges);

    // 起点 kind 推断：先查 persons/events/entities 集合
    const personIdSet0 = new Set(snapshot.persons.map(p => p.id));
    const eventIdSet0 = new Set(snapshot.events.map(e => e.id));
    const entityIdSet0 = new Set(snapshot.entities.map(e => e.id));
    const inferKind = (id: string): NodeKind | undefined => {
      if (personIdSet0.has(id)) return 'person';
      if (eventIdSet0.has(id)) return 'event';
      if (entityIdSet0.has(id)) return 'entity';
      // 兜底：含冒号当 person（兼容 platform:userId 即便尚未入库）
      return id.includes(':') ? 'person' : undefined;
    };

    const visited = new Set<string>();
    const queue: Array<{ id: string; kind: NodeKind; depth: number }> = [];
    for (const sid of starts) {
      if (visited.has(sid)) continue;
      const k = inferKind(sid);
      if (!k) continue;
      visited.add(sid);
      queue.push({ id: sid, kind: k, depth: 0 });
    }

    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.depth >= opts.maxDepth) continue;
      const neighbors: Array<{ id: string; kind: NodeKind; weight: number }> = [];
      if (cur.kind === 'person') {
        for (const e of ppByPerson.get(cur.id) ?? []) {
          const other = e.fromPersonId === cur.id ? e.toPersonId : e.fromPersonId;
          neighbors.push({ id: other, kind: 'person', weight: e.weight });
        }
        for (const e of peByPerson.get(cur.id) ?? []) {
          neighbors.push({ id: e.toEventId, kind: 'event', weight: e.weight });
        }
        for (const e of pentByPerson.get(cur.id) ?? []) {
          neighbors.push({ id: e.toEntityId, kind: 'entity', weight: e.weight });
        }
      } else if (cur.kind === 'event') {
        for (const e of peByEvent.get(cur.id) ?? []) {
          neighbors.push({ id: e.fromPersonId, kind: 'person', weight: e.weight });
        }
        for (const e of eeByEvent.get(cur.id) ?? []) {
          const other = e.fromEventId === cur.id ? e.toEventId : e.fromEventId;
          neighbors.push({ id: other, kind: 'event', weight: e.weight });
        }
        for (const e of eentByEvent.get(cur.id) ?? []) {
          neighbors.push({ id: e.toEntityId, kind: 'entity', weight: e.weight });
        }
      } else {
        // entity
        for (const e of pentByEntity.get(cur.id) ?? []) {
          neighbors.push({ id: e.fromPersonId, kind: 'person', weight: e.weight });
        }
        for (const e of eentByEntity.get(cur.id) ?? []) {
          neighbors.push({ id: e.fromEventId, kind: 'event', weight: e.weight });
        }
        for (const e of ententByEntity.get(cur.id) ?? []) {
          const other = e.fromEntityId === cur.id ? e.toEntityId : e.fromEntityId;
          neighbors.push({ id: other, kind: 'entity', weight: e.weight });
        }
      }
      neighbors.sort((a, b) => b.weight - a.weight);
      let added = 0;
      for (const n of neighbors) {
        if (visited.has(n.id)) continue;
        visited.add(n.id);
        queue.push({ id: n.id, kind: n.kind, depth: cur.depth + 1 });
        added++;
        if (added >= effectiveBreadth) break;
      }
    }

    const persons = snapshot.persons.filter(p => visited.has(p.id));
    const events = snapshot.events.filter(e => visited.has(e.id));
    const entities = snapshot.entities.filter(e => visited.has(e.id));
    const edges = snapshot.edges.filter(e => edgeEndpoints(e).every(id => visited.has(id)));
    return { persons, events, entities, edges };
  }

  /**
   * 寻找两个人之间的最短关系链。BFS，事件节点作为中间桥（A→事件→B 算 2 跳）。
   * - maxDepth：路径最大边数；超过返回 null。
   * - 返回 { nodes, edges } 节点列表按路径顺序排列；找不到返回 null。
   */
  findPath(
    fromNodeId: string,
    toNodeId: string,
    maxDepth: number,
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    snapshot: RelationGraphSnapshot,
  ): { nodes: Array<PersonNode | EventNode | EntityNode>; edges: RelationEdge[] } | null {
    if (maxDepth < 1) return null;
    const nodeOf = nodeLookup(snapshot);
    if (fromNodeId === toNodeId) {
      const n = nodeOf(fromNodeId);
      return n ? { nodes: [n], edges: [] } : null;
    }
    const adj = pathAdjacency(snapshot.edges);
    const prev = new Map<string, { from: string; edge: RelationEdge }>();
    const visited = new Set<string>([fromNodeId]);
    const queue: Array<{ id: string; depth: number }> = [{ id: fromNodeId, depth: 0 }];
    let found = false;
    bfs: while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.depth >= maxDepth) continue;
      for (const { next, edge } of adj.get(cur.id) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        prev.set(next, { from: cur.id, edge });
        if (next === toNodeId) {
          found = true;
          break bfs;
        }
        queue.push({ id: next, depth: cur.depth + 1 });
      }
    }
    if (!found) return null;
    const pathNodeIds: string[] = [toNodeId];
    const pathEdges: RelationEdge[] = [];
    let cursor = toNodeId;
    while (cursor !== fromNodeId) {
      const p = prev.get(cursor)!;
      pathEdges.unshift(p.edge);
      pathNodeIds.unshift(p.from);
      cursor = p.from;
    }
    return { nodes: pathNodeIds.map(nodeOf).filter(n => !!n), edges: pathEdges };
  }

  pairNeighbors(snapshot: RelationGraphSnapshot, fromNodeId: string, toNodeId: string) {
    return pairNeighborsIn(scoreIndex(snapshot), fromNodeId, toNodeId);
  }

  /**
   * 计算两节点间联系强度（方向感知版）。
   *
   * **方向语义模型**：
   * - **桥型边**（person-event / person-entity / event-entity）：事件/实体没有主观能动，
   *   仅作中介出现 → 邻接表里总是双向（无视 edge.directed）
   * - **主体间边**（person-person / event-event / entity-entity）：
   *   - `directed=false` → 双向（如 event "related" event）
   *   - `directed=true` → 严格 from→to 单向（如 A "admirer" B：B 不一定认识 A）
   *
   * **mode 参数**：
   * - `'symmetric'`（默认）= **联系紧密度**。跑 a→b 与 b→a 两遍取 max。
   *   语义："存在任意方向的关系连通"。单方面声明至少会从一侧贡献。
   * - `'directed'` = **关注/影响传播度**。仅跑 fromNodeId → toNodeId 一次。
   *   语义："从 A 出发能否通过主动声明触达 B"。适用于"A 都关心了谁/A 的影响波及谁"。
   *
   * **kindMultiplier**（待数据观察调整，目前为直觉估计）：
   * - person-person = 1.0（社会语义最强）
   * - person-event = 0.8（事件 = 真实互动）
   * - person-entity = 0.5（兴趣共鸣 < 真实互动）
   * - event-event = 0.4
   * - event-entity = 0.4
   * - entity-entity = 0.3（内容关联，非社会信号）
   *
   * **算法**：限深简单路径枚举（Katz 风格） + Adamic-Adar 共同邻居
   * - contrib = β^|p| × Π w_e × (len==1 ? 1.5 : 1) — 直接连接 boost
   * - common = Σ 1/log(deg(C)+1.7) — 惩罚高度共同节点（群聊噪声）
   * - raw = katz + 0.3 × common；score = tanh(raw) ∈ [0, 1]
   */
  scoreBetween(
    fromNodeId: string,
    toNodeId: string,
    opts: Parameters<ReturnType<RelationService['scorer']>>[2] & {
      /** 在这张图上算：全图，或这一轮取得到的那部分 */
      graph: RelationGraphSnapshot;
    },
  ) {
    return this.scorer(opts.graph)(fromNodeId, toNodeId, opts);
  }

  /**
   * 在这张图上给多对节点评联系强度（算法见 scoreBetween）：图索引只在这里建一次，返回的函数各次调用共用，每次的结果与在同一张图上
   * 调 scoreBetween 相同。一次要评多对时用它，免得每对都在整张图上重建一遍索引
   */
  scorer(graph: RelationGraphSnapshot) {
    const index = scoreIndex(graph);
    return (
      fromNodeId: string,
      toNodeId: string,
      opts: {
        maxDepth?: number;
        /** 返回贡献最高的几条路径；共同邻居不按它截，全部按 AA 贡献降序返回 */
        topPaths?: number;
        /** 'symmetric'（默认）= 联系紧密度；'directed' = 关注/影响传播度 */
        mode?: ScoreMode;
        /** 枚举路径最多扩展几次（深搜每走进一个节点算一次），不传为 SCORE_EXPANSION_LIMIT */
        expansionLimit?: number;
      },
    ): {
      fromId: string;
      toId: string;
      mode: ScoreMode;
      score: number;
      rawScore: number;
      katzScore: number;
      commonNeighborsScore: number;
      pathsConsidered: number;
      shortestLength: number | null;
      directlyConnected: boolean;
      /** 仅 symmetric 模式同时利用；directed 模式 backward* 固定 0 */
      forwardKatzScore: number;
      backwardKatzScore: number;
      topPaths: TopPath[];
      commonNeighbors: CommonNeighbor[];
      /** 实际扩展了几次，不超过 expansionLimit */
      expansions: number;
      /** 扩展到上限停下了：没看全的是停下那一层及更长的路径，分数只算已找到的，比看全时低 */
      partial: boolean;
    } => {
      const mode: ScoreMode = opts.mode ?? 'symmetric';
      const maxDepth = Math.max(1, Math.min(6, opts.maxDepth ?? 4));
      const beta = 0.5; // Katz 路径长度衰减 β
      const topK = Math.max(1, Math.min(20, opts.topPaths ?? 3));

      const pair = pairNeighborsIn(index, fromNodeId, toNodeId);
      const empty = (score: number, shortest: number | null) => ({
        fromId: fromNodeId,
        toId: toNodeId,
        mode,
        score,
        rawScore: score,
        katzScore: score,
        commonNeighborsScore: 0,
        pathsConsidered: 0,
        shortestLength: shortest,
        directlyConnected: false,
        forwardKatzScore: score,
        backwardKatzScore: 0,
        topPaths: [] as TopPath[],
        commonNeighbors: pair.commonNeighbors,
        expansions: 0,
        partial: false,
      });

      if (!pair.adj) return pair.self ? empty(1, 0) : empty(0, null);
      const { nodeOf, adj, commonNeighbors, commonNeighborsScore } = pair;

      // ---- kind 缩放（待数据观察调整） ----
      const kindMultiplier = (kind: RelationEdge['kind']): number => {
        switch (kind) {
          case 'person-person':
            return 1.0;
          case 'person-event':
            return 0.8;
          case 'person-entity':
            return 0.5;
          case 'event-event':
          case 'event-entity':
            return 0.4;
          default:
            return 0.3; // entity-entity
        }
      };
      const effectiveWeight = (e: RelationEdge) => Math.max(1e-6, e.weight) * kindMultiplier(e.kind);

      // ---- 限深简单路径枚举：逐层加深 ----
      // 先枚举全部长 1 的路径，再长 2 的……，每层深搜一遍（更短的前缀每层重走）。扩展次数到上限就停：停下时比停下那一层短的
      // 路径都已算进，没算的只有更长、贡献按 β^长度 更小的
      const expansionLimit = opts.expansionLimit ?? SCORE_EXPANSION_LIMIT;
      let expansions = 0;
      let partial = false;
      const paths: Array<Omit<TopPath, 'nodes'> & { nodeIds: string[] }> = [];
      let considered = 0;
      let shortest = Number.POSITIVE_INFINITY;
      /** 从 start 到 end、恰好 length 条边的简单路径的贡献和 */
      const layer = (start: string, end: string, direction: TopPath['direction'], length: number) => {
        let katz = 0;
        const visited = new Set<string>([start]);
        const curEdges: RelationEdge[] = [];
        const curNodes: string[] = [start];
        const dfs = (cur: string, depth: number) => {
          if (cur === end) {
            // 更短的在前面的层里算过
            if (depth < length) return;
            let weightProduct = 1;
            for (const e of curEdges) weightProduct *= effectiveWeight(e);
            const contribution = beta ** depth * weightProduct * (depth === 1 ? 1.5 : 1);
            katz += contribution;
            shortest = Math.min(shortest, depth);
            considered++;
            // 按贡献降序只留前几条，同分的先到在前
            const rank = paths.findLastIndex(p => p.contribution >= contribution) + 1;
            if (rank >= topK) return;
            paths.splice(rank, 0, {
              direction,
              edges: [...curEdges],
              nodeIds: [...curNodes],
              length: depth,
              weightProduct,
              contribution,
            });
            if (paths.length > topK) paths.pop();
            return;
          }
          if (depth === length) return;
          for (const { next, edge } of adj.get(cur) ?? []) {
            if (visited.has(next)) continue;
            if (expansions >= expansionLimit) {
              partial = true;
              return;
            }
            expansions++;
            visited.add(next);
            curEdges.push(edge);
            curNodes.push(next);
            dfs(next, depth + 1);
            curEdges.pop();
            curNodes.pop();
            visited.delete(next);
          }
        };
        dfs(start, 0);
        return katz;
      };

      let forwardKatz = 0;
      let backwardKatz = 0;
      for (let length = 1; length <= maxDepth; length++) {
        forwardKatz += layer(fromNodeId, toNodeId, 'forward', length);
        if (mode === 'symmetric') backwardKatz += layer(toNodeId, fromNodeId, 'backward', length);
      }

      // ---- 汇总 ----
      const katzScore = mode === 'directed' ? forwardKatz : Math.max(forwardKatz, backwardKatz);
      const rawScore = katzScore + 0.3 * commonNeighborsScore;
      const score = Math.tanh(rawScore);
      const shortestLength = shortest === Number.POSITIVE_INFINITY ? null : shortest;

      const topPaths: TopPath[] = paths.map(({ nodeIds, ...path }) => ({
        ...path,
        nodes: nodeIds.map(nodeOf).filter(n => !!n),
      }));

      return {
        fromId: fromNodeId,
        toId: toNodeId,
        mode,
        score,
        rawScore,
        katzScore,
        commonNeighborsScore,
        pathsConsidered: considered,
        shortestLength,
        directlyConnected: shortestLength === 1,
        forwardKatzScore: forwardKatz,
        backwardKatzScore: backwardKatz,
        topPaths,
        commonNeighbors,
        expansions,
        partial,
      };
    };
  }

  /**
   * 在事件标题、别名和摘要中搜索关键词，不区分大小写。
   * - days：仅返回 lastReinforcedAt 在 N 天内的事件；0/未传 → 不限
   * - sessionScope：只在这个会话作用域的事件上搜（见 withinScope），在截断之前；未传 → 不限
   * - limit：返回上限（默认 20）
   */
  searchEvents(opts: {
    keyword?: string;
    days?: number;
    sessionScope?: string;
    limit?: number;
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    graph: RelationGraphSnapshot;
  }): EventNode[] {
    const snapshot = withinScope(opts.graph, opts.sessionScope);
    const cutoff = cutoffForDays(opts.days);
    const kw = opts.keyword?.trim().toLowerCase() ?? '';
    const res = snapshot.events.filter(e => {
      if (e.lastReinforcedAt < cutoff) return false;
      if (!kw) return true;
      const hay = `${e.title} ${e.summary ?? ''} ${(e.aliases ?? []).join(' ')}`.toLowerCase();
      return hay.includes(kw);
    });
    res.sort((a, b) => b.lastReinforcedAt - a.lastReinforcedAt);
    return res.slice(0, queryLimit(opts.limit, 20));
  }

  /**
   * 按关键词搜索人物。匹配 displayName / userId / id（substring，不区分大小写）。
   * - platform：可选，仅返回该平台下的人物
   * - limit：返回上限（默认 20）
   */
  searchPersons(opts: {
    keyword?: string;
    platform?: string;
    limit?: number;
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    graph: RelationGraphSnapshot;
  }): PersonNode[] {
    const snapshot = opts.graph;
    const kw = opts.keyword?.trim().toLowerCase() ?? '';
    const plat = opts.platform?.trim() || undefined;
    const res = snapshot.persons.filter(p => {
      if (plat && p.platform !== plat) return false;
      if (!kw) return true;
      const hay = `${p.displayName ?? ''} ${p.userId} ${p.id}`.toLowerCase();
      return hay.includes(kw);
    });
    // 排序：按 lastMentionedAt 降序
    res.sort((a, b) => b.lastMentionedAt - a.lastMentionedAt);
    return res.slice(0, queryLimit(opts.limit, 20));
  }

  /**
   * 按关键词搜索实体。匹配 name / aliases / summary / id（substring，不区分大小写）；名字与别名另按规整后的写法匹配，
   * 因为只差空格、标点的写法去重时只留一个。
   * - kind：可选，仅返回指定 entityKind
   * - limit：返回上限（默认 20）
   */
  searchEntities(opts: {
    keyword?: string;
    kind?: EntityNode['entityKind'];
    limit?: number;
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    graph: RelationGraphSnapshot;
  }): EntityNode[] {
    const snapshot = opts.graph;
    const kw = opts.keyword?.trim().toLowerCase() ?? '';
    const name = normalizeName(kw);
    const res = snapshot.entities.filter(e => {
      if (opts.kind && e.entityKind !== opts.kind) return false;
      if (!kw) return true;
      if (name && [e.name, ...(e.aliases ?? [])].some(n => normalizeName(n).includes(name))) return true;
      const hay = `${e.name} ${(e.aliases ?? []).join(' ')} ${e.summary ?? ''} ${e.id}`.toLowerCase();
      return hay.includes(kw);
    });
    res.sort((a, b) => b.lastReinforcedAt - a.lastReinforcedAt);
    return res.slice(0, queryLimit(opts.limit, 20));
  }

  /**
   * 列出符合过滤条件的边。所有过滤器是 AND 关系；不传任何过滤器 = 返回全部（受 limit 限制）。
   * - kinds：边大类（person-event / person-person / person-entity / event-event / event-entity / entity-entity）
   * - relationTypes：仅对带 relationType 的边生效（person-person / event-event / event-entity / entity-entity）
   * - roles：仅对带 role 的边生效（person-event / person-entity）
   * - nodeId：边的任一端等于该 id（用于"这条边和某节点相关"）
   * - fromId/toId：方向敏感（注意无向边的 from/to 由 LLM 提取时给定，未必符合直觉）
   * - days：仅返回 lastReinforcedAt 在 N 天内的；0/未传 → 不限
   * - limit：返回上限（默认 50）
   * 按 lastReinforcedAt 降序。
   */
  listEdges(opts: {
    kinds?: RelationEdge['kind'][];
    relationTypes?: string[];
    roles?: string[];
    nodeId?: string;
    fromId?: string;
    toId?: string;
    days?: number;
    limit?: number;
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    graph: RelationGraphSnapshot;
  }): RelationEdge[] {
    const snapshot = opts.graph;
    const cutoff = cutoffForDays(opts.days);
    const kindSet = opts.kinds && opts.kinds.length > 0 ? new Set(opts.kinds) : undefined;
    const relSet = opts.relationTypes && opts.relationTypes.length > 0 ? new Set(opts.relationTypes) : undefined;
    const roleSet = opts.roles && opts.roles.length > 0 ? new Set(opts.roles) : undefined;
    const res = snapshot.edges.filter(e => {
      if (kindSet && !kindSet.has(e.kind)) return false;
      if (e.lastReinforcedAt < cutoff) return false;
      const [from, to] = edgeEndpoints(e);
      if (opts.nodeId && from !== opts.nodeId && to !== opts.nodeId) return false;
      if (opts.fromId && from !== opts.fromId) return false;
      if (opts.toId && to !== opts.toId) return false;
      if (relSet) {
        if (e.kind === 'person-event' || e.kind === 'person-entity') return false;
        if (!relSet.has(e.relationType)) return false;
      }
      if (roleSet) {
        if (e.kind !== 'person-event' && e.kind !== 'person-entity') return false;
        if (!roleSet.has(e.role)) return false;
      }
      return true;
    });
    res.sort((a, b) => b.lastReinforcedAt - a.lastReinforcedAt);
    return res.slice(0, queryLimit(opts.limit, 50));
  }

  /**
   * 时间线按事件的 lastReinforcedAt 降序排列。人物取参与的事件，实体取涉及它的事件。
   * - 节点是 event → 沿 event-event 边双向找相邻事件，保留边的方向
   * 返回每个事件附带触达它的边信息（用于追溯"为什么相关"）。
   * sessionScope：只在这个会话作用域的事件上取（见 withinScope），在截断之前；未传 → 不限。
   */
  getTimeline(opts: {
    nodeId: string;
    days?: number;
    sessionScope?: string;
    limit?: number;
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    graph: RelationGraphSnapshot;
  }): Array<{ event: EventNode; viaEdge: RelationEdge }> {
    const snapshot = withinScope(opts.graph, opts.sessionScope);
    const eventById = new Map(snapshot.events.map(e => [e.id, e]));
    const cutoff = cutoffForDays(opts.days);
    const collected: Array<{ event: EventNode; viaEdge: RelationEdge }> = [];
    const seen = new Set<string>();
    for (const e of snapshot.edges) {
      let evId: string | undefined;
      if (e.kind === 'person-event' && e.fromPersonId === opts.nodeId) evId = e.toEventId;
      else if (e.kind === 'event-entity' && e.toEntityId === opts.nodeId) evId = e.fromEventId;
      else if (e.kind === 'event-event') evId = getEdgeOtherEnd(e, opts.nodeId)?.otherId;
      if (!evId) continue;
      if (seen.has(evId)) continue;
      const ev = eventById.get(evId);
      if (!ev) continue;
      if (ev.lastReinforcedAt < cutoff) continue;
      seen.add(evId);
      collected.push({ event: ev, viaEdge: e });
    }
    collected.sort((a, b) => b.event.lastReinforcedAt - a.event.lastReinforcedAt);
    return collected.slice(0, queryLimit(opts.limit, 30));
  }

  // 1) 别名候选发现：实体之间 name/aliases 的等价或高相似对，给出候选
  //    （开启 autoLink 且配了整理模型时，经模型核验后建 is-alias-of 边并真合并；没有模型时只报候选、不改图）
  // 2) 角色边整理：同一人对同一事件、同一实体的角色边按建边规则折叠（修正遗留数据）
  // 3) 报告：返回结构化结果，调用方按需展示
  //
  // 注：不做「自动 part-of」步骤（实体名是事件标题子串时自动建边）：标题里有这个名字，事件可能围绕它（part-of），也可能只是
  //   顺带提到（about），要看对话内容，由提取阶段的模型定。
  // ────────────────────────────────────────────────────────────────
  /** 整理，做法见 runConsolidate；在途时记着，本插件关闭时清理等它落定 */
  consolidate(
    opts: Parameters<RelationService['runConsolidate']>[0] = {},
  ): ReturnType<RelationService['runConsolidate']> {
    return this.track(() => this.runConsolidate(opts));
  }

  /** 整理的一轮写入，交回写没写完：图已清空的不写；写到一半图被清空的停在那里，不算失败，要改的图已经没有了 */
  private async writeUntilCleared(write: () => Promise<void>) {
    if (this.cleared) return false;
    try {
      await write();
      return true;
    } catch (err) {
      if (!this.cleared) throw err;
      return false;
    }
  }

  // 模型推理不占写入队列。落笔前在队列内核对每个端点，核对和写入之间不能插入删除或合并。
  @graphWrite
  private async withUnchangedNames(nodes: (EntityNode | EventNode)[], write: () => Promise<void>) {
    for (const node of nodes) {
      const live = 'title' in node ? await this.store.getEvent(node.id) : await this.store.getEntity(node.id);
      if (!sameName(node, live)) return false;
    }
    return this.writeUntilCleared(write);
  }

  // 核验不占写入队列。判定是否仍适用、写图和计数都在同一轮写入里完成。
  @graphWrite
  private async withCurrentGraph(write: (graph: RelationGraphSnapshot) => Promise<void>) {
    const graph = await this.store.loadAll();
    await this.writeUntilCleared(() => write(graph));
    return graph;
  }

  private saveRejection(record: Omit<MergeRejectRecord, 'decidedAt'>) {
    return this.store.saveMergeReject({ ...record, decidedAt: Date.now() });
  }

  private async runConsolidate(opts: {
    autoLink?: boolean;
    /** 可选：传入后 consolidate 末尾会调用 LLM 做别名核验与摘要重写 */
    llm?: { models: ServiceSelection<LLMModel>; modelRef: ModelRef };
    /** 调用来源标识，仅用于 getLastConsolidateInfo() 报告。默认 api。 */
    triggerSource?: 'manual' | 'eviction' | 'api';
    /**
     * 宽召回默认跳过双方综合分均低于阈值的候选，阈值默认 0.2，设为 0 则不跳过。
     */
    skipLowScorePairs?: boolean;
    lowScoreThreshold?: number;
  }): Promise<
    Omit<ConsolidateCounts, 'aliasCandidates' | 'llm'> & {
      aliasCandidates: AliasCandidate[];
      llmVerified?: number;
      llmRejected?: number;
      summariesRewritten?: number;
    }
  > {
    // 满图读一次占住进程 0.1 到 0.5 秒：各步共用一份，改过图或等过模型的一步之后才重读，读之前先让出
    const breathe = timeSlice(this.signal);
    const reread = async () => {
      await breathe();
      return this.store.loadAll();
    };
    const snapshot = await this.store.loadAll();
    const hierarchyEdges = (graph: RelationGraphSnapshot, aId: string, bId: string) =>
      graph.edges.filter(
        e =>
          e.kind === 'entity-entity' &&
          (e.relationType === 'part-of' || e.relationType === 'contains') &&
          ((e.fromEntityId === aId && e.toEntityId === bId) || (e.fromEntityId === bId && e.toEntityId === aId)),
      );
    // 严格等价段与宽召回段共用的 hierarchy 守门，只信任有证据的层级边（任一方向）。
    const hasEvidencedHierarchy = (graph: RelationGraphSnapshot, aId: string, bId: string) =>
      hierarchyEdges(graph, aId, bId).some(e => e.evidence.length >= 1);
    const aliasCandidates: AliasCandidate[] = [];
    let aliasEdgesCreated = 0;
    let eventEdgesNormalized = 0;
    let entityHierarchyCandidates = 0;
    let entityHierarchyEdgesCreated = 0;
    let llmVerified = 0;
    let llmRejected = 0;
    /** consolidate 命中持久化 negativeCache 而省下的 LLM 调用次数。 */
    let llmRejectCacheHits = 0;
    const rejectAlias = async (
      live: RelationGraphSnapshot,
      v: Awaited<ReturnType<typeof verifyAliasPair>>,
      pair: ReturnType<typeof rejectionEvidence>,
      decidedBy: MergeRejectRecord['decidedBy'],
    ) => {
      const label = decidedBy === 'wide-recall' ? '（宽召回）' : '';
      llmRejected++;
      if (v.hierarchy) {
        const { parentId, childId } = v.hierarchy;
        const exists = hierarchyEdges(live, childId, parentId).length > 0;
        if (!exists) {
          await this.insertEntityEdge({
            fromEntityId: childId,
            toEntityId: parentId,
            relationType: 'part-of',
            directed: true,
            weight: 0.6,
            description: `consolidate LLM 判定 hierarchy：${v.reason}`.slice(0, 80),
          });
          entityHierarchyEdgesCreated++;
        }
        this.logger.info(
          `[user-relation] consolidate LLM 判定 hierarchy${label} ${childId} part-of ${parentId}: ${v.reason}${exists ? '（part-of 边已存在）' : '（已新建 part-of 边）'}`,
        );
      } else {
        this.logger.info(`[user-relation] consolidate LLM 否决合并${label} ${pair.aId} ↔ ${pair.bId}: ${v.reason}`);
      }
      // 落 negativeCache，避免下次 maintain 重复送 LLM（hierarchy 与 different 都阻断合并）
      await this.saveRejection({
        ...pair,
        reason: v.hierarchy ? `hierarchy: ${v.reason}` : v.reason,
        decidedBy,
        kind: 'entity',
      });
    };
    let summariesRewritten = 0;

    // 解析可选 LLM 模型（A: 别名核验；B: 合并后摘要重写）
    const llmModel = opts.llm ? resolveConsolidateModel(opts.llm.models, opts.llm.modelRef) : undefined;
    // 这一轮的 embedding 提供者钉在开头选中的那一条登记上，中途换人不跟过去：两家的向量空间不同，不能混在一轮里比
    const embedding = this.embedding?.list().find(entry => entry.selected)?.use;
    const mergeConfirmed = async (
      live: RelationGraphSnapshot,
      aliasId: string,
      canonicalId: string,
      weight: number,
      description: string,
    ) => {
      const existing = await this.findEntityEntityEdge(aliasId, canonicalId, 'is-alias-of', 'either', live);
      if (existing) {
        await this.mergeAlias({ aliasId, canonicalId, kind: 'entity' });
      } else {
        await this.insertEntityEdge({
          fromEntityId: aliasId,
          toEntityId: canonicalId,
          relationType: 'is-alias-of',
          directed: true,
          weight,
          description,
        });
        aliasEdgesCreated++;
      }
      await this.writeBackEntityIfLive(snapshotNodes().entity.get(canonicalId)!, { summaryStale: true });
    };

    // ─── (1) 别名候选：实体之间 name/aliases 完全相同（不同 id）→ 高置信
    const entityNames = (e: EntityNode, name = normalizeName(e.name)) =>
      [name, ...(e.aliases ?? []).map(normalizeName)].filter(Boolean);
    const entitiesByNormName = new Map<string, EntityNode[]>();
    const names = new Map(snapshot.entities.map(e => [e, normalizeName(e.name)]));
    for (const [e, name] of names) {
      for (const n of entityNames(e, name)) {
        if (!entitiesByNormName.has(n)) entitiesByNormName.set(n, []);
        entitiesByNormName.get(n)!.push(e);
      }
    }
    const reportedEntityPairs = new Set<string>();
    let nodes: ReturnType<typeof indexNodes> | undefined;
    const snapshotNodes = () => (nodes ??= indexNodes(snapshot));
    const entityStats = computeEdgeStats('entity', snapshot.edges);
    const indexEntities = (graph: RelationGraphSnapshot) => new Map(graph.entities.map(e => [e.id, e]));
    const aliasPair = (live: RelationGraphSnapshot, a: EntityNode, b: EntityNode, entities = indexEntities(live)) => {
      const left = entities.get(a.id),
        right = entities.get(b.id);
      if (sameName(a, left) && sameName(b, right) && !hasEvidencedHierarchy(live, a.id, b.id))
        return [left, right] as const;
    };
    for (const [norm, list] of entitiesByNormName.entries()) {
      for (let i = 0; i + 1 < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i];
          const b = list[j];
          if (a.id === b.id) continue;
          const k = pairKeyOf(a.id, b.id);
          if (reportedEntityPairs.has(k)) continue;
          reportedEntityPairs.add(k);
          aliasCandidates.push({
            aId: a.id,
            bId: b.id,
            reason: `name/aliases 完全等价于「${norm}」`,
          });
          // 没有整理模型时只记候选、不改图：名字相同不等于同一对象，要经模型核验才合并
          if (!opts.autoLink || !llmModel) continue;
          await breathe();
          // 落笔核实况：本 pass 前面的对可能已把 a 或 b 真合并删掉（同 norm 组 ≥3 成员，或成员已在另一同名组被吸收）；
          // 快照旧拷贝不能再拿去核验、铸 is-alias-of 边（端点已死即成悬空边），这一对直接跳过。
          // 死者的 name/aliases 已随真合并并入其 canonical，组内存活成员之间的对照常合并。
          if (!(await this.store.getEntity(a.id)) || !(await this.store.getEntity(b.id))) continue;
          // hierarchy 守门：若 a/b 之间已存在**有证据**的 part-of/contains 边
          // → 视为已知层级，禁止 alias 合并。
          // 注意：必须卡 evidence≥1——LLM 抽取阶段会产出大量 evidence=0 的幻觉层级边，
          // 无视 evidence 数会让这道安全网被污染（如 APEX ↔ 《Apex英雄》被锁住无法合并）。
          // 只信任 evidence≥1 的层级边：幻觉边不阻塞合并，真实层级仍守门。
          if (hasEvidencedHierarchy(snapshot, a.id, b.id)) {
            this.logger.info(
              `[user-relation] consolidate 跳过严格等价合并 ${a.id} ↔ ${b.id}：已存在 part-of/contains 边（evidence≥1）`,
            );
            continue;
          }

          const pair = rejectionEvidence(a, b);
          const cached = await this.store.getMergeReject(a.id, b.id);
          if (cached && matchesEvidence(cached, pair)) {
            llmRejectCacheHits++;
            this.logger.debug(
              `[user-relation] consolidate 命中 mergeReject 缓存 ${a.id} ↔ ${b.id}（${cached.decidedBy}）：${cached.reason}`,
            );
            continue;
          }
          if (this.cleared) continue;
          const v = await verifyAliasPair(llmModel, a, b, this.signal);
          // 模型调用失败（出错、限流、模型插件重载）不是否决：这一对这次不判，不记缓存，下次整理再判
          if (v.failed) {
            this.logger.info(`[user-relation] consolidate LLM 核验没有判成，这次跳过 ${a.id} ↔ ${b.id}: ${v.reason}`);
            continue;
          }
          await this.withCurrentGraph(async live => {
            if (!aliasPair(live, a, b)?.every(e => entityNames(e).includes(norm))) return;
            if (!v.isSame) return rejectAlias(live, v, pair, 'strict-equiv');
            llmVerified++;
            this.logger.info(`[user-relation] consolidate LLM 同意合并 ${a.id} ↔ ${b.id}: ${v.reason}`);
            // 之前否决但本次同意 → 清掉缓存（节点已演化）
            if (cached) await this.store.deleteMergeReject(a.id, b.id);
            // 名字相同给不出谁并进谁：与宽召回同一个合并分挑留下的一方
            const canonicalId = pickCanonicalByMergeScore(new Set([a.id, b.id]), snapshotNodes().entity, entityStats);
            const aliasId = canonicalId === a.id ? b.id : a.id;
            await mergeConfirmed(live, aliasId, canonicalId, 0.8, 'consolidate 自动识别：名称/别名等价');
          });
        }
      }
    }

    // (1.5) 宽召回先查同类，再用更高门槛跨类查找。严格等价阶段登记过的实体对只核验一次。
    // 候选共用一份快照，等模型核验完再按簇合并，避免提前删除后续候选的端点。
    if (opts.autoLink && llmModel) {
      const entitiesByKind = new Map<string, EntityNode[]>();
      for (const e of snapshot.entities) {
        const k = e.entityKind;
        if (!entitiesByKind.has(k)) entitiesByKind.set(k, []);
        entitiesByKind.get(k)!.push(e);
      }

      // 实体只在名称未命中时取向量，同一轮也记住未取到的结果。
      const embedCache = new Map<string, { hash: string; vector: number[] | undefined }>();
      const hashOf = (e: EntityNode) => computeEntityEmbeddingHash(e.name, e.summary, e.entityKind);
      const ensureEntityEmbedding = async (en: EntityNode, model: EmbeddingService) => {
        const cached = embedCache.get(en.id);
        if (cached) return cached.vector;
        const hash = hashOf(en);
        const vector = (await this.loadEmbedding(model, 'entity', en, en.name, hash))?.vector;
        embedCache.set(en.id, { hash, vector });
        return vector;
      };

      // 先收齐候选，才能按双方的综合分排序和筛选。
      type Candidate = {
        a: EntityNode;
        b: EntityNode;
        reason: string;
        pairKey: string;
        /** embedding 余弦相似（仅 embed-hit 路径有；其它路径为 null） */
        cosineScore: number | null;
      };
      const candidates: Candidate[] = [];
      const containsName = (an: string, bn: string, crossKind: boolean) => {
        const minLength = crossKind ? 3 : 2;
        return (an.length >= minLength && bn.includes(an)) || (bn.length >= minLength && an.includes(bn));
      };
      const stillCandidate = (cand: Candidate, live: RelationGraphSnapshot, entities?: Map<string, EntityNode>) => {
        const { a, b, cosineScore } = cand;
        const pair = aliasPair(live, a, b, entities);
        if (!pair) return false;
        const [left, right] = pair;
        if (cosineScore === null)
          return containsName(
            normalizeName(left.name),
            normalizeName(right.name),
            left.entityKind !== right.entityKind,
          );
        // 向量只对生成它的名称、类别和摘要有效。
        return hashOf(left) === embedCache.get(a.id)!.hash && hashOf(right) === embedCache.get(b.id)!.hash;
      };
      const collect = async (list: EntityNode[], crossKind: boolean) => {
        const threshold = crossKind ? 0.9 : 0.86;
        for (let i = 0; i + 1 < list.length; i++) {
          await breathe();
          const a = list[i];
          const an = names.get(a);
          if (!an) continue;
          for (let j = i + 1; j < list.length; j++) {
            const b = list[j];
            if (crossKind && a.entityKind === b.entityKind) continue;
            const pairKey = pairKeyOf(a.id, b.id);
            if (reportedEntityPairs.has(pairKey)) continue;
            const bn = names.get(b);
            if (!bn) continue;

            let cosineScore: number | null = null;
            let reason: string;
            if (containsName(an, bn, crossKind)) {
              reason = crossKind ? `跨 kind 子串包含（${a.entityKind}↔${b.entityKind}）` : '名称子串包含';
            } else {
              if (!embedding) continue;
              await breathe();
              const va = await ensureEntityEmbedding(a, embedding);
              const vb = await ensureEntityEmbedding(b, embedding);
              if (!va || !vb) continue;
              cosineScore = cosineSimilarity(va, vb);
              if (!(cosineScore >= threshold)) continue;
              const cos = cosineScore.toFixed(2);
              reason = crossKind
                ? `跨 kind embedding 相似（${a.entityKind}↔${b.entityKind}，cos=${cos}）`
                : `embedding 相似（cos=${cos}）`;
            }
            reason += `：${a.name} ↔ ${b.name}`;
            aliasCandidates.push({ aId: a.id, bId: b.id, reason });
            candidates.push({ a, b, reason, pairKey, cosineScore });
          }
        }
      };
      for (const list of entitiesByKind.values()) await collect(list, false);
      await collect(snapshot.entities, true);

      function cacheById<T>(compute: (id: string) => T) {
        const cache = new Map<string, T>();
        return (id: string) => {
          if (!cache.has(id)) cache.set(id, compute(id));
          return cache.get(id)!;
        };
      }
      const nodeIndex = nodeScoreIndex(snapshot);
      const scoreOf = cacheById(id => this._computeSingleNodeScore(id, nodeIndex)?.compositeScore ?? 0);
      const neighborsOf = cacheById(id => this._computeNeighborProfile(id, snapshot, snapshotNodes()));

      // 优先核验至少一端重要的候选，同分按 pairKey 字典序。
      candidates.sort((x, y) => {
        const sx = Math.max(scoreOf(x.a.id), scoreOf(x.b.id));
        const sy = Math.max(scoreOf(y.a.id), scoreOf(y.b.id));
        if (sx !== sy) return sy - sx;
        return x.pairKey < y.pairKey ? -1 : 1;
      });

      const skipLowScore = opts.skipLowScorePairs !== false;
      const lowScoreThreshold = opts.lowScoreThreshold ?? 0.2;

      // 同类与跨类的确认对一起分簇
      const confirmed: Array<{ candidate: Candidate; cached: boolean; reason: string }> = [];
      let lowScoreSkipped = 0;

      for (const cand of candidates) {
        await breathe();
        const { a, b } = cand;
        const sA = scoreOf(a.id);
        const sB = scoreOf(b.id);
        if (skipLowScore && lowScoreThreshold > 0 && sA < lowScoreThreshold && sB < lowScoreThreshold) {
          lowScoreSkipped++;
          this.logger.debug(
            `[user-relation] consolidate 跳过低权候选 ${a.id}(${sA.toFixed(2)}) ↔ ${b.id}(${sB.toFixed(2)})：双方都低于 ${lowScoreThreshold}`,
          );
          continue;
        }
        // hierarchy 守门（同严格等价段）：仅信任 evidence≥1 的真实层级边，幻觉边不再阻塞。
        if (hasEvidencedHierarchy(snapshot, a.id, b.id)) {
          this.logger.info(
            `[user-relation] consolidate 跳过宽召回候选 ${a.id} ↔ ${b.id}：已存在 part-of/contains 边（evidence≥1，层级关系优先）`,
          );
          continue;
        }

        const pair = rejectionEvidence(a, b);
        const cached = await this.store.getMergeReject(a.id, b.id);
        if (cached && matchesEvidence(cached, pair)) {
          llmRejectCacheHits++;
          this.logger.debug(
            `[user-relation] consolidate 命中 mergeReject 缓存（宽召回）${a.id} ↔ ${b.id}：${cached.reason}`,
          );
          continue;
        }
        if (this.cleared) break;
        const v = await verifyAliasPair(llmModel, a, b, this.signal, {
          aEvidenceQuotes: evidenceQuotes(a),
          bEvidenceQuotes: evidenceQuotes(b),
          aNeighbors: neighborsOf(a.id),
          bNeighbors: neighborsOf(b.id),
          scores: {
            ...(cand.cosineScore !== null ? { cosineScore: cand.cosineScore } : {}),
            jaccardScore: 0, // 名称和别名相交的对已在严格等价阶段排除
          },
        });
        if (v.failed) {
          this.logger.info(
            `[user-relation] consolidate LLM 核验没有判成（宽召回），这次跳过 ${a.id} ↔ ${b.id}: ${v.reason}`,
          );
          continue;
        }
        if (v.isSame) {
          confirmed.push({ candidate: cand, cached: !!cached, reason: v.reason });
        } else {
          await this.withCurrentGraph(async live => {
            if (stillCandidate(cand, live)) await rejectAlias(live, v, pair, 'wide-recall');
          });
        }
      }

      if (lowScoreSkipped > 0) {
        this.logger.info(
          `[user-relation] consolidate 低权阈值跳过 ${lowScoreSkipped} 个 pair（阈值 ${lowScoreThreshold}）`,
        );
      }

      // ─── 并查集分簇 + 簇内挑 canonical + 统一合并 ───
      if (confirmed.length > 0)
        await this.withCurrentGraph(async live => {
          // 等待其余候选时图仍可变动。失效的配对不能通过传递关系把两个簇连起来。
          const entities = indexEntities(live);
          const yesPairs = [];
          const reasonLookup = new Map<string, string>();
          for (const { candidate, cached, reason } of confirmed) {
            if (!stillCandidate(candidate, live, entities)) continue;
            const { a, b } = candidate;
            llmVerified++;
            this.logger.info(`[user-relation] consolidate LLM 同意合并（宽召回）${a.id} ↔ ${b.id}: ${reason}`);
            if (cached) await this.store.deleteMergeReject(a.id, b.id);
            yesPairs.push({ aId: a.id, bId: b.id });
            reasonLookup.set(candidate.pairKey, candidate.reason);
          }
          // 并查集分簇：自然处理传递闭包 (A↔B yes & B↔C yes ⇒ {A,B,C} 一簇)
          const clusters = clusterEntitiesByPairs(yesPairs);

          for (const [, members] of clusters) {
            // 簇内 mergeScore 最高者当 canonical
            const canonicalId = pickCanonicalByMergeScore(members, snapshotNodes().entity, entityStats);

            // 把其他成员逐个合并到 canonical
            for (const memberId of members) {
              if (memberId === canonicalId) continue;
              await breathe();
              const reason =
                reasonLookup.get(pairKeyOf(memberId, canonicalId)) ??
                `consolidate 簇内传递闭包：${snapshotNodes().entity.get(memberId)?.name ?? memberId} ↔ ${snapshotNodes().entity.get(canonicalId)?.name ?? canonicalId}`;
              // 同一簇内前一次合并可能把层级边改指到这一对。
              const current = await this.store.loadAll();
              if (this.cleared) return;
              if (hasEvidencedHierarchy(current, memberId, canonicalId)) continue;
              await mergeConfirmed(current, memberId, canonicalId, 0.7, `consolidate LLM 确认：${reason}`);
            }
          }
        });
    }

    // 角色边和事件实体边在同一轮写入中读取、折叠，防止删除或合并插入读写之间。
    await breathe();
    let graph = await this.withCurrentGraph(async graph => {
      // ─── (3)(3b) 角色边遗留数据整理：同一人对同一事件（实体）的几条按建边规则折叠（foldRoleEdges），只计真有边被并掉的组
      const roleLinks = new Map<string, RoleEdge[]>();
      for (const e of graph.edges) {
        if (e.kind !== 'person-event' && e.kind !== 'person-entity') continue;
        const k = edgeEndpoints(e).join('|');
        if (!roleLinks.has(k)) roleLinks.set(k, []);
        roleLinks.get(k)!.push(e);
      }
      for (const link of roleLinks.values()) {
        if (link.length < 2) continue;
        const { kept, absorbed } = foldRoleEdges(link);
        if (absorbed.length === 0) continue;
        await this.writeRoleFold(link, kept, absorbed);
        eventEdgesNormalized++;
      }

      eventEdgesNormalized += (await this.foldEventEntityEdges(graph.edges)).length;
    });

    // (B) 合并后摘要重写：标着待重写的实体（这一轮与之前没写成的），基于最新 snapshot 收集它的别名/相关事件/相关人物
    if (llmModel && graph.entities.some(e => e.summaryStale)) {
      graph = await reread();
      const { person: personById, event: eventById, entity: entityById } = indexNodes(graph);
      for (const ent of graph.entities) {
        if (this.cleared) break;
        if (!ent.summaryStale) continue;
        const canonicalId = ent.id;
        // 收集别名（含 is-alias-of 关联实体的 name 与 aliases）
        const aliasSet = new Set<string>(ent.aliases ?? []);
        const recentEvents: Array<Pick<EventNode, 'title' | 'summary'>> = [];
        const relatedPersons: PersonNode[] = [];
        for (const e of graph.edges) {
          if (e.kind === 'entity-entity' && e.relationType === 'is-alias-of') {
            const other =
              e.fromEntityId === canonicalId
                ? entityById.get(e.toEntityId)
                : e.toEntityId === canonicalId
                  ? entityById.get(e.fromEntityId)
                  : undefined;
            if (other) {
              aliasSet.add(other.name);
              for (const al of other.aliases ?? []) aliasSet.add(al);
            }
          } else if (e.kind === 'event-entity' && e.toEntityId === canonicalId) {
            const ev = eventById.get(e.fromEventId);
            if (ev) recentEvents.push({ title: ev.title, summary: ev.summary });
          } else if (e.kind === 'person-entity' && e.toEntityId === canonicalId) {
            const p = personById.get(e.fromPersonId);
            if (p?.displayName) relatedPersons.push(p);
          }
        }
        recentEvents.sort((a, b) => (b.summary ? 1 : 0) - (a.summary ? 1 : 0));
        const newSummary = await rewriteEntitySummary(
          this.logger,
          llmModel,
          ent,
          {
            aliases: [...aliasSet].filter(a => a && a !== ent.name).slice(0, 10),
            recentEvents: recentEvents.slice(0, 6),
            relatedPersons: relatedPersons.slice(0, 8),
          },
          this.signal,
        );
        // 没写成（模型失败或回空）：标记留着，下次整理补写
        if (!newSummary) continue;
        const changed = newSummary !== ent.summary;
        // 落笔核实况：ent 来自阶段快照，可能已被真合并删除（死节点不复活）；写成了就去掉待重写标记
        const patch = changed ? { summary: newSummary, ...restartDecay() } : {};
        if ((await this.writeBackEntityIfLive(ent, { ...patch, summaryStale: undefined })) && changed) {
          summariesRewritten++;
        }
      }
      graph = await reread();
    }

    // ─── (3d) 实体层级推断：名称包含关系 → 候选 entity-entity[part-of] 边
    //   规则：normName(A) 是 normName(B) 的真子串，A.length >= 3，B > A → A 是 B 的父实体候选。
    //   有 LLM 时：分批发给 inferEntityHierarchy，每批判完就落笔，判是的建边、判否的记进否决缓存；一批没判成的下次整理再问。
    //   没有时只统计候选、不建边（名字包含不等于从属）。
    {
      const hierarchyCandidates: Array<{ parent: EntityNode; child: EntityNode }> = [];
      const connectedPairs = (graph: RelationGraphSnapshot) => {
        const connected = new Set<string>();
        for (const e of graph.edges) {
          if (e.kind === 'entity-entity') connected.add(pairKeyOf(e.fromEntityId, e.toEntityId));
        }
        return connected;
      };
      const connected = connectedPairs(graph);
      const names = new Map<string, string>();
      for (const e of graph.entities) {
        const name = normalizeName(e.name);
        if (name.length >= 3) names.set(e.id, name);
      }
      let longest = 0;
      for (const name of names.values()) longest = Math.max(longest, name.length);
      for (const parent of graph.entities) {
        await breathe();
        const name = names.get(parent.id);
        if (!name || name.length === longest) continue;
        for (const child of graph.entities) {
          const childName = names.get(child.id);
          if (
            childName &&
            childName.length > name.length &&
            childName.includes(name) &&
            !connected.has(pairKeyOf(parent.id, child.id))
          )
            hierarchyCandidates.push({ parent, child });
        }
      }
      entityHierarchyCandidates = hierarchyCandidates.length;

      if (llmModel) {
        // 判过不从属、两端的名称、类别与证据都没变的不再问
        const unjudged: typeof hierarchyCandidates = [];
        for (const { parent, child } of hierarchyCandidates) {
          await breathe();
          const cached = await this.store.getMergeReject(parent.id, child.id, true);
          if (!cached || !matchesEvidence(cached, rejectionEvidence(parent, child))) unjudged.push({ parent, child });
        }
        for (let i = 0; i < unjudged.length; i += HIERARCHY_BATCH) {
          await breathe();
          if (this.cleared) break;
          const batch = unjudged.slice(i, i + HIERARCHY_BATCH);
          const judged = await inferEntityHierarchy(this.logger, llmModel, batch, this.signal);
          if (judged.length === 0) continue;
          await this.withCurrentGraph(async live => {
            const connected = connectedPairs(live);
            const current = indexEntities(live);
            for (const { parent, child, isPartOf, reason } of judged) {
              if (
                connected.has(pairKeyOf(parent.id, child.id)) ||
                !sameName(parent, current.get(parent.id)) ||
                !sameName(child, current.get(child.id))
              )
                continue;
              if (!isPartOf) {
                await this.saveRejection({
                  ...rejectionEvidence(parent, child),
                  reason,
                  decidedBy: 'hierarchy',
                  kind: 'entity',
                });
                continue;
              }
              await this.insertEntityEdge({
                fromEntityId: child.id,
                toEntityId: parent.id,
                relationType: 'part-of',
                directed: true,
                weight: 0.7,
              });
              entityHierarchyEdgesCreated++;
            }
          });
        }
        if (unjudged.length > 0) graph = await reread();
      }
    }

    // ─── (3e) 兄弟实体 → 共同父实体「侧向推断」
    //   场景：同 kind 下 ≥2 个实体名共享前缀 ≥3 字（如「三角洲行动刀皮」+「三角洲行动绝密航天」），
    //   但父实体「三角洲行动」尚未作为节点存在 → (3d) 找不到候选。
    //   流程：
    //     1) 同 kind 内按 name 排序，贪心聚类：相邻 LCP ≥3 字 → 同簇；
    //     2) 跳过已有任意 entity-entity[part-of] 出边的成员（不重复挂父）；
    //     3) 跳过 LCP 已作为同 kind 实体存在的簇（让 (3d) 处理）；
    //     4) 发给 LLM inferMissingParent 核验「父名是否有意义」；
    //     5) accept → 新建父实体（可用 LLM 修正名），并为每个兄弟建 entity-entity[part-of] 边。
    //   未启用 LLM → 不创建（避免误造实体节点），但记录候选数到 lateralParentCandidates。
    let lateralParentCandidates = 0;
    let lateralParentsCreated = 0;
    let lateralEdgesCreated = 0;
    if (opts.autoLink) {
      const minLcpLen = 3;
      // 已经有 entity-entity[part-of] 出边的子实体 id 集合
      const hasParent = new Set<string>();
      for (const e of graph.edges) {
        if (e.kind === 'entity-entity' && e.relationType === 'part-of') {
          hasParent.add(e.fromEntityId);
        }
      }
      const byKind = new Map<string, EntityNode[]>();
      for (const e of graph.entities) {
        if (hasParent.has(e.id)) continue;
        const k = e.entityKind;
        if (!byKind.has(k)) byKind.set(k, []);
        byKind.get(k)!.push(e);
      }
      type Cluster = { lcp: string; members: EntityNode[] };
      const clusters: Array<{ kind: string; cluster: Cluster }> = [];
      for (const [kind, list] of byKind.entries()) {
        if (list.length < 2) continue;
        list.sort((a, b) => a.name.localeCompare(b.name));
        let cur: Cluster = { lcp: '', members: [] };
        const flush = () => {
          if (cur.members.length >= 2) {
            clusters.push({ kind, cluster: { lcp: cur.lcp, members: cur.members } });
          }
        };
        for (const e of list) {
          if (cur.members.length === 0) {
            cur = { lcp: e.name, members: [e] };
            continue;
          }
          const newLcp = commonPrefix(cur.lcp, e.name);
          if (newLcp.length >= minLcpLen) {
            cur.members.push(e);
            cur.lcp = newLcp;
          } else {
            flush();
            cur = { lcp: e.name, members: [e] };
          }
        }
        flush();
      }
      lateralParentCandidates = clusters.length;

      if (llmModel) {
        for (const { kind, cluster } of clusters) {
          await breathe();
          if (this.cleared) break;
          const entityKind = kind as EntityNode['entityKind'];
          // 父名若已作为同 kind 实体存在则跳过（交给 (3d)）；这一步建的随时补进 graph，等模型期间别处建的到落笔时再认
          if (await this.findEntityByKindAndName(entityKind, cluster.lcp, graph)) continue;
          const verdict = await inferMissingParent(
            this.logger,
            llmModel,
            { parentName: cluster.lcp, kind, siblings: cluster.members },
            this.signal,
          );
          if (!verdict.accept) {
            this.logger.info(
              `[user-relation] consolidate LLM 否决侧向父实体「${cluster.lcp}」(${kind}): ${verdict.reason}`,
            );
            continue;
          }
          await this.withCurrentGraph(async live => {
            const current = indexEntities(live);
            if (!cluster.members.every(member => sameName(member, current.get(member.id)))) return;
            const finalName = verdict.suggestedName ?? cluster.lcp;
            // 再次按 finalName 检查（LLM 可能修正成已有名）
            const dup = await this.findEntityByKindAndName(entityKind, finalName, live);
            const parentEntity =
              dup ??
              (await this.createEntity(
                {
                  name: finalName,
                  entityKind,
                  evidence: [],
                  summary: `consolidate 侧向推断：根据 ${cluster.members.length} 个子实体共同前缀建立。`,
                },
                live,
              ));
            if (!dup) lateralParentsCreated++;
            graph.entities.push(parentEntity);
            for (const child of cluster.members) {
              if (child.id === parentEntity.id) continue;
              await this.addEntityEntityEdge(
                {
                  fromEntityId: child.id,
                  toEntityId: parentEntity.id,
                  relationType: 'part-of',
                  directed: true,
                  weight: 0.7,
                  evidence: [],
                },
                live,
              );
              lateralEdgesCreated++;
            }
          });
        }
      }
    }

    let eventDuplicateCandidates = 0;
    let eventDuplicatesMerged = 0;
    let eventDuplicatesPartial = false;
    if (opts.autoLink && llmModel) {
      await breathe();
      const r = await this._consolidateEventDuplicates({
        llmModel,
        embedding,
        dryRun: false,
      });
      eventDuplicateCandidates = r.candidateCount;
      eventDuplicatesMerged = r.merged;
      eventDuplicatesPartial = r.partial;
      llmVerified += r.llmVerified;
      llmRejected += r.llmRejected;
      llmRejectCacheHits += r.llmRejectCacheHits;
    }

    const counts = {
      aliasEdgesCreated,
      eventEdgesNormalized,
      entityHierarchyCandidates,
      entityHierarchyEdgesCreated,
      lateralParentCandidates,
      lateralParentsCreated,
      lateralEdgesCreated,
      eventDuplicateCandidates,
      eventDuplicatesMerged,
      eventDuplicatesPartial,
    };
    const consolidateResult = {
      aliasCandidates,
      ...counts,
      ...(opts.llm ? { llmVerified, llmRejected, llmRejectCacheHits, summariesRewritten } : {}),
    };
    this._lastConsolidate = {
      at: Date.now(),
      trigger: opts.triggerSource ?? 'api',
      counts: {
        aliasCandidates: aliasCandidates.length,
        ...counts,
        ...(opts.llm
          ? { llm: { verified: llmVerified, rejected: llmRejected, cacheHits: llmRejectCacheHits, summariesRewritten } }
          : {}),
      },
    };
    return consolidateResult;
  }

  // ============================================================
  //  Event 重复合并：consolidate (3) 段提取出的可复用实现 + dry-run API
  // ============================================================

  /**
   * 内部入口：执行一次 event 重复检测；可选 dryRun 仅返回候选不合并。
   *
   * 融合分、字符 Jaccard、结构分任一达到阈值即为候选。向量缺失时只看后两项。
   * 文本权重较高，让没有共同邻居的同义事件也能入选。
   *
   * sessionScope 隔离：
   *  - 同 scope 池内才比对（含「都 'global'」、「同 sessionId」）；
   *  - 跨 scope 不进相似度比对；唯一的跨 scope 合并路径是非 dryRun 且有模型时先做的同名预合并：
   *    与某 global 事件 normalizeName 相同的会话级事件，与池内一样经 verifyEventPair 判是才并入该 global hub
   *
   * Lazy embed：当 EventNode.embeddingHash !== embeddingHashFor(computeEventEmbeddingHash(title, summary), modelId) 时，
   *  实时调 embedding.embed() 并写回（持久化），下次 consolidate 复用。
   */
  private async _consolidateEventDuplicates(opts: {
    llmModel?: LLMModel;
    embedding?: EmbeddingService;
    /** dryRun=true: 仅返回候选 + LLM 终判结果，不执行 mergeAlias */
    dryRun: boolean;
  }): Promise<{
    candidateCount: number;
    /** 仅查重时收集明细。 */
    candidates: EventDuplicateCandidate[];
    llmVerified: number;
    llmRejected: number;
    llmRejectCacheHits: number;
    /** 实际合并的别名 event 数（dryRun=true 时为 0） */
    merged: number;
    /** 结构分的扩展上限用完了，有的对没看全，候选可能没列全 */
    partial: boolean;
  }> {
    const fusedThreshold = 0.7;
    const jaccardThreshold = 0.4;
    const structuralThreshold = 0.5;
    const logger = this.logger;

    const breathe = timeSlice(this.signal);
    const snapshot = await this.store.loadAll();
    let graph = snapshot;
    let nodes: ReturnType<typeof indexNodes> | undefined;

    let llmVerified = 0;
    let llmRejected = 0;
    let llmRejectCacheHits = 0;
    /**
     * 一对事件交模型判是不是同一件事：双方证据不变、上次判过否的沿用那次否决，不再问模型；判否的记进 mergeReject
     * 缓存，判是的清掉旧的否决
     */
    const judge = async (
      llmModel: LLMModel,
      a: EventNode,
      b: EventNode,
      decidedBy: MergeRejectRecord['decidedBy'],
      scores?: PairScores,
    ): Promise<{ verdict: Awaited<ReturnType<typeof verifyEventPair>>; cacheHit: boolean } | undefined> => {
      const pair = rejectionEvidence(a, b);
      const cached = await this.store.getMergeReject(a.id, b.id);
      if (cached && matchesEvidence(cached, pair)) {
        llmRejectCacheHits++;
        logger.debug(
          `[user-relation] consolidate event 命中 mergeReject 缓存 ${a.id}(${a.title.slice(0, 20)}) ↔ ${b.id}(${b.title.slice(0, 20)})：${cached.reason}`,
        );
        return { verdict: { isSame: false, reason: `mergeReject 缓存：${cached.reason}` }, cacheHit: true };
      }

      if (this.cleared) return;
      nodes ??= indexNodes(graph);
      const verdict = await verifyEventPair(llmModel, a, b, this.signal, {
        aEvidenceQuotes: evidenceQuotes(a),
        bEvidenceQuotes: evidenceQuotes(b),
        aNeighbors: this._computeNeighborProfile(a.id, graph, nodes),
        bNeighbors: this._computeNeighborProfile(b.id, graph, nodes),
        scores,
      });
      if (verdict.failed) {
        logger.info(
          `[user-relation] consolidate event LLM 核验没有判成，这次跳过 ${a.id}(${a.title.slice(0, 20)}) ↔ ${b.id}(${b.title.slice(0, 20)}): ${verdict.reason}`,
        );
        return;
      }
      // 真合并在落笔时统计通过的配对，级联删除会一并清理否决。只查重时在此清除失效否决。
      if (!verdict.isSame || opts.dryRun) {
        const current = await this.withUnchangedNames([a, b], async () => {
          if (verdict.isSame) {
            llmVerified++;
            if (cached) await this.store.deleteMergeReject(a.id, b.id);
          } else {
            llmRejected++;
            await this.saveRejection({ ...pair, reason: verdict.reason, decidedBy, kind: 'event' });
          }
        });
        if (!current) return;
      }
      logger.info(
        `[user-relation] consolidate event LLM ${verdict.isSame ? '同意合并' : '否决'} ${a.id}(${a.title.slice(0, 20)}) ↔ ${b.id}(${b.title.slice(0, 20)}): ${verdict.reason}`,
      );
      return { verdict, cacheHit: false };
    };

    // 跨 scope 同名预合并：池按 sessionScope 分，比不到会话级事件与同名的 global 事件这一对；LLM 会在会话内外各建一个同名
    // 事件，reinforceEvent 也不会把会话事件升成 global。判是的并进 global（global 留下）。只在非 dryRun 且有模型时走。
    let crossScopeMerged = 0;
    if (!opts.dryRun && opts.llmModel) {
      const globalByTitle = new Map<string, EventNode>();
      for (const g of snapshot.events.filter(e => e.sessionScope === 'global')) {
        const norm = normalizeName(g.title);
        if (norm) globalByTitle.set(norm, g);
      }
      for (const ev of snapshot.events) {
        await breathe();
        if (ev.sessionScope === 'global') continue;
        const norm = normalizeName(ev.title);
        if (!norm) continue;
        const hub = globalByTitle.get(norm);
        if (!hub) continue;
        const decision = await judge(opts.llmModel, ev, hub, 'strict-equiv');
        if (!decision?.verdict.isSame) continue;
        try {
          await this.withUnchangedNames([ev, hub], async () => {
            llmVerified++;
            const r = await this.mergeAlias({ aliasId: ev.id, canonicalId: hub.id, kind: 'event' });
            if (r.aliasDeleted) {
              crossScopeMerged++;
              logger.info(
                `[user-relation] consolidate cross-scope 同名合并：${ev.id}(scope=${ev.sessionScope}) → ${hub.id}(global)「${hub.title}」`,
              );
            }
          });
        } catch (err) {
          logger.warn(`[user-relation] consolidate cross-scope 合并失败 ${ev.id} → ${hub.id}: ${stringifyErr(err)}`);
        }
      }
    }

    // 跨作用域合并后，邻居索引与结构分都取自重新加载的图。
    if (crossScopeMerged) {
      graph = await this.store.loadAll();
      nodes = undefined;
    }
    const workingEvents = graph.events;

    const pools = new Map<string, EventNode[]>();
    for (const ev of workingEvents) {
      const s = ev.sessionScope;
      if (!pools.has(s)) pools.set(s, []);
      pools.get(s)!.push(ev);
    }

    // 跨作用域合并后只预热仍在的事件，每个编号只读一次。缺席或未算出的向量不进表。
    const eventVecCache = new Map<string, number[]>();
    const { embedding } = opts;
    if (embedding) {
      let embeddedCount = 0;
      const preload = async (ev: EventNode) => {
        const hash = computeEventEmbeddingHash(ev.title, ev.summary);
        const result = await this.loadEmbedding(embedding, 'event', ev, ev.title, hash);
        if (!result) return;
        if (result.computed) embeddedCount++;
        eventVecCache.set(ev.id, result.vector);
      };

      const EMBED_CONCURRENCY = 8;
      for (let start = 0; start < workingEvents.length; start += EMBED_CONCURRENCY) {
        // 同批已拿到向量的先写完，再传播失败或中止。
        const settled = await Promise.allSettled(workingEvents.slice(start, start + EMBED_CONCURRENCY).map(preload));
        for (const result of settled) if (result.status === 'rejected') throw result.reason;
        await breathe();
      }
      logger.info(
        `[user-relation] consolidate event 预热 embedding：${workingEvents.length} 个事件（重算 ${embeddedCount}，其余读库/缓存命中）`,
      );
    }

    type Candidate = EventPairScores & { a: EventNode; b: EventNode };
    const candidates: Candidate[] = [];
    // 结构分在同一张图上逐对算，图索引建一次、各对共用。整次合计用一份扩展上限，总耗时不随对数累加：没用完时每对都看全，
    // 用完之后的对只按共同邻居算，分数只低不高，候选只少不多
    const structural = this.scorer(graph);
    let expansionLimit = SCORE_EXPANSION_LIMIT;
    let partial = false;

    for (const [scope, list] of pools.entries()) {
      const jaccard = eventJaccard(list);
      for (let i = 0; i + 1 < list.length; i++) {
        await breathe();
        const jaccardWith = jaccard(i);
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i];
          const b = list[j];
          // 同作用域内编号不同的事件即使同名也参与核验。
          const cosA = eventVecCache.get(a.id);
          const cosB = eventVecCache.get(b.id);
          let cosineScore: number | null = null;
          if (cosA && cosB && cosA.length === cosB.length) {
            cosineScore = cosineSimilarity(cosA, cosB);
          }
          const jaccardScore = jaccardWith(j);
          // 结构相似（Katz + AA）：可能较慢，仅在文本相似度已经达到门槛时才算
          // 预过滤：cosineScore >= 0.5 或 jaccard >= 0.3 才值得算 struct
          const preTextual = (cosineScore ?? 0) >= 0.5 || jaccardScore >= 0.3;
          let structuralScore = 0;
          if (preTextual) {
            const r = structural(a.id, b.id, { maxDepth: 3, topPaths: 1, expansionLimit });
            structuralScore = r.score;
            expansionLimit -= r.expansions;
            if (r.partial) partial = true;
          }
          const fusedScore = cosineScore === null ? null : 0.7 * cosineScore + 0.3 * structuralScore;
          const isCandidate =
            (fusedScore !== null && fusedScore >= fusedThreshold) ||
            jaccardScore >= jaccardThreshold ||
            structuralScore >= structuralThreshold;
          if (!isCandidate) continue;
          candidates.push({ a, b, sessionScope: scope, cosineScore, jaccardScore, structuralScore, fusedScore });
        }
      }
    }

    // 按融合分倒序 / jaccard 倒序，优先把高置信送 LLM
    candidates.sort((x, y) => {
      const sx = x.fusedScore ?? x.jaccardScore;
      const sy = y.fusedScore ?? y.jaccardScore;
      return sy - sx;
    });
    logger.info(
      `[user-relation] consolidate event 候选生成完成：events=${snapshot.events.length}，candidates=${candidates.length}${partial ? '（结构分的扩展次数用完了，之后的对只按共同邻居算）' : ''}`,
    );

    const report: EventDuplicateCandidate[] = [];
    const confirmed: Candidate[] = [];
    for (const cand of candidates) {
      await breathe();
      const decision = opts.llmModel
        ? await judge(opts.llmModel, cand.a, cand.b, 'wide-recall', {
            ...(cand.cosineScore !== null ? { cosineScore: cand.cosineScore } : {}),
            jaccardScore: cand.jaccardScore,
            structuralScore: cand.structuralScore,
            ...(cand.fusedScore !== null ? { fusedScore: cand.fusedScore } : {}),
          })
        : undefined;
      if (opts.dryRun) {
        const { a, b, ...scores } = cand;
        const entry: EventDuplicateCandidate = { aId: a.id, bId: b.id, aTitle: a.title, bTitle: b.title, ...scores };
        if (decision?.cacheHit) entry.cacheHit = true;
        if (decision) entry.llmVerdict = decision.verdict;
        report.push(entry);
      } else if (decision?.verdict.isSame) {
        confirmed.push(cand);
      }
    }
    let merged = 0;
    if (confirmed.length > 0)
      await this.withCurrentGraph(async live => {
        // 先排除失效的配对，再按传递关系成簇，防止改名的中间节点把两场活动串起来。
        const eventById = new Map(live.events.map(e => [e.id, e]));
        const yesPairs = confirmed
          .filter(({ a, b }) => sameName(a, eventById.get(a.id)) && sameName(b, eventById.get(b.id)))
          .map(({ a, b }) => ({ aId: a.id, bId: b.id }));
        llmVerified += yesPairs.length;
        const eventEdgeStats = computeEdgeStats('event', live.edges);
        const clusters = clusterEntitiesByPairs(yesPairs);
        for (const [, members] of clusters) {
          const canonicalId = pickCanonicalByMergeScore(members, eventById, eventEdgeStats);
          for (const memberId of members) {
            if (memberId === canonicalId) continue;
            await breathe();
            try {
              const r = await this.mergeAlias({ aliasId: memberId, canonicalId, kind: 'event' });
              if (r.aliasDeleted) {
                merged++;
                logger.info(`[user-relation] consolidate event 真合并：${memberId} → ${canonicalId}`);
              }
            } catch (err) {
              if (this.cleared) return;
              logger.warn(
                `[user-relation] consolidate event 合并失败 ${memberId} → ${canonicalId}: ${stringifyErr(err)}`,
              );
            }
          }
        }
      });

    return {
      candidateCount: candidates.length,
      candidates: report,
      llmVerified,
      llmRejected,
      llmRejectCacheHits,
      merged: merged + crossScopeMerged,
      partial,
    };
  }

  /**
   * 查找重复事件时，候选范围、评分和模型核验与整理一致。
   * 查重不合并节点，可能更新向量、节点哈希和否决缓存。插件关闭时等待在途查重结束。
   */
  findEventDuplicates(
    opts: Parameters<RelationService['runFindEventDuplicates']>[0] = {},
  ): ReturnType<RelationService['runFindEventDuplicates']> {
    return this.track(() => this.runFindEventDuplicates(opts));
  }

  private async runFindEventDuplicates(opts: {
    llm?: { models: ServiceSelection<LLMModel>; modelRef: ModelRef };
  }): Promise<{
    candidates: EventDuplicateCandidate[];
    llmVerified: number;
    llmRejected: number;
    llmRejectCacheHits: number;
    embeddingAvailable: boolean;
    /** 结构分的扩展上限用完了，有的对没看全，候选可能没列全 */
    partial: boolean;
  }> {
    const llmModel = opts.llm ? resolveConsolidateModel(opts.llm.models, opts.llm.modelRef) : undefined;
    // 钉住此刻选中的那一家，理由同整理
    const embedding = this.embedding?.list().find(entry => entry.selected)?.use;
    const r = await this._consolidateEventDuplicates({
      llmModel,
      embedding,
      dryRun: true,
    });
    return {
      candidates: r.candidates,
      llmVerified: r.llmVerified,
      llmRejected: r.llmRejected,
      llmRejectCacheHits: r.llmRejectCacheHits,
      embeddingAvailable: !!embedding,
      partial: r.partial,
    };
  }

  // ============================================================
  //  renameNode —— 仅允许 Event / Entity 改名
  //    - Person.name = platform displayName，禁改（不在此暴露）
  //    - 旧 name/title 自动进 aliases，引用层 0 风险（key = id，非 name）
  //    - 同步追加 nameHistory 审计条目
  // ============================================================
  @graphWrite
  async renameNode(opts: {
    kind: 'event' | 'entity';
    id: string;
    newName: string;
    /** 调用来源标识：'llm' / 'manual' / 'consolidate' 等；默认 'manual' */
    by?: string;
    /** 改名理由（≤80 字），写入 audit log */
    reason?: string;
  }): Promise<{ from: string; to: string; aliasesAdded: boolean }> {
    const newName = opts.newName.trim();
    if (!newName) throw new Error('renameNode: newName 不能为空');
    if (newName.length > 80) throw new Error('renameNode: newName 过长（>80）');
    const now = Date.now();
    const by = opts.by ?? 'manual';
    const reason = opts.reason?.trim().slice(0, 80);

    const target =
      opts.kind === 'event'
        ? { kind: opts.kind, node: await this.store.getEvent(opts.id) }
        : { kind: opts.kind, node: await this.store.getEntity(opts.id) };
    if (!target.node) throw new Error(`renameNode: ${opts.kind} ${opts.id} 不存在`);
    const from = nodeName(target.node);
    if (from === newName) return { from, to: newName, aliasesAdded: false };
    const audit: NodeNameAudit = { from, to: newName, at: now, by, ...(reason ? { reason } : {}) };
    const patch = {
      aliases:
        target.kind === 'entity'
          ? mergeAliases(target.node.aliases, undefined, newName, from)
          : [...new Set([...(target.node.aliases ?? []), from])],
      ...restartDecay(now),
      nameHistory: [...(target.node.nameHistory ?? []), audit],
    };
    if (target.kind === 'event') await this.store.upsertEvent({ ...target.node, ...patch, title: newName });
    else await this.store.upsertEntity({ ...target.node, ...patch, name: newName });
    return { from, to: newName, aliasesAdded: true };
  }

  /**
   * 关系边修正：LLM 发现某条边过弱 / 过强 / 是幻觉时调用。
   *
   * 设计原则（小破坏性 + 高效修正）：
   * - **删除保护**：只有证据不足五条且权重低于 0.5 的边可直接删除。
   * - **alias 边禁操作**：实体之间、事件之间的 is-alias-of 是结构性边，
   *   修改会破坏 mergeAlias 不变量。alias 边目前没有纠错入口（splitAlias 只处理 entity.aliases 字符串）。
   * - **必填 reason**（≤80 字），写入 weightHistory[] 留痕
   * - **物理删除清理干净**：deleteEdge 直接落盘，不留墓碑（避免脏数据）
   *
   * 不接受 multiplier > 1 的 weaken / multiplier < 1 的 strengthen
   * （语义错位会让 LLM 误用）。
   */
  @graphWrite
  async correctEdge(opts: {
    edgeId: string;
    action: 'weaken' | 'strengthen' | 'remove';
    /** weaken 默认 0.5；strengthen 默认 1.5；remove 忽略 */
    multiplier?: number;
    reason: string;
    /** 调用来源标识，默认 'llm' */
    by?: string;
  }): Promise<{
    action: 'weakened' | 'strengthened' | 'removed';
    edgeId: string;
    from: number;
    to: number;
    edge?: RelationEdge;
  }> {
    const reason = opts.reason.trim().slice(0, 80);
    if (!reason) throw new Error('correctEdge: reason 必填，请说明修正理由');

    const edge = await this.store.getEdge(opts.edgeId);
    if (!edge) throw new Error(`correctEdge: edge ${opts.edgeId} 不存在`);

    if (isAliasMarkerEdge(edge)) {
      throw new Error(
        'correctEdge: 禁止操作 alias 边 (relationType=is-alias-of)。alias 是结构性边，不要直接 weaken/remove；alias 边目前没有纠错入口（split_alias 只处理 entity.aliases 字符串）。',
      );
    }

    const by = opts.by ?? 'llm';
    const now = Date.now();
    const prevWeight = edge.weight;

    if (opts.action === 'remove') {
      this.assertEdgeEvidence(edge);
      if (prevWeight >= 0.5) {
        throw new Error(
          `correctEdge: edge.weight=${prevWeight.toFixed(2)} ≥ 0.5，禁止直接 remove。请先用 weaken 把权重降到 < 0.5（建议反复 weaken 直至 < 0.3 再 remove）。`,
        );
      }
      await this.store.deleteEdge(opts.edgeId);
      return { action: 'removed', edgeId: opts.edgeId, from: prevWeight, to: 0 };
    }

    let newWeight: number;
    if (opts.action === 'weaken') {
      const m = opts.multiplier ?? 0.5;
      if (m <= 0 || m >= 1) {
        throw new Error(`correctEdge: weaken multiplier 必须 ∈ (0, 1)，收到 ${m}`);
      }
      newWeight = Math.max(0.001, prevWeight * m);
    } else {
      const m = opts.multiplier ?? 1.5;
      if (m <= 1 || m > 5) {
        throw new Error(`correctEdge: strengthen multiplier 必须 ∈ (1, 5]，收到 ${m}`);
      }
      newWeight = Math.min(1, prevWeight * m);
    }
    const audit: EdgeWeightAudit = { from: prevWeight, to: newWeight, action: opts.action, at: now, by, reason };
    const updated = {
      ...edge,
      weight: newWeight,
      ...restartDecay(now),
      weightHistory: [...(edge.weightHistory ?? []), audit],
    } as RelationEdge;
    await this.store.upsertEdge(updated);
    return {
      action: opts.action === 'weaken' ? 'weakened' : 'strengthened',
      edgeId: opts.edgeId,
      from: prevWeight,
      to: newWeight,
      edge: updated,
    };
  }

  // ============================================================
  //  Alias merging（真合并：rewire 边 + 合并 aliases + 删 alias 节点）
  //  实体之间、事件之间的 is-alias-of 边写入后立即触发（人物之间没有别名，不合并）：
  //    - 照调用方给的方向：aliasId 并进 canonicalId（提取按模型给的边方向，整理在没有方向时先按合并分挑）
  //    - 将所有引用 aliasId 的其它边重写为指向 canonicalId
  //    - 同 dedup key 冲突时合并 evidence/weight 并删除冗余；人与事件、人与实体的角色边改指后与同一人在 canonical 上
  //      已有的按建边规则折叠（foldRoleEdges）；事件与实体的边改指后，同一事件对同一实体只留关系最强的一条（foldEventEntityEdges）
  //    - 合并 alias 的 name（或 title）+ aliases 到 canonical.aliases
  //    - 级联删除 alias 节点本身（含 alias↔canonical 的 is-alias-of 标记边，
  //      由 cascade 自动清掉）
  //  设计对齐：docs/plugins/user-relation.md §3 合并语义
  // ============================================================
  @graphWrite
  async mergeAlias(opts: { aliasId: string; canonicalId: string; kind: 'entity' | 'event' }): Promise<{
    edgesRewritten: number;
    edgesMerged: number;
    edgesDeleted: number;
    /** alias 节点是否被物理删除（即"真合并"是否完成） */
    aliasDeleted: boolean;
  }> {
    const { aliasId, canonicalId } = opts;

    const noop = { edgesRewritten: 0, edgesMerged: 0, edgesDeleted: 0, aliasDeleted: false };
    if (aliasId === canonicalId) return noop;

    const snapshot = await this.store.loadAll();
    // 两端都要是活节点：一端已被删（本 pass 前面的合并删掉的、调用方拿着旧 id 的）时什么都不改，免得把活节点的边改指到死 id 上
    const findPair = <T extends EntityNode | EventNode>(nodes: T[]) => ({
      alias: nodes.find(n => n.id === aliasId),
      canonical: nodes.find(n => n.id === canonicalId),
    });
    const pair =
      opts.kind === 'entity'
        ? { kind: opts.kind, ...findPair(snapshot.entities) }
        : { kind: opts.kind, ...findPair(snapshot.events) };
    if (!pair.alias || !pair.canonical || this.cleared) return noop;

    // 索引：未被 alias 引用的现有边按 dedupKey 入索引，用于冲突检测；角色边不按键，收同一人在 canonical 上已有的那几条
    const byKey = new Map<string, RelationEdge>();
    const storedRoles = new Map<string, RoleEdge[]>();
    for (const e of snapshot.edges) {
      if (edgeReferences(e, aliasId, opts.kind)) continue;
      if (e.kind !== 'person-event' && e.kind !== 'person-entity') byKey.set(edgeDedupKey(e), e);
      else if (edgeEndpoints(e)[1] === canonicalId) {
        if (!storedRoles.has(e.fromPersonId)) storedRoles.set(e.fromPersonId, []);
        storedRoles.get(e.fromPersonId)!.push(e);
      }
    }
    /** 同一人从 alias 改指到 canonical 的角色边，等改指完与他在 canonical 上已有的一起折叠 */
    const movedRoles = new Map<string, RoleEdge[]>();

    /** 改指到 canonical 后留着的边 */
    const rewrittenIds = new Set<string>();
    let edgesMerged = 0;
    let edgesDeleted = 0;

    for (const e of snapshot.edges) {
      if (!edgeReferences(e, aliasId, opts.kind)) continue;

      // 保留 alias↔canonical 的 alias 标记边自身；必要时翻转方向到 alias→canonical
      if (isAliasMarkerEdge(e) && edgeReferences(e, canonicalId, opts.kind)) {
        if (edgeEndpoints(e)[0] !== aliasId) {
          await this.store.upsertEdge(
            e.kind === 'entity-entity'
              ? { ...e, fromEntityId: aliasId, toEntityId: canonicalId }
              : { ...e, fromEventId: aliasId, toEventId: canonicalId },
          );
        }
        continue;
      }

      const rewritten = rewriteEdgeIds(e, aliasId, canonicalId);

      // 自环禁止：合并后从 == 到 → 直接删除
      if (isEdgeSelfLoop(rewritten)) {
        await this.store.deleteEdge(e.id);
        edgesDeleted++;
        continue;
      }

      if (rewritten.kind === 'person-event' || rewritten.kind === 'person-entity') {
        if (!movedRoles.has(rewritten.fromPersonId)) movedRoles.set(rewritten.fromPersonId, []);
        movedRoles.get(rewritten.fromPersonId)!.push(rewritten);
        continue;
      }

      const newKey = edgeDedupKey(rewritten);
      const conflict = byKey.get(newKey);
      if (conflict) {
        const merged = mergeTwoEdges(conflict, rewritten);
        await this.store.upsertEdge(merged);
        await this.store.deleteEdge(e.id);
        byKey.set(newKey, merged);
        edgesMerged++;
      } else {
        await this.store.upsertEdge(rewritten);
        byKey.set(newKey, rewritten);
        rewrittenIds.add(e.id);
      }
    }

    // 改指之后同一事件对同一实体可以有几种关系，与整理同一折法
    const onCanonical = [...byKey.values()].filter(e => edgeReferences(e, canonicalId, opts.kind));
    for (const e of (await this.foldEventEntityEdges(onCanonical)).flat()) {
      rewrittenIds.delete(e.id);
      edgesMerged++;
    }

    // 角色边按建边规则折叠：同角色的并成一条，不能并存的并入该并入的角色，被并的证据转过去
    for (const [personId, moved] of movedRoles) {
      const stored = storedRoles.get(personId) ?? [];
      const { kept, absorbed } = foldRoleEdges([...stored, ...moved]);
      await this.writeRoleFold(stored, kept, absorbed);
      for (const e of moved) if (!absorbed.includes(e)) rewrittenIds.add(e.id);
      edgesMerged += absorbed.length;
    }

    // 节点名称与证据都迁入主节点，按来源会话读图仍能找到迁移后的边。
    const evidence = trimEvidence([...pair.canonical.evidence, ...pair.alias.evidence]);
    if (pair.kind === 'entity') {
      const { alias, canonical } = pair;
      const aliases = mergeAliases(canonical.aliases, alias.aliases, canonical.name, alias.name);
      await this.store.upsertEntity({ ...canonical, aliases, evidence });
      await this.store.deleteEntityCascade(aliasId);
    } else {
      const { alias, canonical } = pair;
      const names = new Set([...(canonical.aliases ?? []), alias.title, ...(alias.aliases ?? [])]);
      const aliases = [...names].filter(v => v && v !== canonical.title);
      await this.store.upsertEvent({ ...canonical, aliases, evidence });
      await this.store.deleteEventCascade(aliasId);
    }
    return { edgesRewritten: rewrittenIds.size, edgesMerged, edgesDeleted, aliasDeleted: true };
  }

  // ============================================================
  //  Agent 写工具：deleteNode / deleteEdge / mergeNodes / changeEntityKind
  //  设计要点（与 correctEdge / renameNode 对称）：
  //    - Person 节点禁止 agent 物理删除（platform 身份由入站消息归档时的昵称同步（rename-watcher）并由提取阶段 observePerson 维护）
  //    - 阶梯保护：weight ≥ 0.8 或 evidence ≥ 5 视为强节点 / 强边 → 拒绝
  //    - alias 边（实体之间、事件之间的 is-alias-of）禁删（破坏别名合并）
  //    - 全部 logger.warn 记审计（含 by / reason / 影响范围）
  // ============================================================

  /**
   * 物理删除 event / entity 节点（级联删边）。Person 节点禁用。
   * 保护门：weight ≥ 0.8 或 evidence.length ≥ 5 直接拒绝。
   */
  @graphWrite
  async deleteNode(opts: {
    kind: 'event' | 'entity';
    id: string;
    reason: string;
    by?: string;
  }): Promise<{ kind: 'event' | 'entity'; id: string; deletedEdges: number }> {
    const reason = opts.reason.trim().slice(0, 120);
    if (!reason) throw new Error('deleteNode: reason 必填');
    const by = opts.by ?? 'manual';

    if (opts.kind === 'event') {
      const node = await this.store.getEvent(opts.id);
      if (!node) throw new Error(`deleteNode: event ${opts.id} 不存在`);
      this._assertNodeDeletable(node.weight, countEvidence(node.evidence), node.title);
      const { deletedEdges } = await this.store.deleteEventCascade(opts.id);
      this.logger.warn(
        `[user-relation][AUDIT] deleteNode event id=${opts.id} title="${node.title}" by=${by} reason="${reason}" edges=${deletedEdges}`,
      );
      return { kind: 'event', id: opts.id, deletedEdges };
    }
    const node = await this.store.getEntity(opts.id);
    if (!node) throw new Error(`deleteNode: entity ${opts.id} 不存在`);
    this._assertNodeDeletable(node.weight, countEvidence(node.evidence), node.name);
    const { deletedEdges } = await this.store.deleteEntityCascade(opts.id);
    this.logger.warn(
      `[user-relation][AUDIT] deleteNode entity id=${opts.id} name="${node.name}" by=${by} reason="${reason}" edges=${deletedEdges}`,
    );
    return { kind: 'entity', id: opts.id, deletedEdges };
  }

  private _assertNodeDeletable(weight: number, evidenceCount: number, nameForErr: string): void {
    if (weight >= 0.8) {
      throw new Error(
        `节点「${nameForErr}」权重 ${weight.toFixed(2)} ≥ 0.8（强节点保护）。请先通过 correctEdge 或多次 cleanup 自然淡化，或由 owner 用指令 relation cleanup 删。`,
      );
    }
    if (evidenceCount >= 5) {
      throw new Error(
        `节点「${nameForErr}」evidence ${evidenceCount} ≥ 5（强节点保护）。证据充足的节点不允许 agent 直接删除。`,
      );
    }
  }

  private assertEdgeEvidence(edge: RelationEdge) {
    const count = countEvidence(edge.evidence);
    if (count >= 5) throw new Error(`边 evidence ${count} ≥ 5（强边保护）。证据充足的边不允许直接删除。`);
  }

  /**
   * 物理删除一条边（带保护门，供 agent 调用）。alias 边（实体之间、事件之间的 is-alias-of）禁删；
   * 权重达到 0.8 时须先弱化。证据达到 5 条时禁止直接删除，弱化不减少证据。
   */
  @graphWrite
  async deleteEdgeWithGuard(opts: {
    edgeId: string;
    reason: string;
    by?: string;
  }): Promise<{ edgeId: string; kind: string; relationType: string; weight: number }> {
    const reason = opts.reason.trim().slice(0, 120);
    if (!reason) throw new Error('deleteEdgeWithGuard: reason 必填');
    const by = opts.by ?? 'manual';
    const edge = await this.store.getEdge(opts.edgeId);
    if (!edge) throw new Error(`deleteEdgeWithGuard: edge ${opts.edgeId} 不存在`);
    const rt = String((edge as { relationType?: string }).relationType ?? '');
    if (isAliasMarkerEdge(edge)) {
      throw new Error('alias 边（is-alias-of）禁止删除——会破坏别名合并。请由 owner 用指令 relation cleanup 删。');
    }
    if (edge.weight >= 0.8) {
      throw new Error(`边权重 ${edge.weight.toFixed(2)} ≥ 0.8（强边保护）。请先用 correctEdge weaken 衰减。`);
    }
    this.assertEdgeEvidence(edge);
    await this.store.deleteEdge(opts.edgeId);
    this.logger.warn(
      `[user-relation][AUDIT] deleteEdge id=${opts.edgeId} kind=${edge.kind} relationType=${rt} weight=${edge.weight} by=${by} reason="${reason}"`,
    );
    return { edgeId: opts.edgeId, kind: edge.kind, relationType: rt, weight: edge.weight };
  }

  /**
   * 物理合并：把 aliasIds 全部并入 canonicalId，并物理删除 aliasIds。
   * 仅支持 event / entity（人物不合并）。两次合并之间让出（见 timeSlice）；停用、停机时停在两个之间、抛错写明并完了哪几个，
   * 并完的留着
   */
  async mergeNodes(opts: {
    kind: 'event' | 'entity';
    canonicalId: string;
    aliasIds: string[];
    reason: string;
    by?: string;
  }): Promise<{
    canonicalId: string;
    mergedAliasIds: string[];
    totalEdgesRewritten: number;
    totalEdgesMerged: number;
    totalEdgesDeleted: number;
  }> {
    return this.withGraph(async () => {
      const reason = opts.reason.trim().slice(0, 120);
      if (!reason) throw new Error('mergeNodes: reason 必填');
      const by = opts.by ?? 'manual';
      const aliasIds = Array.from(new Set(opts.aliasIds)).filter(id => id && id !== opts.canonicalId);
      if (aliasIds.length === 0) throw new Error('mergeNodes: aliasIds 至少 1 个且不可等于 canonicalId');

      // 校验 canonical 存在
      const canonical =
        opts.kind === 'event'
          ? await this.store.getEvent(opts.canonicalId)
          : await this.store.getEntity(opts.canonicalId);
      if (!canonical) throw new Error(`mergeNodes: canonical ${opts.kind} ${opts.canonicalId} 不存在`);

      let totalEdgesRewritten = 0;
      let totalEdgesMerged = 0;
      let totalEdgesDeleted = 0;
      const mergedAliasIds: string[] = [];
      let left: string[] = [];

      const breathe = timeSlice(undefined);
      for (const [i, aliasId] of aliasIds.entries()) {
        await breathe();
        if (this.signal?.aborted) {
          left = aliasIds.slice(i);
          break;
        }
        // alias 节点也要存在 & 与 canonical 同类
        const aliasNode =
          opts.kind === 'event' ? await this.store.getEvent(aliasId) : await this.store.getEntity(aliasId);
        if (!aliasNode) {
          this.logger.warn(`[user-relation] mergeNodes 跳过不存在的 alias ${aliasId}`);
          continue;
        }
        // 不做删除保护（合并是「保留语义」而非「丢失」），但仍记审计
        const r = await this.mergeAlias({ aliasId, canonicalId: opts.canonicalId, kind: opts.kind });
        totalEdgesRewritten += r.edgesRewritten;
        totalEdgesMerged += r.edgesMerged;
        totalEdgesDeleted += r.edgesDeleted;

        if (!r.aliasDeleted) continue;
        mergedAliasIds.push(aliasId);
      }

      this.logger.warn(
        `[user-relation][AUDIT] mergeNodes kind=${opts.kind} canonical=${opts.canonicalId} aliases=[${mergedAliasIds.join(',')}] by=${by} reason="${reason}" edges(rewritten=${totalEdgesRewritten} merged=${totalEdgesMerged} deleted=${totalEdgesDeleted})`,
      );
      if (left.length > 0)
        throw new Error(`插件正在停用，没合并完：已并入的 [${mergedAliasIds.join(',')}]，还没并的 [${left.join(',')}]`);
      return {
        canonicalId: opts.canonicalId,
        mergedAliasIds,
        totalEdgesRewritten,
        totalEdgesMerged,
        totalEdgesDeleted,
      };
    });
  }

  /**
   * 修改 entity 的 kind（topic/place/thing/work）。轻量操作，仅写入字段 + audit。
   * 不变更 id，所有引用边 0 风险。
   */
  @graphWrite
  async changeEntityKind(opts: {
    entityId: string;
    newKind: EntityKind;
    reason: string;
    by?: string;
  }): Promise<{ entityId: string; from: EntityKind; to: EntityKind }> {
    const reason = opts.reason.trim().slice(0, 120);
    if (!reason) throw new Error('changeEntityKind: reason 必填');
    const by = opts.by ?? 'manual';
    const node = await this.store.getEntity(opts.entityId);
    if (!node) throw new Error(`changeEntityKind: entity ${opts.entityId} 不存在`);
    const from = node.entityKind;
    if (from === opts.newKind) return { entityId: opts.entityId, from, to: opts.newKind };
    await this.store.upsertEntity({ ...node, entityKind: opts.newKind, ...restartDecay() });
    this.logger.warn(
      `[user-relation][AUDIT] changeEntityKind id=${opts.entityId} name="${node.name}" ${from}→${opts.newKind} by=${by} reason="${reason}"`,
    );
    return { entityId: opts.entityId, from, to: opts.newKind };
  }

  /**
   * 从 entity 的 aliases[] 中剥离一个错误绑定的别名（轻量纠错）。
   *
   * 使用场景：consolidate 把一个不该并入 canonical 的别名错误合并了，
   * 导致 canonical 的 aliases 里出现了一个本不属于它的名字（如把母概念错并入子概念，
   * 母概念的名字残留为子概念的 alias）。本方法只把该名字从 aliases 中移除——
   * **不会**重建出当初被合并掉的 entity 节点（那个节点已被物理删除，证据已迁移）。
   * 之后 extractor 在新对话中再次看到该名字时，会自然地新建一个新 entity 节点。
   *
   * 不变更：name / 边 / evidence / nameHistory（不动 nameHistory：renameNode 才追写）。
   * 别名匹配按 trim 后字符串等价（不区分大小写不在此处处理；如有需要由调用方先归一）。
   */
  @graphWrite
  async splitAlias(opts: {
    entityId: string;
    aliasName: string;
    reason: string;
    by?: string;
  }): Promise<{ entityId: string; removed: string; remainingAliases: string[] }> {
    const reason = opts.reason.trim().slice(0, 120);
    if (!reason) throw new Error('splitAlias: reason 必填');
    const aliasName = opts.aliasName.trim();
    if (!aliasName) throw new Error('splitAlias: aliasName 不能为空');
    const by = opts.by ?? 'manual';
    const node = await this.store.getEntity(opts.entityId);
    if (!node) throw new Error(`splitAlias: entity ${opts.entityId} 不存在`);
    if (aliasName === node.name.trim()) {
      throw new Error(`splitAlias: aliasName「${aliasName}」与 entity.name 相同；如需改名请用 renameNode`);
    }
    const current = node.aliases ?? [];
    const target = current.find(a => a.trim() === aliasName);
    if (!target) {
      throw new Error(
        `splitAlias: aliasName「${aliasName}」不在 entity「${node.name}」的 aliases 中（现有：${current.join(', ') || '无'}）`,
      );
    }
    const remaining = current.filter(a => a !== target);
    await this.store.upsertEntity({ ...node, aliases: remaining, ...restartDecay() });
    this.logger.warn(
      `[user-relation][AUDIT] splitAlias id=${opts.entityId} name="${node.name}" removed="${target}" by=${by} reason="${reason}" remaining=${remaining.length}`,
    );
    return { entityId: opts.entityId, removed: target, remainingAliases: remaining };
  }

  /**
   * 计算单个节点的「综合活跃度评分 + 排名 + 分级」，供 agent 快速判断节点份量。
   *
   * 返回字段语义：
   *   - compositeScore: 0..1 综合分（pagerank 0.4 + edgeWeight 0.3 + recency 0.2 + degree 0.1）
   *   - tier: 'core' | 'active' | 'normal' | 'edge'，绝对分 + 同 kind 百分位双门槛分级
   *   - rankInKind / rankInGlobal: 'k/N' 字符串，按 compositeScore 降序，1=最高
   *   - percentileInKind / percentileInGlobal: 0..1，0.95=前 5%，越大越中心
   *   - pagerankFresh: false=节点从未参与过 PR 计算（lastPageRankAt=0），pagerank=0 不代表"边缘"
   *   - 其它字段：相关邻居计数 / 入边权 / pagerank 快照 / evidence 数 / 距上次强化天数
   *
   * 全图统计后按综合分排序一次，同类排名沿用该顺序。
   */
  computeNodeScore(
    nodeId: string,
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    snap: RelationGraphSnapshot,
  ):
    | (NodeScore & {
        tier: 'core' | 'active' | 'normal' | 'edge';
        rankInKind: string;
        rankInGlobal: string;
        percentileInKind: number;
        percentileInGlobal: number;
      })
    | null {
    const index = nodeScoreIndex(snap);
    const target = this._computeSingleNodeScore(nodeId, index);
    if (!target) return null;

    // 全图排名：对每个节点算一次 compositeScore 并按 kind/全局排序。
    const allScores = this._scoreAllNodes(snap, index);
    allScores.sort((a, b) => b.score - a.score);
    const sameKind = allScores.filter(s => s.kind === target.kind);
    const rankK = sameKind.findIndex(s => s.id === nodeId) + 1;
    const rankG = allScores.findIndex(s => s.id === nodeId) + 1;
    const percentileInKind =
      sameKind.length > 1 ? Number(((sameKind.length - rankK) / (sameKind.length - 1)).toFixed(4)) : 1;
    const percentileInGlobal =
      allScores.length > 1 ? Number(((allScores.length - rankG) / (allScores.length - 1)).toFixed(4)) : 1;
    const tier = scoreToTier(target.compositeScore, percentileInKind);

    return {
      ...target,
      tier,
      rankInKind: `${rankK}/${sameKind.length}`,
      rankInGlobal: `${rankG}/${allScores.length}`,
      percentileInKind,
      percentileInGlobal,
    };
  }

  /**
   * 内部：对全图每个节点（人 / 事件 / 实体）各算一次 compositeScore（不含排名）。
   * computeNodeScore 用全图得分计算排名和百分位。
   */
  _scoreAllNodes(snap: RelationGraphSnapshot, index: ReturnType<typeof nodeScoreIndex>) {
    const all: Array<{ id: string; kind: NodeKind; score: number }> = [];
    const add = (nodes: { id: string }[], kind: NodeKind) => {
      for (const { id } of nodes)
        all.push({ id, kind, score: this._computeSingleNodeScore(id, index)!.compositeScore });
    };
    add(snap.persons, 'person');
    add(snap.events, 'event');
    add(snap.entities, 'entity');
    return all;
  }

  /**
   * 内部：单节点综合分计算（不含排名）。computeNodeScore、_scoreAllNodes 与 consolidate 宽召回复用。
   */
  _computeSingleNodeScore(nodeId: string, { nodes, edges }: ReturnType<typeof nodeScoreIndex>): NodeScore | null {
    let kind: NodeKind;
    let name: string;
    let evidenceCount: number;
    let lastReinforcedAt: number;
    let pagerank: number;
    let pagerankAt: number;

    const person = nodes.person.get(nodeId);
    if (person) {
      kind = 'person';
      name = person.displayName ?? person.id;
      evidenceCount = 0;
      lastReinforcedAt = person.lastSeenAt;
      pagerank = person.lastPageRank ?? 0;
      pagerankAt = person.lastPageRankAt ?? 0;
    } else {
      const event = nodes.event.get(nodeId);
      const node = event ?? nodes.entity.get(nodeId);
      if (!node) return null;
      kind = event ? 'event' : 'entity';
      name = nodeName(node);
      evidenceCount = countEvidence(node.evidence);
      lastReinforcedAt = node.lastReinforcedAt;
      pagerank = node.lastPageRank ?? 0;
      pagerankAt = node.lastPageRankAt ?? 0;
    }

    const peopleSet = new Set<string>();
    const eventSet = new Set<string>();
    const entitySet = new Set<string>();
    let maxIncomingEdgeWeight = 0;
    let sumIncomingEdgeWeight = 0;
    let inEdgeCount = 0;

    for (const e of edges.get(nodeId) ?? []) {
      const ends = getEdgeOtherEnd(e, nodeId);
      if (!ends) continue;
      const { otherId, otherKind, isIncoming } = ends;
      if (!otherId || otherId === nodeId) continue;
      if (otherKind === 'person') peopleSet.add(otherId);
      else if (otherKind === 'event') eventSet.add(otherId);
      else entitySet.add(otherId);
      if (isIncoming) {
        const w = e.weight;
        if (w > maxIncomingEdgeWeight) maxIncomingEdgeWeight = w;
        sumIncomingEdgeWeight += w;
        inEdgeCount++;
      }
    }

    const avgIncomingEdgeWeight = inEdgeCount > 0 ? sumIncomingEdgeWeight / inEdgeCount : 0;
    const totalDegree = peopleSet.size + eventSet.size + entitySet.size;
    const daysSinceLastReinforced = lastReinforcedAt
      ? Math.max(0, (Date.now() - lastReinforcedAt) / 86400_000)
      : Number.POSITIVE_INFINITY;
    const prNorm = Math.min(1, pagerank * 10);
    const wNorm = Math.min(1, maxIncomingEdgeWeight);
    const recency = Number.isFinite(daysSinceLastReinforced) ? Math.exp(-daysSinceLastReinforced / 30) : 0;
    const degreeNorm = Math.min(1, totalDegree / 20);
    const compositeScore = Math.min(1, prNorm * 0.4 + wNorm * 0.3 + recency * 0.2 + degreeNorm * 0.1);

    return {
      nodeId,
      kind,
      name,
      relatedPeople: peopleSet.size,
      relatedEvents: eventSet.size,
      relatedEntities: entitySet.size,
      maxIncomingEdgeWeight: Number(maxIncomingEdgeWeight.toFixed(4)),
      avgIncomingEdgeWeight: Number(avgIncomingEdgeWeight.toFixed(4)),
      pagerank: Number(pagerank.toFixed(6)),
      pagerankFresh: pagerankAt > 0,
      evidenceCount,
      daysSinceLastReinforced: Number.isFinite(daysSinceLastReinforced)
        ? Number(daysSinceLastReinforced.toFixed(1))
        : -1,
      compositeScore: Number(compositeScore.toFixed(4)),
    };
  }

  /**
   * 计算节点的「邻居剖面」：返回每类邻居 (人/事件/实体) 的 **总数 + 前 5 名 {name, weight}**。
   * 用于 consolidate verifyAliasPair / verifyEventPair 给 LLM 提供更丰富的邻居证据。
   *
   * - weight 取节点对之间所有边的 weight 之和（同一人可同时是事件的 initiator 和 reporter）
   * - 排序：weight 倒序；同权按 name 升序保证可复现
   * - 名字截断到 24 字以控制 prompt 体积
   * - 邻居列表中，人物写成「名字(账号)」，缺少名字时显示编号；事件和实体缺少名字时跳过
   */
  _computeNeighborProfile(nodeId: string, snap: RelationGraphSnapshot, nodes: ReturnType<typeof indexNodes>) {
    const { person: personById, event: eventById, entity: entityById } = nodes;

    const peopleAgg = new Map<string, number>();
    const eventAgg = new Map<string, number>();
    const entityAgg = new Map<string, number>();

    for (const e of snap.edges) {
      const ends = getEdgeOtherEnd(e, nodeId);
      if (!ends) continue;
      const { otherId, otherKind } = ends;
      if (!otherId || otherId === nodeId) continue;
      const w = e.weight;
      const bucket = otherKind === 'person' ? peopleAgg : otherKind === 'event' ? eventAgg : entityAgg;
      bucket.set(otherId, (bucket.get(otherId) ?? 0) + w);
    }

    const trim = (s: string | undefined) => (s && s.length > 24 ? `${s.slice(0, 23)}…` : s);
    const toTopK = (
      agg: Map<string, number>,
      nameOf: (id: string) => string | undefined,
    ): Array<{ name: string; weight: number }> => {
      const arr: Array<{ name: string; weight: number }> = [];
      for (const [id, w] of agg.entries()) {
        const n = nameOf(id);
        if (!n) continue;
        arr.push({ name: n, weight: Number(w.toFixed(2)) });
      }
      arr.sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.name.localeCompare(b.name)));
      return arr.slice(0, 5);
    };

    return {
      peopleCount: peopleAgg.size,
      eventCount: eventAgg.size,
      entityCount: entityAgg.size,
      topPeople: toTopK(peopleAgg, id => {
        const person = personById.get(id);
        return getSenderLabel(trim(person?.displayName), person?.userId) ?? id;
      }),
      topEvents: toTopK(eventAgg, id => trim(eventById.get(id)?.title)),
      topEntities: toTopK(entityAgg, id => trim(entityById.get(id)?.name)),
    };
  }

  /**
   * 计算节点的「方向性出入度剖面」：返回 outByType / inByType / dominance / fanIdolHint。
   *
   * 仅统计 **有向的主体边**（person-person / event-event / entity-entity 且 directed=true）。
   * 桥型边（person-event / person-entity / event-entity）按设计天然双向，是"参与"不是"指代"，
   * 不计入此剖面。
   *
   * 返回的 `outByType` 含义：节点作为 from 端发出的边（"我主动指向谁"），按 relationType 分桶；
   * `inByType`：节点作为 to 端接收的边（"谁指向我"）。每个桶含 count / totalWeight / top-K 对端节点。
   *
   * `dominance` 启发式判断：
   * - outTotal - inTotal >= 2 且 outTotal/inTotal >= 1.5 → 'outgoing'（更偏向"主动方"，如典型粉丝/学生）
   * - inTotal - outTotal >= 2 且 inTotal/outTotal >= 1.5 → 'incoming'（更偏向"被指方"，如典型偶像/导师）
   * - 否则 'balanced'
   *
   * `fanIdolHint` 专门拎出 admirer 关系：fansCount = 入度 admirer（多少人 admire 我），
   * idolsCount = 出度 admirer（我 admire 多少人）。verdict 给出粗判。
   */
  computeDirectionalDegree(
    nodeId: string,
    options: {
      topPerType?: number;
      /** 在这张图上算：全图，或这一轮取得到的那部分 */
      graph: RelationGraphSnapshot;
    },
  ): {
    nodeId: string;
    kind: 'person' | 'event' | 'entity';
    name: string;
    outTotal: number;
    inTotal: number;
    outByType: DirectionStats;
    inByType: DirectionStats;
    dominance: 'outgoing' | 'incoming' | 'balanced';
    fanIdolHint: { fansCount: number; idolsCount: number; verdict: 'idol-leaning' | 'fan-leaning' | 'mutual' | 'none' };
  } | null {
    const topPerType = Math.max(1, Math.min(20, options.topPerType ?? 5));
    const snap = options.graph;

    let kind: 'person' | 'event' | 'entity' | null = null;
    let name = '';
    const person = snap.persons.find(p => p.id === nodeId);
    if (person) {
      kind = 'person';
      name = person.displayName ?? person.id;
    } else {
      const ev = snap.events.find(e => e.id === nodeId);
      if (ev) {
        kind = 'event';
        name = ev.title;
      } else {
        const ent = snap.entities.find(e => e.id === nodeId);
        if (ent) {
          kind = 'entity';
          name = ent.name;
        }
      }
    }
    if (!kind) return null;

    const neighborOf = (id: string): { kind: NodeKind; otherName: string } | undefined => {
      if (id.includes(':')) {
        const person = snap.persons.find(p => p.id === id);
        return person && { kind: 'person', otherName: person.displayName ?? id };
      }
      const event = snap.events.find(e => e.id === id);
      if (event) return { kind: 'event', otherName: event.title };
      const entity = snap.entities.find(e => e.id === id);
      return entity && { kind: 'entity', otherName: entity.name };
    };

    type Bucket = Map<string, { totalWeight: number; items: Array<{ otherId: string; weight: number }> }>;
    const outBuckets: Bucket = new Map();
    const inBuckets: Bucket = new Map();

    const add = (bucket: Bucket, relType: string, otherId: string, weight: number): void => {
      let b = bucket.get(relType);
      if (!b) {
        b = { totalWeight: 0, items: [] };
        bucket.set(relType, b);
      }
      b.totalWeight += weight;
      b.items.push({ otherId, weight });
    };

    for (const e of snap.edges) {
      if (!('directed' in e) || !e.directed || e.kind === 'event-entity') continue;
      const other = getEdgeOtherEnd(e, nodeId);
      if (other) add(other.isIncoming ? inBuckets : outBuckets, e.relationType, other.otherId, e.weight);
    }

    const serialize = (bucket: Bucket): DirectionStats => {
      const out: DirectionStats = {};
      for (const [relType, b] of bucket) {
        const sorted = b.items.sort((a, c) => c.weight - a.weight).slice(0, topPerType);
        out[relType] = {
          count: b.items.length,
          totalWeight: Number(b.totalWeight.toFixed(4)),
          top: sorted.flatMap(({ otherId, weight }) => {
            const neighbor = neighborOf(otherId);
            return neighbor
              ? [{ otherId, otherName: neighbor.otherName, weight: Number(weight.toFixed(4)), kind: neighbor.kind }]
              : [];
          }),
        };
      }
      return out;
    };

    let outTotal = 0;
    let inTotal = 0;
    for (const b of outBuckets.values()) outTotal += b.items.length;
    for (const b of inBuckets.values()) inTotal += b.items.length;

    let dominance: 'outgoing' | 'incoming' | 'balanced' = 'balanced';
    if (outTotal - inTotal >= 2 && outTotal >= 1.5 * Math.max(1, inTotal)) dominance = 'outgoing';
    else if (inTotal - outTotal >= 2 && inTotal >= 1.5 * Math.max(1, outTotal)) dominance = 'incoming';

    const fansCount = inBuckets.get('admirer')?.items.length ?? 0;
    const idolsCount = outBuckets.get('admirer')?.items.length ?? 0;
    let verdict: 'idol-leaning' | 'fan-leaning' | 'mutual' | 'none';
    if (fansCount === 0 && idolsCount === 0) verdict = 'none';
    else if (fansCount >= idolsCount + 2) verdict = 'idol-leaning';
    else if (idolsCount >= fansCount + 2) verdict = 'fan-leaning';
    else verdict = 'mutual';

    return {
      nodeId,
      kind,
      name,
      outTotal,
      inTotal,
      outByType: serialize(outBuckets),
      inByType: serialize(inBuckets),
      dominance,
      fanIdolHint: { fansCount, idolsCount, verdict },
    };
  }

  /**
   * 同社群活跃成员：读 snap 里节点上的社群标签与 PageRank（全图上的由 evictByQuota 写入，未跑过则返回空；取一部分图时由
   * withRanks 在这部分上现算）。
   *
   * 用途：关系图注入 / agent 工具——「跟 X 同一个圈子的高活跃成员是谁」。
   *
   * - personId 必须是 `<platform>:<userId>` 完整 ID；
   * - 仅返回 person 类型的同社群成员（事件/实体也有 communityId 但用户视角无意义）；
   * - 按 lastPageRank desc 排序，截断到 limit；
   * - 自己不会出现在结果里；
   * - 如果 personId 没有 communityId（节点太新或从未跑过 evict）→ communitySize=0、peers=[]。
   */
  getCommunityPeers(
    personId: string,
    /** 在这张图上找：全图，或这一轮取得到的那部分 */
    snap: RelationGraphSnapshot,
    limit = 5,
  ): {
    personId: string;
    communityId: string | null;
    communitySize: number;
    peers: Array<{ id: string; displayName: string; pagerank: number; communityId: string }>;
  } {
    const me = snap.persons.find(p => p.id === personId);
    if (!me?.communityId) {
      return { personId, communityId: me?.communityId ?? null, communitySize: 0, peers: [] };
    }
    const cid = me.communityId;
    const same = snap.persons.filter(p => p.communityId === cid && p.id !== personId);
    same.sort((a, b) => (b.lastPageRank ?? 0) - (a.lastPageRank ?? 0));
    const peers = (limit >= same.length ? same : same.slice(0, Math.max(1, limit))).map(p => ({
      id: p.id,
      displayName: p.displayName ?? p.id,
      pagerank: Number((p.lastPageRank ?? 0).toFixed(6)),
      communityId: cid,
    }));
    // communitySize 含自己
    return { personId, communityId: cid, communitySize: same.length + 1, peers };
  }

  /**
   * 两人是否同社群 + 各自社群信息（agent 工具 community_bridge 用）。
   *
   * 不算路径——find_path 已有同等能力，重复实现徒增维护。
   */
  getCommunityBridge(
    personAId: string,
    personBId: string,
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    snap: RelationGraphSnapshot,
  ): {
    a: { id: string; displayName: string; communityId: string | null; communitySize: number };
    b: { id: string; displayName: string; communityId: string | null; communitySize: number };
    sameCommunity: boolean;
  } {
    const pa = snap.persons.find(p => p.id === personAId);
    const pb = snap.persons.find(p => p.id === personBId);
    const sizeOf = (cid: string | null | undefined): number => {
      if (!cid) return 0;
      return snap.persons.filter(p => p.communityId === cid).length;
    };
    return {
      a: {
        id: personAId,
        displayName: pa?.displayName ?? personAId,
        communityId: pa?.communityId ?? null,
        communitySize: sizeOf(pa?.communityId),
      },
      b: {
        id: personBId,
        displayName: pb?.displayName ?? personBId,
        communityId: pb?.communityId ?? null,
        communitySize: sizeOf(pb?.communityId),
      },
      sameCommunity: !!pa?.communityId && pa.communityId === pb?.communityId,
    };
  }

  /**
   * 社群概览：按 community 分组，每组列 top 成员/话题/事件，再算 modularity Q 和"桥梁人"。
   *
   * 设计要点：
   * - `algorithm` 不传默认实时跑一遍 Louvain；传 'leiden' 跑 Leiden-lite；传 'slpa' 跑 SLPA（原生重叠）。
   *   **不读节点上的 communityId 缓存**，保证每次调用结果与当前快照严格一致（即使 evictByQuota 还没跑）。
   * - `sessionScope` 是**后过滤**：先在给的整张图上跑社群算法（保证社群划分准确），再只统计 evidence 含该 scope
   *   的节点，避免把"跨群关系"切断。
   * - 每个节点的**分组归属**始终按"主社群"（memberships[0].id，即 SLPA 下 weight 最高的 label）；
   *   保持 topMembers/Topics/Events 语义清晰，避免一个节点在多社群重复出现稀释 LLM 注意力。
   * - `topN`：每个社群展示的成员/话题/事件条数。默认动态：log2 自适应。传 0 = 不限。
   * - `bridges`：跨社群联系最广的 top-K person。`communityWeights` 给出按"外社群"（邻居所属、但不在该 person
   *   自身**任一**社群隶属里的社群，SLPA 下自然把跨群人物的多归属考虑进去）分组的邻居边权累计
   *   （边越重 / 邻居越多 → weight 越大），供 LLM 判断该桥梁人物的跨群强度分布。
   *
   * Q（modularity）值粗判：Q > 0.3 = 圈子分明；0.1 ~ 0.3 = 一般；< 0.1 = 接近随机划分。
   * SLPA 下 Q 用"主社群"作为硬划分近似计算，仅作参考——重叠社区没有标准 modularity 定义。
   */
  getCommunityOverview(opts: {
    sessionScope?: string;
    /** 0 = 不限 */
    topN?: number;
    /** 不传则跑 louvain；可临时切 leiden 或 slpa */
    algorithm?: 'louvain' | 'leiden' | 'slpa';
    /**
     * Louvain/Leiden 分辨率 γ：默认 1.0（标准模块度）。
     * - γ > 1：划得更细 → 社群数变多、单社群更小
     * - γ < 1：划得更粗 → 社群数变少、单社群更大
     * 常用范围 0.5 ~ 3.0。超出 [0.01, 100] 会被夹紧。
     * **SLPA 不使用该参数**（SLPA 的粒度由阈值 r 控制，本服务暂不暴露）。
     *
     * 传 `'auto'` 启用图规模自适应（推荐）：γ = clamp(0.6, 2.5, 0.5 + log10(n / 30))。
     * 详见 `computeAdaptiveResolution`。不传时为 1.0。
     */
    resolution?: number | 'auto';
    /** 在这张图上算：全图，或这一轮取得到的那部分 */
    graph: RelationGraphSnapshot;
  }): {
    algorithm: 'louvain' | 'leiden' | 'slpa';
    /**
     * 本次实际生效的 γ。SLPA 下为 `null`（不使用）。
     * `resolutionMode='auto'` 时为 `computeAdaptiveResolution(snap)` 的输出；
     * `'explicit'` 时为规整后的数值，`'default'` 时为 1.0。
     */
    effectiveResolution: number | null;
    resolutionMode: 'auto' | 'explicit' | 'default';
    numCommunities: number;
    /** SLPA 下基于主社群的硬划分近似 modularity，仅供参考。 */
    modularity: number;
    totalPersonsInScope: number;
    totalEventsInScope: number;
    totalEntitiesInScope: number;
    communities: Array<{
      communityId: string;
      size: number;
      topMembers: Array<{ id: string; displayName: string; pagerank: number }>;
      topTopics: Array<{ id: string; name: string; pagerank: number }>;
      topEvents: Array<{ id: string; title: string; weight: number; sessionScope: string }>;
    }>;
    bridges: CommunityBridge[];
  } {
    const snap = opts.graph;
    const alg: 'louvain' | 'leiden' | 'slpa' = opts.algorithm ?? 'louvain';
    const resolutionMode: 'auto' | 'explicit' | 'default' =
      opts.resolution === 'auto' ? 'auto' : opts.resolution !== undefined ? 'explicit' : 'default';
    const { memberships, primary, effectiveResolution } = discoverCommunities(snap, alg, opts.resolution);
    const modularity = computeModularity(snap, primary);

    // topN：传 0 不限，传别的数截到 1 至 2000，不传时按规模取 log2 自适应（至少 3）
    const rawTopN = opts.topN;
    const useAdaptive = rawTopN === undefined;
    const fixedCap =
      rawTopN === 0
        ? Number.MAX_SAFE_INTEGER
        : rawTopN !== undefined
          ? Math.max(1, Math.min(rawTopN, 2000))
          : Number.MAX_SAFE_INTEGER;
    const adaptiveTopN = (size: number) => Math.max(3, Math.ceil(Math.log2(Math.max(size, 1) + 1)));

    // sessionScope 后过滤
    const scope = opts.sessionScope;
    const eventsInScope = scope ? snap.events.filter(ev => ev.sessionScope === scope) : snap.events;
    const entitiesInScope = scope
      ? snap.entities.filter(en => en.evidence.some(e => e.sessionId === scope))
      : snap.entities;
    let personsInScope: typeof snap.persons;
    if (!scope) {
      personsInScope = snap.persons;
    } else {
      const scopeEventIds = new Set(eventsInScope.map(e => e.id));
      const scopePersonIds = new Set<string>();
      for (const e of snap.edges) {
        if (e.kind === 'person-event' && scopeEventIds.has(e.toEventId)) {
          scopePersonIds.add(e.fromPersonId);
        }
      }
      personsInScope = snap.persons.filter(p => scopePersonIds.has(p.id));
    }
    // 按 community 分组（用 primary 主社群，避免一节点重复列在多社群）
    const personsByCom = new Map<string, typeof personsInScope>();
    const eventsByCom = new Map<string, typeof eventsInScope>();
    const entitiesByCom = new Map<string, typeof entitiesInScope>();
    for (const p of personsInScope) {
      const c = primary.get(p.id);
      if (!c) continue;
      if (!personsByCom.has(c)) personsByCom.set(c, []);
      personsByCom.get(c)!.push(p);
    }
    for (const ev of eventsInScope) {
      const c = primary.get(ev.id);
      if (!c) continue;
      if (!eventsByCom.has(c)) eventsByCom.set(c, []);
      eventsByCom.get(c)!.push(ev);
    }
    for (const en of entitiesInScope) {
      const c = primary.get(en.id);
      if (!c) continue;
      if (!entitiesByCom.has(c)) entitiesByCom.set(c, []);
      entitiesByCom.get(c)!.push(en);
    }

    const allCommunityIds = Array.from(
      new Set<string>([...personsByCom.keys(), ...eventsByCom.keys(), ...entitiesByCom.keys()]),
    );
    allCommunityIds.sort((a, b) => (personsByCom.get(b)?.length ?? 0) - (personsByCom.get(a)?.length ?? 0));

    const communities = allCommunityIds.map(cid => {
      const members = (personsByCom.get(cid) ?? []).sort((a, b) => (b.lastPageRank ?? 0) - (a.lastPageRank ?? 0));
      const topics = (entitiesByCom.get(cid) ?? []).sort((a, b) => (b.lastPageRank ?? 0) - (a.lastPageRank ?? 0));
      const events = (eventsByCom.get(cid) ?? []).sort((a, b) => b.weight - a.weight);
      const comTotal = members.length + topics.length + events.length;
      const perComTopN = useAdaptive ? adaptiveTopN(comTotal) : fixedCap;
      return {
        communityId: cid,
        size: members.length,
        topMembers: members.slice(0, perComTopN).map(p => ({
          id: p.id,
          displayName: p.displayName ?? p.id,
          pagerank: Number((p.lastPageRank ?? 0).toFixed(6)),
        })),
        topTopics: topics.slice(0, perComTopN).map(en => ({
          id: en.id,
          name: en.name,
          pagerank: Number((en.lastPageRank ?? 0).toFixed(6)),
        })),
        topEvents: events.slice(0, perComTopN).map(ev => ({
          id: ev.id,
          title: ev.title,
          weight: Number(ev.weight.toFixed(4)),
          sessionScope: ev.sessionScope,
        })),
      };
    });

    // 每个人按对方的社群累计边权，最后排除自己的所有社群。
    const scores = new Map<string, Map<string, number>>();
    const scoresOf = (id: string) => {
      let weights = scores.get(id);
      if (!weights) {
        weights = new Map();
        scores.set(id, weights);
      }
      return weights;
    };
    const addDirect = (from: string, to: string, w: number) => {
      const weights = scoresOf(from);
      for (const m of memberships.get(to) ?? []) {
        weights.set(m.id, (weights.get(m.id) ?? 0) + w * m.weight);
      }
    };
    const personsByEvent = new Map<string, Array<{ id: string; w: number }>>();
    const personsByEntity = new Map<string, Array<{ id: string; w: number }>>();
    for (const e of snap.edges) {
      const w = Math.max(e.weight, 0.05);
      if (e.kind === 'person-person') {
        addDirect(e.fromPersonId, e.toPersonId, w);
        addDirect(e.toPersonId, e.fromPersonId, w);
      } else if (e.kind === 'person-event' || e.kind === 'person-entity') {
        const index = e.kind === 'person-event' ? personsByEvent : personsByEntity;
        const group = edgeEndpoints(e)[1];
        const arr = index.get(group) ?? [];
        arr.push({ id: e.fromPersonId, w });
        index.set(group, arr);
      }
    }
    for (const index of [personsByEvent, personsByEntity]) {
      for (const group of index.values()) {
        if (group.every(p => p.id === group[0].id)) continue;
        const sums = new Map<string, { prefix: number; remaining: number }>();
        for (const p of group) {
          scoresOf(p.id); // 同分按人物在组内的出现顺序排列
          for (const m of memberships.get(p.id) ?? []) {
            const sum = sums.get(m.id) ?? { prefix: 0, remaining: 0 };
            sum.remaining += m.weight;
            sums.set(m.id, sum);
          }
        }
        // 按边权升序，前面各项的较小值是对方边权，余下各项的较小值都是自己的边权。
        for (const { id, w } of group.sort((a, b) => a.w - b.w)) {
          const weights = scores.get(id)!;
          for (const [cid, sum] of sums) {
            weights.set(cid, (weights.get(cid) ?? 0) + sum.prefix + w * sum.remaining);
          }
          for (const m of memberships.get(id) ?? []) {
            const sum = sums.get(m.id)!;
            sum.prefix += w * m.weight;
            sum.remaining -= m.weight;
          }
        }
      }
    }

    const personById = new Map(personsInScope.map(p => [p.id, p]));
    const bridgeArr: CommunityBridge[] = [];
    for (const [pid, weightByCom] of scores) {
      const p = personById.get(pid);
      if (!p) continue;
      const myList = memberships.get(pid)!;
      for (const m of myList) weightByCom.delete(m.id);
      if (weightByCom.size === 0) continue;
      const communityWeights = [...weightByCom.entries()]
        .map(([communityId, weight]) => ({ communityId, weight: Number(weight.toFixed(4)) }))
        .sort((a, b) => b.weight - a.weight);
      bridgeArr.push({
        id: pid,
        displayName: p.displayName ?? pid,
        communityId: myList[0].id,
        communityMemberships: myList,
        communityWeights,
      });
    }
    // 按"跨群总权重"降序排（不再只看 degree 数量，权重更能反映强度）
    bridgeArr.sort((a, b) => {
      const sa = a.communityWeights.reduce((s, w) => s + w.weight, 0);
      const sb = b.communityWeights.reduce((s, w) => s + w.weight, 0);
      return sb - sa;
    });

    const bridgesTopN = useAdaptive ? adaptiveTopN(personsInScope.length) : fixedCap;

    return {
      algorithm: alg,
      effectiveResolution,
      resolutionMode,
      numCommunities: allCommunityIds.length,
      modularity: Number(modularity.toFixed(4)),
      totalPersonsInScope: personsInScope.length,
      totalEventsInScope: eventsInScope.length,
      totalEntitiesInScope: entitiesInScope.length,
      communities,
      bridges: bridgeArr.slice(0, bridgesTopN),
    };
  }
}

/**
 * compositeScore + 同 kind 百分位双门槛分级。绝对分给"够亮"的小图节点保底，
 * 百分位给"大图但绝对分都低"的相对核心节点保底。
 */
function scoreToTier(score: number, percentile: number): 'core' | 'active' | 'normal' | 'edge' {
  if (score >= 0.6 || percentile >= 0.9) return 'core';
  if (score >= 0.4 || percentile >= 0.7) return 'active';
  if (score >= 0.2 || percentile >= 0.4) return 'normal';
  return 'edge';
}
