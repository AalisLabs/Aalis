import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IMAGE_PROXY_HEADER } from '../../packages/api-webui/src/index.js';
import { registerProxyRoutes } from '../../packages/plugin-webui-server/src/routes/proxy.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { boundNetwork } from '../helpers/bound-network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 图片代理取不成时，告警与应答都写明为什么；网址只写主机名：路径与查询串里可能有签名，前面可能带账号密码。
// 网络服务是真的，fetch 是替身，不连出去

let bound: Awaited<ReturnType<typeof boundNetwork>>;
beforeEach(async () => {
  bound = await boundNetwork();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await bound.stop();
});

/** 取一次 url，交回记的告警与应答里的说明 */
async function proxied(url: string) {
  const warns: string[] = [];
  const { expressApp, invoke } = captureRoutes();
  const logger = { ...silentLogger(), warn: (line: string) => void warns.push(line) };
  registerProxyRoutes(expressApp as never, logger as never, bound.network);
  const { status, body } = await invoke('GET /api/proxy/image', {
    query: { url },
    headers: { [IMAGE_PROXY_HEADER]: '1' },
  });
  return { warns, status, error: toSource((body as { error: string }).error) };
}

it.each([
  [
    '带账号密码的网址',
    'http://someone:s3cret@192.0.2.1/a.png?rkey=SIGNED',
    '192.0.2.1',
    'Request cannot be constructed from a URL that includes credentials: 192.0.2.1',
  ],
  ['写错的网址', 'https://img.invalid:99999/a.png?rkey=SIGNED', '网址写错', '… 不是网址。'],
  ['里面有空格的网址', 'https://bad host.invalid/a.png?rkey=SIGNED', '网址写错', '… 不是网址。'],
])('%s：告警与应答里没有签名与密码', async (_what, url, host, reason) => {
  // 只放行公网单播地址的那一条会先拒绝 192.0.2.1
  await bound.stop();
  bound = await boundNetwork({ policy: { blockPrivate: false } });
  expect(await proxied(url)).toEqual({
    warns: [`图片代理失败（${host}）：${reason}`],
    status: 502,
    error: `代理失败：${reason}`,
  });
});

it('连不上：写底下的原因', async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 1.1.1.1:443') });
  });
  const reason = 'fetch failed ← connect ECONNREFUSED 1.1.1.1:443';
  expect(await proxied('https://1.1.1.1/a.png')).toEqual({
    warns: [`图片代理失败（1.1.1.1）：${reason}`],
    status: 502,
    error: `代理失败：${reason}`,
  });
});

it('到了时限：写明几秒没取完', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal(
    'fetch',
    (_url: string, { signal }: RequestInit) =>
      new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })),
  );
  const answer = proxied('https://1.1.1.1/a.png');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await answer).toEqual({
    warns: ['图片代理失败（1.1.1.1）：15 秒没取完，已停下'],
    status: 502,
    error: '代理失败：15 秒没取完，已停下',
  });
});
