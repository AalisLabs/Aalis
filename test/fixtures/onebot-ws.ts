import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { platform } from '../../packages/api-platform/src/index.js';
import type { App } from '../../packages/core/src/index.js';

/** 用到的 ws 服务端面（ws 是 onebot 包的依赖，test/ 解析不到它的类型） */
export type WsSocket = {
  on(event: 'message', cb: (raw: Buffer) => void): void;
  send(data: string): void;
  terminate(): void;
};
type WsServer = {
  on(event: 'connection', cb: (socket: WsSocket) => void): void;
  once(event: 'listening', cb: () => void): void;
  address(): AddressInfo;
  clients: Set<WsSocket>;
  close(cb: () => void): void;
};
export const { WebSocketServer } = createRequire(
  new URL('../../packages/plugin-adapter-onebot/package.json', import.meta.url),
)('ws') as { WebSocketServer: new (opts: { host: string; port: number }) => WsServer };

export async function startOneBotServer(cleanups: Array<() => void | Promise<void>>): Promise<WsServer> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanups.push(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>(resolve => server.close(resolve));
  });
  return server;
}

/** 装着的 QQ 连接都已由实现端报出账号：在这之前发消息、做动作按连接不可用拒 */
export function accountsReady(app: App): boolean {
  const connections = app
    .bind({ platform })
    .platform.list()
    .flatMap(entry => entry.use.getConnections());
  return connections.length > 0 && connections.every(c => c.detail?.accountConfirmed === true);
}

export async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('等待超时');
    await new Promise(r => setTimeout(r, 10));
  }
}

export const untilDelivery = (cond: () => boolean, ms = 8000) => until(cond, ms);

/** 假定时器下也能等连接状态变化。 */
export async function untilImmediate(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等待超时: ${what}`);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
