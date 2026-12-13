import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { upgrade, webuiCookie } from '../helpers/net.js';

// ════════════════════════════════════════════════════════════
// 服务端决定关一条 WebSocket 连接之后（换新口令、卸载），从这条连接收到的帧不再交出：对端不回关闭帧时，连接停在关闭握手里，
// 这期间到的帧不交给会话服务，也不交给 /admin 的处理。关闭帧照发，关闭码与原因不变。
// 对端用裸套接字：发带掩码的帧，不回关闭帧。同一条连接上的帧按到达的先后处理，对端随后补回关闭帧、服务端结束连接时，之前发来的帧
// 都已处理过（交出或不交），以此为准断言，不靠等一段时间。
// ════════════════════════════════════════════════════════════

const WAIT = { timeout: 3000, interval: 20 };

const apps: App[] = [];
const homes: string[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** 客户端发出的一帧：带掩码，载荷不到 126 字节 */
function maskedFrame(opcode: number, payload: Buffer): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]);
}
const textFrame = (text: string) => maskedFrame(0x1, Buffer.from(text));
/** 关闭帧，关闭码 1000 */
const closeFrame = () => maskedFrame(0x8, Buffer.from([0x03, 0xe8]));

/**
 * 起 webui-server（persist 模式、端口 0），会话服务换成记帧的替身；warns 收 /admin 的告警。交回地址、口令、交到会话服务的帧与
 * 会话服务那头的连接被撤掉的次数
 */
async function start() {
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'warn' && entry.message.startsWith('WebUI /admin')) warns.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  apps.push(app);
  const home = mkdtempSync(join(tmpdir(), 'aalis-ws-closing-'));
  homes.push(home);
  const paths = provideHostPaths(app, home);
  provideEvents(app);
  const files: MemoryFiles = new Map();
  const bound = app.bind({ provide });
  bound.provide.use(storage, memoryStorage(files));
  const received: string[] = [];
  const session = { closes: 0 };
  bound.provide.use(sessionProtocol, {
    connect: () => ({
      receive: async (frame: string) => {
        received.push(frame);
      },
      close() {
        session.closes++;
      },
    }),
    resolveFile: () => undefined,
  });
  await registerNetwork(app);
  await app.plugins.register(webuiServer, { port: 0, host: '127.0.0.1', autoOpen: false, tokenMode: 'persist' });
  const run = () => JSON.parse(readFileSync(join(paths.run, 'webui.json'), 'utf-8')) as { url: string };
  const { url } = await vi.waitFor(run, WAIT);
  return {
    app,
    url,
    port: Number(new URL(url).port),
    token: String(files.get('data:/webui/token')),
    received,
    session,
    warns,
  };
}

/** 用这个口令的 cookie 升级到 path，交回裸套接字、收到的关闭帧（关闭码与原因）与服务端结束连接 */
async function openRaw(port: number, path: string, token: string) {
  const { status, socket } = await upgrade(port, path, { Cookie: webuiCookie(port, token) }, sockets);
  expect(status).toBe(101);
  const raw = socket as Socket;
  let pending = Buffer.alloc(0);
  const closes: Array<{ code: number; reason: string }> = [];
  raw.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    // 服务端的帧不带掩码；这里只有关闭帧，载荷不到 126 字节
    while (pending.length >= 2 && pending.length >= 2 + (pending[1] & 0x7f)) {
      const length = pending[1] & 0x7f;
      if ((pending[0] & 0x0f) === 0x8) {
        closes.push({ code: pending.readUInt16BE(2), reason: pending.subarray(4, 2 + length).toString('utf8') });
      }
      pending = pending.subarray(2 + length);
    }
  });
  const ended = new Promise<void>(resolve => raw.once('end', () => resolve()));
  return { raw, closes, ended };
}

/** 换新口令，回 200 */
async function regenerate(url: string, port: number, token: string) {
  const response = await fetch(new URL('api/auth/token/regenerate', url), {
    method: 'POST',
    headers: { Cookie: webuiCookie(port, token), 'Content-Type': 'application/json' },
  });
  expect(response.status).toBe(200);
}

describe('服务端决定关的连接：之后收到的帧不再交出', () => {
  it('换新口令：/session 的连接收到 1008 关闭帧，对端不回关闭帧时发来的帧不交给会话服务', async () => {
    const { url, port, token, received, session } = await start();
    const c = await openRaw(port, '/session', token);
    c.raw.write(textFrame('{"jsonrpc":"2.0","id":1,"method":"before"}'));
    await vi.waitFor(() => expect(received).toEqual(['{"jsonrpc":"2.0","id":1,"method":"before"}']), WAIT);

    await regenerate(url, port, token);
    await vi.waitFor(() => expect(c.closes).toEqual([{ code: 1008, reason: '登录口令换了' }]), WAIT);
    c.raw.write(textFrame('{"jsonrpc":"2.0","id":2,"method":"after"}'));
    c.raw.write(closeFrame());
    await c.ended;
    await vi.waitFor(() => expect(session.closes).toBe(1), WAIT);
    expect(received).toEqual(['{"jsonrpc":"2.0","id":1,"method":"before"}']);
  });

  it('卸载：/session 的连接收到 1001 关闭帧，对端不回关闭帧时发来的帧不交给会话服务', async () => {
    const { app, port, token, received, session } = await start();
    const c = await openRaw(port, '/session', token);
    c.raw.write(textFrame('{"jsonrpc":"2.0","id":1,"method":"before"}'));
    await vi.waitFor(() => expect(received).toHaveLength(1), WAIT);

    await app.plugins.unload(webuiServer.name);
    await vi.waitFor(() => expect(c.closes).toEqual([{ code: 1001, reason: 'webui 正在卸载' }]), WAIT);
    c.raw.write(textFrame('{"jsonrpc":"2.0","id":2,"method":"after"}'));
    c.raw.write(closeFrame());
    await c.ended;
    await vi.waitFor(() => expect(session.closes).toBe(1), WAIT);
    expect(received).toEqual(['{"jsonrpc":"2.0","id":1,"method":"before"}']);
  });

  it('换新口令：/admin 的连接收到 1008 关闭帧，对端不回关闭帧时发来的消息不再处理', async () => {
    const { url, port, token, warns } = await start();
    const c = await openRaw(port, '/admin', token);
    // 认不出的消息记一条告警：旧口令时照常处理
    c.raw.write(textFrame('不是 JSON'));
    await vi.waitFor(() => expect(warns).toEqual(['WebUI /admin 收到认不出的消息，已忽略']), WAIT);

    await regenerate(url, port, token);
    await vi.waitFor(() => expect(c.closes).toEqual([{ code: 1008, reason: '登录口令换了' }]), WAIT);
    c.raw.write(textFrame('还不是 JSON'));
    c.raw.write(closeFrame());
    await c.ended;
    expect(warns).toEqual(['WebUI /admin 收到认不出的消息，已忽略']);
  });
});
