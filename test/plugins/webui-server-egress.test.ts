import { afterEach, expect, it } from 'vitest';
import { IMAGE_PROXY_HEADER } from '../../packages/api-webui/src/index.js';
import { App } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { freePort, waitListening, webuiCookie } from '../helpers/net.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// WebUI 替网页做的出站经网络服务、走本实例的出口：插件市场连配置里的插件源（固定服务），图片代理取网页给的网址（不可信网址）。
// 目标写文档用地址 192.0.2.1，由假出口应答；只放行公网地址为此关掉。插件源与图片的端口不同，假出口记下的目标按此分开
// ════════════════════════════════════════════════════════════

loopbackOnly();

const TOKEN = 'zz-webui-egress-token-0000000000000';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it('WebUI 的插件市场与图片代理经它的出口', async () => {
  const egress = await fakeEgress();
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.unshift(() => app.stop());
  provideEvents(app);
  provideMemoryStorage(app);
  await registerNetwork(app, {
    egresses: [{ name: 'fake', url: egress.url }],
    instanceEgress: [{ instance: webuiServer.name, egress: 'fake' }],
    policy: { blockPrivate: false },
  });
  const port = await freePort();
  await app.plugins.register(webuiServer, {
    host: '127.0.0.1',
    port,
    autoOpen: false,
    tokenMode: 'fixed',
    fixedToken: TOKEN,
    marketplaceRegistry: 'http://192.0.2.1:4873',
  });
  await waitListening(port);

  const get = (path: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { cookie: webuiCookie(port, TOKEN), [IMAGE_PROXY_HEADER]: '1' },
    });
  // 本地没有的包：依赖图向插件源取它的清单
  expect((await get('/api/marketplace/depgraph?name=zz-remote-plugin')).status).toBe(200);
  // 假出口答的不是图片
  expect((await get(`/api/proxy/image?url=${encodeURIComponent('http://192.0.2.1/zz.png')}`)).status).toBe(415);
  expect(egress.hits.map(hit => hit.target)).toEqual(['192.0.2.1:4873', '192.0.2.1:80']);
});
