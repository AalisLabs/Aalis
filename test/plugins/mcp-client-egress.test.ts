import { afterEach, describe, expect, it, vi } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import mcpClient from '../../packages/plugin-mcp-client/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';

// ════════════════════════════════════════════════════════════
// MCP 服务器子进程的环境：代理变量由网络服务按 mcp-client 这个实例的出口给，配置里给这台服务器写的 env 优先。SDK 的 stdio
// 传输起进程时把 env 叠在它自己挑的几项宿主变量（HOME、PATH 等，不含代理变量）上；这里换成只记下参数的替身，不起子进程。
// ════════════════════════════════════════════════════════════

const spawned = vi.hoisted(() => [] as Array<{ command: string; env?: Record<string, string> }>);

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    constructor(params: { command: string; env?: Record<string, string> }) {
      spawned.push(params);
    }
    async start(): Promise<void> {
      throw new Error('测试桩：不启动子进程');
    }
    async close(): Promise<void> {}
    async send(): Promise<void> {}
  },
}));

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

const apps: App[] = [];
const egresses: FakeEgress[] = [];
afterEach(async () => {
  spawned.length = 0;
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) await app.stop();
  for (const egress of egresses.splice(0)) await egress.close();
});

/** 登记网络服务（配置 networkConfig）与 mcp-client（一台服务器，配置里的 env 为 env）；交回交给 stdio 传输的 env */
async function serverEnvUnder(networkConfig: Record<string, unknown>, env: Record<string, string>) {
  const app = new App({ logger: silent });
  apps.push(app);
  app.bind({ provide }).provide.use(tools, makeToolRegistry(silent));
  await registerNetwork(app, networkConfig);
  await app.plugins.register(mcpClient, { servers: [{ id: 'zz', command: 'zz-mcp-server', env }] });
  expect(spawned).toHaveLength(1);
  return spawned[0].env;
}

describe('mcp-client 的连接经它的出口', () => {
  it('MCP 服务器拿到的代理变量按本实例的出口，配置里写的 env 优先', async () => {
    const egress = await fakeEgress();
    egresses.push(egress);
    const env = await serverEnvUnder(
      {
        egresses: [{ name: 'metered', url: egress.url }],
        instanceEgress: [{ instance: mcpClient.name, egress: 'metered' }],
      },
      { TOKEN: 'placeholder', HTTPS_PROXY: 'http://written.invalid:1' },
    );
    expect(env).toEqual({
      HTTP_PROXY: egress.url,
      HTTPS_PROXY: 'http://written.invalid:1',
      http_proxy: egress.url,
      https_proxy: egress.url,
      npm_config_proxy: egress.url,
      npm_config_https_proxy: egress.url,
      NODE_USE_ENV_PROXY: '1',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
      TOKEN: 'placeholder',
    });
  });

  it('直连时 MCP 服务器不带继承来的代理变量', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://inherited.invalid:1');
    const env = await serverEnvUnder({}, { TOKEN: 'placeholder' });
    expect(env).toEqual({ TOKEN: 'placeholder' });
  });
});
