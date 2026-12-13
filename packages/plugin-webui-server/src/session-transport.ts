// ============================================================
// session-transport.ts — /session：把一条已认证的 WebSocket 接到会话协议
//
// 帧的解析、握手与分派都在会话服务里（@aalis/api-session-protocol 的 sessionProtocol），
// 这里只搬运文本帧：收到的帧原样交给 receive（服务端决定关这条连接之后到的不交，见 ws-frames.ts），服务端要发的帧原样
// send，底层连接关闭时 close。
// 对端是认证出的身份与本插件登记的 webui 审批面：连接上的在场上报与应答记在这个登记身份名下。
//
// 会话服务在连接到达时现取：不在就以 4013 关闭并写明原因，客户端稍后重连；它停止或重载时
// 自己断开现有连接，客户端重连时接到新的提供者。本插件不必随它重启。
// ============================================================

import type { SessionPeer, SessionProtocolService } from '@aalis/api-session-protocol';
import type { WebSocket } from 'ws';
import { onFrame } from './ws-frames.js';

export const SESSION_PATH = '/session';

/** WebSocket 关闭帧里的原因最多 123 字节（UTF-8），超出时 ws 的 close 直接抛错 */
const CLOSE_REASON_BYTES = 123;

/**
 * 截成关闭帧放得下的原因。会话服务给的原因可能更长（握手时客户端报的版本号原样写进原因里），
 * encodeInto 只写完整的字，截断不会落在一个字的中间。
 */
function closeReason(reason: string): string {
  const { read } = new TextEncoder().encodeInto(reason, new Uint8Array(CLOSE_REASON_BYTES));
  return reason.slice(0, read);
}

/** 接一条已认证的 /session 连接；service 是此刻的会话服务，不在时传 undefined */
export function acceptSessionSocket(
  ws: WebSocket,
  peer: Omit<SessionPeer, 'disconnect'>,
  service: SessionProtocolService | undefined,
): void {
  if (!service) {
    // 4000–4999 段的应用关闭码。不用标准的 1013（稍后再试）：WebKit 把 1012–1014 报成 1005，客户端认不出
    ws.close(4013, '会话服务不在');
    return;
  }
  const conn = service.connect({ ...peer, disconnect: reason => ws.close(1000, closeReason(reason)) }, frame =>
    ws.send(frame),
  );
  onFrame(ws, frame => void conn.receive(frame));
  ws.on('close', () => conn.close());
}
