/**
 * RelationStore —— 基于 MemoryService.saveMetadata 抽象的关系图存储层。
 *
 * **复用现有存储抽象的理由**：
 * - MemoryService 已统一不同后端（sqlite/mongodb/inmemory）的 KV metadata API；
 * - 用户配置 mongodb 时，关系数据会和 messages 一起落到 mongodb，无需新表/迁移；
 *
 * **Key schema**（同一 namespace 内）：
 * - `person:{platform}:{userId}` → PersonNode
 * - `event:{uuid}`               → EventNode
 * - `entity:{uuid}`              → EntityNode
 * - `edge:{uuid}`                → RelationEdge
 *
 * listMetadata(namespace) 返回所有条目，按 key 前缀分类即可。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { clearMetadataNamespaces, type MemoryService, type MetadataEntry, type MetadataOp } from '@aalis/api-memory';
import type { Logger, ServiceSelection } from '@aalis/core';
import { identityKey } from '@aalis/schema-message';
import type { EntityNode, EventNode, PersonNode, RelationEdge, RelationGraphSnapshot } from './types.js';

import {
  EntityKinds,
  EventCategories,
  PersonEventRoles,
  PersonHierarchyValues,
  RecommendedPersonEntityRoles,
  Sentiments,
} from './types.js';
import { EDGE_ENDPOINT_KINDS, edgeEndpoints, edgeReferences, type NodeKind, pairKeyOf, stringList } from './utils.js';
export const RELATION_NAMESPACE = 'user-relation';
/**
 * embedding 向量的独立命名空间（2026-08 OOM 事故后拆出）。
 *
 * 向量只有 consolidate 的相似度召回用，却曾内嵌在节点文档里——每次 loadAll 都把
 * 全部 4096 维向量加载成 JS 装箱数组（每条 ~96KB），快照被并发持有 20+ 份时堆里
 * 全是向量（实测 1.8GB，进程 OOM）。拆到独立命名空间后 loadAll 永不触碰向量，
 * 只有按需的 getVector 逐条取。节点上保留 embeddingHash（短字符串）做失效判断。
 * 历史内嵌文档无需迁移：读出口一律剥离（stripInlineVector），召回真用到某节点的
 * 向量时经「hash 命中但库中无」的自愈路径重算入库，未被用到的节点永远不需要向量。
 */
export const RELATION_VECTOR_NAMESPACE = 'user-relation-vec';

const PERSON_PREFIX = 'person:';
const EVENT_PREFIX = 'event:';
const ENTITY_PREFIX = 'entity:';
const EDGE_PREFIX = 'edge:';
const prefixes = [PERSON_PREFIX, EVENT_PREFIX, ENTITY_PREFIX, EDGE_PREFIX];
const MERGE_REJECT_PREFIX = 'merge-reject:';

/** key 编码 / 解码 */
export function personKey(platform: string, userId: string): string {
  return `${PERSON_PREFIX}${identityKey(platform, userId)}`;
}
export function eventKey(eventId: string): string {
  return `${EVENT_PREFIX}${eventId}`;
}
function entityKey(entityId: string): string {
  return `${ENTITY_PREFIX}${entityId}`;
}
export function edgeKey(edgeId: string): string {
  return `${EDGE_PREFIX}${edgeId}`;
}
/** 向量命名空间内的 key：`{kind}:{nodeId}`，与节点 key 同形便于人工对照。 */
function vectorKey(kind: 'entity' | 'event', nodeId: string): string {
  return `${kind}:${nodeId}`;
}
/**
 * mergeReject 持久化缓存的 key：把两端 id 排序，得到对称稳定键。
 * 用于 consolidate LLM 判否的去重缓存：双方的名称、实体的类别与证据都没变时，下次整理不再问模型。衰减回写不影响否决记录。
 *
 * 「是不是同一个」与「是不是从属」（partOf）各记各的：不从属的两个仍可能是同一个，共用一条会让别名核验不再问。
 */
const mergeRejectKey = (aId: string, bId: string, partOf: boolean) =>
  `${MERGE_REJECT_PREFIX}${pairKeyOf(aId, bId)}${partOf ? '|part-of' : ''}`;

