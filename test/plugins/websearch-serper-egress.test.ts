import { afterEach, expect, it } from 'vitest';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import serper from '../../packages/plugin-websearch-serper/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// websearch-serper 连搜索接口（网页与图片搜索，地址写死在代码里，https）走本实例的出口：经假出口建隧道，假出口收到 TLS
// 握手即关，不往外连，目标主机由代理一侧处理、本机不解析。工具登记是替身。连接动作前拒绝本机回环以外的目标：实现退回直连时，
// 用例也不出本机
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it('websearch-serper 的连接经它的出口', async () => {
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
    instanceEgress: [{ instance: serper.name, egress: 'fake' }],
  });
  await app.plugins.register(serper, { apiKey: 'zz-key', enableCompression: false });
  for (const name of ['web_search', 'search_images']) {
    const tool = registered.get(name);
    if (!tool) throw new Error(`${name} 没有登记`);
    await tool.handler({ query: 'zz' }, toolContext({ sessionId: 's' }));
  }
  expect(proxy.hits.map(hit => hit.target)).toEqual(['google.serper.dev:443', 'google.serper.dev:443']);
  expect(proxy.tlsHellos).toEqual(['google.serper.dev:443', 'google.serper.dev:443']);
});
