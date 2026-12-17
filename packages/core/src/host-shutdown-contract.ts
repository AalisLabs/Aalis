/**
 * host-shutdown-contract.ts — 宿主关机契约
 *
 * 关机是宿主的事：停机最多等多久、停完怎样结束运行，只有宿主知道。平台交来结束运行的办法时，本包的 createHost 把关机作为
 * host-shutdown 服务独占登记在根上，与宿主自己发起的停机（Node 宿主的终止信号）走同一条；不能由插件关掉的宿主（如嵌入式宿主）
 * 不交，也就不提供它。插件在 uses 里以可选依赖声明，缺席即「这个宿主不能由插件关」。
 */

import { defineService } from '@aalis/kernel';

export interface HostShutdown {
  /**
   * 请求关机：宿主停掉应用，然后结束运行。受理后立即返回，停机在之后进行；已在停机时再调，不另起一次。
   * 停机一开始插件就陆续关闭，要在关机之前发出去的消息，先发完再调它。
   */
  shutdown(): void;
}

export const hostShutdown = defineService<HostShutdown>('host-shutdown');
