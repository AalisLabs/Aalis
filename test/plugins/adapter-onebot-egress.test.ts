import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { roomsDouble } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// onebot 连实现端的 WebSocket 与下载收到的附件都走本实例的出口。目标写文档用地址 192.0.2.1，由假出口应答；附件的网址来自
// 外来消息，只放行公网地址为此关掉。在本机回环上的假实现端照常直连。连接动作前拒绝本机回环以外的目标：实现退回直连时，
// 用例也不出本机
// ════════════════════════════════════════════════════════════

type WsSocket = { on(event: 'message', cb: (raw: Buffer) => void): void; send(data: string): void; terminate(): void };
type WsServer = {
  on(event: 'connection', cb: (socket: WsSocket) => void): void;
  once(event: 'listening', cb: () => void): void;
  address(): AddressInfo;
  clients: Set<WsSocket>;
  close(cb: () => void): void;
};
const { WebSocketServer } = createRequire(
  new URL('../../packages/plugin-adapter-onebot/package.json', import.meta.url),
)('ws') as { WebSocketServer: new (opts: { host: string; port: number }) => WsServer };

const SELF = '10000';

loopbackOnly();

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function until(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > 5000) throw new Error(`等待超时: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** 出口是假出口的 onebot 适配器，连 url 上的实现端；files 是落进存储的附件，inbound 是发出的入站 */
async function boot(url: string) {
  const proxy = await fakeEgress({ body: 'via egress' });
  cleanups.push(proxy.close);
  const app = new App({ logger: silentLogger() });
  cleanups.unshift(() => app.stop());
  await registerHubs(app);
  await registerNetwork(app, {
    egresses: [{ name: 'fake', url: proxy.url }],
    instanceEgress: [{ instance: onebotPlugin.name, egress: 'fake' }],
    policy: { blockPrivate: false },
  });
  provideGateway(app);
  const host = app.bind({ provide, events });
  const files = new Map<string, Buffer>();
  const store = {
    async writeFile(uri: string, data: Uint8Array | string) {
      files.set(uri, Buffer.from(data));
    },
  } as unknown as StorageService;
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, { ...roomsDouble(), getSession: () => undefined } as never);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', (message: IncomingMessage) => void inbound.push(message));
  await app.plugins.register(memoryInMemoryPlugin, {});
  await app.plugins.register(onebotPlugin, { connections: [{ url, protocol: 'v11', selfId: SELF }] });
  return { proxy, files, inbound };
}

it('onebot 的 WebSocket 经它的出口', async () => {
  const { proxy } = await boot('ws://192.0.2.1/');
  await until(() => proxy.hits.length > 0, '连实现端');
  expect(proxy.hits.map(hit => `${hit.kind} ${hit.target}`)).toEqual(['connect 192.0.2.1:80']);
});

it('onebot 的附件下载经它的出口', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  cleanups.push(
    () =>
      new Promise<void>(resolve => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  );
  let socket: WsSocket | undefined;
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const { echo } = JSON.parse(raw.toString()) as { echo?: string };
      if (echo) ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: SELF }, echo }));
    });
  });
  const { proxy, files, inbound } = await boot(`ws://127.0.0.1:${server.address().port}`);
  await until(() => socket !== undefined, '实现端被连上');
  socket?.send(
    JSON.stringify({
      time: 0,
      post_type: 'message',
      message_type: 'group',
      self_id: Number(SELF),
      user_id: 30001,
      group_id: 20001,
      message_id: 1,
      message: [{ type: 'file', data: { file: 'notes.txt', url: 'http://192.0.2.1/notes.txt' } }],
      sender: { nickname: '甲' },
    }),
  );
  await until(() => inbound.length > 0, '入站');
  expect(files.get(String(inbound[0].attachments?.[0].data))?.toString()).toBe('via egress');
  expect(proxy.hits.map(hit => `${hit.kind} ${hit.target}`)).toEqual(['connect 192.0.2.1:80']);
});
