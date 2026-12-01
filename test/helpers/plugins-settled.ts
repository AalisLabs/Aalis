import { setImmediate } from 'node:timers';
import type { PluginManagerService } from '../../packages/core/src/index.js';

/** 让出一轮宏任务：只绕微任务的工作此刻都已做完。取 node:timers 的 setImmediate，用例换上假定时器时照样让得出去 */
export const macrotask = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/**
 * 等到没有正在初始化、也没有正在关的插件：让出一轮宏任务再看，还有就再让一轮。只绕微任务的工作（排着的评估、同步或只等
 * 微任务的初始化与关闭）在第一轮之前都已做完。
 */
export async function pluginsSettled(app: { plugins: Pick<PluginManagerService, 'getStatus'> }): Promise<void> {
  do await macrotask();
  while (app.plugins.getStatus().some(entry => entry.state === 'activating' || entry.state === 'deactivating'));
}
