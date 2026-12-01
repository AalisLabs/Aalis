import { agent } from '../../packages/api-agent/src/index.js';
import type { Provide } from '../../packages/core/src/index.js';

/**
 * 登记一个空的 agent 替身：只为让把 agent 声明成必需的插件（定时任务）起来、编排的发消息节点看到它在，用例不调它。登记归传入的
 * provide 所属的激活：在插件里传 caps.provide.use，插件卸掉时替身随它撤回
 */
export function provideAgent(provide: Provide): void {
  provide(agent, {} as never);
}
