import type { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, type Logger } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { freePort, upgrade, waitListening, webuiCookie } from '../helpers/net.js';

// ════════════════════════════════════════════════════════════
// WebUI 经网络服务监听：WebSocket 的升级请求与普通请求一样先核对主机名，DNS 重绑定的网页带着 cookie 也升级不了。监听地址不是
// 本机回环、网络服务没打开开关时与端口被占同一条路：记一条 error、写明怎么打开，WebUI 不可用、插件照常激活，不改听回环地址。
// 本机以外的监听地址用文档用地址 192.0.2.1
// ════════════════════════════════════════════════════════════

const TOKEN = 'zz-webui-inbound-token-000000000000';

const apps: App[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const app of apps.splice(0)) await app.stop();
});

/** 启动 webui-server；logs 记下 info 与 error 两级的日志 */
async function start(host: string, port: number) {
  const logs: { info: string[]; error: string[] } = { info: [], error: [] };
  const logger: Logger = {
    debug() {},
    info: (message: string) => void logs.info.push(message),
    warn() {},
    error: (message: string) => void logs.error.push(message),
    child: () => logger,
  };
  const app = new App({ logLevel: 'info', logger });
  apps.push(app);
  provideEvents(app);
  provideMemoryStorage(app);
  await registerNetwork(app);
  await app.plugin(webuiServer, { host, port, autoOpen: false, tokenMode: 'fixed', fixedToken: TOKEN });
  return { app, logs };
}

describe('WebUI 的入站核对', () => {
  it('WebUI 的升级请求也核对主机名', async () => {
    const port = await freePort();
    await start('127.0.0.1', port);
    await waitListening(port);
    const rebound = await upgrade(
      port,
      '/admin',
      { cookie: webuiCookie(port, TOKEN), host: `evil.example:${port}` },
      sockets,
    );
    expect(rebound.status).toBe(421);
    expect((await upgrade(port, '/admin', { cookie: webuiCookie(port, TOKEN) }, sockets)).status).toBe(101);
  });

  it('监听地址不是本机回环、网络服务没打开开关：记一条 error 写明怎么打开，插件照常激活，不改听回环地址', async () => {
    const { app, logs } = await start('192.0.2.1', await freePort());
    await vi.waitFor(() => expect(logs.error).toHaveLength(1), { timeout: 3000, interval: 20 });
    expect(logs.error[0]).toContain('WebUI 监听 192.0.2.1:');
    expect(logs.error[0]).toContain(
      '监听地址 192.0.2.1 不是本机回环地址：先在网络出口的「入站」里打开「允许监听本机以外的地址」。',
    );
    expect(app.plugins.getPlugin(webuiServer.name)?.state).toBe('active');
    expect(logs.info.filter(message => message.startsWith('WebUI 已启动'))).toEqual([]);
  });
});
