import { setImmediate } from 'node:timers';
import type { PluginManagerService } from '../../packages/core/src/index.js';

/**
 * 等到没有正在初始化的插件：让出一轮宏任务再看，还有就再让一轮。只绕微任务的工作（排着的评估、同步或只等微任务的初始化与
 * 关闭）在第一轮之前都已做完。取 node:timers 的 setImmediate，用例换上假定时器时照样让得出去。
 *
 * 等不到的：关闭里等真实 I/O 或定时器的插件。它由管理动作关的，等那个动作返回；因依赖没了被关的，等它自己的清理回调。
 */
export async function pluginsSettled(app: { plugins: Pick<PluginManagerService, 'getStatus'> }): Promise<void> {
  do await new Promise<void>(resolve => setImmediate(resolve));
  while (app.plugins.getStatus().some(entry => entry.state === 'activating'));
}
