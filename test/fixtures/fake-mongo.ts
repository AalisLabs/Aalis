import { createRequire } from 'node:module';
import { MongoMemoryService } from '../../packages/plugin-memory-mongodb/src/index.js';
import { fixedLimits, type Limits } from './memory-limits.js';

/** 插件自己用的那份驱动里的 BSON */
const { BSON } = createRequire(new URL('../../packages/plugin-memory-mongodb/package.json', import.meta.url))(
  'mongodb',
) as {
  BSON: {
    serialize(doc: object, options: { ignoreUndefined: boolean }): Uint8Array;
    deserialize(bytes: Uint8Array): Record<string, unknown>;
  };
};

type Doc = Record<string, unknown> & { _id: unknown };
type Filter = Record<string, unknown>;
type Update = { $set: Record<string, unknown> };

/**
 * 存与读都经 BSON，选项同驱动的缺省（undefined 存成 null）：值存下的样子与真库相同（Date、NaN 原样，字符串按 UTF-8 存、落单的
 * 代理项成 U+FFFD），交出的是拷贝
 */
const stored = <T extends object>(doc: T): T => BSON.deserialize(BSON.serialize(doc, { ignoreUndefined: false })) as T;

/** 文档里 a.b 这样的路径上的值；路上是数组的取各元素的值，合成一个数组 */
const at = (doc: Doc, path: string): unknown =>
  path.split('.').reduce<unknown>((v, k) => {
    const step = (parent: unknown) => (parent as Record<string, unknown> | null | undefined)?.[k];
    return Array.isArray(v) ? v.map(step) : step(v);
  }, doc);

/** 排序与比较用的次序：没有的与 null 最小，其余按 < 比（替身只遇到数与字符串） */
function order(a: unknown, b: unknown): number {
  if (a == null || b == null) return a == null ? (b == null ? 0 : -1) : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 替身认得的条件：相等（null 也认没有这个字段的）、$and、$or、$ne、$in、$nin、$gt、$gte、$lt、$lte、$regex（可带 $options，值是
 * 数组时有一个元素合就算；写了 \u 的抛错，服务端的正则不认它）；键可以是 a.b 这样的路径。别的写法抛错，不默默当作满足
 */
function matches(doc: Doc, filter: Filter): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$and') return (cond as Filter[]).every(branch => matches(doc, branch));
    if (key === '$or') return (cond as Filter[]).some(branch => matches(doc, branch));
    const value = at(doc, key);
    if (cond === null) return value == null;
    if (typeof cond !== 'object' || Array.isArray(cond)) return value === cond;
    const { $options, ...ops } = cond as Record<string, unknown>;
    return Object.entries(ops).every(([op, arg]) => {
      const has = value !== undefined && value !== null;
      if (op === '$ne') return arg === null ? has : value !== arg;
      if (op === '$in') return (arg as unknown[]).some(a => (a === null ? !has : value === a));
      if (op === '$nin') return !(arg as unknown[]).some(a => (a === null ? !has : value === a));
      if (op === '$gt') return has && order(value, arg) > 0;
      if (op === '$gte') return has && order(value, arg) >= 0;
      if (op === '$lt') return has && order(value, arg) < 0;
      if (op === '$lte') return has && order(value, arg) <= 0;
      if (op === '$regex') {
        if (/(?<!\\)(?:\\\\)*\\u/.test(arg as string)) throw new Error('Regular expression is invalid: \\u');
        const pattern = new RegExp(arg as string, $options as string | undefined);
        return [value].flat().some(v => typeof v === 'string' && pattern.test(v));
      }
      throw new Error(`替身不认 ${op}`);
    });
  });
}

/** upsert 插入的文档：条件里相等的字段，加上 $set */
const upserted = (filter: Filter, update: Update) => ({
  ...Object.fromEntries(Object.entries(filter).filter(([key, v]) => !key.startsWith('$') && typeof v !== 'object')),
  ...update.$set,
});

/**
 * 内存里的集合替身，只认记忆后端用到的操作与写法，照服务端的规矩：sort、skip、limit 不论调用的先后都按排序、跳过、限条数做；
 * limit(0) 表示不限条数、limit 不是整数时报错，skip 不是非负整数时报错。排序键全部平票时按 _id 与第一个排序键反向排——这是
 * 对抗方向：查询漏了 _id 次键时，同毫秒的几条就会倒着出来。_id 是写入的序号。
 *
 * 认不了的写法：投影（project）只支持列出要取的顶层字段；不建索引、不查唯一约束；批量写只认 updateOne（可带 upsert）与 deleteOne；
 * 不模拟写入出错（文档过大、连接断开），insertMany、bulkWrite 有序与无序的分别看不出。这些在真库上的表现由真库核对
 */
