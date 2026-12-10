import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { afterEach, describe, expect, it } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import mcpClient from '../../packages/plugin-mcp-client/src/index.js';
import mcpServer from '../../packages/plugin-mcp-server/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerNetwork } from '../fixtures/network.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { freePort } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// MCP 两端自报的名字按应用名派生：客户端 `<应用名>-mcp-client`，服务端 `<应用名>-mcp-server`；宿主经 host-paths 给应用名，
// 不提供时按缺省。客户端连的是 node -e 启动的 stdio 替身，它把握手里收到的客户端名字写进工具说明；服务端只监听 127.0.0.1
// 的空闲端口
// ════════════════════════════════════════════════════════════

const TOKEN = 'zz-placeholder-token-0123456789abcdef';

/** 答 initialize 与 tools/list；唯一的工具 echo 的说明是握手里收到的客户端名字 */
const DOUBLE = `
let client = '';
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === 'initialize') client = message.params.clientInfo.name;
  const result =
    message.method === 'initialize'
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'double', version: '0.0.0' } }
      : message.method === 'tools/list'
        ? { tools: [{ name: 'echo', description: client, inputSchema: { type: 'object' } }] }
        : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
});`;

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 新建应用；给了 name 时宿主提供 host-paths，应用名是它 */
function appWith(name?: string): App {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  if (name !== undefined) provideHostPaths(app, join(tmpdir(), 'mcp-app-name-unused'), undefined, name);
  return app;
}

/** 启动客户端插件连替身，返回替身在握手里收到的客户端名字 */
async function clientName(name?: string): Promise<string | undefined> {
  const app = appWith(name);
  const registry = makeToolRegistry(silentLogger());
  app.bind({ provide }).provide.use(tools, registry);
  await registerNetwork(app);
  await app.plugins.register(mcpClient, {
    servers: [{ id: 'double', command: process.execPath, args: ['-e', DOUBLE] }],
  });
  return registry.getAll().find(tool => tool.name === 'mcp_double_echo')?.description;
}

/** 启动服务端插件，用 SDK 的 SSE 客户端连上，返回服务端自报的名字 */
async function serverName(name?: string): Promise<string | undefined> {
  const app = appWith(name);
  app.bind({ provide }).provide.use(tools, {
    getAll: () => [],
    getDefinitions: () => [],
    getSummaries: () => [],
    execute: async () => ({ content: '' }),
  } as never);
  const port = await freePort();
  await registerNetwork(app);
  await app.plugins.register(mcpServer, {
    port,
    bind: '127.0.0.1',
    token: TOKEN,
    toolGroups: [],
    maxLevel: 0,
  });
  await pluginsSettled(app);
  const client = new Client({ name: 'zz-test', version: '0.0.1' }, { capabilities: {} });
  await client.connect(
    new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    }),
  );
  try {
    return client.getServerVersion()?.name;
  } finally {
    await client.close();
  }
}

describe('MCP 两端自报的名字', () => {
  it('客户端：宿主给了应用名时是 <应用名>-mcp-client，不提供时按缺省', async () => {
    expect(await clientName('zz')).toBe('zz-mcp-client');
    expect(await clientName()).toBe('aalis-mcp-client');
  });

  it('服务端：宿主给了应用名时是 <应用名>-mcp-server，不提供时按缺省', async () => {
    expect(await serverName('zz')).toBe('zz-mcp-server');
    expect(await serverName()).toBe('aalis-mcp-server');
  });
});
