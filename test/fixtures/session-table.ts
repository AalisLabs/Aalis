import type { SessionInfo, SessionManagerService } from '../../packages/api-session-manager/src/index.js';

/**
 * 只实现 getSession、listSessions、generationOf、isRetired 与 canTake 的会话管理桩：sessions 是会话表里的记录，跨会话取料的插件
 * 按它取会话记下的出生平台（子会话取根会话的），附件判据按它反查会话附件目录属于哪个会话；不删会话，代号一直是 0，没有删过的
 * 会话。取用规则一律在范围内：用到它的用例不测取用规则
 */
export function sessionTableManager(sessions: readonly Record<string, unknown>[]): SessionManagerService {
  const table = new Map(sessions.map(s => [s.id, s as unknown as SessionInfo]));
  return {
    getSession: (id: string) => table.get(id),
    listSessions: () => [...table.values()],
    generationOf: () => 0,
    isRetired: () => false,
    canTake: () => ({ ok: true, inRange: true, passive: true }),
  } as unknown as SessionManagerService;
}
