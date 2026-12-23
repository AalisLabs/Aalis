// ============================================================
// @aalis/api-flow-control — 流控服务契约
//
// 导出运行时描述符 `flowControl`（defineService）与类型。下游消费者
// （平台 adapter、触发插件等）应当 `import { flowControl } from
// '@aalis/api-flow-control'` 写入 uses，而不是依赖某个具体实现：
// 实现包可被替换、可被停用。
//
// FlowControlService 是会话级节流硬闸，只管"能不能说"，不管"要不要说"：
//   - 禁言（禁言关键词或平台禁言事件写入，落盘，重启后恢复）
//   - 回复后冷却
//   - 限速窗口
//   - 同一个人叫得太勤（触发插件认出点名时记一次）
// 冷却与限速按 agent 的真实回复（outbound:message，source=agent）计。
// "要不要开口"由触发插件决定（trigger 服务的胜者，判据如 @、名字、计数评分、闲置主动开口）。
//
// 服务名：'flow-control'
// ============================================================

import { defineService } from '@aalis/core';

export interface FlowControlService {
  /** 当前是否在禁言期 */
  isMuted(sessionId: string): boolean;
  /** 当前是否在回复后冷却期 */
  isCoolingDown(sessionId: string): boolean;
  /** 限速窗口内的回复数是否已达上限（true 表示已超限） */
  isRateLimited(sessionId: string): boolean;
  /**
   * 设置或解除禁言（禁言关键词命中或平台禁言事件时调用）。
   * - durationSec > 0：禁言到 now + durationSec 秒
   * - durationSec <= 0：解除禁言
   * 会话尚无流控状态时，只有同时给出 platform 才会建立状态并禁言。
   */
  setMuted(sessionId: string, durationSec: number, platform?: string): void;
  /**
   * 触发插件认出一条点名她的话（@、叫名字、戳一戳）时记一次，交回这个人在这个会话里是不是叫得太勤：true 时这一条按没点名她的判，
   * 放行的话触发类型写 interval，与别的消息一样受冷却与限速。multiParty 是这个聊天窗口的多方标记
   */
  noteCall(message: { sessionId: string; platform?: string; userId?: string }, multiParty: boolean): boolean;
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
// 下游把 `flowControl` 写入 uses；类型随描述符走，不必依赖实现包。
export const flowControl = defineService<FlowControlService>('flow-control');