export function fakeCollection() {
  const docs: Doc[] = [];
  let next = 0;
  const insert = (doc: Record<string, unknown>) => {
    docs.push(stored({ _id: ++next, ...doc }));
  };
  const set = (hit: Doc[], update: Update) => {
    for (const d of hit) Object.assign(d, stored(update.$set));
    return { matchedCount: hit.length, modifiedCount: hit.length };
  };
  const updateOne = (filter: Filter, update: Update, options?: { upsert?: boolean }) => {
    const hit = docs.filter(d => matches(d, filter)).slice(0, 1);
    if (hit.length === 0 && options?.upsert) {
      insert(upserted(filter, update));
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    }
    return set(hit, update);
  };
  const deleteWhere = (filter: Filter, max: number) => {
    const doomed = docs.filter(d => matches(d, filter)).slice(0, max);
    for (const d of doomed) docs.splice(docs.indexOf(d), 1);
    return { deletedCount: doomed.length };
  };
  return {
    insertOne: async (doc: Record<string, unknown>) => {
      insert(doc);
      return { acknowledged: true };
    },
    insertMany: async (batch: Record<string, unknown>[]) => {
      if (batch.length === 0) throw new Error('Invalid BulkOperation, Batch cannot be empty');
      for (const doc of batch) insert(doc);
      return { acknowledged: true, insertedCount: batch.length };
    },
    countDocuments: async (filter: Filter) => docs.filter(d => matches(d, filter)).length,
    distinct: async (field: string, filter: Filter = {}) => [
      ...new Set(docs.filter(d => matches(d, filter)).map(d => at(d, field))),
    ],
    findOne: async (filter: Filter) => {
      const doc = docs.find(d => matches(d, filter));
      return doc ? stored(doc) : null;
    },
    find: (filter: Filter) => {
      let sort: Record<string, 1 | -1> | undefined;
      let projection: string[] | undefined;
      let skip = 0;
      let limit = 0;
      const cursor = {
        sort: (spec: Record<string, 1 | -1>) => {
          sort = spec;
          return cursor;
        },
        skip: (n: number) => {
          if (!Number.isInteger(n) || n < 0) throw new Error(`skip 须为非负整数，收到 ${n}`);
          skip = n;
          return cursor;
        },
        limit: (n: number) => {
          if (!Number.isInteger(n)) throw new Error(`limit 须为整数，收到 ${n}`);
          limit = n;
          return cursor;
        },
        project: (fields: Record<string, number>) => {
          projection = Object.keys(fields).filter(key => fields[key] === 1);
          return cursor;
        },
        toArray: async () => {
          let rows = docs.filter(d => matches(d, filter));
          if (sort) {
            const keys = Object.entries(sort);
            rows = rows.toSorted((a, b) => {
              for (const [key, dir] of keys) {
                const diff = order(at(a, key), at(b, key));
                if (diff !== 0) return diff * dir;
              }
              return order(a._id, b._id) * -keys[0][1];
            });
          }
          rows = rows.slice(skip);
          if (limit !== 0) rows = rows.slice(0, limit);
          return rows.map(row => stored(projection ? Object.fromEntries(projection.map(key => [key, row[key]])) : row));
        },
      };
      return cursor;
    },
    updateOne: async (filter: Filter, update: Update, options?: { upsert?: boolean }) =>
      updateOne(filter, update, options),
    updateMany: async (filter: Filter, update: Update) =>
      set(
        docs.filter(d => matches(d, filter)),
        update,
      ),
    deleteOne: async (filter: Filter) => deleteWhere(filter, 1),
    deleteMany: async (filter: Filter) => deleteWhere(filter, Infinity),
    bulkWrite: async (
      ops: Array<
        { updateOne: { filter: Filter; update: Update; upsert?: boolean } } | { deleteOne: { filter: Filter } }
      >,
    ) => {
      // 有序：按次序一条条做，出错即停
      for (const op of ops) {
        if ('updateOne' in op) updateOne(op.updateOne.filter, op.updateOne.update, op.updateOne);
        else deleteWhere(op.deleteOne.filter, 1);
      }
      return { acknowledged: true };
    },
  };
}

type Ctor = ConstructorParameters<typeof MongoMemoryService>;

/** 用两个集合替身（消息与元数据）直接构造 mongodb 的记忆服务，不经 apply（apply 会连真实的 mongod） */
export function fakeMongoMemory(limits?: Limits) {
  const messages = fakeCollection();
  const metadata = fakeCollection();
  const mem = new MongoMemoryService(messages as unknown as Ctor[0], metadata as unknown as Ctor[1], {
    limits: fixedLimits(limits),
    logger: { warn() {} },
  });
  return { mem, messages, metadata };
}
