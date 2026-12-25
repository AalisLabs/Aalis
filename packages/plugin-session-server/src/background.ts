// ════════════════════════════════════════════════════════════
// 后台任务：把后台任务登记（api-tools 的 backgroundTasks）投影成协议的形状，按它的变化推给 background/watch 的连接；
// 取输出、停止，以及按会话树全部停止（停完往被点的会话里写一条汇总）。开始、结束、停止与删除立即推，任务所在会话连同各级父会话的摘要一起推；
// 只有最后一行与最后输出时间变了的先暂存，每秒推一次。
// ════════════════════════════════════════════════════════════

import type { AgentService } from '@aalis/api-agent';
import type { GatewayService } from '@aalis/api-gateway';
import type { MessageArchiveService } from '@aalis/api-message-archive';
import type { SessionInfo } from '@aalis/api-session-manager';
import type { BackgroundTask, Identity, SessionNotificationParams } from '@aalis/api-session-protocol';
import type {
  BackgroundTaskChange,
  BackgroundTaskService,
  BackgroundTaskStatus,
  BackgroundTask as RegisteredTask,
  ToolDisplay,
} from '@aalis/api-tools';
import type { Logger, ServiceSelection } from '@aalis/core';
import { type TextRef, textClauses, toSource } from '@aalis/schema-i18n';
import { truncateChars } from '@aalis/util-text-normalize';
import { failure, type MethodHandlers } from './connection.js';
import { resolveDisplay } from './display.js';
import { oneLine } from './marks.js';
import { t } from './texts.js';

/** 只有最后一行与最后输出时间变了的，暂存起来按这个节拍推 */
const COALESCE_MS = 1000;
/** 全部停止等子会话的回合收尾的宽限：与后台任务登记的 stop 一样 */
const STOP_GRACE_MS = 3000;
/** 汇总里一个名字、一条命令最多写多少字 */
const NAME_MAX = 60;

/** 全部停止叫停的一样：子会话的一轮或一个后台任务 */
interface Halted {
  name: string | TextRef;
  /** 宽限内停没停下来 */
  ended: boolean;
}

const brief = (name: string) => truncateChars(oneLine(name), NAME_MAX, '…');

/** 汇总给人看的那句；什么都没停时没有 */
function haltedText(agents: readonly Halted[], tasks: readonly Halted[]): TextRef | undefined {
  const list = (ended: boolean) => {
    const names = (all: readonly Halted[]) => all.filter(each => each.ended === ended).map(each => each.name);
    const [children, tools] = [names(agents), names(tasks)];
    return [
      ...(children.length > 0 ? [t('haltedAgents', { count: children.length, names: children })] : []),
      ...(tools.length > 0 ? [t('haltedTasks', { count: tools.length, names: tools })] : []),
    ];
  };
  const [stopped, left] = [list(true), list(false)];
  if (left.length === 0) return stopped.length > 0 ? t('allHalted', { what: stopped }) : undefined;
  return textClauses([
    ...(stopped.length > 0 ? [t('someHalted', { what: stopped })] : []),
    t('notHalted', { what: left }),
  ]);
}

/** work 在宽限内落定没有 */
function settles(work: Promise<void>): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), STOP_GRACE_MS);
    void work.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

interface BackgroundDeps {
  tasks: ServiceSelection<BackgroundTaskService>;
  agent: ServiceSelection<AgentService>;
  gateway: ServiceSelection<GatewayService>;
  /** 全部停止之后的汇总经它写进会话历史 */
  archive: ServiceSelection<MessageArchiveService>;
  logger: Pick<Logger, 'warn'>;
  /** 会话的标题 */
  titleOf(info: SessionInfo): string | TextRef;
  /** 这个会话里这一条登记声明的展示种类：后台任务的展示同工具卡 */
  displaySpec(sessionId: string, tool: string): ToolDisplay | undefined;
  requireSession(id: string): SessionInfo;
  /** 各级子会话 */
  descendantsOf(info: SessionInfo): SessionInfo[];
  /** 这个会话有没有回合在跑 */
  isRunning(sessionId: string): boolean;
  /** 发 session:stopping，等监听器做完 */
  stopping(sessionId: string, below: readonly string[]): Promise<void>;
  /** 推给 watch 了后台任务的连接；没有这样的连接时不调 build */
  notify(build: () => SessionNotificationParams<'background/changed'>): void;
  /** 任务进出：所在会话连同各级父会话推摘要 */
  sessionChanged(sessionId: string): void;
}