/** consolidate LLM 判否（不是同一个，或不从属）的缓存记录。 */
export interface MergeRejectRecord {
  /** 排序后的较小 id */
  aId: string;
  /** 排序后的较大 id */
  bId: string;
  aEvidenceHash: string;
  bEvidenceHash: string;
  /** LLM 给出的理由 */
  reason: string;
  /** 决策时间戳 */
  decidedAt: number;
  /** 决策来源：strict-equiv（严格等价路径）/ wide-recall（宽召回路径）/ hierarchy（层级推断判了不从属） */
  decidedBy: 'strict-equiv' | 'wide-recall' | 'hierarchy';
  /** 决策时节点的种类（entity / event），主要为调试用 */
  kind: 'entity' | 'event';
}

const isText = (v: unknown): v is string => typeof v === 'string';
const optionalText = (v: unknown) => v === undefined || isText(v);

const optionalNumber = (v: unknown) => v === undefined || Number.isFinite(v);
function validHistory(value: unknown, kind: 'weight' | 'name') {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every(
        item =>
          item &&
          Number.isFinite(item.at) &&
          optionalText(item.by) &&
          optionalText(item.reason) &&
          (kind === 'name'
            ? isText(item.from) && isText(item.to)
            : Number.isFinite(item.from) &&
              Number.isFinite(item.to) &&
              (item.action === 'strengthen' || item.action === 'weaken')),
      ))
  );
}

// 同时检查键与内容，避免损坏的编号在下一次读改写时指向其他记录。
function validRecord(prefix: string, key: string, data: Record<string, unknown>): boolean {
  if (!data || !isText(data.id) || !data.id || key !== prefix + data.id) return false;
  if (!Number.isFinite(data.firstSeenAt)) return false;
  if (
    prefix !== EDGE_PREFIX &&
    (!Number.isFinite(data.mentionCount) ||
      !Number.isFinite(data.lastMentionedAt) ||
      !optionalNumber(data.lastPageRank) ||
      !optionalNumber(data.lastPageRankAt) ||
      !optionalText(data.communityId))
  )
    return false;
  if (prefix === PERSON_PREFIX) {
    return (
      isText(data.platform) &&
      isText(data.userId) &&
      data.id === identityKey(data.platform, data.userId) &&
      optionalText(data.displayName) &&
      Number.isFinite(data.lastSeenAt) &&
      optionalNumber(data.nicknameSeenAt)
    );
  }
  if (
    !Number.isFinite(data.weight) ||
    !Number.isFinite(data.lastReinforcedAt) ||
    !optionalNumber(data.decayBase) ||
    !Array.isArray(data.evidence) ||
    !data.evidence.every(
      e =>
        e && isText(e.sessionId) && stringList(e.messageIds) && Number.isFinite(e.extractedAt) && optionalText(e.quote),
    )
  )
    return false;
  if (prefix === EDGE_PREFIX) {
    if (
      !isText(data.kind) ||
      !Object.hasOwn(EDGE_ENDPOINT_KINDS, data.kind) ||
      !optionalText(data.description) ||
      !validHistory(data.weightHistory, 'weight')
    )
      return false;
    const edge = data as unknown as RelationEdge;
    if (!edgeEndpoints(edge).every(isText)) return false;
    if (
      (edge.kind === 'person-event' || edge.kind === 'person-entity') &&
      edge.sentiment !== undefined &&
      !Sentiments.includes(edge.sentiment)
    )
      return false;
    if (
      edge.kind === 'person-person' &&
      edge.hierarchy !== undefined &&
      !PersonHierarchyValues.includes(edge.hierarchy)
    )
      return false;
    if (edge.kind === 'person-entity') return RecommendedPersonEntityRoles.includes(edge.role);
    if (edge.kind === 'person-event') return PersonEventRoles.includes(edge.role);
    return isText(edge.relationType) && typeof edge.directed === 'boolean';
  }
  if (
    !optionalText(data.summary) ||
    (data.aliases !== undefined && !stringList(data.aliases)) ||
    !optionalText(data.embeddingHash) ||
    !validHistory(data.nameHistory, 'name')
  )
    return false;
  if (prefix === EVENT_PREFIX)
    return (
      isText(data.title) &&
      (data.category === undefined || EventCategories.some(category => category === data.category)) &&
      isText(data.sessionScope)
    );
  return (
    isText(data.name) &&
    EntityKinds.some(kind => kind === data.entityKind) &&
    (data.summaryStale === undefined || data.summaryStale === true)
  );
}

export class RelationStore {
  constructor(
    private readonly source: ServiceSelection<MemoryService>,
    private readonly logger: Pick<Logger, 'warn'>,
  ) {}

  private validPrefix(key: string, data: Record<string, unknown>) {
    const prefix = prefixes.find(p => key.startsWith(p));
    if (!prefix || validRecord(prefix, key, data)) return prefix;
    this.logger.warn(`[user-relation] 跳过损坏的关系图记录 ${key}`);
    return undefined;
  }

