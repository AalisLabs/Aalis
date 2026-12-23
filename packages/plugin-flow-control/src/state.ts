// ----- 流控会话状态 + 限速与点名的计数 + TTL 清扫 -----

import type { FlowControlSettings } from './config.js';

export interface MutableFlowSessionState {
  /** 该 session 所属 platform（按会话读参数时的入口平台，也写进禁言落盘） */
  platform: string;
  /** 所在聊天窗口的多方标记：真人消息经过本相位或回复计数时记下；还不知道时为 undefined */
  multiParty?: boolean;
  mutedUntil: number;
  cooldownUntil: number;
  /** 滑动窗口内的回复时间戳（用于限速） */
  replyTimestamps: number[];
  /** 各人（账号）窗口内点名她的时间戳 */
  calls: Map<string, number[]>;
  /** 最近一次入站过闸或 agent 回复的时刻（TTL 清扫依据） */
  lastSeenAt: number;
}

export function createState(platform: string, multiParty?: boolean): MutableFlowSessionState {
  return {
    platform,
    multiParty,
    mutedUntil: 0,
    cooldownUntil: 0,
    replyTimestamps: [],
    calls: new Map(),
    lastSeenAt: Date.now(),
  };
}

export function rateLimitUsedNow(state: MutableFlowSessionState, cfg: FlowControlSettings): number {
  const windowStart = Date.now() - cfg.rateLimitWindow * 1000;
  return state.replyTimestamps.filter(t => t > windowStart).length;
}

/** 记 userId 点名她一次，交回他 since 之后共点了几次；since 之前的都丢掉 */
export function countCall({ calls }: MutableFlowSessionState, userId: string, now: number, since: number): number {
  for (const [who, times] of calls) {
    const recent = times.filter(at => at > since);
    if (recent.length > 0) calls.set(who, recent);
    else calls.delete(who);
  }
  const mine = [...(calls.get(userId) ?? []), now];
  calls.set(userId, mine);
  return mine.length;
}

/** 会话状态的保留期：超过它未见且无挂起禁言/冷却即淘汰 */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 删除无挂起禁言/冷却且超过 TTL 未见的会话状态，返回删除数 */
export function sweepStaleStates(states: Map<string, MutableFlowSessionState>, now: number): number {
  let cleaned = 0;
  for (const [sid, s] of states) {
    if (s.mutedUntil > now || s.cooldownUntil > now) continue;
    if (now - s.lastSeenAt > SESSION_TTL_MS) {
      states.delete(sid);
      cleaned++;
    }
  }
  return cleaned;
}
