import { agent } from '../../packages/api-agent/src/index.js';
import type { Provide } from '../../packages/core/src/index.js';

/**
 * 登记一个 agent 替身：只为让把 agent 声明成必需的插件（定时任务）起来、工作流的发消息节点看到它在。网关交消息之前先调它的
 * arrive，替身收下、什么都不记；排队的指令等它的 idle，替身当场落定（交不进它，总是空闲）；别的方法用例不调。登记归传入的
 * provide 所属的激活：在插件里传 caps.provide.use，插件卸掉时替身随它撤回
 */
export function provideAgent(provide: Provide): void {
  provide(agent, { arrive: async () => {}, idle: async () => {} } as never);
}
