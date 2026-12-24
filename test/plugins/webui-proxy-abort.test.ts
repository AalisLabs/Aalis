import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Network } from '../../packages/api-network/src/index.js';
import { IMAGE_PROXY_HEADER } from '../../packages/api-webui/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { registerProxyRoutes } from '../../packages/plugin-webui-server/src/routes/proxy.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { boundNetwork } from '../helpers/bound-network.js';

// ════════════════════════════════════════════════════════════
// 图片代理替浏览器的那次请求取图：客户端断开（换页、切走会话）时，连上游与读文件头这一段也随之停下，不等满
// 15 秒时限；客户端已经不在，不记「图片代理失败」的告警。上游拒绝（不是 2xx）时状态码转给浏览器，并记一条告警，写明是哪个主机、什么状态码；网址里有签名，不写进日志。
// 上游是本机桩，经网络服务取（只放行公网地址这一条为此关掉）；客户端断开用路由夹具的连接事件源 emit('close') 模拟。
// ════════════════════════════════════════════════════════════

const HEADERS = { [IMAGE_PROXY_HEADER]: '1' };

let network: Network;
let stopNetwork: () => Promise<void>;
beforeAll(async () => {
  ({ network, stop: stopNetwork } = await boundNetwork({ policy: { blockPrivate: false } }));
});
afterAll(() => stopNetwork());

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 本机上游桩：head 为真时回响应头、只发两个字节就停住，否则什么都不回；requested、closed 记那条请求 */
async function upstream(head: boolean) {
  const seen = { requested: false, closed: false };
  const server = createServer((req, res) => {
    seen.requested = true;
    req.on('close', () => {
      seen.closed = true;
    });
    if (head) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write(Buffer.from([0x89, 0x50]));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.png` };
}

function mount() {
  const warns: string[] = [];
  const logger = {
    debug() {},
    info() {},
    warn: (message: string) => void warns.push(message),
    error() {},
    child: () => logger,
  } as unknown as Logger;
  const { expressApp, invoke } = captureRoutes();
  registerProxyRoutes(expressApp as never, logger, network);
  return { warns, invoke };
}

describe('图片代理随客户端断开中止', () => {
  it.each([
    ['连上游途中', false],
    ['读文件头途中', true],
  ])('%s客户端断开：到上游的请求随之断开，不记告警', async (_label, head) => {
    const up = await upstream(head);
    const { warns, invoke } = mount();
    const connection = new EventEmitter();
    const reply = invoke('GET /api/proxy/image', { query: { url: up.url }, headers: HEADERS }, connection);
    await expect.poll(() => up.seen.requested).toBe(true);
    connection.emit('close');
    await expect.poll(() => up.seen.closed).toBe(true);
    await reply;
    expect(warns).toEqual([]);
  });
});

describe('图片代理遇上游拒绝', () => {
  it('上游回 403：状态码转给浏览器，告警写主机名与状态码', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(403);
      res.end('forbidden');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.png?rkey=zz`;
    const { warns, invoke } = mount();
    const reply = await invoke('GET /api/proxy/image', { query: { url }, headers: HEADERS });
    expect(reply.status).toBe(403);
    expect(warns).toEqual(['图片代理失败（127.0.0.1）：上游返回 403']);
  });
});
