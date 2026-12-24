// ----- 向量数据库服务接口 -----

import { defineService } from '@aalis/core';

/** 向量搜索结果条目 */
export interface VectorSearchResult {
  /** 余弦相似度分数 */
  score: number;
  /** 存储时附带的元数据 */
  metadata: Record<string, unknown>;
}

/** 向量数据库服务——由 vectorstore 插件提供 */
export interface VectorStoreService {
  /** 添加一条向量及其元数据 */
  add(vector: number[], metadata: Record<string, unknown>): Promise<void>;
  /**
   * 搜索最近邻，按分数从高到低返回。给了 filter 时只在 metadata 各字段都等于给定值的向量里找，给的是数组时等于其中之一就算
   * （空数组配不上任何一条），匹配规则与 list、deleteByFilter 相同；没给或给空对象时在全部向量里找
   */
  search(queryVector: number[], topK: number, filter?: Record<string, unknown>): Promise<VectorSearchResult[]>;
  /** 当前存储的向量总数 */
  size(): Promise<number>;
  /** 清空所有向量数据 */
  clear(): Promise<void>;
  /**
   * 列出匹配的向量的 metadata，一条向量一份，不带向量与分数，次序不定；没有匹配的交回空数组。匹配规则见 search，空对象匹配全部
   */
  list(filter: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  /** 删除匹配的向量（如 { sessionId: 'xxx' }），交回删了几条。匹配规则见 search，空对象一条也不删 */
  deleteByFilter(filter: Record<string, unknown>): Promise<number>;
  /** 持久化（由调用方或 dispose 触发）。交回时此刻库里的都已存下，没存下的抛出原因 */
  save(): Promise<void>;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const vectorstore = defineService<VectorStoreService>('vectorstore');
