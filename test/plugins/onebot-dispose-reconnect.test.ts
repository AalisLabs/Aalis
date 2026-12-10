import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { App, type Logger, provide } from '@aalis/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import onebot from '../../packages/plugin-adapter-onebot/src/index.js';
import contributionsPlugin from '../../packages/plugin-contributions/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { provideRooms } from '../fixtures/rooms.js';

// ════════════════════════════════════════════════════════════
// onebot 开始关（lifecycle.signal 已断）之后就不再重连：scheduleReconnect 不排新定时器，已排的定时器
// 到点时 doConnect 不再建连接。signal 在开始关的那一刻断开；这里让宿主的根跟随 onebot 提供的 platform，清理是异步的：
// onebot 开始关时撤回 platform、调这个清理，等它落定之后才跑自己的清理——这段时间 onebot 的 signal 已断、连接还没关，
// 正是这两处检查守的窗口。
// 连的是进程内在 127.0.0.1 启动的 ws 服务端，不连任何外部服务。
// ════════════════════════════════════════════════════════════

/** 用到的 ws 服务端面（ws 是 onebot 包的依赖，test/ 解析不到它的类型） */
interface WsServer {
  once(event: 'listening', listener: () => void): void;
  on(event: 'connection', listener: (socket: { terminate(): void }) => void): void;
  address(): AddressInfo;
  close(callback: () => void): void;
}
const { WebSocketServer } = createRequire(
  new URL('../../packages/plugin-adapter-onebot/package.json', import.meta.url),
)('ws') as { WebSocketServer: new (options: { port: number; host: string }) => WsServer };

// 轮询用 setImmediate：第二个用例假了 setTimeout
async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等待超时: ${what}`);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** whileClosing 在 onebot 开始关之后、它自己的清理之前执行 */
async function world(whileClosing: (h: { dropClient: () => void; lines: string[] }) => Promise<void>) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const sockets: Array<{ terminate(): void }> = [];
  server.on('connection', socket => void sockets.push(socket));
  const lines: string[] = [];
  const record = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  const logger: Logger = { debug() {}, info: record, warn: record, error: record, child: () => logger };
  const app = new App({ logger });
  provideEvents(app);
  provideGateway(app);
  provideRooms(app);
  cleanups.push(() => app.stop());
  const root = app.bind({ provide, events, platform });
  root.provide.use(storage, {} as never);
  root.provide.use(processService, {} as never);
  const dropClient = () => {
    for (const socket of sockets.splice(0)) socket.terminate();
  };
  root.platform.follow(() => () => whileClosing({ dropClient, lines }));
  const url = `ws://127.0.0.1:${server.address().port}`;
  await app.plugins.register(memoryInMemoryPlugin);
  await registerNetwork(app);
  await Promise.all([
    app.plugins.register(contributionsPlugin),
    app.plugins.register(onebot, { connections: [{ url }] }),
  ]);
  expect(app.plugins.getPlugin(onebot.name)?.state).toBe('active');
  await until(() => sockets.length === 1, '适配器连上服务端');
  return { app, lines, dropClient, sockets, server };
}

describe('onebot 开始关之后不再重连', () => {
  it('开始关之后、清理之前连接断开：不排重连定时器', async () => {
    let dropped = false;
    const w = await world(async ({ dropClient, lines }) => {
      dropClient();
      await until(() => lines.some(line => line.startsWith('OneBot 连接断开')), '客户端收到断开');
      dropped = true;
    });
    await w.app.stop();
    expect(dropped).toBe(true);
    expect(w.lines.filter(line => line.includes('后尝试重连'))).toEqual([]);
  });

  it('开始关之前已排的重连定时器在开始关之后、清理之前到点：不再建连接', async () => {
    let fired = false;
    const w = await world(async () => {
      vi.advanceTimersByTime(5000);
      fired = true;
    });
    // 只假计时器：重连定时器由测试在根的跟随清理里推进，网络 I/O 照常
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    w.dropClient();
    await until(() => w.lines.some(line => line.includes('后尝试重连')), '断开后排了重连');
    const before = w.lines.length;
    await w.app.stop();
    expect(fired).toBe(true);
    expect(w.lines.slice(before).filter(line => line.startsWith('正在连接 OneBot'))).toEqual([]);
  });
});
