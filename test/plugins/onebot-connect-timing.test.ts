import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPlatformAdapters, platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, type Logger, provide } from '../../packages/core/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import contributionsPlugin from '../../packages/plugin-contributions/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { provideRooms } from '../fixtures/rooms.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 连接时机：适配器激活就连接，不等别的插件：一个插件初始化一直不结束时照样连上。一条连接建立时当场抛错只挡住这一条：记一条
// error，它在连接列表里是离线，别的连接照常连上。
// 连的是进程内在 127.0.0.1 启动的 ws 服务端，不连任何外部服务。
// ════════════════════════════════════════════════════════════

/** 用到的 ws 服务端面（ws 是 onebot 包的依赖，test/ 解析不到它的类型） */
interface WsServer {
  once(event: 'listening', listener: () => void): void;
  on(event: 'connection', listener: () => void): void;
  address(): AddressInfo;
  close(callback: () => void): void;
}
const { WebSocketServer } = createRequire(
  new URL('../../packages/plugin-adapter-onebot/package.json', import.meta.url),
)('ws') as { WebSocketServer: new (options: { port: number; host: string }) => WsServer };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * 适配器与一个 apply 卡在 release 之前的插件一起登记；connected() 是实现端收到的连接数，problems 是记下的 warn 与 error（各带
 * 级别），statuses() 是适配器连接列表里各条的状态。accessTokens 逐条给出各连接的凭据（undefined 即不带），连的都是这一个服务端
 */
async function world(...accessTokens: Array<string | undefined>) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(resolve => wss.once('listening', () => resolve()));
  cleanups.push(() => new Promise<void>(resolve => wss.close(() => resolve())));
  let connections = 0;
  wss.on('connection', () => void connections++);

  const problems: string[] = [];
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      void problems.push(`${level} ${args.map(String).join(' ')}`);
  const logger: Logger = { debug() {}, info() {}, warn: record('warn'), error: record('error'), child: () => logger };
  const app = new App({ logger });
  provideEvents(app);
  provideGateway(app);
  provideRooms(app);
  cleanups.push(() => app.stop());
  const root = app.bind({ provide });
  root.provide.use(storage, {} as never);
  root.provide.use(processService, {} as never);
  await app.plugins.register(memoryInMemoryPlugin);
  const gate = deferred();
  cleanups.push(() => gate.resolve());
  const slow = definePlugin({
    name: 'zz-slow',
    async apply() {
      await gate.promise;
    },
  });
  await registerNetwork(app);
  const loaded = Promise.all([
    app.plugins.register(contributionsPlugin),
    app.plugins.register(onebot, {
      // 写明协议：连上就算在线，不等探测（服务端不回任何动作，协议设成自动时探不出、一直不算在线）
      connections: (accessTokens.length > 0 ? accessTokens : [undefined]).map(accessToken => ({
        url: `ws://127.0.0.1:${wss.address().port}`,
        accessToken,
        protocol: 'v11',
      })),
    }),
    app.plugins.register(slow),
  ]);
  await vi.waitFor(() => expect(app.plugins.getPlugin(slow.name)?.state).toBe('activating'));
  expect(app.plugins.getPlugin(onebot.name)?.state).toBe('active');
  const adapters = app.bind({ platform }).platform;
  const statuses = () =>
    getPlatformAdapters(adapters)
      .find(adapter => adapter.platform === 'onebot')
      ?.getConnections?.()
      .map(connection => connection.status);
  return { app, loaded, release: () => gate.resolve(), problems, connected: () => connections, statuses };
}

describe('onebot 连接时机', () => {
  it('别的插件还在初始化（一直不结束）时照样连接，之后再有插件起来也不再连一遍', async () => {
    const w = await world();
    await vi.waitFor(() => expect(w.connected()).toBe(1));
    expect(w.app.plugins.getPlugin('zz-slow')?.state).toBe('activating');

    w.release();
    await w.loaded;
    await w.app.plugins.register(definePlugin({ name: 'zz-later', apply() {} }));
    await pluginsSettled(w.app);
    await sleep(100);
    expect(w.connected()).toBe(1);
  });

  it('一条连接的凭据里有请求头放不下的字符、建立连接时当场抛错：记一条 error，这条是离线，另一条照常连上，适配器仍在线', async () => {
    const w = await world('令牌', undefined);
    await vi.waitFor(() => expect(w.connected()).toBe(1));
    await vi.waitFor(() => expect(w.statuses()).toEqual(['offline', 'online']));
    expect(w.problems.filter(line => line.includes('Invalid character in header content'))).toEqual([
      expect.stringMatching(/^error /),
    ]);
    expect(w.app.plugins.getPlugin(onebot.name)?.state).toBe('active');
  });
});
