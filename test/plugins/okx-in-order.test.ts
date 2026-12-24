import { afterEach, expect, it } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import okxTrading from '../../packages/plugin-okx-trading/src/index.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 同一步里叫的几次动账户的调用按叫的先后发给交易所，前一次还在等批的时候后一次也等：先调杠杆再下单的，下单时杠杆已经调好；先撤单
// 再下单的，下单时占着的钱已经放出来；先撤单再查的，查到的是撤完的。真的工具注册表，网络服务与守卫是替身，前一次晚一会儿才批。
// ════════════════════════════════════════════════════════════

let app: App;
afterEach(() => app.stop());

type Call = readonly [name: string, args: Record<string, unknown>];
const LEVERAGE: Call = ['okx_set_leverage', { instId: 'BTC-USDT-SWAP', lever: '3', mgnMode: 'cross' }];
const CANCEL: Call = ['okx_cancel_order', { instId: 'BTC-USDT', ordId: '1' }];
const ORDER: Call = [
  'okx_place_order',
  { instId: 'BTC-USDT', tdMode: 'cash', side: 'buy', ordType: 'market', sz: '1' },
];
const PENDING: Call = ['okx_get_pending_orders', {}];

it.each<[string, Call, Call, string[]]>([
  ['先调杠杆再下单', LEVERAGE, ORDER, ['account/set-leverage', 'trade/order']],
  ['先撤单再下单', CANCEL, ORDER, ['trade/cancel-order', 'trade/order']],
  ['先撤单再查挂单', CANCEL, PENDING, ['trade/cancel-order', 'trade/orders-pending']],
])('%s', async (_what, first, second, expected) => {
  const sent: string[] = [];
  const registry = makeToolRegistry(silentLogger());
  registry.setExecutionGuard(async ({ name }) => {
    if (name === first[0]) await new Promise(resolve => setTimeout(resolve, 50));
    return { ok: true };
  });
  app = new App({ logger: silentLogger() });
  const host = app.bind({ provide });
  host.provide.use(tools, {
    register: (tool: Omit<RegisteredTool, 'pluginName'>) => registry.register(tool, okxTrading.name, ''),
    registerGroup: () => () => {},
  } as never);
  host.provide.use(network, {
    fetchFixed: async (_instance: string, url: string) => {
      sent.push(new URL(url).pathname.replace('/api/v5/', ''));
      return new Response(JSON.stringify({ code: '0', msg: '', data: [] }));
    },
  } as never);
  const config = { apiKey: 'k', secretKey: 's', passphrase: 'p', demo: true, enableTrading: true };
  await app.plugins.register(okxTrading, config);
  await Promise.all(
    [first, second].map(([name, args]) =>
      registry.execute(name, args, toolRequest({ sessionId: 's', turnId: 't', callId: name, inbound: {} })),
    ),
  );
  expect(sent).toEqual(expected);
});
