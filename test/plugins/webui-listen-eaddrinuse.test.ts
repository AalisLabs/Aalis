import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { App } from '../../packages/core/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { freePort } from '../helpers/net.js';

// ════════════════════════════════════════════════════════════
// 端口被占（EADDRINUSE）时网络服务的监听拒绝。契约是「WebUI 无法启动、其余照常运行」：记一条 error 日志。监听地址没经
// 网络服务允许的拒绝走同一条路，见 webui-inbound.test.ts。
// ════════════════════════════════════════════════════════════

describe('webui-server：监听端口被占', () => {
  it('记一条 error 日志，不抛成 uncaughtException', async () => {
    const port = await freePort();
    const blocker = createServer();
    await new Promise<void>(r => blocker.listen(port, '127.0.0.1', r));
    const logHub = new LogHub();
    const errors: string[] = [];
    logHub.onEntry(e => {
      if (e.level === 'error') errors.push(e.message);
    });
    const app = new App({ logger: new DefaultLogger('app', 'warn', logHub) });
    provideEvents(app);
    provideMemoryStorage(app);
    try {
      await registerNetwork(app);
      await app.plugins.register(webuiServerPlugin, { port, host: '127.0.0.1', autoOpen: false });
      const hit = () => errors.some(m => m.includes('WebUI 监听') && m.includes('EADDRINUSE'));
      for (let i = 0; i < 150 && !hit(); i++) await new Promise(r => setTimeout(r, 20));
      expect(hit(), `错误日志：${JSON.stringify(errors)}`).toBe(true);
    } finally {
      await app.stop();
      await new Promise<void>(r => blocker.close(() => r()));
    }
  });
});
