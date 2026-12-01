// ----- 插件系统类型与纯辅助函数 -----
//
// 与运行时实现 (PluginManager) 分离，避免下游消费者只为类型而拉入 class。
// 实现详见 ../orchestration/plugin.ts。

import type { PluginDefinition } from '../composition/plugin-definition.js';

// ----- 插件状态 -----

/**
 * 一条登记此刻显示的状态，由登记上记的目标、失败与它的激活现算：有一次激活时，被定下要关的是 deactivating（到它关完为止），
 * 初始化还没成功返回的是 activating，返回了的是 active；没有激活时，被停机关掉的是 disposed（被卸载的关完就离开注册表），目标是停用的是
 * disabled，记着失败的是 error，其余是 pending（想跑、此刻没有在跑）。
 */
export type PluginState = 'pending' | 'activating' | 'active' | 'deactivating' | 'disabled' | 'disposed' | 'error';

/** 注册表里的一条插件实例（管理面经 `plugins.getPlugin` 读到的形状） */
export interface PluginEntry {
  definition: PluginDefinition;
  /** 实例 ID：单实例时与 definition.name 相同，多实例时为 `name:suffix` */
  instanceId: string;
  config: Record<string, unknown>;
  state: PluginState;
  /**
   * 激活失败的说明，由 {@link failure} 现算：错误消息后接 cause 链摘要（各层消息首行，以 ` ← ` 相连，至多 5 层；AggregateError
   * 层之后接子错误首行，至多 3 条）。非 Error 的值只取首行、限 200 字符。
   */
  error?: string;
  /**
   * 激活失败时抛出的原值（抛出 undefined 时是说明它的 Error；core 自己的失败带 `code`，取值见 `CoreFailureCode`）；enable、disable、reload 时清掉。
   * 可能不可序列化、可能含敏感数据，清掉之前一直留在内存里：出口只取其中挂的文字对象与 `code`，不得整体序列化或下发。
   * 只有声明了 pluginsService 的插件读得到（管理面）
   */
  failure?: unknown;
}

/**
 * 解析插件实例 ID
 *
 * 格式：`@scope/plugin-name:suffix` 或 `plugin-name:suffix` → { moduleName, suffix }；无 suffix 时 suffix 为 undefined。
 * 模块名是 npm 包名，不含 ':'，所以第一个 ':' 就是后缀的起点，后缀里可以再出现 '/' 或 ':'。
 */
export function parseInstanceId(instanceId: string): { moduleName: string; suffix?: string } {
  const colonIdx = instanceId.indexOf(':');
  if (colonIdx < 0) return { moduleName: instanceId };
  return {
    moduleName: instanceId.slice(0, colonIdx),
    suffix: instanceId.slice(colonIdx + 1),
  };
}
