import { afterEach, expect, it } from 'vitest';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import okxTrading from '../../packages/plugin-okx-trading/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// okx-trading 连交易所接口（配置里的 baseUrl）走本实例的出口。接口地址写文档用地址 192.0.2.1，由假出口应答；工具登记是替身。
// 连接动作前拒绝本机回环以外的目标：实现退回直连时，用例也不出本机
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it('okx-trading 的连接经它的出口', async () => {
  const proxy = await fakeEgress();
  cleanups.push(proxy.close);
  const app = new App({ logger: silentLogger() });
  cleanups.unshift(() => app.stop());
  const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  app.bind({ provide }).provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      registered.set(tool.definition.function.name, tool);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app, {
    egresses: [{ name: 'fake', url: proxy.url }],
    instanceEgress: [{ instance: okxTrading.name, egress: 'fake' }],
  });
  await app.plugins.register(okxTrading, {
    apiKey: 'k',
    secretKey: 's',
    passphrase: 'p',
    demo: true,
    baseUrl: 'http://192.0.2.1',
  });
  const tool = registered.get('okx_get_ticker');
  if (!tool) throw new Error('okx_get_ticker 没有登记');

  await tool.handler({ instId: 'BTC-USDT' }, toolContext({ sessionId: 's' }));
  expect(proxy.hits.map(hit => hit.target)).toEqual(['192.0.2.1:80']);
});
