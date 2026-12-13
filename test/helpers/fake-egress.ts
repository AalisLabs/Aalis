import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/** 假出口记下的一次请求：CONNECT 的目标（主机:端口），或绝对地址形式的请求地址 */
export interface EgressHit {
  readonly kind: 'connect' | 'absolute';
  readonly target: string;
  /** 请求带的 Proxy-Authorization，没带为 undefined */
  readonly authorization: string | undefined;
}

export interface FakeEgress {
  /** 代理地址，形如 http://127.0.0.1:端口 */
  readonly url: string;
  readonly hits: EgressHit[];
  /** 隧道里先收到 TLS 握手的 CONNECT 目标：假出口自己不做 TLS，收到即关这条隧道 */
  readonly tlsHellos: string[];
  close(): Promise<void>;
}

/** WebSocket 握手的应答键 */
const acceptKey = (key: string): string =>
  createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB11DB0B03`).digest('base64');

/**
 * 在 127.0.0.1:0 开一个假的 HTTP 代理，不往外连。CONNECT 回 200 之后自己当目标服务：普通请求答 200 与正文 body；
 * 升级请求按 upgrade 答 101（带 WebSocket 握手的应答键）或直接关；隧道里先到的是 TLS 握手的记进 tlsHellos 并关掉。
 * 绝对地址形式的请求同样答 200 与 body。body 是数组时按请求的先后依次作答，超出的都答最后一条。每个 CONNECT 与绝对地址
 * 形式的请求记进 hits
 */
export async function fakeEgress(
  options: { body?: string | readonly string[]; upgrade?: 'accept' | 'close' } = {},
): Promise<FakeEgress> {
  const bodies = typeof options.body === 'string' ? [options.body] : (options.body ?? ['fake-egress']);
  let answered = 0;
  const nextBody = () => bodies[Math.min(answered++, bodies.length - 1)] ?? '';
  const hits: EgressHit[] = [];
  const tlsHellos: string[] = [];
  const sockets = new Set<Socket>();
  const authorization = (req: IncomingMessage) => req.headers['proxy-authorization'];
  const server = createServer((req, res) => {
    hits.push({ kind: 'absolute', target: req.url ?? '', authorization: authorization(req) });
    res.end(nextBody());
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (req: IncomingMessage, socket: Socket) => {
    hits.push({ kind: 'connect', target: req.url ?? '', authorization: authorization(req) });
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    let head = '';
    const onData = (chunk: Buffer) => {
      // TLS 记录的第一个字节 0x16 是握手
      if (head === '' && chunk[0] === 0x16) {
        tlsHellos.push(req.url ?? '');
        socket.destroy();
        return;
      }
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      const key = /^sec-websocket-key:\s*(.+)$/im.exec(head)?.[1]?.trim();
      if (/^upgrade:/im.test(head)) {
        if (options.upgrade !== 'accept' || key === undefined) {
          socket.destroy();
          return;
        }
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
        );
        return;
      }
      const body = nextBody();
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    };
    socket.on('data', onData);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    tlsHellos,
    close: () =>
      new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
