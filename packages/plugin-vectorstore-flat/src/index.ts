import { isStorageNotFound, type StorageService, storage, toStorageUri } from '@aalis/api-storage';
import { type VectorSearchResult, type VectorStoreService, vectorstore } from '@aalis/api-vectorstore';
import { config, definePlugin, lifecycle, logger, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { t } from './texts.js';

const configSchema = defineConfig({
  path: {
    type: 'string',
    label: t('pathLabel'),
    default: 'data:/vectorstore',
    onInvalid: 'error',
    description: t('pathDescription'),
  },
});

// ===== 向量计算 =====

function dotProduct(a: number[], b: number[]): number {
  // 维度不一致（多半换了 embedding 模型却复用旧库）→ 返回 -Infinity 而非读越界产 NaN：
  // 不匹配项自然排到末尾、并被下游 minScore 过滤掉，不污染排序、不静默清空。
  if (a.length !== b.length) return Number.NEGATIVE_INFINITY;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function normalize(vec: number[]): number[] {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  return vec.map(v => v / norm);
}

// ===== 平面向量存储实现 =====

interface StoredEntry {
  vector: number[];
  metadata: Record<string, unknown>;
}

/** 条目的 metadata 在 filter 的各字段上都等于给定值（检索与按条件删除共用；空 filter 配上全部） */
function matches(entry: StoredEntry, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, value]) => entry.metadata[key] === value);
}

export class FlatVectorStore implements VectorStoreService {
  private entries: StoredEntry[] = [];
  private readonly storage: StorageService;
  private readonly dataUri: string;
  private dirty = false;
  /** 维度不匹配只告警一次，避免每次召回刷屏 */
  private warnedDimMismatch = false;
  /** save 串行链：并发索引会并发调 save()，串行化避免裸 writeFile 同路径并发写损坏 JSON */
  private saveChain: Promise<void> = Promise.resolve();
  /**
   * init 读不懂数据文件（不是「文件不存在」的读失败、解析失败、不是数组）：写的是整库，此后拒写
   * （clear 也不例外），原文件留在原位等人修；本次运行只在内存里工作。
   */
  private loadFailed = false;

  constructor(
    storage: StorageService,
    dataUri: string,
    private readonly logger?: { warn: (msg: string, ...args: unknown[]) => void },
  ) {
    this.storage = storage;
    this.dataUri = dataUri;
  }

  /** 启动加载（由 apply 调用） */
  async init(): Promise<void> {
    let raw: string;
    try {
      raw = (await this.storage.readFile(this.dataUri, 'utf-8')) as string;
    } catch (err) {
      // 文件不存在 = 冷启动，照常落盘
      if (isStorageNotFound(err)) return;
      this.loadFailed = true;
      this.logger?.warn(`读取向量数据文件失败，本次运行从空库开始且不再写入该文件: ${this.dataUri}: ${err}`);
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      // 合法 JSON 但不是数组（被别的东西写过 / 手工改坏）：同样读不懂。
      // 不能把它当 entries 用——size() 会返回 undefined、search() 在 entries[0] 上抛。
      if (!Array.isArray(parsed)) throw new Error(`内容不是数组（${parsed === null ? 'null' : typeof parsed}）`);
      this.entries = parsed;
    } catch (err) {
      this.loadFailed = true;
      this.logger?.warn(`向量数据文件无法解析，本次运行从空库开始且不再写入该文件: ${this.dataUri}: ${err}`);
    }
  }

  async size(): Promise<number> {
    return this.entries.length;
  }

  async add(vector: number[], metadata: Record<string, unknown>): Promise<void> {
    this.entries.push({ vector: normalize(vector), metadata });
    this.dirty = true;
  }

  async clear(): Promise<void> {
    this.entries = [];
    this.dirty = true;
    await this.save();
  }

  async deleteByFilter(filter: Record<string, unknown>): Promise<number> {
    // 空过滤器不删任何东西（防误清全库；与 lancedb 后端保护行为一致）。
    if (Object.keys(filter).length === 0) return 0;
    const before = this.entries.length;
    this.entries = this.entries.filter(e => !matches(e, filter));
    const deleted = before - this.entries.length;
    if (deleted > 0) this.dirty = true;
    return deleted;
  }

