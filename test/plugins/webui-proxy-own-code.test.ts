import { expect, it } from 'vitest';
import type { Network } from '../../packages/api-network/src/index.js';
import { IMAGE_PROXY_HEADER } from '../../packages/api-webui/src/index.js';
import { registerProxyRoutes } from '../../packages/plugin-webui-server/src/routes/proxy.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 图片代理的地址谁都写得出来：她的回复、群里别人的话、同一台机器别的端口上的网页，浏览器照着去取时一样带着登录 cookie。
// 只有前端自己的代码带得上自定义的请求头，不带的不对外发请求

it('不带请求头的（<img>、样式、链接里的地址）回 403，不去取；带了的照取', async () => {
  const fetched: string[] = [];
  const network = {
    fetchUntrusted: async (url: string) => {
      fetched.push(url);
      return new Response('', { status: 404 });
    },
  } as unknown as Network;
  const { expressApp, invoke } = captureRoutes();
  registerProxyRoutes(expressApp as never, silentLogger(), network);
  const url = 'https://tracker.example/p.png';

  const refused = await invoke('GET /api/proxy/image', { query: { url }, headers: { 'sec-fetch-dest': 'image' } });
  expect(refused).toEqual({
    status: 403,
    body: { error: `图片代理只答应前端代码发的请求：缺请求头 ${IMAGE_PROXY_HEADER}` },
  });
  expect(fetched).toEqual([]);

  const answered = await invoke('GET /api/proxy/image', { query: { url }, headers: { [IMAGE_PROXY_HEADER]: '1' } });
  expect(answered.status).toBe(404);
  expect(fetched).toEqual([url]);
});
