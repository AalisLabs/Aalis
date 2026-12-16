// ============================================================
// admin-channel.ts — /admin：管理面事件推送
//
// 会话之外的推送（日志、插件与页面登记表的变化、重启、换前端）走这条端点，与会话协议的 /session 分开。
// 事件类型见 @aalis/api-webui 的 WebuiAdminEvent：日志只推给订阅了、符合它订阅时的筛选的连接，其余事件推给全部连接。
// plugins.changed 合并推：插件成片启停、重载时一次变动接一次，界面每收一次就重取一遍插件与页面，压成一次推。
// 前端发来的只有日志的订阅（可带筛选，再订阅一次换掉筛选）与退订；认不出的消息（含写法不对的筛选）记一行告警后忽略，
// 连接与之前的订阅照常，较新的前端连上较旧的服务端也不会被断开。
// ============================================================

import type { LogFilter, WebuiAdminEvent } from '@aalis/api-webui';
import type { Logger } from '@aalis/core';
import type { LogEntry } from '@aalis/schema-log';
import { WebSocket } from 'ws';
import { parseLogFilter } from './logs.js';
import { onFrame } from './ws-frames.js';

export const ADMIN_PATH = '/admin';
/** plugins.changed 最后一次之后静这么久才推 */
const CHANGED_QUIET_MS = 50;
/** 一直静不下来时，从压着的第一次起最多压这么久 */
const CHANGED_MAX_MS = 500;
const PLUGINS_CHANGED = JSON.stringify({ type: 'plugins.changed' } satisfies WebuiAdminEvent);

/** 帧按 JSON 读出的对象；不是 JSON 对象时为 undefined */
function messageOf(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** match 按筛选给出判定日志的函数 */
export function createAdminChannel(logger: Logger, match: (filter: LogFilter) => (entry: LogEntry) => boolean) {
  const clients = new Set<WebSocket>();
  const logSubscribers = new Map<WebSocket, (entry: LogEntry) => boolean>();

  /** 接一条已认证的 /admin 连接 */
  function accept(ws: WebSocket): void {
    clients.add(ws);
    onFrame(ws, text => {
      const message = messageOf(text);
      const filter = message?.type === 'log.subscribe' ? parseLogFilter(message.filter) : undefined;
      if (filter) logSubscribers.set(ws, match(filter));
      else if (message?.type === 'log.unsubscribe') logSubscribers.delete(ws);
      else logger.warn('WebUI /admin 收到认不出的消息，已忽略');
    });
    ws.on('close', () => {
      clients.delete(ws);
      logSubscribers.delete(ws);
    });
  }

  function broadcast(json: string, targets: Iterable<WebSocket>): void {
    for (const ws of targets) {
      if (ws.readyState === WebSocket.OPEN) ws.send(json);
    }
  }

  /** 压着没推的 plugins.changed：since 是压着的第一次的时刻 */
  let pending: { since: number; timer: ReturnType<typeof setTimeout> } | undefined;

  /** 推一个事件：日志推给订阅了、符合筛选的连接，plugins.changed 合并推给全部连接，其余当场推给全部连接 */
  function send(event: WebuiAdminEvent): void {
    if (event.type === 'plugins.changed') {
      const now = Date.now();
      const since = pending?.since ?? now;
      clearTimeout(pending?.timer);
      const timer = setTimeout(
        () => {
          pending = undefined;
          broadcast(PLUGINS_CHANGED, clients);
        },
        Math.max(0, Math.min(CHANGED_QUIET_MS, since + CHANGED_MAX_MS - now)),
      );
      pending = { since, timer };
      return;
    }
    const json = JSON.stringify(event);
    broadcast(
      json,
      event.type === 'log'
        ? [...logSubscribers].flatMap(([ws, accepts]) => (accepts(event.entry) ? [ws] : []))
        : clients,
    );
  }

  /** 关闭时调：压着的不再推 */
  function dispose(): void {
    clearTimeout(pending?.timer);
    pending = undefined;
  }

  return { accept, send, dispose };
}
