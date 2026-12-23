// ============================================================
// 工作流的触发源：cron 与 interval 经定时引擎订阅（cron 按整分钟检查，interval 独立计时），once 用 setTimeout，event 经事件总线订阅
// ============================================================

import type { CronEngine } from '@aalis/api-cron-engine';
import type { Events } from '@aalis/api-events';
import type { Logger, ServiceSelection } from '@aalis/core';
import { type TextRef, toSource } from '@aalis/schema-i18n';
import { parseTime } from '@aalis/schema-message';
import type { TriggerSpec, WorkflowDef } from './spec.js';

// event 触发器不订阅的事件：负载带会话内容（会话 id、平台、正文等）。工作流按定义者的身份运行，事件参数作为运行变量插值进 tool
// 节点的参数、agent 节点的指令与 send-message 的正文，内容里不可信的部分就以定义者的身份下达；转发到任意 sessionId，又是跨会话
// 窃听与外泄的通道，单是会话 id 也让订阅者看出别人的私聊在活动。定义时就拒（index.ts 的 define），已在定义目录里的载入后
// 不注册。第一方声明的每个事件在这里或 test/architecture/event-trigger-sources.test.ts 的可作触发源表里表态。
export const BLOCKED_EVENT_TRIGGERS: ReadonlySet<string> = new Set([
  // 消息与回复
  'inbound:message',
  'inbound:message:archived',
  'assistant:message:archived',
  'message-archive:written',
  'outbound:message',
  'outbound:delivered',
  'outbound:stream',
  // 工具调用的参数、结果与输出
  'tool:execute',
  'tool:output',
  'background:changed',
  // 审批的命令、改动与参数
  'approval:created',
  'approval:settled',
  // 附件的识别结果
  'media:processed',
  // 待办的内容
  'todo:updated',
  // 会话档案：名称（群名、昵称）、标题、子代理的指令与结果
  'session:created',
  'session:updated',
  'session:completed',
  // 会话的活动：模型用量与用量快照的请求、排着的输入、入站相位、消息的删除、改写与插入、历史变更、压缩、能回滚的回合、子会话一起停下、
  // 会话删除，带会话 id，有的另带平台与正文
  'token:usage',
  'token:request',
  'agent:queue',
  'checkpoint:changed',
  'llm:usage',
  'gateway:phase:done',
  'memory:messages-deleted',
  'memory:messages-rewritten',
  'memory:messages-inserted',
  'history:changed',
  'session:step',
  'session:stopping',
  'session:deleted',
]);

/** setTimeout 的 delay 上限（32 位有符号毫秒，约 24.8 天）；超过即溢出成立即触发 */
const MAX_ONCE_TIMEOUT_MS = 2 ** 31 - 1;

// ─── 触发管理器 ───

/** 派发一次运行。recorded 是 once 这次触发的记录写没写进文件：写进了才运行 */
type FireFn = (
  workflowId: string,
  source: string,
  payload?: Record<string, unknown>,
  recorded?: Promise<boolean>,
) => void;

/**
 * once 触发记录（由 RunStore 实现，落在运行历史同一份持久化里）。
 *
 * once 的语义：**一生只触发一次**——触发即记下 firedAt，写进文件之后才运行，此后重启进程、重新注册、
 * 重复 workflow_define 都不再触发；写不进文件的这次不运行，重新注册或下次激活时按从未触发过补触发；只有删除该
 * 工作流才清掉记录（同 id 重建算新工作流）。记录读不出时（onceLedgerReadable 为 false）无从判断是否触发过，本次运行不安排任何 once。
 */
interface OnceLedger {
  onceLedgerReadable(): boolean;
  onceFiredAt(workflowId: string): number | undefined;
  markOnceFired(workflowId: string): Promise<boolean>;
}

/** 触发器登记用到的能力：cron / interval 经 cron-engine 订阅，event 触发器订阅事件总线。 */
interface TriggerCaps {
  cronEngine: ServiceSelection<CronEngine>;
  events: Events;
  logger: Logger;
  /**
   * 本次激活的中止信号：开始关时断开，此后不再挂新的触发器。拆卸之后仍可能调到旧实例的定义（拆卸之前进来、在 await 判定或
   * 保存期间被拆卸的工具调用与页面操作），那时再挂的触发器没人撤，卸载后照样按时触发
   */
  signal: AbortSignal;
  /** 触发器写错的原因，与定义时拒收同一个判法（见 index.ts）；写对的为 null */
  triggerError(trigger: TriggerSpec): string | TextRef | null;
}

export class TriggerManager {
  private fire: FireFn;
  private once: OnceLedger;

