// ============================================================
// ws-frames.ts — 从一条 WebSocket 连接收帧，各端点（/session、/admin）都经这里
//
// 服务端一旦决定关一条连接（close 之后 readyState 不再是 OPEN），之后从它收到的帧一律不交出：关闭握手里对端不回关闭帧时，
// ws 照样把收到的数据帧发成 'message'，直到握手超时（closeTimeout，缺省 30 秒）。换了口令、卸载时关掉的连接因此不能再
// 以旧身份做事。对端先发关闭帧的，按协议之后本就不该再有数据帧。
// ============================================================

import { WebSocket } from 'ws';

/** 收文本帧：连接开着（OPEN）时原文交给 receive，别的时候丢掉 */
export function onFrame(ws: WebSocket, receive: (text: string) => void): void {
  ws.on('message', data => {
    if (ws.readyState === WebSocket.OPEN) receive(String(data));
  });
}
