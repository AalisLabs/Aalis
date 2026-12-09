import type { Network } from '../../packages/api-network/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { silentLogger } from './silent-logger.js';

/**
 * 不装被测插件、直接调它的模块函数的用例用的网络服务：在一个单独的应用里登记网络服务（config 是它的插件配置），交回它绑定的
 * 门面；用完调 stop
 */
export async function boundNetwork(
  config: Record<string, unknown> = {},
): Promise<{ network: Network; stop: () => Promise<void> }> {
  const app = new App({ logger: silentLogger() });
  await registerNetwork(app, config);
  return { network: await networkFor(app, 'zz-test'), stop: () => app.stop() };
}
