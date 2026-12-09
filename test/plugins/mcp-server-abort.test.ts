import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import mcpServer, { buildMcpServer } from '../../packages/plugin-mcp-server/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { freePort } from '../helpers/net.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// mcp-server 替客户端调工具时，交给工具的中止信号随客户端取消这次调用（notifications/cancelled；连接断开、被新连接挤掉时
// SDK 同样中止在途的请求）断开；本插件停用、重载时关掉连接，信号同样断开。工具是替身：一直不回，只在信号断开时落定。
// 停用那一条经真插件与 SDK 的 SSE 客户端，服务只监听 127.0.0.1 的空闲端口。
// ════════════════════════════════════════════════════════════

const PROBE = 'zz_probe';
const TOKEN = 'zz-placeholder-token-0123456789abcdef';

/** 工具服务替身：只有一个 0 级的工具，seen 记下每次调用的上下文，ended 记下落定了几次 */
function probeTools() {
  const seen: ToolCallContext[] = [];
  const ended = { count: 0 };
  const service = {
    getAll: () => [{ name: PROBE, exposed: PROBE, policy: { level: 0, confirm: false } }],
    execute: (_name: string, _args: Record<string, unknown>, ctx: ToolCallContext) => {
      seen.push(ctx);
      return new Promise(resolve =>
        ctx.signal?.addEventListener(
          'abort',
          () => {
            ended.count++;
            resolve({ content: 'zz-stopped' });
          },
          { once: true },
        ),
      );
    },
  };
  return { seen, ended, service };
}

describe('mcp-server 交给工具的中止信号', () => {
  it('客户端取消这次调用：信号断开', async () => {
    const { seen, service } = probeTools();
    const server = buildMcpServer(service as never, { toolGroups: [], maxLevel: 0 }, 'aalis');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'zz-client', version: '0.0.1' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const ac = new AbortController();
      const calling = client.callTool({ name: PROBE, arguments: {} }, undefined, { signal: ac.signal });
      await expect.poll(() => seen.length).toBe(1);
      ac.abort();
      await calling.catch(() => {});

      await expect.poll(() => seen[0].signal?.aborted, { timeout: 500 }).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('本插件停用：信号断开，在途的调用随之结束，停机落定', async () => {
    const port = await freePort();
    const app = new App({ logger: silentLogger() });
    const { seen, ended, service } = probeTools();
    app.bind({ provide }).provide.use(tools, service as never);
    await registerNetwork(app);
    await app.plugins.register(mcpServer, { port, token: TOKEN });
    await pluginsSettled(app);
    const client = new Client({ name: 'zz-client', version: '0.0.1' }, { capabilities: {} });
    await client.connect(
      new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      }),
    );
    try {
      // 客户端这一侧的结果不在这里查：连接被关掉后，它的 SSE 连接要等关掉客户端才放下这次请求
      void client.callTool({ name: PROBE, arguments: {} }).catch(() => {});
      await expect.poll(() => seen.length).toBe(1);

      await within(app.stop(), 5000);
      expect(seen[0].signal?.aborted).toBe(true);
      expect(ended.count).toBe(1);
    } finally {
      await client.close();
    }
  });
});