export function createBackground(deps: BackgroundDeps) {
  /** 最近推出的状态：与它相同的变化只是最后一行与最后输出时间变了 */
  const statuses = new Map<string, BackgroundTaskStatus>();
  /** 暂存着等节拍的 */
  const pending = new Map<string, RegisteredTask>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const registry = (): BackgroundTaskService => {
    if (!deps.tasks.present) throw failure('unsupported', t('noTaskRegistry'));
    return deps.tasks.use;
  };

  /** 协议的形状：去掉模型给的参数与工具的结果，展示按工具声明从参数解析、不带其他参数；退出码照登记，不随工具是否还在 */
  function project({ call, result: _result, ...task }: RegisteredTask): BackgroundTask {
    const display = resolveDisplay(deps.displaySpec(task.sessionId, call.tool), call.args, undefined, false);
    return {
      ...task,
      call: { tool: call.tool, turnId: call.turnId, callId: call.callId },
      ...(display ? { display } : {}),
    };
  }

  function flush(): void {
    timer = undefined;
    const upserts = [...pending.values()];
    pending.clear();
    if (upserts.length > 0) deps.notify(() => ({ upserts: upserts.map(project), removes: [] }));
  }

  /** background:changed */
  function changed(change: BackgroundTaskChange): void {
    if ('removed' in change) {
      statuses.delete(change.removed);
      pending.delete(change.removed);
      deps.notify(() => ({ upserts: [], removes: [change.removed] }));
      deps.sessionChanged(change.sessionId);
      return;
    }
    const { task } = change;
    if (statuses.get(task.id) === task.status) {
      pending.set(task.id, task);
      timer ??= setTimeout(flush, COALESCE_MS);
      return;
    }
    statuses.set(task.id, task.status);
    pending.delete(task.id);
    deps.notify(() => ({ upserts: [project(task)], removes: [] }));
    deps.sessionChanged(task.sessionId);
  }

  /** 各会话在跑的后台任务数 */
  function runningBySession(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const task of deps.tasks.present ? deps.tasks.use.list() : []) {
      if (task.status === 'running') counts.set(task.sessionId, (counts.get(task.sessionId) ?? 0) + 1);
    }
    return counts;
  }

  /** 这次工具调用转到了后台时，它的任务 id */
  function taskOf(sessionId: string, turnId: string, callId: string): string | undefined {
    if (!deps.tasks.present) return undefined;
    return deps.tasks.use.list({ sessionId }).find(task => task.call.turnId === turnId && task.call.callId === callId)
      ?.id;
  }

  /**
   * 全部停止：先发 session:stopping、等监听器做完，停各级子会话在跑的回合并放掉它们排着的输入（在 agent 手里的经它的 abort，还没交给它
   * 的经网关的 abort，只有排着的追问、没有在跑一轮的子会话同样放掉；停下的人 by 是发起的连接身份），同时停本会话与各级子会话在跑的后台
   * 任务。等这些回合与任务落定，最多等 3 秒，再往本会话里写一条汇总：停了哪些、哪些还没停下来；它只记进聊天记录，不开新的一轮。没有在跑、
   * 也没有放掉什么的就不写。本会话自己的回合不停
   */
  async function stopAll(sessionId: string, by: Identity): Promise<void> {
    const session = deps.requireSession(sessionId);
    const below = deps.descendantsOf(session);
    // 发事件之前取：监听器会先停下其中一些（如取消工作流的运行）
    const running = new Set(below.filter(info => deps.isRunning(info.id)));
    await deps.stopping(
      sessionId,
      below.map(info => info.id),
    );
    const text = haltedText(...(await Promise.all([haltTurns(below, running, by), haltTasks([session, ...below])])));
    if (!text || !deps.archive.present) return;
    try {
      await deps.archive.use.archiveNotice?.({
        sessionId,
        noticeType: 'background-stopped',
        content: toSource(text),
        text,
      });
    } catch (err) {
      deps.logger.warn(`全部停止的汇总没写进会话 ${sessionId}:`, err);
    }
  }

  /** 停这些会话在跑的一轮、放掉它们排着的输入，等停下的各轮收尾（agent 不在时没得等：它停下时已停了它们）；running 是点的那一刻在跑的 */
  async function haltTurns(
    sessions: readonly SessionInfo[],
    running: ReadonlySet<SessionInfo>,
    by: Identity,
  ): Promise<Halted[]> {
    const service = deps.agent.present ? deps.agent.use : undefined;
    const halted = sessions.filter(info => {
      const stopped = service?.abort(info.id, { queued: true, reason: '全部停止', by });
      const dropped = deps.gateway.present && deps.gateway.use.abort(info.id);
      return stopped || dropped || running.has(info);
    });
    return Promise.all(
      halted.map(async info => {
        const title = deps.titleOf(info);
        const name = typeof title === 'string' ? brief(title) : title;
        return { name, ended: service ? await settles(service.idle(info.id)) : !deps.isRunning(info.id) };
      }),
    );
  }

  /** 停这些会话在跑的后台任务，等它们落定 */
  async function haltTasks(sessions: readonly SessionInfo[]): Promise<Halted[]> {
    if (!deps.tasks.present) return [];
    const service = deps.tasks.use;
    const ids = new Set(sessions.map(info => info.id));
    const running = service.list().filter(task => task.status === 'running' && ids.has(task.sessionId));
    return Promise.all(
      running.map(async task => ({
        name: taskName(task),
        ended: (await service.stop(task.id))?.status !== 'running',
      })),
    );
  }

  /** 工具名，执行命令的带上命令 */
  function taskName(task: RegisteredTask): string | TextRef {
    const { display, label } = project(task);
    return display?.kind === 'command' ? t('haltedTask', { tool: label, command: brief(display.command) }) : label;
  }

  const handlers: Pick<
    MethodHandlers,
    | 'background/list'
    | 'background/watch'
    | 'background/output'
    | 'background/stop'
    | 'background/move'
    | 'background/stopAll'
  > = {
    'background/list': () => ({ tasks: registry().list().map(project) }),
    'background/watch': (_params, conn) => {
      conn.watchingBackground = true;
      return {};
    },
    'background/output': ({ taskId, after }) => {
      const output = registry().output(taskId, after);
      if (!output) throw failure('not-found', t('noTask', { id: taskId }));
      return output;
    },
    'background/stop': async ({ taskId }) => {
      if (!(await registry().stop(taskId))) throw failure('not-found', t('noTask', { id: taskId }));
      return {};
    },
    'background/move': ({ sessionId, itemId }) => {
      if (registry().moveToBackground(sessionId, itemId) === 0) throw failure('not-found', t('noForegroundCall'));
      return {};
    },
    'background/stopAll': async ({ sessionId }, conn) => {
      await stopAll(sessionId, conn.peer.identity);
      return {};
    },
  };

  return {
    handlers,
    changed,
    runningBySession,
    taskOf,
    /** 停用时：暂存的不再推 */
    dispose: () => clearTimeout(timer),
  };
}
