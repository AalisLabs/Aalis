import type { PluginStatusEntry } from '@aalis/kernel';

/**
 * 服务登记里条目算数的登记方：宿主的根（空串）与在运行、在激活的插件实例。正在关的插件（deactivating）从被定下要关到开始关
 * 之间，它登记的条目还在服务登记里，这些不算：内核判一个插件起不起得来时也不算被定下要关的提供者。启动告警、判缺与卸载前
 * 算谁会断服务都按这一条认提供者
 */
export function liveSeats(status: readonly Pick<PluginStatusEntry, 'instanceId' | 'state'>[]): ReadonlySet<string> {
  return new Set(['', ...status.filter(p => p.state === 'active' || p.state === 'activating').map(p => p.instanceId)]);
}
