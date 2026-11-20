// ============================================================
// plugin-topology.ts — 插件依赖图工具
//
// topoSortByDeps：按"提供者→消费者"方向的 Kahn 拓扑排序，决定激活次序。
// 关闭次序不在这里：那由关停编排按实际依赖与归属决定（orchestration/close-plan.ts）。
// ============================================================

import { heapPop, heapPush } from './min-heap.js';
import type { PluginRecord } from './plugin-activation.js';
import type { LogWriter } from '../infrastructure/logger.js';

/**
 * 按"提供者 → 消费者"方向的拓扑排序（Kahn），结果正序即激活顺序。
 * required 依赖方排在该服务的首个声明提供者之后（依赖方自己就是首个声明者时不加边）。其余声明提供者不参与排序：
 * 依赖方激活时挂到此刻在场的提供者里选中的那一家，之后按挑选规则换人。同时就绪的插件按登记序取，冷启动与提供者
 * 重启后的重新激活走同一个确定次序。
 *
 * 仅 required 依赖参与建图：optional 的语义是"如果存在则消费"，缺席照样激活，
 * 不应制造排序约束——否则插件之间互为 optional 会产生伪环并退化到声明序。
 *
 * 残留环（仅由 required 形成的真环）按声明序兜底追加。
 */
export function topoSortByDeps(entries: PluginRecord[], logger: LogWriter): PluginRecord[] {
  const firstProvider = new Map<string, string>();
  for (const e of entries) {
    for (const service of e.spec.provides ?? []) {
      if (!firstProvider.has(service)) firstProvider.set(service, e.instanceId);
    }
  }
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, Set<string>>();
  for (const e of entries) {
    inDegree.set(e.instanceId, 0);
    dependents.set(e.instanceId, new Set());
  }
  for (const e of entries) {
    for (const service of e.spec.required) {
      const providerId = firstProvider.get(service);
      // 一个提供者可能是依赖方好几个服务的首个声明者：边只记一次
      if (providerId === undefined || providerId === e.instanceId || dependents.get(providerId)!.has(e.instanceId))
        continue;
      dependents.get(providerId)!.add(e.instanceId);
      inDegree.set(e.instanceId, inDegree.get(e.instanceId)! + 1);
    }
  }
  const result: PluginRecord[] = [];
  // 就绪者里取登记序最早的（而非先就绪的）：激活次序只由依赖与登记序决定。堆里是就绪登记的位次，
  // 每个登记在入度降到 0 时进一次，取出的就是此刻就绪者里位次最小的
  const rank = new Map(entries.map((e, i) => [e.instanceId, i]));
  const ready: number[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) heapPush(ready, rank.get(id)!);
  }
  while (ready.length) {
    const entry = entries[heapPop(ready)];
    result.push(entry);
    for (const dep of dependents.get(entry.instanceId)!) {
      inDegree.set(dep, inDegree.get(dep)! - 1);
      if (inDegree.get(dep) === 0) heapPush(ready, rank.get(dep)!);
    }
  }
  if (result.length < entries.length) {
    const seen = new Set(result.map(e => e.instanceId));
    for (const e of entries) {
      if (!seen.has(e.instanceId)) result.push(e);
    }
    logger.warn(`topoSortByDeps: 检测到 required 依赖环，残留 ${entries.length - seen.size} 个按声明序追加`);
  }
  return result;
}
