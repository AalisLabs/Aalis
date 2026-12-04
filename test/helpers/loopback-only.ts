import { Socket } from 'node:net';
import { afterAll, beforeAll } from 'vitest';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * 调用它的用例文件里，连接动作前拒绝本机回环以外的目标：被测实现退回直连时，经出口的用例也不出本机（连不上、不做解析）。
 * 主机按 Socket.connect 的两种写法取：选项写法在 host 上，端口写法在第二个参数；没写主机的连 localhost 或本机的域套接字
 */
export function loopbackOnly(): void {
  const connect = Socket.prototype.connect;
  beforeAll(() => {
    Socket.prototype.connect = function (this: Socket, ...args: Parameters<typeof connect>) {
      let target: unknown = args[0];
      while (Array.isArray(target)) target = target[0];
      const host = typeof target === 'object' && target !== null ? (target as { host?: unknown }).host : args[1];
      if (host !== undefined && !LOOPBACK.has(String(host))) throw new Error(`用例只连本机回环，收到 ${String(host)}`);
      return Reflect.apply(connect, this, args);
    } as typeof connect;
  });
  afterAll(() => {
    Socket.prototype.connect = connect;
  });
}
