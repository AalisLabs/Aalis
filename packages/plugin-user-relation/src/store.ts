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
 *
 * **整张图常驻内存**：第一次用到时读出一份留着，写入落库之后照改这一份，不再整张重读（见 {@link RelationStore.loadAll}）。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { clearMetadataNamespaces, type MemoryService, type MetadataOp, storedValue } from '@aalis/api-memory';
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
/** 四种键的前缀与它们在图里的位置 */
const SLOTS = [
  [PERSON_PREFIX, 'persons'],
  [EVENT_PREFIX, 'events'],
  [ENTITY_PREFIX, 'entities'],
  [EDGE_PREFIX, 'edges'],
] as const;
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

type GraphItem = PersonNode | EventNode | EntityNode | RelationEdge;

/** 图命名空间里的全部内容：图的四类各一份（id → 条目），与否决缓存（键 → 记录）。写入照改这几份 */
interface Content {
  items: Record<keyof RelationGraphSnapshot, Map<string, GraphItem>>;
  /** 各类交给别处用的列表，按 id 升序，用到时才排。这一类有写入就作废，下次另排一份：已经交出去的不变，连着写许多条时不必每条都排 */
  lists: Partial<Record<keyof RelationGraphSnapshot, readonly GraphItem[]>>;
  rejects: Map<string, MergeRejectRecord>;
}

/** 一家记忆里的关系图。各家各记一份：一家在清空、读得慢、写到一半，都不影响另一家 */
interface Graph {
  /**
   * 常驻内存的那份，还没读完时也在这里，同时来读的共用一次。没有时下次用到就重读：写入没写成、清空、读失败之后，与图空着时
   * （`/memory copy` 往空着的一家里拷不经本插件）
   */
  content?: Promise<Content>;
  /** 正在做的清空有几次 */
  clearing: number;
  /** 清空过几次，没清成的也算：开始得比清空早的操作不再写 */
  generation: number;
  /** 最近一次清成之后的 generation：开始得比它早的操作要删的已经不在，同键的是之后另建的 */
  emptied: number;
  /** 在途的增删。清空先等它们落定再列举删除，避免迟到的写入残留或删除同键新记录 */
  readonly writes: Set<Promise<unknown>>;
}

export const CANCELLED = '关系图已清空或来源会话已删除，取消写入';

const putOp = (key: string, data: object): MetadataOp => ({
  op: 'put',
  namespace: RELATION_NAMESPACE,
  key,
  data: data as Record<string, unknown>,
});

