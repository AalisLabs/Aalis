import { afterEach, expect, it } from 'vitest';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import toolSystem from '../../packages/plugin-tool-system/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';

// ════════════════════════════════════════════════════════════
// tool-system 的 http_request 经网络服务取不可信网址，走本实例的出口。目标写文档用地址 192.0.2.1，由假出口应答；只放行
// 公网地址为此关掉。工具登记是替身
// ════════════════════════════════════════════════════════════

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it('tool-system 的连接经它的出口', async () => {
  const proxy: FakeEgress = await fakeEgress({ body: 'via egress' });
  cleanups.push(proxy.close);
  const app = new App({ logLevel: 'error' });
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
    instanceEgress: [{ instance: toolSystem.name, egress: 'fake' }],
    policy: { blockPrivate: false },
  });
  await app.plugins.register(toolSystem, {});
  const request = registered.get('http_request');
  if (!request) throw new Error('http_request 没有登记');

  const out = JSON.parse(String(await request.handler({ url: 'http://192.0.2.1/a' }, toolContext({ sessionId: 's' }))));
  expect(out).toMatchObject({ status: 200, body: expect.stringContaining('via egress') });
  expect(proxy.hits.map(hit => hit.target)).toEqual(['192.0.2.1:80']);
});
