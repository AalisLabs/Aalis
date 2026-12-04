import { afterEach, describe, expect, it } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import mcpClient from '../../packages/plugin-mcp-client/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerNetwork } from '../fixtures/network.js';
import { pageHost } from '../fixtures/page-host.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// mcp-client 连不上某个 MCP 服务器时发 error 提示（标题写哪个服务器，detail 先写怎么修再接原因，跳转去配置），出现在「需要处理」
// 与插件详情；提示归属这次激活，改好配置重载后连上了，提示随旧激活撤回、新激活不再发。
//
// MCP 服务器用测试替身：node -e 启动的 stdio 进程，按行收 JSON-RPC，答 initialize 与 tools/list；连不上的替身一启动就退出。
// 提示收在 webui-server 的真实登记表里（page-host），不监听端口
// ════════════════════════════════════════════════════════════

const DOUBLE = `
const lines = require('node:readline').createInterface({ input: process.stdin });
lines.on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result =
    message.method === 'initialize'
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'double', version: '0.0.0' } }
      : message.method === 'tools/list'
        ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
        : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
});`;
const BROKEN = 'process.exit(3)';
/** 提示 detail 的修法部分，后面接连不上的原因 */
const FIX = '检查这台服务器的 command、args 与 env（它要的环境变量），改好后保存配置即重连。原因：';

const server = (id: string, script: string) => ({ id, command: process.execPath, args: ['-e', script] });

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('plugin-mcp-client 连不上时发提示', () => {
  it('连不上的发 error 提示、连上的不发；改好配置重载后连上，提示撤回，它的工具注册上', async () => {
    const errors: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn() {},
      error: (...args: unknown[]) => void errors.push(args.map(String).join(' ')),
      child: () => logger,
    };
    const host = pageHost();
    const app = new App({ logLevel: 'error', logger });
    apps.push(app);
    const registry = makeToolRegistry(logger);
    app.bind({ provide }).provide.use(tools, registry);
    app.bind({ provide }).provide.use(webuiServer, host.service);
    await registerNetwork(app);

    await app.plugin(mcpClient, { servers: [server('flaky', BROKEN), server('steady', DOUBLE)] });
    expect(app.plugins.getPlugin(mcpClient.name)?.state).toBe('active');
    const [notice] = host.notices();
    expect(toSource(host.notices())).toEqual([
      {
        instance: mcpClient.name,
        id: 'connect:flaky',
        level: 'error',
        title: 'MCP 服务器「flaky」连不上',
        detail: expect.stringMatching(new RegExp(`^${FIX}\\S`)),
        open: 'config',
      },
    ]);
    const reason = toSource(notice.detail)?.slice(FIX.length);
    expect(errors).toEqual([`连接 MCP server "flaky" 失败: ${reason}`]);
    expect([renderIn(notice.title, 'en'), renderIn(notice.detail, 'en')]).toEqual([
      'Cannot connect to MCP server “flaky”',
      `Check this server's command, args and env (the environment variables it needs); saving the configuration after fixing them reconnects it. Reason: ${reason}`,
    ]);
    const names = () => registry.getAll().map(tool => tool.name);
    expect(names()).toContain('mcp_steady_echo');
    expect(names()).not.toContain('mcp_flaky_echo');

    await app.plugins.reload(mcpClient.name, {
      config: { servers: [server('flaky', DOUBLE), server('steady', DOUBLE)] },
    });
    expect(host.notices()).toEqual([]);
    expect(names()).toEqual(expect.arrayContaining(['mcp_flaky_echo', 'mcp_steady_echo']));
    expect(errors).toHaveLength(1);
  });
});
