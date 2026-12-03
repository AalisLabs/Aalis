import { Buffer } from 'node:buffer';
import { STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';

/**
 * 在裸套接字上回一个完整的 HTTP 回应（纯文本正文）再关掉它：拒掉 CONNECT 与升级请求时用，那时 http 服务已把套接字交出来，
 * 没有 ServerResponse，也不再替它接错误。写完即销毁，对端不关时不留半开的连接
 */
export function replyAndClose(socket: Duplex, status: number, text: string): void {
  socket.on('error', () => {});
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`,
    () => socket.destroy(),
  );
}
