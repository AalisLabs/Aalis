import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { connectSession } from '../../packages/cli/src/transport.js';
import { scriptedInstance, terminalOn } from '../fixtures/terminal.js';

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const noop = (signal = new AbortController().signal) => ({ signal, onFrame() {}, onClose() {} });

describe('开连接', () => {
  it('首次连接在打开前取消，立即关闭套接字并结束等待', async () => {
    const controller = new AbortController();
    const pending = connectSession({ url: 'http://127.0.0.1:4321/', cookie: 'placeholder' }, noop(controller.signal));
    controller.abort();
    expect(socket().closed).toBe(true);
    await expect(pending).rejects.toBe(controller.signal.reason);
  });

  it.each(['还没打开', '刚打开'])('重连的套接字%s时按 Ctrl+C，关闭连接且不发起握手', async stage => {
    const instance = scriptedInstance();
    const term = await terminalOn(async () => instance.endpoint);
    onTestFinished(async () => {
      await term.exit();
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    instance.endpoint.connect = handlers =>
      connectSession({ url: instance.endpoint.address, cookie: 'placeholder' }, handlers);
    instance.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket().closed).toBe(false);
    if (stage === '刚打开') socket().onopen?.();
    expect(await term.exit()).toBe(0);
    expect(socket().closed).toBe(true);
    expect(socket().sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('连运行文件地址下的 /session，Cookie 串放在请求头里', async () => {
    const link = connectSession({ url: 'http://127.0.0.1:4321/', cookie: 'aalis_webui_token=t' }, noop());
    expect(socket().url).toBe('ws://127.0.0.1:4321/session');
    expect(socket().init.headers).toEqual({ cookie: 'aalis_webui_token=t' });
    socket().onopen?.();
    await expect(link).resolves.toBeDefined();
  });

  it('IPv6 地址照样带方括号', () => {
    void connectSession({ url: 'http://[::1]:4321/', cookie: 'c=1' }, noop());
    expect(socket().url).toBe('ws://[::1]:4321/session');
  });

  it('连上之前出错时写明连的地址，取消时不再关这条连接', async () => {
    const controller = new AbortController();
    const link = connectSession({ url: 'http://127.0.0.1:4321/', cookie: 'c=1' }, noop(controller.signal));
    socket().onerror?.();
    socket().onclose?.({ code: 1006, reason: '' });
    await expect(link).rejects.toThrow('ws://127.0.0.1:4321/session');
    controller.abort();
    expect(socket().closed).toBe(false);
  });

  it('连上之后：收到的帧交给 onFrame，发出的帧原样送出，关闭时调 onClose，close 关掉连接', async () => {
    const controller = new AbortController();
    const frames: string[] = [];
    const onClose = vi.fn();
    const pending = connectSession(
      { url: 'http://127.0.0.1:4321/', cookie: 'c=1' },
      {
        signal: controller.signal,
        onFrame: frame => frames.push(frame),
        onClose,
      },
    );
    socket().onopen?.();
    const link = await pending;
    expect(socket().onerror).toBeNull();
    controller.abort();
    expect(socket().closed).toBe(false);
    socket().onmessage?.({ data: '{"jsonrpc":"2.0","method":"x"}' });
    expect(frames).toEqual(['{"jsonrpc":"2.0","method":"x"}']);
    link.send('{"jsonrpc":"2.0","id":1}');
    expect(socket().sent).toEqual(['{"jsonrpc":"2.0","id":1}']);
    socket().onclose?.({ code: 1001, reason: '正在卸载' });
    expect(onClose).toHaveBeenCalledTimes(1);
    link.close();
    expect(socket().closed).toBe(true);
  });
});
