import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectSession } from '../../packages/cli/src/transport.js';

// ════════════════════════════════════════════════════════════
// 开连接：带着运行文件里的 Cookie 串连到地址下的 /session。全局的 WebSocket 换成内存里的替身，不建真实连接。
// ════════════════════════════════════════════════════════════

/** 内存里的 WebSocket：记下地址与请求头、发出的帧，由用例触发打开、收帧、出错与关闭 */
class FakeSocket {
  static last: FakeSocket | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  constructor(
    readonly url: string,
    readonly init: { headers?: Record<string, string> },
  ) {
    FakeSocket.last = this;
  }

  send(frame: string): void {
    this.sent.push(frame);
  }

  close(): void {
    this.closed = true;
  }
}

const socket = (): FakeSocket => {
  if (!FakeSocket.last) throw new Error('还没有连接');
  return FakeSocket.last;
};

beforeEach(() => {
  FakeSocket.last = undefined;
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const noop = { onFrame() {}, onClose() {} };

describe('开连接', () => {
  it('连运行文件地址下的 /session，Cookie 串放在请求头里', async () => {
    const link = connectSession({ url: 'http://127.0.0.1:4321/', cookie: 'aalis_webui_token=t' }, noop);
    expect(socket().url).toBe('ws://127.0.0.1:4321/session');
    expect(socket().init.headers).toEqual({ cookie: 'aalis_webui_token=t' });
    socket().onopen?.();
    await expect(link).resolves.toBeDefined();
  });

  it('IPv6 地址照样带方括号', () => {
    void connectSession({ url: 'http://[::1]:4321/', cookie: 'c=1' }, noop);
    expect(socket().url).toBe('ws://[::1]:4321/session');
  });

  it('连上之前出错时抛错，写明连的地址', async () => {
    const link = connectSession({ url: 'http://127.0.0.1:4321/', cookie: 'c=1' }, noop);
    socket().onerror?.();
    socket().onclose?.({ code: 1006, reason: '' });
    await expect(link).rejects.toThrow('ws://127.0.0.1:4321/session');
  });

  it('连上之后：收到的帧交给 onFrame，发出的帧原样送出，关闭码与原因交给 onClose，close 关掉连接', async () => {
    const frames: string[] = [];
    const closes: Array<[number, string]> = [];
    const pending = connectSession(
      { url: 'http://127.0.0.1:4321/', cookie: 'c=1' },
      { onFrame: frame => frames.push(frame), onClose: (code, reason) => closes.push([code, reason]) },
    );
    socket().onopen?.();
    const link = await pending;
    socket().onmessage?.({ data: '{"jsonrpc":"2.0","method":"x"}' });
    expect(frames).toEqual(['{"jsonrpc":"2.0","method":"x"}']);
    link.send('{"jsonrpc":"2.0","id":1}');
    expect(socket().sent).toEqual(['{"jsonrpc":"2.0","id":1}']);
    socket().onerror?.();
    socket().onclose?.({ code: 1001, reason: '正在卸载' });
    expect(closes).toEqual([[1001, '正在卸载']]);
    link.close();
    expect(socket().closed).toBe(true);
  });
});
