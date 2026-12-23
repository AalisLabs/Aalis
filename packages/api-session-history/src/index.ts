/**
 * api-session-history —— `session-history` 服务的公共类型。
 *
 * `SessionHistoryService.getHistory` 是读会话历史的统一入口：通用工具 `session_get_history` 与平台专属工具（如
 * `onebot_get_session_history`）都经它读，每次把会话管理给的取用判定（api-session-manager 的 `accessOf`）经工具调用上下文的
 * approveFor 交出，调它的工具声明碰 session:read（touches）。
 */

import type { ToolCallContext } from '@aalis/api-tools';
import { defineService } from '@aalis/core';

/**
 * `session-history` 返回结果。要么 `ok: true` 携带消息列表，要么 `error` 携带原因。
 */
export type SessionHistoryReadResult =
  | {
      ok: true;
      sessionId: string;
      count: number;
      limit: number;
      includeArchived: boolean;
      /** 若按时间区间检索，回显实际生效的 [fromTs, toTs]（毫秒）；纯条数检索时缺省。 */
      range?: { fromTs: number; toTs: number };
      /** 还有没给的时为 true：区间模式是窗口内更晚的（超过 limit 或整个结果放不下），条数模式是放不下的更早的。 */
      truncated?: boolean;
      /** 区间模式还有没给的时，接着读的记号：给到的最后一条的毫秒时刻与那一毫秒里给过几条，写作「时刻#条数」。拆开写进 sinceTs 与 skip */
      next?: string;
      /**
       * 条数模式：返回不满 limit 条时，读到的记录里略去的非对话记录（事件标记，如指令的回复、压缩分隔线）条数；没略去时缺省。
       */
      omittedNonConversation?: number;
      messages: Array<Record<string, unknown>>;
    }
  | { error: string };

/**
 * `session-history` 服务公开接口。
 * 平台插件 / webui 等：`import { sessionHistory } from '@aalis/api-session-history'`，写入 uses。
 */
export interface SessionHistoryService {
  /**
   * 读 options.sessionId 的历史。callCtx 的会话是取的一方，会话管理给的取用判定经 callCtx 的 approveFor 交出（每次调用一次）；
   * 不放行时回 `{ error: 原因 }`。整个结果不超过 callCtx 的 resultMaxTokens，还留出 100 token 给调用方再添几项：放不下时先把长的各条
   * 一起截短，还放不下就少给几条
   */
  getHistory(
    options: {
      sessionId: string;
      limit?: number;
      includeArchived?: boolean;
      /** 时间区间下界（毫秒）。给定 sinceTs 或 untilTs 任一即进入区间检索模式。 */
      sinceTs?: number;
      /** 时间区间上界（毫秒）。区间模式下省略时默认取「现在」。 */
      untilTs?: number;
      /** 区间模式：sinceTs 那一毫秒里跳过前几条（上一页给过的） */
      skip?: number;
    },
    callCtx: ToolCallContext,
  ): Promise<SessionHistoryReadResult>;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const sessionHistory = defineService<SessionHistoryService>('session-history');