  private disposers = new Map<string, () => void>();
  private onceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly caps: TriggerCaps,
    fire: FireFn,
    once: OnceLedger,
  ) {
    this.fire = fire;
    this.once = once;
  }

  /** 保存时已校验触发器，只有从目录载入的定义需要在登记时校验。 */
  register(def: WorkflowDef, source: 'loaded' | 'saved' = 'loaded'): void {
    this.unregister(def.id);
    if (this.caps.signal.aborted || def.enabled === false) return;
    const reason = source === 'loaded' ? this.caps.triggerError(def.trigger) : null;
    if (reason !== null) {
      this.caps.logger.warn(
        `工作流「${def.id}」的触发器写错了，不注册、不会触发：${toSource(reason)}；改掉触发器重新保存，或删掉这个定义`,
      );
      return;
    }
    const t = def.trigger;
    switch (t.type) {
      case 'cron':
      case 'interval': {
        const schedule = t.type === 'cron' ? t.expr : `${Math.max(1, Math.floor(t.seconds))}s`;
        const expr = t.type === 'cron' ? schedule : `@every ${schedule}`;
        try {
          const dispose = this.caps.cronEngine.use.subscribe(expr, () => {
            this.fire(def.id, `${t.type}:${schedule}`);
          });
          this.disposers.set(def.id, dispose);
        } catch (err) {
          this.caps.logger.warn(`工作流 ${def.id} ${t.type} 订阅失败: ${err instanceof Error ? err.message : err}`);
        }
        break;
      }
      case 'once': {
        // 记录读不出时「从未触发过」无从判断：宁可这次不触发，也不重放已触发过的一次性工作流
        if (!this.once.onceLedgerReadable()) {
          this.caps.logger.warn(
            `工作流 ${def.id} 的 once 记录读取失败，本次运行不安排触发（避免重放已触发过的一次性工作流）；修复运行历史文件后重启，或用 workflow_run 手动执行`,
          );
          break;
        }
        // 已触发的不再安排定时器，到点时由账本判定是否首次触发。
        const firedAt = this.once.onceFiredAt(def.id);
        if (firedAt !== undefined) {
          this.caps.logger.info(
            `工作流 ${def.id} 的 once 触发器已于 ${new Date(firedAt).toISOString()} 触发过，本次注册跳过（once 一生只触发一次）`,
          );
          break;
        }
        // 读不成的登记前已按写错拦下（见 triggerError）
        const targetMs = parseTime(t.runAt)!;
        // runAt 已过的排 0ms，下一轮定时器就补触发（负数延迟会引来运行时告警）；与远期的同记在 onceTimers，
        // unregister / dispose 一并撤掉。
        // 远期 runAt 分段重排：setTimeout 的 delay 超过 2^31-1ms（约 24.8 天）会溢出成立即触发，把"一个月后跑"变成
        // "现在就跑"。每段最多排到上限，段末若还没到 runAt 就续排下一段、不记录，到点时先记账再触发：派发时带上记录写没写成，
        // 写成才运行。写不成的不重排，重新登记时按从未触发过再排
        const arm = (wait: number): void => {
          const delay = Math.max(0, Math.min(wait, MAX_ONCE_TIMEOUT_MS));
          const timer = setTimeout(() => {
            const remain = targetMs - Date.now();
            if (remain > 0) return arm(remain);
            this.onceTimers.delete(def.id);
            if (this.once.onceFiredAt(def.id) !== undefined) return;
            this.fire(def.id, `once:${t.runAt}`, undefined, this.once.markOnceFired(def.id));
          }, delay);
          this.onceTimers.set(def.id, timer);
        };
        arm(targetMs - Date.now());
        break;
      }
      case 'event': {
        const evtName = t.event;
        const filter = t.filter ?? {};
        // biome-ignore lint/suspicious/noExplicitAny: 动态事件订阅，事件名不在编译期可知
        const dispose = this.caps.events.on(evtName as any, (...args: unknown[]) => {
          if (!matchFilter(args[0], filter)) return;
          this.fire(def.id, `event:${evtName}`, { args });
        });
        this.disposers.set(def.id, dispose);
        break;
      }
      case 'manual':
        // 不注册任何监听
        break;
    }
  }

  /**
   * 手动执行一次：启用的 once 就算触发过（触发时间写错、没排上的也算，改对之后不再跑一次），记下，交回记录写没写进文件，写进了
   * 才运行。排着的定时器留着：到点先看记录，记过的不触发，没写进的照常触发。停用的与别的触发器不记；记录读不出时本次运行不安排
   * once、也写不了记录，不记，照常运行
   */
  ranManually({ id, enabled, trigger }: WorkflowDef): Promise<boolean> | undefined {
    if (trigger.type !== 'once' || enabled === false || !this.once.onceLedgerReadable()) return undefined;
    return this.once.markOnceFired(id);
  }

  unregister(workflowId: string): void {
    const dispose = this.disposers.get(workflowId);
    if (dispose) {
      dispose();
      this.disposers.delete(workflowId);
    }
    const ot = this.onceTimers.get(workflowId);
    if (ot) {
      clearTimeout(ot);
      this.onceTimers.delete(workflowId);
    }
  }

  /** 关闭全部 */
  dispose(): void {
    for (const d of this.disposers.values()) d();
    this.disposers.clear();
    for (const ot of this.onceTimers.values()) clearTimeout(ot);
    this.onceTimers.clear();
  }
}

/**
 * 简单的 filter 匹配：filter 的每个 key 必须在 payload 顶层等值匹配。
 * payload 不是对象时，filter 必须为空才算通过。
 */
function matchFilter(payload: unknown, filter: Record<string, unknown>): boolean {
  const keys = Object.keys(filter);
  if (keys.length === 0) return true;
  if (!payload || typeof payload !== 'object') return false;
  const obj = payload as Record<string, unknown>;
  for (const k of keys) {
    if (obj[k] !== filter[k]) return false;
  }
  return true;
}
