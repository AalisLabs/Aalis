import type { ServiceContainer } from '../primitives/services.js';

/**
 * 一次服务变更是哪一种：新登记了一条，或没在关的登记方自行撤回了一条。改偏好、已开始关闭的激活撤回或被整体摘除条目
 * 不属于这两种
 */
export type ServiceChange = 'registered' | 'withdrawn';

export interface ServiceRuntime {
  readonly services: ServiceContainer;
  /** 某服务的选择可能变了（登记、撤回、改偏好）：同步调用各观察者（插件管理器的评估请求、跟随收敛、选择层的 watch） */
  serviceChanged(name: string, change?: ServiceChange): void;
  /** 订阅服务变更：在 {@link serviceChanged} 里同步调用；返回退订 */
  watchServices(watcher: (name: string, change?: ServiceChange) => void): () => void;
}
