// ============================================================
// 只放行公网地址的本机代理：给自己不判目标的程序（浏览器、沙箱里的命令）用。每个出口一个，第一次要时在 127.0.0.1 的随机
// 端口开；收 CONNECT 与绝对地址形式的 http 请求，目标按取不可信网址的规则判，判过的按这个出口连。不认证：本机任何进程都能
// 连它，目标限于判得过的
// ============================================================

import { Buffer } from 'node:buffer';
import { createServer, type IncomingMessage, request, type Server, type ServerResponse, STATUS_CODES } from 'node:http';
import { type AddressInfo, connect, type LookupFunction, type Socket } from 'node:net';
import type { Logger } from '@aalis/core';
import { type TextRef, textOf } from '@aalis/schema-i18n';
import { bareHost } from './addresses.js';
import { type Egress, type Egresses, tunnel } from './egress.js';
import { t } from './texts.js';
import type { Judged, Untrusted } from './untrusted.js';

/** 没接通时回给客户端的：判定不过 403，目标写错 400，接不上 502 */
interface Refusal {
  readonly status: 400 | 403 | 502;
  readonly reason: string;
}

/** 客户端的代理凭据与这一跳的连接头不转给目标 */
const HOP_HEADERS = ['proxy-authorization', 'proxy-connection'];

/**
 * 请求的目标：CONNECT 的「主机:端口」，或绝对地址形式的 http 网址。按网址的规则解析，主机名转小写、IP 写成规范形式；
 * 别的写法交回 undefined
 */
function targetOf(req: IncomingMessage): URL | undefined {
  const raw = req.url ?? '';
  if (req.method === 'CONNECT') {
    return /^[^/?#@\\\s]+:\d+$/.test(raw) && URL.canParse(`http://${raw}`) ? new URL(`http://${raw}`) : undefined;
  }
  return URL.canParse(raw) && new URL(raw).protocol === 'http:' ? new URL(raw) : undefined;
}

/** 接到目标：经代理出口的向它发 CONNECT 建隧道；直连的判过地址的，连接时的解析经 lookup 再判一遍 */
function open({ way, checked }: Judged, host: string, port: number, lookup: LookupFunction): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (way.kind === 'proxy') {
      tunnel(way, host, port, (err, socket) => (socket ? resolve(socket) : reject(err)));
      return;
    }
    const socket = connect({ host, port, ...(checked ? { lookup } : {}) });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve(socket);
    });
  });
}

/** 两端对接：任一端关了另一端随之关；接通之后的连接层错误随 close 拆掉两端 */
function splice(a: Socket, b: Socket): void {
  for (const socket of [a, b]) socket.on('error', () => {});
  a.once('close', () => b.destroy());
  b.once('close', () => a.destroy());
  a.pipe(b).pipe(a);
}

export class PublicProxies {
  /** 出口 → 它的本机代理（开着的或正在开的）：同一个出口的调用方拿到同一个 */
  readonly #servers = new Map<Egress, Promise<Server>>();
  /** 客户端连进来的套接字：关闭时一并断开，隧道的另一端随之断开 */
  readonly #sockets = new Set<Socket>();

  constructor(
    private readonly egresses: Egresses,
    private readonly untrusted: Untrusted,
    private readonly logger: Logger,
  ) {}

  /** 调用方实例的出口的本机代理地址；出口没有定义的抛 unknownEgress，出口策略写错的抛那句报错 */
  async address(caller: string): Promise<string> {
    const egress = this.egresses.of(caller);
    this.untrusted.policy();
    let server = this.#servers.get(egress);
    if (!server) {
      server = this.#listen(egress);
      this.#servers.set(egress, server);
    }
    return `http://127.0.0.1:${((await server).address() as AddressInfo).port}`;
  }

  async #listen(egress: Egress): Promise<Server> {
    const server = createServer((req, res) => void this.#forward(egress, req, res));
    server.on(
      'connect',
      (req: IncomingMessage, client: Socket, head: Buffer) => void this.#tunnel(egress, req, client, head),
    );
    server.on('connection', (socket: Socket) => {
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', err => this.logger.warn(t('publicProxyError', { reason: textOf(err) }).source));
    return server;
  }

  /** 判过目标再接上；接不通的交回回给客户端的状态码与原因，并记一条 debug */
  async #reach(egress: Egress, req: IncomingMessage): Promise<Socket | Refusal> {
    const target = targetOf(req);
    const refuse = (status: Refusal['status'], reason: string | TextRef): Refusal => {
      this.logger.debug(t('publicProxyRefused', { target: req.url ?? '', reason }).source);
      return { status, reason: typeof reason === 'string' ? reason : reason.source };
    };
    if (!target) return refuse(400, t('publicProxyBadTarget'));
    const host = bareHost(target.hostname);
    const port = target.port === '' ? 80 : Number(target.port);
    let judged: Judged;
    try {
      judged = await this.untrusted.judge(egress, host, port);
    } catch (err) {
      return refuse(403, textOf(err));
    }
    return open(judged, host, port, this.untrusted.lookup).catch((err: unknown) => refuse(502, textOf(err)));
  }

  async #tunnel(egress: Egress, req: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    client.on('error', () => {});
    const upstream = await this.#reach(egress, req);
    if ('status' in upstream) {
      client.end(
        `HTTP/1.1 ${upstream.status} ${STATUS_CODES[upstream.status]}\r\nContent-Type: text/plain; charset=utf-8\r\n` +
          `Content-Length: ${Buffer.byteLength(upstream.reason)}\r\nConnection: close\r\n\r\n${upstream.reason}`,
      );
      return;
    }
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    splice(client, upstream);
  }

  async #forward(egress: Egress, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const upstream = await this.#reach(egress, req);
    if ('status' in upstream) {
      res.writeHead(upstream.status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end(upstream.reason);
      return;
    }
    if (req.socket.destroyed) {
      upstream.destroy();
      return;
    }
    const target = new URL(req.url!);
    const headers = { ...req.headers };
    for (const name of HOP_HEADERS) delete headers[name];
    const forwarded = request({
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
      createConnection: () => upstream,
    });
    forwarded.once('response', answer => {
      // 回应来自外面：http 客户端收下的（如 099 这样的状态码）writeHead 不一定写得出，写不出就断开这个请求，不让它抛出去
      try {
        res.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
      } catch {
        answer.destroy();
        res.destroy();
        return;
      }
      answer.pipe(res);
    });
    forwarded.on('error', () => res.destroy());
    res.once('close', () => forwarded.destroy());
    req.pipe(forwarded);
  }

  /** 关掉各出口的本机代理，断开开着的连接 */
  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    await Promise.all(
      [...this.#servers.values()].map(async pending => {
        const server = await pending;
        await new Promise<void>(resolve => server.close(() => resolve()));
      }),
    );
  }
}