/** 记进 set，落定时移出 */
function tracked<T>(set: Set<Promise<unknown>>, work: Promise<T>) {
  set.add(work);
  const settle = () => set.delete(work);
  work.then(settle, settle);
  return work;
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

  private valid(prefix: string, key: string, data: Record<string, unknown>) {
    const ok = validRecord(prefix, key, data);
    if (!ok) this.logger.warn(`[user-relation] 跳过损坏的关系图记录 ${key}`);
    return ok;
  }

  private async read(prefix: string, key: string) {
    const data = await this.memory.getMetadata(RELATION_NAMESPACE, key);
    return data && this.valid(prefix, key, data) ? data : undefined;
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

  /** 按记忆服务的句柄记：同一家重载后句柄是新的，图从头读；换走又换回来的还是原来那份，那家停用后随句柄放掉 */
  private readonly graphs = new WeakMap<MemoryService, Graph>();

  private graphOf(memory: MemoryService): Graph {
    let graph = this.graphs.get(memory);
    if (!graph) {
      graph = { clearing: 0, generation: 0, emptied: 0, writes: new Set() };
      this.graphs.set(memory, graph);
    }
    return graph;
  }

  operation<T>(run: (memory: MemoryService) => Promise<T>, write = false, cancelled?: () => boolean): Promise<T> {
    const current = this.context.getStore();
    if (current && (!write || current.writing)) return run(current.memory);
    if (write && this.closed) return Promise.reject(this.closed.reason);
    const { memory } = this;
    const context = {
      memory,
      writing: write,
      generation: current?.generation ?? this.graphOf(memory).generation,
      cancelled: current?.cancelled ?? cancelled,
    };
    if (!write) return this.context.run(context, run, context.memory);
    // 串行化读改写，模型推理不占写入队列。失败交还调用方，后续写仍可继续。
    const result = tracked(
      this.working,
      this.tail.then(() => this.context.run(context, run, context.memory)),
    );
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /**
   * 跑 run，不看外层操作的取消判定（如某个会话的提取在会话删掉后不再写），其余沿用外层：同一家记忆服务、同一清空代次，外层占着
   * 写入队列的照旧占着（脱离上下文的写要排到队尾，而队首正等着它，会卡死）。给不该随那次操作停在半路的整图的事用：提取之后
   * 的维护，提取写别名边时触发的合并。清空图照样让它停下
   */
  detached<T>(run: () => Promise<T>): Promise<T> {
    const current = this.context.getStore();
    return current ? this.context.run({ ...current, cancelled: undefined }, run) : run();
  }

  get cleared(): boolean {
    const current = this.context.getStore();
    const { clearing, generation } = this.graphOf(this.memory);
    return clearing > 0 || (!!current && (current.generation !== generation || current.cancelled?.() === true));
  }

  private async put(namespace: string, key: string, data: Record<string, unknown>): Promise<void> {
    if (this.cleared) throw new Error(CANCELLED);
    // 与存库一样在调用时规整：之后别处再改 data，库里与内存里的都不受影响
    const stored = storedValue(data);
    await this.write([{ op: 'put', namespace, key, data: stored }], memory =>
      memory.saveMetadata(namespace, key, stored),
    );
  }

  /** 删一条。这一家正在清空也照删：清空可能做不成，回报删掉的要真的不在了 */
  private async remove(namespace: string, key: string) {
    const current = this.context.getStore();
    if (current && (current.generation < this.graphOf(this.memory).emptied || current.cancelled?.())) return;
    await this.write([{ op: 'del', namespace, key }], memory => memory.deleteMetadata(namespace, key));
  }

  /**
   * ops 经 run 落库，落库之后内存里的那份直接换成 ops 里的 data，不另拷：data 要是规整过的、别处不会再改的一份。没写成的说不准落了
   * 哪几条，丢掉内存里的那份，下次用到时重读
   */
  private async write(ops: readonly MetadataOp[], run: (memory: MemoryService) => Promise<void>) {
    const { memory } = this;
    const graph = this.graphOf(memory);
    const changes = ops.filter(op => op.namespace === RELATION_NAMESPACE);
    try {
      await tracked(graph.writes, run(memory));
    } catch (err) {
      graph.content = undefined;
      throw err;
    }
    // 还没读完的，读完再改：读到没读到这几条都一样，同一条改两遍与改一遍结果相同
    this.onceRead(graph, content => {
      for (const op of changes) this.record(content, op.key, op.op === 'put' ? op.data : undefined);
    });
  }

  /** 正在做的写操作（排着的也算）与清空：关闭时等它们 */
  private readonly working = new Set<Promise<unknown>>();
  private closed?: { reason: unknown };

  /**
   * 等正在做的写操作与清空都做完，之后再来的一律以 reason 拒绝：本插件关闭时由清理调。重载后的那一次激活从库里另读一份留着，
   * 看不到这一次激活之后再写下的
   */
  async close(reason: unknown): Promise<void> {
    while (this.working.size > 0) await Promise.allSettled(this.working);
    this.closed = { reason };
  }

  // ----- Person -----

  async getPerson(platform: string, userId: string): Promise<PersonNode | undefined> {
    const data = await this.read(PERSON_PREFIX, personKey(platform, userId));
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
    const data = await this.read(EVENT_PREFIX, eventKey(eventId));
    return data ? (stripInlineVector(data) as unknown as EventNode) : undefined;
  }

  async upsertEvent(node: EventNode): Promise<void> {
    await this.put(RELATION_NAMESPACE, eventKey(node.id), node as unknown as Record<string, unknown>);
  }

  async deleteEvent(eventId: string): Promise<void> {
    await this.remove(RELATION_VECTOR_NAMESPACE, vectorKey('event', eventId));
    await this.remove(RELATION_NAMESPACE, eventKey(eventId));
  }

  // ----- Entity -----

  async getEntity(entityId: string): Promise<EntityNode | undefined> {
    const data = await this.read(ENTITY_PREFIX, entityKey(entityId));
    return data ? (stripInlineVector(data) as unknown as EntityNode) : undefined;
  }

  async upsertEntity(node: EntityNode): Promise<void> {
    await this.put(RELATION_NAMESPACE, entityKey(node.id), node as unknown as Record<string, unknown>);
  }

  async deleteEntity(entityId: string): Promise<void> {
    await this.remove(RELATION_VECTOR_NAMESPACE, vectorKey('entity', entityId));
    await this.remove(RELATION_NAMESPACE, entityKey(entityId));
  }

  /**
   * 一次提交一批边与节点（原子性按后端分档，见 MemoryService.commitMetadata），边在节点前面；没有要写的、图已清空的不写。交来的要是
   * 刚从库里取回的或规整过的（见 storedValue）、只有自己拿着的，直接换进内存里的那份
   */
  async upsertBatch({
    persons = [],
    events = [],
    entities = [],
    edges = [],
  }: Partial<RelationGraphSnapshot>): Promise<void> {
    const ops = [
      ...edges.map(edge => putOp(edgeKey(edge.id), edge)),
      ...persons.map(node => putOp(personKey(node.platform, node.userId), node)),
      ...events.map(node => putOp(eventKey(node.id), node)),
      ...entities.map(node => putOp(entityKey(node.id), node)),
    ];
    if (ops.length === 0 || this.cleared) return;
    await this.write(ops, memory => memory.commitMetadata(ops));
  }

  // ----- Edge -----

  async getEdge(edgeId: string): Promise<RelationEdge | undefined> {
    const data = await this.read(EDGE_PREFIX, edgeKey(edgeId));
    return data as RelationEdge | undefined;
  }

  async upsertEdge(edge: RelationEdge): Promise<void> {
    await this.put(RELATION_NAMESPACE, edgeKey(edge.id), edge as unknown as Record<string, unknown>);
  }

  async deleteEdge(edgeId: string): Promise<void> {
    await this.remove(RELATION_NAMESPACE, edgeKey(edgeId));
  }

  /**
   * 几条边并成几条：一次提交，先写留下的 kept，再删并掉的（或被取代的）absorbed，都没有时不提交。逐条落库的后端（见
   * MemoryService.commitMetadata）停在半路时，要并的都还在库里，再并一遍与一次做完的相同
   */
  async foldEdges(kept: readonly RelationEdge[], absorbed: readonly RelationEdge[]): Promise<void> {
    const ops: MetadataOp[] = [
      ...kept.map(edge => putOp(edgeKey(edge.id), storedValue(edge))),
      ...absorbed.map(edge => ({ op: 'del', namespace: RELATION_NAMESPACE, key: edgeKey(edge.id) }) as const),
    ];
    if (ops.length === 0) return;
    if (this.cleared) throw new Error(CANCELLED);
    await this.write(ops, memory => memory.commitMetadata(ops));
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
  async deleteMergeRejects(ids: ReadonlySet<string>): Promise<void> {
    const { rejects } = await this.content();
    for (const [key, r] of rejects) {
      if (ids.has(r.aId) || ids.has(r.bId)) await this.remove(RELATION_NAMESPACE, key);
    }
  }

  // ----- 整张图：常驻内存 -----

  /**
   * 整张图：第一次从选中的那家记忆读，读回的留在内存里，之后的写入落库之后照改，不再重读，与此刻重读一遍逐条相同。别处直接改库里的
   * 记录，要等本插件重载才保证看得到。
   *
   * 交回的是大家共用的一份，只读：之后的写入不改已经交出去的
   */
  async loadAll(): Promise<RelationGraphSnapshot> {
    const { items, lists } = await this.content();
    for (const [, name] of SLOTS) lists[name] ??= [...items[name].values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    const { persons, events, entities, edges } = lists;
    return { persons, events, entities, edges } as RelationGraphSnapshot;
  }

  private content(): Promise<Content> {
    const { memory } = this;
    const graph = this.graphOf(memory);
    if (!graph.content) {
      graph.content = this.readContent(memory);
      this.onceRead(graph);
    }
    return graph.content;
  }

  /** 留着的那份读完时对它做 run；读失败的、做完图是空的不再留着 */
  private onceRead(graph: Graph, run?: (content: Content) => void) {
    const reading = graph.content;
    const drop = () => {
      if (graph.content === reading) graph.content = undefined;
    };
    reading?.then(content => {
      run?.(content);
      if (Object.values(content.items).every(items => items.size === 0)) drop();
    }, drop);
  }

  private async readContent(memory: MemoryService): Promise<Content> {
    const items = { persons: new Map(), events: new Map(), entities: new Map(), edges: new Map() };
    const content: Content = { items, lists: {}, rejects: new Map() };
    for (const { key, data } of await memory.listMetadata(RELATION_NAMESPACE)) this.record(content, key, data);
    return content;
  }

  /** 内存里键为 key 的那条换成库里的 data（没有时为 undefined）；损坏的跳过，与没有一样 */
  private record({ items, lists, rejects }: Content, key: string, data: Record<string, unknown> | undefined) {
    const slot = SLOTS.find(([prefix]) => key.startsWith(prefix));
    if (slot) {
      const [prefix, name] = slot;
      const id = key.slice(prefix.length);
      lists[name] = undefined;
      if (data && this.valid(prefix, key, data)) items[name].set(id, stripInlineVector(data) as unknown as GraphItem);
      else items[name].delete(id);
    } else if (data && key.startsWith(MERGE_REJECT_PREFIX)) rejects.set(key, data as unknown as MergeRejectRecord);
    else rejects.delete(key);
  }

  /**
   * 清空整个关系图（`memory:clear` 用）。
   *
   * 批量提交而非逐条删。**原子性按后端分档**（见 api-memory 契约）：sqlite/inmemory 真事务，
   * mongodb 只保证按序执行遇错即停。不够原子时的兜底是幂等——再清一次即可，图本来就是要清空的。
   *
   * 列举前先等清空开始时已发出的写入落定：mongodb 上晚到的写入可能落在提交删除之后，被删的键就复活了。
   * 清空期间拒绝写入，删除照做；结束时推进代次，作废清空期间取得的快照。
   *
   * 读不出的条目一并删除，计入返回的条数；logger 记下它们（见 clearMetadataNamespaces）。
   */
  async clearAll(logger: Pick<Logger, 'info'>): Promise<number> {
    if (this.closed) throw this.closed.reason;
    return tracked(this.working, this.clear(this.memory, logger));
  }

  private async clear(memory: MemoryService, logger: Pick<Logger, 'info'>) {
    const graph = this.graphOf(memory);
    graph.clearing++;
    try {
      await Promise.allSettled(graph.writes);
      const [graphKeys] = await clearMetadataNamespaces(
        memory,
        [RELATION_NAMESPACE, RELATION_VECTOR_NAMESPACE],
        logger,
      );
      graph.emptied = graph.generation + 1;
      return graphKeys.length;
    } finally {
      graph.clearing--;
      graph.generation++;
      graph.content = undefined;
    }
  }

  /** 级联删除人物：移除该人物所有相关边，然后删除人物本身 */
  async deletePersonCascade(platform: string, userId: string): Promise<{ deletedEdges: number }> {
    const id = identityKey(platform, userId);
    const deletedEdges = await this.deleteIncidentEdges(id, 'person');
    await this.deletePerson(platform, userId);
    return { deletedEdges };
  }

  /** 级联删除事件：移除所有指向该事件的边与否决记录，最后删除事件本身，停在半路时它还在图里、可以再删 */
  async deleteEventCascade(eventId: string): Promise<{ deletedEdges: number }> {
    const deletedEdges = await this.deleteIncidentEdges(eventId, 'event');
    await this.deleteMergeRejects(new Set([eventId]));
    await this.deleteEvent(eventId);
    return { deletedEdges };
  }

  /** 级联删除实体：移除所有指向该实体的边与否决记录，最后删除实体本身，停在半路时它还在图里、可以再删 */
  async deleteEntityCascade(entityId: string): Promise<{ deletedEdges: number }> {
    const deletedEdges = await this.deleteIncidentEdges(entityId, 'entity');
    await this.deleteMergeRejects(new Set([entityId]));
    await this.deleteEntity(entityId);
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
