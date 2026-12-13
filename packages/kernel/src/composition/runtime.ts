import type { ServiceContainer } from '../primitives/services.js';

import type { Resources } from '../resources/resources.js';

/** 装配与内置服务认的调用方：一次激活的这几项（结构上即激活记录的这几项） */
export interface Caller {
  /** 实例 id：本插件偏好认它 */
  readonly id: string;
  /** 清理归属：经它登记的条目记在这个身份名下，不是逻辑 id */
  readonly owner: symbol;
  readonly seat: string;
  readonly resources: Resources;
}

/**
 * 一次服务变更是哪一种：新登记了一条，或没在关的登记方自行撤回了一条。改偏好、已被定下要关的激活撤回或被整体摘除条目
 * 不属于这两种
 */
export type ServiceChange = 'registered' | 'withdrawn';

export interface ServiceRuntime {
  readonly services: ServiceContainer;
  /**
   * 某服务的选择可能变了（登记、撤回、改偏好）：同步调用看它的观察者（插件管理器的评估请求，这个服务的跟随收敛与选择层的 watch）。
   * 观察者里再引出的变更排在后面、由最外层这一次送完：返回时由它引出的都已送到
   */
  serviceChanged(name: string, change?: ServiceChange): void;
  /** 订阅服务变更：在 {@link serviceChanged} 里同步调用；给了 only 的只在这个服务变更时调用，排在不分服务的之后。返回退订 */
  watchServices(watcher: (name: string, change?: ServiceChange) => void, only?: string): () => void;
}
