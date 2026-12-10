import { type Network, network } from '../../packages/api-network/src/index.js';
import { type App, definePlugin } from '../../packages/core/src/index.js';
import networkPlugin from '../../packages/plugin-network/src/index.js';

/**
 * 登记真的网络服务（@aalis/plugin-network）并等它激活。config 是它的插件配置，不给时全用默认：直连，取不可信网址只放行
 * 公网单播地址。联网插件的用例先登记它，再登记被测插件
 */
export async function registerNetwork(app: App, config: Record<string, unknown> = {}): Promise<void> {
  await app.plugins.register(networkPlugin, config);
}

/**
 * 以 instanceId 为名登记一个只声明 network 的插件，交回它绑定的网络服务：每次调用以这个实例 id 为调用方，
 * 网络服务的 instanceEgress 按它选出口
 */
export async function networkFor(app: App, instanceId: string): Promise<Network> {
  let bound: Network | undefined;
  await app.plugins.register(
    definePlugin({
      name: instanceId,
      uses: { network },
      apply({ network }) {
        bound = network.use;
      },
    }),
  );
  if (!bound) throw new Error(`${instanceId} 没有激活：网络服务不在`);
  return bound;
}
