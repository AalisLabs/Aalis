import type { SessionInfo, SessionManagerService } from '../../packages/api-session-manager/src/index.js';

/** 向量库里各条向量所在的会话，作会话表里的记录 */
export const sessionsOf = (hits: ReadonlyArray<{ metadata: Record<string, unknown> }>) =>
  [...new Set(hits.map(({ metadata }) => metadata.sessionId))].map(id => ({ id, children: [] }));

/**
 * 只实现 getSession、listSessions、generationOf、isRetired、clearing、betweenClears、isClearing、canAccess 与 listWorkspaces 的会话管理桩：sessions 是会话表里的记录，
 * 跨会话取料的插件按它取会话记下的出生平台（子会话取根会话的），附件判据按它反查会话附件目录属于哪个会话；不删会话，代号一直
 * 是 0，没有删过的会话。取用规则一律在范围内：用到它的用例不测取用规则。没有登记的项目工作区
 */
export function sessionTableManager(sessions: readonly Record<string, unknown>[]): SessionManagerService {
  const table = new Map(sessions.map(s => [s.id, s as unknown as SessionInfo]));
  return {
    getSession: (id: string) => table.get(id),
    listSessions: () => [...table.values()],
    generationOf: () => 0,
    isRetired: () => false,
    clearing: (_sessionId: string | undefined, clear: () => Promise<unknown>) => clear(),
    betweenClears: (_sessionId: string, step: Promise<unknown> | (() => Promise<unknown>)) =>
      typeof step === 'function' ? step() : step,
    isClearing: () => false,
    canAccess: () => ({ ok: true, inRange: true, passive: true }),
    listWorkspaces: () => [],
  } as unknown as SessionManagerService;
}
