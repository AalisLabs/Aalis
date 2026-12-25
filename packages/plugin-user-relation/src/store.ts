/**
 * 关系图的存储：整张图常驻内存，读和改都在这一份上，落在记忆服务的元数据里（换哪家存储都不用另建表）。
 *
 * 改图是同步的，改过的几条一次提交，按先后一份一份落库（各家存到一半出错时留下什么见 MemoryService.commitMetadata）。
 */
import { clearMetadataNamespaces, type MemoryService } from '@aalis/api-memory';
import type { Logger, ServiceSelection } from '@aalis/core';
import { Graph, RELATION_NAMESPACE, RELATION_VECTOR_NAMESPACE } from './graph.js';
import type { RelationGraphSnapshot } from './types.js';

/** 从 memory 读出的一份图，graph 在读完之后才有 */
interface Loaded {
  readonly memory: MemoryService;
  readonly reading: Promise<Graph>;
  graph?: Graph;
}

export class RelationStore {
  /** 常驻的那份。没有时下次用到就重读：还没读过、读失败、提交失败、清空之后 */
  private loaded?: Loaded;
  /** 排着的提交与清空，一份做完再做下一份 */
  private tail: Promise<void> = Promise.resolve();
  /** 清空过几次：开始得比清空早的提取据此认出图已清空 */
  clears = 0;

  constructor(
    private readonly source: ServiceSelection<MemoryService>,
    private readonly logger: Pick<Logger, 'warn'>,
    /** 本插件这次激活的中止信号，断开之后不再写 */
    private readonly signal?: AbortSignal,
  ) {}

  /** 选中的那家记忆服务 */
  get memory(): MemoryService {
    const selected = this.source.list().find(p => p.selected);
    if (!selected) throw new Error('没有可用的记忆服务');
    return selected.use;
  }

  /**
   * 在此刻的图上同步做 run。换了记忆服务就从新的那家读；图空着时每次都重读，`/memory copy` 往空着的一家里拷不经本插件。别处直接改库里
   * 的记录，要等本插件重载才看得到
   */
  private async onGraph<T>(run: (graph: Graph, loaded: Loaded) => T): Promise<T> {
    for (;;) {
      const { memory } = this;
      if (this.loaded?.memory !== memory || this.loaded.graph?.empty) this.loaded = this.load(memory);
      const { loaded } = this;
      const graph = await loaded.reading;
      // 等着读的时候清空过、换过的，在新的那份上做
      if (loaded === this.loaded) return run(graph, loaded);
    }
  }

  private load(memory: MemoryService): Loaded {
    const reading = this.tail.then(async () => new Graph(await memory.listMetadata(RELATION_NAMESPACE), this.logger));
    const loaded: Loaded = { memory, reading };
    reading.then(
      graph => {
        loaded.graph = graph;
      },
      () => this.drop(loaded),
    );
    return loaded;
  }

  private drop(loaded: Loaded | undefined) {
    if (this.loaded === loaded) this.loaded = undefined;
  }

  /** 此刻的图，只读 */
  graph(): Promise<Graph> {
    return this.onGraph(graph => graph);
  }

  /** 整张图，只读：之后的写入不改已经交出去的 */
  loadAll(): Promise<RelationGraphSnapshot> {
    return this.onGraph(graph => graph.snapshot());
  }

  /**
   * 改图：change 同步改完内存里的，改过的几条一次提交，落库之后交回。change 抛错、提交失败时丢掉内存里的，下次从库里重读，
   * 免得内存里有、库里没有
   */
  async update<T>(change: (graph: Graph) => T): Promise<T> {
    const [result, committed] = await this.onGraph((graph, loaded) => {
      try {
        const result = change(graph);
        const ops = graph.takeOps();
        return [result, ops.length ? this.enqueue(() => loaded.memory.commitMetadata(ops), loaded) : undefined];
      } catch (err) {
        if (graph.takeOps().length) this.drop(loaded);
        throw err;
      }
    });
    await committed;
    return result;
  }

  /** 清空整张图（连同判否的记录与向量），交回图的条数；读不出的条目一并删除并计入，由 logger 记下 */
  async clear(logger: Pick<Logger, 'info'>): Promise<number> {
    const { memory } = this;
    this.clears++;
    this.loaded = undefined;
    const [graphKeys] = await this.enqueue(() =>
      clearMetadataNamespaces(memory, [RELATION_NAMESPACE, RELATION_VECTOR_NAMESPACE], logger),
    );
    return graphKeys.length;
  }

  private enqueue<T>(work: () => Promise<T>, loaded?: Loaded): Promise<T> {
    this.signal?.throwIfAborted();
    const done = this.tail.then(work);
    this.tail = done.then(
      () => {},
      () => this.drop(loaded),
    );
    return done;
  }

  /** 等排着的都落库：本插件关闭时由清理调。重载后的那一次激活另读一份，看不到此后才落库的 */
  settled(): Promise<void> {
    return this.tail;
  }

  /** 读向量；与 hash 对不上的（名称、摘要、类别或模型变了）当作没有 */
  async getVector(kind: 'entity' | 'event', nodeId: string, hash: string): Promise<number[] | undefined> {
    const doc = await this.memory.getMetadata(RELATION_VECTOR_NAMESPACE, `${kind}:${nodeId}`);
    return doc?.h === hash ? (doc.v as number[]) : undefined;
  }
}