  async search(
    queryVector: number[],
    topK: number,
    filter: Record<string, unknown> = {},
  ): Promise<VectorSearchResult[]> {
    if (this.entries.length === 0) return [];
    const q = normalize(queryVector);

    // 维度不符：疑似更换了 embedding 模型却复用旧库。告警一次（可操作），不匹配项由 dotProduct 返回 -Infinity 自然剔除。
    if (q.length !== this.entries[0].vector.length && !this.warnedDimMismatch) {
      this.warnedDimMismatch = true;
      this.logger?.warn(
        `向量维度不匹配（查询 ${q.length} 维 vs 库 ${this.entries[0].vector.length} 维）：疑似更换了 embedding 模型，记忆召回将失效。请清空向量库（${this.dataUri}）后重建。`,
      );
    }

    const scored = this.entries
      .filter(e => matches(e, filter))
      .map(e => ({
        score: dotProduct(q, e.vector),
        metadata: e.metadata,
      }));

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.min(topK, scored.length));
  }

  async save(): Promise<void> {
    // 串行化：并发索引（默认 concurrency=10）会并发调 save()，裸 writeFile 同路径并发写可交错损坏 JSON
    // → 下次 init 时 JSON.parse 失败、只能按空库启动（本次运行拒写，原文件保留）。链式确保同一时刻只有一个写在跑。
    this.saveChain = this.saveChain.then(() => this.doSave());
    return this.saveChain;
  }

  /**
   * 不变量：**本方法永不 reject**。
   *
   * save() 把它挂在 saveChain 上，而 `.then(onFulfilled)` 在已 rejected 的链上只会原样传递
   * 拒因、不再调用回调——一旦 doSave 抛一次，saveChain 就永久中毒，此后每次 save 都是空转，
   * 连 clear() 都写不出去（只能人工删 vectors.json）。所以整个方法体必须在 try 内：
   * JSON.stringify 会抛：entries 里混进不可序列化值（metadata 是 Record<string, unknown>，
   * BigInt 直接 TypeError、循环引用同理），或库涨到 V8 字符串上限（约 5.4 亿字符）时 RangeError。
   * 它此前在 try 之外。
   */
  private async doSave(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false; // 先清脏；期间新 add 会重新置脏，触发下一次链式 save
    // init 时已 warn 过：拒写不重标脏，免得每次 save 空转重试
    if (this.loadFailed) return;
    try {
      const data = JSON.stringify(this.entries);
      await this.storage.writeFile(this.dataUri, data);
    } catch (err) {
      this.dirty = true; // 失败重标脏，下次重试
      const msg = err instanceof Error ? err.message : String(err);
      this.logger?.warn(`向量数据保存失败: ${msg}`);
    }
  }
}

// ===== 插件入口 =====

// storage 声明为 required 而非 optional：向量全部存在 storage 上的 vectors.json 里，没有 storage
// 连冷启动读取都做不到，更不可能落盘。required 挣到关停次序——消费者先关、提供者后关：app.stop() 与
// 单独禁用、热重载唯一的 storage 提供者时都成立，onDispose 的落盘写得进去。
const uses = { storage, provide, config, logger, lifecycle };

export default definePlugin({
  name: '@aalis/plugin-vectorstore-flat',
  displayName: t('displayName'),
  subsystem: 'embedding',
  configSchema,
  uses,
  async apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);

    // toStorageUri 兼容旧格式 “data/vectorstore”
    const dirUri = toStorageUri(cfg.path);
    const dataUri = dirUri.endsWith('/') ? `${dirUri}vectors.json` : `${dirUri}/vectors.json`;
    const store = new FlatVectorStore(caps.storage.use, dataUri, caps.logger.use);
    await store.init();

    caps.logger.use.info(`向量数据库已加载: ${await store.size()} 条记录, 存储 URI=${dataUri}`);

    caps.provide.use(vectorstore, store);

    // 必须 await：onDispose 支持异步（同组 lancedb 就是 await close），
    // void 化会让停机时最后一批向量来不及落盘就退出。
    caps.lifecycle.use.onDispose(async () => {
      await store.save();
    }, 'flat:store.save');
  },
});
