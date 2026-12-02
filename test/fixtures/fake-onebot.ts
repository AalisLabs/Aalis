import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterEach } from 'vitest';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';

// ════════════════════════════════════════════════════════════
// OneBot 集成用例共用：每个在线账号一个进程内在 127.0.0.1 启动的假 OneBot 实现端，不连任何外部服务；一个 OneBot 插件装成
// 两个实例时两个实例的 id；等条件成立。
// ════════════════════════════════════════════════════════════

/** 用到的 ws 服务端面（ws 是 onebot 包的依赖，test/ 解析不到它的类型） */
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

/** 一个 OneBot 插件装成两个实例时两个实例的 id */
export const A = `${onebotPlugin.name}:a`;
export const B = `${onebotPlugin.name}:b`;

export async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error(`等待超时: ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}

/**
 * 一个文件的共用部分：cleanups 在每个用例结束时按登记的反序执行（用例搭的 app 与假实现端都登记在这里）；fakeImplementation 起一个
 * 账号的假 OneBot 实现端
 */
export function useFakeOnebot() {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
  });
  return { cleanups, fakeImplementation: (selfId: string) => fakeImplementation(selfId, cleanups) };
}

/**
 * 假 OneBot 实现端：记下收到的 action，一律回成功（发消息类回一个 message_id）；held 里的动作先不回，release 补回；reply 定一个动作
 * 回什么；drop 断开连接（适配器过 5 秒重连），connections 是被连上的次数
 */
async function fakeImplementation(selfId: string, cleanups: Array<() => Promise<void>>) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(r => server.once('listening', r));
  cleanups.push(
    () =>
      new Promise<void>(r => {
        for (const c of server.clients) c.terminate();
        server.close(() => r());
      }),
  );
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  const held = new Set<string>();
  const replies = new Map<string, unknown>();
  const waiting: Array<() => void> = [];
  let socket: WsSocket | undefined;
  let connections = 0;
  let nextMessageId = 1;
  server.on('connection', ws => {
    socket = ws;
    connections++;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo?: string };
      if (!req.echo) return;
      actions.push({ action: req.action, params: req.params });
      const data =
        replies.get(req.action) ??
        (req.action === 'get_login_info' ? { user_id: selfId } : { message_id: nextMessageId++ });
      const answer = () => ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
      if (held.has(req.action)) waiting.push(answer);
      else answer();
    });
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    actions,
    hold: (action: string) => void held.add(action),
    release: () => {
      held.clear();
      for (const answer of waiting.splice(0)) answer();
    },
    reply: (action: string, data: unknown) => void replies.set(action, data),
    drop: () => socket?.terminate(),
    connections: () => connections,
    /** 以这个账号的身份推一个事件给适配器 */
    push: (event: Record<string, unknown>) =>
      socket?.send(JSON.stringify({ self_id: Number(selfId), time: 0, ...event })),
  };
}
