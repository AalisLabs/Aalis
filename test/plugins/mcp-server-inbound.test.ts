import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import mcpServer from '../../packages/plugin-mcp-server/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { freePort } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// mcp-server 经网络服务监听：主机名与来源先由网络服务核对，不过的不交给它，带着对的令牌也一样；监听地址不是本机回环时要网络
// 服务打开「允许监听本机以外的地址」，关着时激活失败、写明怎么打开。本机以外的监听地址用文档用地址 192.0.2.1
// ════════════════════════════════════════════════════════════

const TOKEN = 'zz-placeholder-token-0123456789abcdef';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 启动插件，工具服务是空的；交回端口与插件的状态 */
async function start(bind = '127.0.0.1') {
  const port = await freePort();
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  app.bind({ provide }).provide.use(tools, {
    getAll: () => [],
    getDefinitions: () => [],
    getSummaries: () => [],
    execute: async () => ({ content: '' }),
  } as never);
  await registerNetwork(app);
  await app.plugins.register(mcpServer, { port, bind, token: TOKEN });
  await pluginsSettled(app);
  return { port, plugin: app.plugins.getPlugin(mcpServer.name) };
}

/** 带着对的令牌发一个请求，headers 里的 host 替换默认的 Host；交回状态码与正文 */
function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: { authorization: `Bearer ${TOKEN}`, ...headers },
      },
      res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          body += chunk;
        });
        res.once('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.once('error', reject);
    req.end();
  });
}

describe('mcp-server 的入站核对', () => {
  it('mcp-server 主机名不在名单回 421', async () => {
    const { port } = await start();
    const refused = await send(port, 'GET', '/zz', { host: `evil.example:${port}` });
    expect(refused.status).toBe(421);
    expect(refused.body).toMatch(/请求的主机名不在认的名单里/);
    // 按 IP 访问照常交给它：认证过了，路径不存在回 404
    expect((await send(port, 'GET', '/zz', { host: `127.0.0.1:${port}` })).status).toBe(404);
  });

  it('mcp-server 带别站 Origin 的 POST 回 403', async () => {
    const { port } = await start();
    const host = `127.0.0.1:${port}`;
    const refused = await send(port, 'POST', '/messages', { host, origin: 'https://evil.example' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatch(/请求来源与本服务不同源/);
    // 不带 Origin 的（MCP 客户端）照常交给它：还没有建流，回 409
    expect((await send(port, 'POST', '/messages', { host })).status).toBe(409);
  });

  it('监听地址不是本机回环、网络服务没打开开关：激活失败，原因写明怎么打开', async () => {
    const { plugin } = await start('192.0.2.1');
    expect(plugin?.state).toBe('error');
    expect(summarizeError(plugin?.failure)).toContain(
      '监听地址 192.0.2.1 不是本机回环地址：先在网络出口的「入站」里打开「允许监听本机以外的地址」。',
    );
  });
});
