import type { RunInfo } from './instance.js';

/**
 * Node 自带的 WebSocket 的构造：第二个参数收请求头。用例的类型检查带浏览器的类型，那里的 WebSocket 没有这个重载
 */
type NodeWebSocket = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

/** 连上的 /session：一帧是一段 JSON 文本 */
export interface SessionLink {
  send(frame: string): void;
  close(): void;
}

/** 连接中途取消、连上之后收到的帧与连接关闭 */
export interface LinkHandlers {
  signal: AbortSignal;
  onFrame(frame: string): void;
  onClose(): void;
}

/**
 * 带着运行文件里的 Cookie 串连到它地址下的 /session。连上时交回；连上之前出错（地址没人监听、认证没过）时抛错，
 * 写明连的地址。连上之后收到的帧交给 onFrame，连接关闭时调 onClose
 */
export function connectSession(info: RunInfo, handlers: LinkHandlers): Promise<SessionLink> {
  const url = new URL('session', info.url);
  url.protocol = 'ws:';
  const ws = new (WebSocket as unknown as NodeWebSocket)(url.href, { headers: { cookie: info.cookie } });
  return new Promise((resolve, reject) => {
    const { signal } = handlers;
    const cancel = () => {
      reject(signal.reason);
      ws.close();
    };
    signal.addEventListener('abort', cancel, { once: true });
    // 连上之后的出错跟着关闭，由 onClose 报；那时 reject 已不起作用
    ws.onerror = () => {
      signal.removeEventListener('abort', cancel);
      reject(new Error(`Cannot connect to ${url.href}`));
    };
    ws.onopen = () => {
      signal.removeEventListener('abort', cancel);
      ws.onmessage = event => handlers.onFrame(String(event.data));
      ws.onclose = () => handlers.onClose();
      resolve({ send: frame => ws.send(frame), close: () => ws.close() });
    };
  });
}