  private async read(key: string) {
    const data = await this.memory.getMetadata(RELATION_NAMESPACE, key);
    return data && this.validPrefix(key, data) ? data : undefined;
  }

  // 解析一次胜者。模型调用可以跨越多次异步读写，子操作仍在同一份图上完成。
  private readonly context = new AsyncLocalStorage<{
    memory: MemoryService;
    writing: boolean;
    generation: number;
    cancelled?: () => boolean;
  }>();
  private tail: Promise<void> = Promise.resolve();

  private get memory(): MemoryService {
    const current = this.context.getStore();
    if (current) return current.memory;
    const selected = this.source.list().find(p => p.selected);
    if (!selected) throw new Error('没有可用的记忆服务');
    return selected.use;
  }

  operation<T>(run: (memory: MemoryService) => Promise<T>, write = false, cancelled?: () => boolean): Promise<T> {
    const current = this.context.getStore();
    if (current && (!write || current.writing)) return run(current.memory);
    const context = {
      memory: this.memory,
      writing: write,
      generation: current?.generation ?? this.clearGen,
      cancelled: current?.cancelled ?? cancelled,
    };
    if (!write) return this.context.run(context, run, context.memory);
    // 串行化读改写，模型推理不占写入队列。失败交还调用方，后续写仍可继续。
    const result = this.tail.then(() => this.context.run(context, run, context.memory));
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /**
   * 跑 run，不看外层操作的取消判定（如某个会话的提取在会话删掉后不再写），其余沿用外层：同一家记忆服务、同一清空代次，外层占着
   * 写入队列的照旧占着（脱离上下文的写要排到队尾，而队首正等着它，会卡死）。给不该随那次操作停在半路的整图的事用：提取之后
   * 的维护，提取写别名边时触发的合并（两步写之间停下，下次再并会把边多强化一次）。清空图照样让它停下
   */
  detached<T>(run: () => Promise<T>): Promise<T> {
    const current = this.context.getStore();
    return current ? this.context.run({ ...current, cancelled: undefined }, run) : run();
  }

  get cleared(): boolean {
    const current = this.context.getStore();
    return this.clearing > 0 || (!!current && (current.generation !== this.clearGen || current.cancelled?.() === true));
  }

  private clearGen = 0;
  private clearing = 0;
  /** 清空先等在途增删落定再列举删除，避免迟到的写入残留或删除同键新记录。 */
  private readonly inflightWrites = new Set<Promise<void>>();

  private put(namespace: string, key: string, data: Record<string, unknown>): Promise<void> {
    if (this.cleared) throw new Error('关系图已清空或来源会话已删除，取消写入');
    return this.trackWrite(this.memory.saveMetadata(namespace, key, data));
  }

  private remove(namespace: string, key: string) {
    if (this.cleared) return;
    return this.trackWrite(this.memory.deleteMetadata(namespace, key));
  }

  private trackWrite(p: Promise<void>) {
    this.inflightWrites.add(p);
    const settle = () => this.inflightWrites.delete(p);
    p.then(settle, settle);
    return p;
  }

  // ----- Person -----

  async getPerson(platform: string, userId: string): Promise<PersonNode | undefined> {
    const data = await this.read(personKey(platform, userId));
    return data as PersonNode | undefined;
  }

  async upsertPerson(node: PersonNode): Promise<void> {
    await this.put(
      RELATION_NAMESPACE,
      personKey(node.platform, node.userId),
      node as unknown as Record<string, unknown>,
    );
  }

  async deletePerson(platform: string, userId: string): Promise<void> {
    await this.remove(RELATION_NAMESPACE, personKey(platform, userId));
  }

  // ----- Event -----

  async getEvent(eventId: string): Promise<EventNode | undefined> {
    const data = await this.read(eventKey(eventId));
    return data ? (stripInlineVector(data) as unknown as EventNode) : undefined;
  }

  async upsertEvent(node: EventNode): Promise<void> {
    await this.put(RELATION_NAMESPACE, eventKey(node.id), node as unknown as Record<string, unknown>);
  }

  async deleteEvent(eventId: string): Promise<void> {
    await this.remove(RELATION_NAMESPACE, eventKey(eventId));
    await this.remove(RELATION_VECTOR_NAMESPACE, vectorKey('event', eventId));
  }

  // ----- Entity -----

  async getEntity(entityId: string): Promise<EntityNode | undefined> {
    const data = await this.read(entityKey(entityId));
    return data ? (stripInlineVector(data) as unknown as EntityNode) : undefined;
  }

  async upsertEntity(node: EntityNode): Promise<void> {
    await this.put(RELATION_NAMESPACE, entityKey(node.id), node as unknown as Record<string, unknown>);
  }

  async deleteEntity(entityId: string): Promise<void> {
    await this.remove(RELATION_NAMESPACE, entityKey(entityId));
    await this.remove(RELATION_VECTOR_NAMESPACE, vectorKey('entity', entityId));
  }

  /** 一次提交三类节点（原子性按后端分档，见 MemoryService.commitMetadata）；图已清空的不写 */
  async upsertNodes({ persons, events, entities }: Omit<RelationGraphSnapshot, 'edges'>): Promise<void> {
    if (this.cleared) return;
    const put = (key: string, node: unknown): MetadataOp => ({
      op: 'put',
      namespace: RELATION_NAMESPACE,
      key,
      data: node as Record<string, unknown>,
    });
    await this.trackWrite(
      this.memory.commitMetadata([
        ...persons.map(node => put(personKey(node.platform, node.userId), node)),
        ...events.map(node => put(eventKey(node.id), node)),
        ...entities.map(node => put(entityKey(node.id), node)),
      ]),
    );
  }

  // ----- Edge -----

  async getEdge(edgeId: string): Promise<RelationEdge | undefined> {
    const data = await this.read(edgeKey(edgeId));
    return data as RelationEdge | undefined;
  }

  async upsertEdge(edge: RelationEdge): Promise<void> {
    await this.put(RELATION_NAMESPACE, edgeKey(edge.id), edge as unknown as Record<string, unknown>);
  }

  async deleteEdge(edgeId: string): Promise<void> {
    await this.remove(RELATION_NAMESPACE, edgeKey(edgeId));
  }

  // ----- MergeReject 缓存（consolidate LLM 判否的持久化去重） -----

  async getMergeReject(aId: string, bId: string, partOf = false): Promise<MergeRejectRecord | undefined> {
    const data = await this.memory.getMetadata(RELATION_NAMESPACE, mergeRejectKey(aId, bId, partOf));
    return data as MergeRejectRecord | undefined;
  }

  async saveMergeReject(record: MergeRejectRecord): Promise<void> {
    await this.put(
      RELATION_NAMESPACE,
      mergeRejectKey(record.aId, record.bId, record.decidedBy === 'hierarchy'),
      record as unknown as Record<string, unknown>,
    );
  }

  async deleteMergeReject(aId: string, bId: string): Promise<void> {
    await this.remove(RELATION_NAMESPACE, mergeRejectKey(aId, bId, false));
  }

  /** 当某个节点被合并/删除时，清理所有涉及它的 MergeReject 缓存（旧 id 不再有效）。 */
  async deleteMergeRejects(ids: ReadonlySet<string>, known?: MetadataEntry[]): Promise<void> {
    const entries = known ?? (await this.memory.listMetadata(RELATION_NAMESPACE));
    for (const { key, data } of entries) {
      if (!key.startsWith(MERGE_REJECT_PREFIX)) continue;
      const r = data as unknown as MergeRejectRecord;
      if (ids.has(r.aId) || ids.has(r.bId)) {
        await this.remove(RELATION_NAMESPACE, key);
      }
    }
  }

  // ----- 全量加载（webui / 注入用） -----

  /** 清理时顺带收集否决记录，避免为了删除缓存再扫全图。 */
  async loadAll(rejects?: MetadataEntry[]): Promise<RelationGraphSnapshot> {
    const entries = await this.memory.listMetadata(RELATION_NAMESPACE);
    const graph: RelationGraphSnapshot = { persons: [], events: [], entities: [], edges: [] };
    for (const entry of entries) {
      const { key, data } = entry;
      if (rejects && key.startsWith(MERGE_REJECT_PREFIX)) {
        rejects.push(entry);
        continue;
      }
      const prefix = this.validPrefix(key, data);
      if (!prefix) continue;
      if (prefix === PERSON_PREFIX) graph.persons.push(data as unknown as PersonNode);
      else if (prefix === EVENT_PREFIX) graph.events.push(stripInlineVector(data) as unknown as EventNode);
      else if (prefix === ENTITY_PREFIX) graph.entities.push(stripInlineVector(data) as unknown as EntityNode);
      else graph.edges.push(data as unknown as RelationEdge);
    }

    return graph;
  }

  /**
   * 清空整个关系图（`memory:clear` 用）。
   *
   * 批量提交而非逐条删。**原子性按后端分档**（见 api-memory 契约）：sqlite/inmemory 真事务，
   * mongodb 只保证按序执行遇错即停。不够原子时的兜底是幂等——再清一次即可，图本来就是要清空的。
   *
   * 列举前先等清空开始时已发出的写入落定：mongodb 上晚到的写入可能落在提交删除之后，被删的键就复活了。
   * 清空期间拒绝写入，结束时推进代次，作废清空期间取得的快照。
   *
   * 读不出的条目一并删除，计入返回的条数；logger 记下它们（见 clearMetadataNamespaces）。
   */
  async clearAll(logger: Pick<Logger, 'info'>): Promise<number> {
    const memory = this.memory;
    this.clearing++;
    try {
      await Promise.allSettled(this.inflightWrites);
      const [graphKeys] = await clearMetadataNamespaces(
        memory,
        [RELATION_NAMESPACE, RELATION_VECTOR_NAMESPACE],
        logger,
      );
      return graphKeys.length;
    } finally {
      this.clearing--;
      this.clearGen++;
    }
  }

  /** 级联删除人物：移除该人物所有相关边，然后删除人物本身 */
  async deletePersonCascade(platform: string, userId: string): Promise<{ deletedEdges: number }> {
    const id = identityKey(platform, userId);
    const deletedEdges = await this.deleteIncidentEdges(id, 'person');
    await this.deletePerson(platform, userId);
    return { deletedEdges };
  }

  /** 级联删除事件：移除所有指向该事件的边，然后删除事件本身 */
  async deleteEventCascade(eventId: string): Promise<{ deletedEdges: number }> {
    const deletedEdges = await this.deleteIncidentEdges(eventId, 'event');
    await this.deleteEvent(eventId);
    await this.deleteMergeRejects(new Set([eventId]));
    return { deletedEdges };
  }

  /** 级联删除实体：移除所有指向该实体的 person-entity / event-entity / entity-entity 边 */
  async deleteEntityCascade(entityId: string): Promise<{ deletedEdges: number }> {
    const deletedEdges = await this.deleteIncidentEdges(entityId, 'entity');
    await this.deleteEntity(entityId);
    await this.deleteMergeRejects(new Set([entityId]));
    return { deletedEdges };
  }

  private async deleteIncidentEdges(id: string, kind: NodeKind) {
    const { edges } = await this.loadAll();
    let deleted = 0;
    for (const edge of edges) {
      if (!edgeReferences(edge, id, kind)) continue;
      await this.deleteEdge(edge.id);
      deleted++;
    }
    return deleted;
  }

  // ----- embedding 向量（独立命名空间，仅 consolidate 相似度召回按需读取）-----

  /**
   * 读向量。用 `expectedHash` 校验向量文档里随写的 hash：不符即视为缺失（调用方自愈重算）。
   * hash 随向量同写在一个文档里，是「节点 hash 与向量分属两份文档、两次非原子写」的核对依据——
   * 并发 consolidate 跨轮交错时可能留下「节点 hash 自洽但向量对应旧文本」的错配，
   * 靠这道校验把错配收敛成一次重算，而不是引入 consolidate 全局锁（过度工程）。
   */
  async getVector(kind: 'entity' | 'event', nodeId: string, expectedHash: string): Promise<number[] | undefined> {
    const data = await this.memory.getMetadata(RELATION_VECTOR_NAMESPACE, vectorKey(kind, nodeId));
    const doc = data as { v?: unknown; h?: unknown } | undefined;
    if (!doc || !Array.isArray(doc.v) || doc.v.length === 0) return undefined;
    if (doc.h !== expectedHash) return undefined;
    for (const value of doc.v) if (!Number.isFinite(value)) return undefined;
    return doc.v;
  }

  async upsertVector(kind: 'entity' | 'event', nodeId: string, vector: number[], hash: string): Promise<void> {
    await this.put(RELATION_VECTOR_NAMESPACE, vectorKey(kind, nodeId), { v: vector, h: hash });
  }
}

/**
 * 剥掉从存储读回的节点上的内嵌向量（历史/外部写入的旧格式文档），返回同一对象。
 * 「向量不出存储层」是硬边界：内嵌向量带进快照，快照又被并发持有跨越长 LLM
 * 调用，正是 2026-08 OOM 的形成机制。剥的是内存副本，不动库。
 */
function stripInlineVector(data: Record<string, unknown>): Record<string, unknown> {
  if ('embeddingVector' in data) delete data.embeddingVector;
  return data;
}
