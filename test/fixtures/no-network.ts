import type { Network } from '../../packages/api-network/src/index.js';

/**
 * 不出网的网络服务替身，给直接调用插件内部函数、用不到网络的用例：取网址一律以记号失败，不建连接、不解析域名
 */
export const noNetwork: Pick<Network, 'fetchUntrusted'> = {
  fetchUntrusted: async url => {
    throw new Error(`zz-no-network: ${url}`);
  },
};
