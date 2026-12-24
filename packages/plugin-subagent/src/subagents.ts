// ============================================================
// 子代理与会话间传话：建子代理、送达、结果交回、等待、列会话、空闲通知、并发与预算、到期销毁；工作流节点经 Nodes 用同一套
// ============================================================

import { AsyncLocalStorage } from 'node:async_hooks';
import { type OriginTurn, originTurnOf, type TurnPeople } from '@aalis/api-authority';
import type { HookContextMap } from '@aalis/api-hooks';
import type { ModelRef } from '@aalis/api-llm';
import { historyCleared } from '@aalis/api-memory';
import {
  accessOf,
  deletedSince,
  rootSessionOf,
  type SessionInfo,
  type SessionManagerService,
  sessionLabel,
} from '@aalis/api-session-manager';
import type { SessionAt } from '@aalis/api-session-settings';
import { BACKGROUND_TASK_NOTICE, type ToolCallContext } from '@aalis/api-tools';
import { pluginsService } from '@aalis/core';
import { type TextRef, toSource } from '@aalis/schema-i18n';
import { type FromTurn, getSenderLabel, type IncomingMessage, type TurnRecord } from '@aalis/schema-message';
import type { Caps } from './index.js';
import { t } from './texts.js';
import { GENERAL, type SubagentType } from './types.js';

/** 本插件的几项上限（配置） */
interface Limits {
  maxWaitMs: number;
  idleDeleteHours: number;
  maxDepth: number;
  maxConcurrent: number;
  maxTokens: number;
  maxHops: number;
}

/** 读本插件按会话字段「子代理模型」 */
interface ModelField {
  get(sessionId?: string, at?: SessionAt): { model?: ModelRef };
}

/** 会话记录上本插件的键：子代理的类型、已用额度、预算用完的标记与工作流运行的 id；工作流的锚会话记工作流 id */
interface SubagentRecord {
  type?: string;
  exhausted?: boolean;
  used?: number;
  run?: string;
  workflow?: string;
  /** 嵌套工作流派出的子代理记下调用链，后续回合也能识别上游工作流。 */
  workflowPath?: string[];
}

/**
 * 一轮的结局；none 为没开轮（在网关相位被挡下、被放掉，或会话已删），unheard 为本插件停着（停用、在重载的当口）、没听见它怎样结束
 */
interface TurnResult {
  outcome: TurnRecord['outcome'] | 'none' | 'unheard';
  reply?: string;
  error?: string | TextRef;
}

/**
 * 一次送达：一条发进别的会话的消息。在它自己的异步上下文里经网关送进去，agent 让它开的那一轮跑在这个上下文里，回合钩子据此认出
 * 这次送达开的那一轮；落定（那一轮结束，或没开轮）时作废，之后这个上下文里起的异步工作开的一轮不再认作它的
 */
interface Delivery {
  readonly to: string;
  /** 发件方在等它的结果：落定时交给等的那一方，不发通知 */
  waiting: boolean;
  /** 送达被叫停：还没开的那一轮开出来就停下 */
  stopped?: boolean;
  /** 它开的那一轮 */
  turnId?: string;
  result: TurnResult;
  done: boolean;
}

/** 发进别的会话的消息的发件方：一次工具调用，或工作流节点（在锚会话里，名单是运行身份，不在入站回合里） */
type Caller = Pick<ToolCallContext, 'sessionId' | 'platform' | 'userId' | 'people' | 'inbound' | 'turnId'>;

/** 建一个子代理要的：任务、类型、名字（没给时起「<prefix>-<序号>」），工作流节点的另带运行 id */
interface Spawn {
  task: string;
  typeName: string;
  name?: string;
  prefix: string;
  run?: string;
  workflowPath?: string[];
}

/** 工作流节点经它做事：锚会话、节点子代理与送达（见 workflow/index.ts） */
export interface Nodes {
  /** 同一锚会话可同时跑多次，工具调用链按本次执行区分。 */
  toolScope: AsyncLocalStorage<{ sessionId: string; path: string[] }>;
  workflowPath(sessionId: string): string[];
  /** 工作流的锚会话：根会话，按记录上的工作流 id 找，没有就建（同一工作流同时要的只建一个）；会话管理不在时抛错 */
  anchor(workflowId: string, title: string): Promise<string>;
  /** 运行结束时释放排队与建节点之间共用的预算计数 */
  finishRun(runId: string): void;
  /** 删掉 keep 不认的工作流的锚会话，连同节点子代理；会话管理不在时不动 */
  dropAnchors(keep: (workflowId: string) => boolean): Promise<void>;
  /** 锚会话的树满时等名额（各树先到先得），在锚会话下建节点子代理、送出任务；signal 已断开或等着时断开的不建；回送达或不能派的原因 */
  createSubagent(caller: Caller, request: Spawn & { run: string }, signal: AbortSignal): Promise<Delivery | string>;
  /** 送进一个已有会话；回送达或送不了的原因 */
  send(caller: Caller, to: string, content: string, waiting: boolean): Delivery | string;
  /** 等送达落定，回那一轮的结局；signal 断开时不再等、停下它开的那一轮，回 undefined */
  settle(delivery: Delivery, signal: AbortSignal): Promise<TurnResult | undefined>;
}

/** 等着交给一个会话的一件事：带着它的通知开了轮才算交出，via 是正带着它往那里去的通知 */
interface Due {
  /** 收件的会话 */
  to: string;
  /** 派活、订阅时收件会话的代号：之后删过的不交（api-session-manager 的 deletedSince） */
  generation: number | undefined;
  via?: IncomingMessage;
}

/** 交给一个会话的一份结果 */
interface Handoff extends Due {
  /** 结束这一轮的会话 */
  session: string;
  /** 派活时它的名字：交出时它已经删了的按这个写 */
  name: string;
  result: TurnResult;
  /** 发件那一轮的回合 id：同一轮派出的合成一条通知；不是送达开的一轮的没有，各自一条 */
  group?: string;
  /** 通知的身份 */
  fromTurn: FromTurn;
}

/** 一份空闲通知的订阅：to 订了 target 的 */
interface IdleWatch extends Due {
  target: string;
  /** 对方已经空闲 */
  idle: boolean;
  /** 通知的平台与身份 */
  from: Pick<IncomingMessage, 'platform' | 'fromTurn' | 'people'>;
}

/** 任务、传话、通知的来源 */
const TASK_SOURCE = 'subagent:task';
const MESSAGE_SOURCE = 'subagent:message';
const RESULT_SOURCE = 'subagent:result';
const IDLE_SOURCE = 'subagent:idle';
/** 宿主通知的两个种类 */
const RESULT_NOTICE = 'subagent-result';
const IDLE_NOTICE = 'session-idle';

const NOT_FOUND = '子代理不存在';
const NO_SESSIONS = '没有会话管理服务，请启用 @aalis/plugin-session-manager';
const NO_GATEWAY = '没有消息网关，发不出，请启用 @aalis/plugin-gateway';
/** 工作流的节点在 agent 不在时当场失败，不让网关留着：工作流按时触发，agent 停用期间的各次会攒着，等它回来一起跑 */
const NO_AGENT = '没有 agent 服务，节点交出的话没人接，请启用 @aalis/plugin-agent';
const CLOSED = '子代理插件停下了（停用或在重载），不再等';
const CLOSED_WAITING = `${CLOSED}；对方那一轮照常跑完，结果之后以通知送来（子代理插件没有再启用的话，用 session_get_history 看它的会话）`;
/** 停子代理最多等它停下多久，与执行器的 background_stop 相同 */
const STOP_GRACE_MS = 3000;
const HOUR_MS = 3_600_000;
/** 到期定时器的最长延时：超过 2^31−1 毫秒的延时 Node 按 1 毫秒触发，截到一天、到点重判 */
const MAX_TIMER_MS = 24 * HOUR_MS;

export const CANCELLED = '运行已取消';
const json = JSON.stringify;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const failed = (error: string) => json({ error });

/** 会话的显示名：名字，没有时标题，再没有时默认名的原文 */
const nameOf = (session: SessionInfo): string => session.name ?? session.title ?? toSource(sessionLabel(session));
const recordOf = (session: SessionInfo): SubagentRecord => (session.metadata?.subagent ?? {}) as SubagentRecord;
const typeNameOf = (session: SessionInfo): string => recordOf(session).type ?? GENERAL;

/** 一次工具调用所在那一轮的事实：平台、发言者、这一轮的人、来源，以及那一轮自己的发起它的那一轮 */
function turnFacts({
  platform,
  userId,
  people,
  inbound,
}: Pick<OriginTurn, 'userId' | 'people' | 'inbound'> & {
  platform?: string;
}): FromTurn {
  return { platform: platform || 'internal', userId, people, source: inbound?.source, fromTurn: inbound?.fromTurn };
}

/** 发件那一轮的传话链长：它的 fromTurn 一层层往里数，人亲手发来的一轮是 0 */
function hopLimit(callCtx: Caller, max: number): string | undefined {
  let hops = 0;
  for (let turn = callCtx.inbound?.fromTurn; turn; turn = turn.fromTurn) hops++;
  return hops >= max ? `传话链已有 ${hops} 层，停下等人来` : undefined;
}

/**
 * 发进别的会话的消息的身份：调用在入站回合里时带着这次调用所在那一轮（那边那一轮的人取它的名单、类别随它）；不在入站回合里
 * （工作流的工具节点、MCP 服务端）时写这次调用的名单，空名单也写
 */
function identityOf(callCtx: Caller): Pick<IncomingMessage, 'fromTurn' | 'people'> {
  return callCtx.inbound ? { fromTurn: turnFacts(callCtx) } : { people: callCtx.people };
}

/** 一个会话下面各级子会话（不含它自己） */
function descendantsOf(sm: SessionManagerService, id: string): SessionInfo[] {
  const found: SessionInfo[] = [];
  const add = (parent: SessionInfo | undefined) => {
    for (const childId of parent?.children ?? []) {
      const child = sm.getSession(childId);
      if (child) found.push(child);
    }
  };
  add(sm.getSession(id));
  for (const child of found) add(child);
  return found;
}

// 根会话深度为零。父链断开时仍计入指向缺失父会话的一层，根和一级子代理都取不到。
function branchOf(sm: SessionManagerService, session: SessionInfo) {
  let depth = 0;
  for (let at = session; at.parentId !== undefined; ) {
    depth++;
    const parent = sm.getSession(at.parentId);
    if (parent?.parentId === undefined) return { depth, root: parent, unit: parent && at };
    at = parent;
  }
  return { depth, root: session, unit: undefined };
}

/** 按 id 取调用所在会话的直接子代理：别的会话的子代理、根会话与不存在的一样取不到 */
function directChild(sm: SessionManagerService, id: string, sessionId: string): SessionInfo | undefined {
  const session = sm.getSession(id);
  return session?.parentId === sessionId ? session : undefined;
}

/** 一个会话的忙闲：同一代会话在飞的回合与没落定的送达 */
interface Activity {
  generation: number | undefined;
  turns: number;
  pending: Set<Delivery>;
}

/**
 * 各次激活共用的一份：激活时接上，关闭时摘下，重载前后就是同一份。摘下之后那次激活里还在跑的一轮、没落定的送达照样往里记，由接着的
 * 那次交出；停用很久才再启用的一样，都是停用之前派出、订下的
 */
interface Shared {
  /** 等着交给各会话的结果，收得下时交出（flush） */
  held: Set<Handoff>;
  /** 空闲通知的订阅；idle 的对方已经空闲，与结果一样收得下时交出 */
  idleWatch: Set<IdleWatch>;
  /** 还没落定、落定时要交回的：叫停时标上 stopped（送达与独立回合都可能晚于停止回执落定），清空收件会话时去掉，去掉的不再交 */
  returning: Set<{ session: string; to: string; stopped: boolean }>;
  /**
   * 被一起停下（halt）、之后还没有谁再叫过的子代理：不让它自己跑起来。攒给它的先留着，已经注入的开轮时放回来，到它下一轮结束时再交；
   * 它的后台任务的结束通知只记进历史。值是本插件上一次停下时会话记录上最近一轮结束的时刻，接上时据此认停着的期间有没有人叫过它
   */
  stilled: Map<string, number | undefined>;
  /** 走到过开轮钩子、还没结束的回合的结局：agent:turn:after 里记，没有的是还没听见 */
  outcomes: Map<string, TurnResult | undefined>;
  /**
   * 各会话最近一轮的结局，在 agent:turn:after 里记，送达没开成一轮的在它落定时记：会话管理在它自己的回合钩子里收口，可能比这里晚，
   * 等待在这一轮收尾时就返回
   */
  lastTurns: Map<string, TurnResult>;
  /** 忙的会话 */
  counts: Map<string, Activity>;
  /**
   * 可能开了轮、本插件的钩子没看见的会话（刚开轮、还没走到；本插件停着、在重载时开出的），各占一份在飞，到下一次走到钩子或 agent 报它
   * 空闲为止。stopped：这期间叫停过，走到时按已叫停记，停下的结果不交回
   */
  unseen: Map<string, { stopped: boolean; release(): void }>;
  /** 开始关时，lastTurns 里各会话在会话记录上的最近一轮：接上时记录上换了的，停着时又结束过一轮，lastTurns 里的是更早的 */
  recorded: Map<string, SessionInfo['lastTurn']>;
  /** 接着的那次激活；没有时（停用、在重载，或会话管理不在）只往里记 */
  live?: {
    /** 会话 id 的一轮结束（ended）或发给它的送达落定了 */
    settled(id: string, generation: number | undefined, ended: boolean): void;
    flush(to: string): void;
  };
}
const makeStore = () => ({
  /** 每个宿主一份 */
  hosts: new WeakMap<object, Shared>(),
  /** 注入了的通知 */
  notices: new WeakSet<IncomingMessage>(),
  scope: new AsyncLocalStorage<Delivery>(),
});
/**
 * 进程内本模块的各份共用（经全局符号表取同一个对象）：从市场更新本插件时换上的新代码是另起的一份模块，旧代码里还在跑的回合、没落定的
 * 送达与攒着的结果由它接着交。里面哪一样的形状变了，符号名一起换：新代码接上旧形状的会读错
 */
const STORE = Symbol.for('@aalis/plugin-subagent.store');
const kept = globalThis as Record<symbol, ReturnType<typeof makeStore> | undefined>;
kept[STORE] ??= makeStore();
const { hosts, notices, scope } = kept[STORE];

/**
 * onRunSpent：一次工作流运行的节点子代理用完预算时调，交运行 id。onAnchorStopped：全部停止点在工作流的锚会话上时调，交工作流 id
 */
export function registerSubagents(
  caps: Caps,
  cfg: Limits,
  fields: ModelField,
  { onRunSpent, onAnchorStopped }: { onRunSpent(runId: string): void; onAnchorStopped(workflowId: string): void },
) {
  const { tools, events, hooks, logger, sessionManager, agent, sessionSettings, gateway, backgroundTasks } = caps;
  const { lifecycle, contributions, authority, messageArchive } = caps;

  // 记的是根提供的插件管理服务实例（每个 App 一个；业务句柄每次激活各一个，认不出同一个宿主）
  const host = caps.services.use.get(pluginsService);
  const shared: Shared = (host && hosts.get(host)) ?? {
    held: new Set(),
    idleWatch: new Set(),
    returning: new Set(),
    stilled: new Map(),
    outcomes: new Map(),
    lastTurns: new Map(),
    counts: new Map(),
    unseen: new Map(),
    recorded: new Map(),
  };
  if (host) hosts.set(host, shared);
  const { held, idleWatch, returning, stilled, outcomes, lastTurns, counts, unseen, recorded } = shared;
  /** 此刻的会话管理：这次激活关了之后，还在跑的一轮与没落定的送达照样经它问 */
  const manager = () => (sessionManager.present ? sessionManager.use : undefined);
  /** 会话最近一轮的结局：这里没有的（本插件停着时结束的、宿主重启之前的）取会话记录上的 */
  const lastTurnOf = ({ id, lastTurn }: SessionInfo) => lastTurns.get(id) ?? lastTurn;
  /** 停下、被打断：没做完 */
  const halted = (turn: TurnResult | undefined) => turn?.outcome === 'aborted' || turn?.outcome === 'interrupted';
  /**
   * 发给 id 的没开成一轮：在网关被挡下、被放掉，或开轮时被拦下。不沿用上一轮的回复；上一轮被停下、被打断的照旧报它，排在它后面的就是
   * 随它放掉的
   */
  const recordUnopened = (id: string, result: TurnResult) => {
    const session = manager()?.getSession(id);
    if (session?.parentId === undefined) return;
    if (!halted(lastTurnOf(session))) lastTurns.set(id, result);
  };
  /** 从 items 里去掉合条件的 */
  const drop = <T>(items: Set<T>, gone: (item: T) => boolean) => {
    for (const item of items) if (gone(item)) items.delete(item);
  };
  /** 各会话还没结束的工具调用，按开始的先后：最早的那次在做，后面的可能还没轮到 */
  const running = new Map<string, Array<{ callId: string; tool: string }>>();
  type Reservation = { parentId: string; name: string };
  /** 每棵树在建的子代理：同时占住树的名额和父会话下的名字 */
  const reserved = new Map<string, Set<Reservation>>();
  /** 预算用完的 1 层子代理：记录上也标，这里防同一拍里重复停 */
  const exhausted = new Set<string>();
  // 节点之间可能暂时一个子会话也不剩，运行结束后只由仍在的会话记录保留累计用量。
  const runUsage = new Map<string, number>();
  /** 等名额的工作流节点（根会话 id → 依次排着的开建）：名额空出时按先后在同一拍里开建，开建的那一下就占上名额 */
  const queued = new Map<string, Array<() => void>>();
  /** 忙闲变了时重判的等待 */
  const watchers = new Set<() => void>();
  const changed = () => {
    for (const watcher of [...watchers]) watcher();
    admit();
  };

  /** 忙：有回合在飞，或有发给它的送达还没落定 */
  function activity(id: string) {
    const active = counts.get(id);
    const sm = manager();
    return active && sm && !deletedSince(sm, id, active.generation) ? active : undefined;
  }
  const inTurn = (id: string) => !!activity(id)?.turns;
  const busy = (id: string) => !!activity(id);
  function begin(id: string, delivery?: Delivery) {
    const sm = manager();
    if (!sm) return () => {};
    const active = activity(id) ?? { generation: sm.generationOf(id), turns: 0, pending: new Set<Delivery>() };
    counts.set(id, active);
    if (delivery) active.pending.add(delivery);
    else active.turns++;
    return () => {
      if (delivery) active.pending.delete(delivery);
      else active.turns--;
      if (!active.turns && !active.pending.size && counts.get(id) === active) counts.delete(id);
      if (shared.live) shared.live.settled(id, active.generation, !delivery);
      else changed(); // 会话管理这时撤下了（在重载）：等着它落定的照样重判
    };
  }
  function holdUnseen(id: string): void {
    if (inTurn(id) || !agent.present) return;
    let finish: (() => void) | undefined = begin(id);
    const entry = {
      stopped: false,
      release() {
        if (unseen.get(id) === entry) unseen.delete(id);
        finish?.();
        finish = undefined;
      },
    };
    unseen.set(id, entry);
    agent.use.idle(id).then(entry.release, entry.release);
  }
  // 跨异步调用只认原会话表中的同一代，实例停用也撤销这次交付。
  function current(id: string) {
    const sm = tracked;
    const before = sm?.generationOf(id);
    return () => !closing.aborted && sm === tracked && !(sm && deletedSince(sm, id, before));
  }
  function bothCurrent(targetId: string, senderId: string) {
    const target = current(targetId);
    const sender = current(senderId);
    return () => target() && sender();
  }
  function messageRefusal(sm: SessionManagerService, target: SessionInfo | undefined) {
    if (!target) return '目标会话不存在';
    if (recordOf(target).workflow !== undefined) return '工作流的锚会话不收消息';
    if (target.parentId !== undefined) {
      if (spent(branchOf(sm, target).unit)) return `${nameOf(target)} 用完了 token 预算，不再收消息`;
      const rootId = rootSessionOf(target, id => sm.getSession(id))?.id;
      if (!busy(target.id) && rootId !== undefined && treeFull(sm, rootId)) return fullText();
    }
  }
  const runningTasks = (sessionId: string) =>
    backgroundTasks.present ? backgroundTasks.use.list({ sessionId }).filter(task => task.status === 'running') : [];
  const hasWork = (id: string) => busy(id) || runningTasks(id).length > 0;
  /** 本插件开始关了：回合的钩子随之撤回，之后的忙闲与结局这里看不见 */
  const closing = lifecycle.use.signal;
  closing.addEventListener(
    'abort',
    () => {
      for (const id of lastTurns.keys()) recorded.set(id, manager()?.getSession(id)?.lastTurn);
    },
    { once: true },
  );
  /** 等到 done 成立、等满 ms、signal 断开或本插件开始关 */
  function waitUntil(done: () => boolean, ms: number | undefined, signal?: AbortSignal): Promise<void> {
    const cuts = signal ? [signal, closing] : [closing];
    if (done() || cuts.some(cut => cut.aborted)) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        watchers.delete(check);
        for (const cut of cuts) cut.removeEventListener('abort', finish);
        resolve();
      };
      const check = () => {
        if (done()) finish();
      };
      const until = ms === undefined ? undefined : Date.now() + ms;
      let timer: ReturnType<typeof setTimeout>;
      const arm = () => {
        if (until === undefined) return;
        const left = until - Date.now();
        if (left <= 0) finish();
        else timer = setTimeout(arm, Math.min(left, MAX_TIMER_MS));
      };
      watchers.add(check);
      for (const cut of cuts) cut.addEventListener('abort', finish, { once: true });
      arm();
    });
  }

  /** 预算单位用完了：记录上标过，或这一次激活里刚停过 */
  const spent = (unit: SessionInfo | undefined) =>
    unit !== undefined && (exhausted.has(unit.id) || recordOf(unit).exhausted === true);

  /**
   * 名额够的树里，排着的节点按先后开建：开建同步占上名额（createSubagent 在第一个 await 之前记进 reserved），后面的据此再判。会话管理
   * 不在时都放行，当场失败、写明原因
   */
  function admit(): void {
    const sm = tracked;
    for (const [rootId, starts] of queued) {
      while (starts.length > 0 && !(sm && treeFull(sm, rootId))) starts.shift()?.();
      if (starts.length === 0) queued.delete(rootId);
    }
  }

  /** 同一棵会话树（根会话 rootId）里忙的子代理加在建的，达到上限 */
  function treeFull(sm: SessionManagerService, rootId: string): boolean {
    let free = cfg.maxConcurrent - (reserved.get(rootId)?.size ?? 0);
    return cfg.maxConcurrent > 0 && (free <= 0 || descendantsOf(sm, rootId).some(s => busy(s.id) && --free <= 0));
  }
  const fullText = () => `同时在跑的子代理已有 ${cfg.maxConcurrent} 个，等前面的交回再派`;

  // ---- 送达与结果 ----

  /** 停下、没开成；没听见怎样结束的也可能是 */
  const wasStopped = ({ outcome }: TurnResult) => outcome === 'aborted' || outcome === 'none' || outcome === 'unheard';

  /** 通知里随它说的几件事变的两样 */
  type Wording = Pick<IncomingMessage, 'content' | 'hostNotice'>;
  /**
   * 经网关注入一条通知，说的是 from 里的 items，由 word 写：这一条落定就从 from 里删掉，除非开轮时又放回去了（见 reword）。agent
   * 不在、停下时由网关留着它再交
   */
  function inject<T extends Due>(
    sm: SessionManagerService,
    envelope: Omit<IncomingMessage, keyof Wording>,
    from: Set<T>,
    items: readonly T[],
    word: (sm: SessionManagerService, items: readonly T[]) => Wording,
  ): void {
    const message: IncomingMessage = { ...envelope, ...word(sm, items) };
    for (const item of items) item.via = message;
    notices.add(message);
    gateway.use
      .ingressMessage(message)
      .catch(err => logger.use.warn(`通知注入失败 (${message.sessionId}):`, err))
      .finally(() => drop(from, item => item.via === message));
  }

  /**
   * 通知开轮时按这时还攒着的几件重写它，交出开不开这一轮：排着的时候它说的可能已被取走、停下或删掉，对方也可能又跑了起来。一件不剩的
   * 不开；收件的这一级停着的（见 stilled）、前面那一轮被打断而剩下的又都没做完的（见 paused）放回去，也不开。停着的这一级订的空闲
   * 通知停下时已撤掉（见 halt），放回去的只有结果
   */
  function reword(message: IncomingMessage): boolean {
    const sm = tracked;
    if (sm) dropDeleting(sm);
    const results = [...held].filter(item => item.via === message);
    const idle = [...idleWatch].filter(watch => watch.via === message);
    if (stilled.has(message.sessionId) || paused(sm?.getSession(message.sessionId), results)) {
      for (const item of [...results, ...idle]) item.via = undefined;
      return false;
    }
    // 会话管理这时撤下了的照原来写的
    if (sm && results.length) Object.assign(message, wordResults(sm, results));
    if (sm && idle.length) Object.assign(message, wordIdle(sm, idle));
    return results.length + idle.length > 0;
  }

  /** 结果通知怎么写：一组结果合成一条；交给父会话的另写它还有几个子代理在跑 */
  function wordResults(sm: SessionManagerService, group: readonly Handoff[]): Wording {
    const { to } = group[0];
    const names: string[] = [];
    let hasChild = false;
    const describe = ({ session, result, ...sent }: Handoff): string => {
      const record = sm.getSession(session);
      const name = record ? nameOf(record) : sent.name;
      names.push(name);
      if (record?.parentId === to) hasChild = true;
      const head = getSenderLabel(name, session);
      if (wasStopped(result) && record && spent(branchOf(sm, record).unit)) return `${head}用完预算，已停下。`;
      switch (result.outcome) {
        case 'replied':
          return `${head}这一轮回复了：\n${result.reply ?? ''}`;
        case 'silent':
          return `${head}这一轮没有回复。`;
        case 'aborted':
          return `${head}这一轮被停下了。`;
        case 'interrupted': {
          const cut = `${head}这一轮被打断了（${toSource(result.error) ?? '没有原因'}），没做完`;
          if (!record) return `${cut}，会话已删。`;
          return busy(session) || lastTurnOf(record)?.outcome !== 'interrupted'
            ? `${cut}。之后它又接着跑了，要看结果去读它的会话。`
            : `${cut}。要不要接着做由 owner 在它的会话里点「继续」决定，不要自己叫它接着做。`;
        }
        case 'error':
          return `${head}这一轮出错：${toSource(result.error) ?? '没有原因'}`;
        case 'none':
          return `${head}没有开这一轮：消息在网关被挡下、被放掉，或会话已删。`;
        case 'unheard':
          return `${head}这一轮怎样结束的没看到：那时子代理插件停用着或在重载。用 session_get_history 看它的会话。`;
      }
    };
    const lines = group.map(describe);
    if (hasChild) lines.push(`你还有 ${sm.getChildren(to).filter(child => busy(child.id)).length} 个子代理在跑。`);
    return {
      content: lines.join('\n\n'),
      hostNotice: {
        kind: RESULT_NOTICE,
        id: group.map(item => item.session).join(','),
        text: t('resultNotice', { names }),
      },
    };
  }

  /** 注入一条结果通知，说这一组 */
  function notify(sm: SessionManagerService, to: string, group: Handoff[]): void {
    // 派这几份之间可能有别人的话叠进那一轮，各次调用的人与发言者不同：把各份当成同一轮的几条输入来拼，别的几份都一样
    const inputs = group.map(({ fromTurn }) => ({
      content: '',
      sessionId: to,
      platform: fromTurn.platform,
      userId: fromTurn.userId,
      fromTurn,
    }));
    const { userId, people } = originTurnOf(inputs as [IncomingMessage, ...IncomingMessage[]]);
    const fromTurn = { ...group[0].fromTurn, userId, people };
    const envelope = { sessionId: to, platform: fromTurn.platform, source: RESULT_SOURCE, fromTurn };
    inject(sm, envelope, held, group, wordResults);
  }

  function returnTo(session: string, to: string, fromTurn: FromTurn, group?: string, stopped = false) {
    // 这几样派活时就记下：交回时会话管理可能正在重载、会话可能已删，都问不出
    const sm = sessionManager.use;
    const generation = sm.generationOf(to);
    const child = sm.getSession(session);
    const own = child?.parentId === to;
    const name = child ? nameOf(child) : session;
    const target = sm.getSession(to);
    const workflow = target && recordOf(target).workflow;
    const pending = { session, to, stopped };
    returning.add(pending);
    return (result?: TurnResult) => {
      if (!returning.delete(pending) || !result) return;
      // 锚会话不跑回合：节点自己等，等不到的结果不交给谁
      if (workflow !== undefined) {
        logger.use.info(`工作流 ${workflow} 的节点子代理这一轮结束了，没人等，结果不交回`);
        return;
      }
      if (own && result.outcome !== 'none') supersede(to, session);
      if (pending.stopped && wasStopped(result)) return;
      held.add({ to, generation, session, name, result, group, fromTurn });
      shared.live?.flush(to);
    };
  }

  /** to 知道了它的直接子代理 session 更后来的结局：先前停下、被打断的那一份不再交。别的会话收的是互不相干的几件事，各交各的 */
  function supersede(to: string, session: string): void {
    drop(held, item => item.to === to && item.session === session && halted(item.result));
  }

  /**
   * 会话 by 下面的一支（ids）要停下，在停它们的回合之前调。之后这一支在有人再叫它们之前不自己跑起来：它们订的空闲通知与 by 订的
   * 它们的撤掉，没做完的在 by 与它们之间不再说，还没落定的送达开轮即停，别的结果留到各自下一轮结束时交
   */
  function halt(by: string, ids: readonly string[]): void {
    drop(idleWatch, ({ to, target }) => ids.includes(to) || (to === by && ids.includes(target)));
    dismiss(by, ids);
    for (const id of ids) {
      stilled.set(id, undefined);
      for (const delivery of activity(id)?.pending ?? []) delivery.stopped = true;
      holdUnseen(id);
      const early = unseen.get(id);
      if (early) early.stopped = true;
    }
  }
  events.use.on('session:stopping', (by, ids) => {
    // 点在工作流的锚会话上的是停掉它在跑的运行：只停在跑的节点的话，排着等名额的会接上来
    const anchor = tracked?.getSession(by);
    const workflow = anchor && recordOf(anchor).workflow;
    if (workflow !== undefined) onAnchorStopped(workflow);
    halt(by, ids);
  });

  /** 会话 by 停下、删掉自己下面的一支（ids）：没做完的，在途的与攒着的，不再在 by 与它们之间说 */
  function dismiss(by: string, ids: readonly string[]): void {
    const branch = new Set([by, ...ids]);
    const told = ({ session, to }: { session: string; to: string }) => branch.has(session) && branch.has(to);
    for (const pending of returning) if (told(pending)) pending.stopped = true;
    drop(held, item => told(item) && halted(item.result));
  }

  // 清了消息历史的会话，之前派出的活、传的话与订的空闲通知都不再交来：再开一轮说的是清掉的事。对方那一轮照旧跑完
  hooks.use.middleware('memory:clear', async (data, next) => {
    await next();
    if (!historyCleared(data)) return;
    const cleared = ({ to }: { to: string }) => data.scope === 'all' || to === data.sessionId;
    drop(held, cleared);
    drop(returning, cleared);
    drop(idleWatch, cleared);
  });

  /** to 此刻收得下：没有回合在飞，网关与 agent 都在 */
  const receptive = (to: string) => !inTurn(to) && gateway.present && agent.present;

  /**
   * 交出攒给 to 的结果与空闲通知；收不下的留着，它那一轮结束、网关或 agent 回来时再来。子代理另等 agent 报它空闲：刚开轮、本插件的
   * 钩子还没走到的，停下之后接着跑排着的话的，到那时才知道它是不是停着。根会话不等：群里的话可能一直排着
   */
  function flush(to: string): void {
    if (!receptive(to)) return;
    if (tracked?.getSession(to)?.parentId === undefined) hand(to);
    else {
      const settled = () => {
        if (receptive(to)) hand(to);
      };
      agent.use.idle(to).then(settled, settled);
    }
  }

  /** 做完了：被停下、被打断、没开成的不算；没听见怎样结束的，按会话记录上的结局判 */
  const finished = ({ session, result }: Handoff) =>
    result.outcome === 'unheard'
      ? !halted(tracked?.getSession(session)?.lastTurn)
      : !halted(result) && result.outcome !== 'none';
  /**
   * target 最近一轮被打断了，要交给它的结果又都没做完：连同空闲通知先留着，到它下一轮结束再交，不抢在 owner 叫它接着做之前自己跑起来
   */
  const paused = (target: SessionInfo | undefined, results: readonly Handoff[]) =>
    target !== undefined && lastTurnOf(target)?.outcome === 'interrupted' && !results.some(finished);

  /**
   * 交出攒给 to 的：同一轮派出的合成一条。有做完的就交；全是没做完的结果与空闲通知时看它自己最近一轮：被打断的先留着（见 paused），
   * 子会话被停下、没开成的不要了，没开成的仍收空闲通知
   */
  function hand(to: string): void {
    const sm = tracked;
    if (!sm) return;
    // 派活、订阅之后收件会话删过的不交。会话表一时读不出时会话不在表里，不算删过，等它读出来
    const gone = (item: Due) => item.to === to && deletedSince(sm, to, item.generation);
    drop(held, gone);
    drop(idleWatch, gone);
    const target = sm.getSession(to);
    if (!target || stilled.has(to)) return;
    dropDeleting(sm);
    const items = [...held].filter(item => item.to === to && !item.via);
    const idle = [...idleWatch].filter(watch => watch.idle && watch.to === to && !watch.via);
    if (paused(target, items)) return;
    const last = lastTurnOf(target);
    const wakes = items.some(finished) || (idle.length > 0 && !halted(last));
    if (!wakes && target.parentId !== undefined && last && wasStopped(last)) {
      for (const item of items) held.delete(item);
      for (const watch of idle) idleWatch.delete(watch);
      return;
    }
    const groups = new Map<string | Handoff, Handoff[]>();
    for (const item of items) {
      const key = item.group ?? item;
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    for (const group of groups.values()) notify(sm, to, group);
    for (const watch of idle) {
      inject(sm, { ...watch.from, sessionId: to, source: IDLE_SOURCE }, idleWatch, [watch], wordIdle);
    }
  }

  /**
   * 等订阅的对方空闲：先等发给它的送达都落定、没有回合在飞，再等 agent 报空闲（别处交给它、排着的输入）：送达还在网关里时 agent 还没
   * 收到它。等着时本插件关了的，由接着的那次激活重新等
   */
  function awaitIdle(watch: IdleWatch): void {
    waitUntil(() => !busy(watch.target), undefined)
      .then(() => agent.use.idle(watch.target))
      .catch(() => {}) // agent 撤下了：它的回合都随之结束
      .then(() => {
        if (closing.aborted) return;
        watch.idle = true;
        flush(watch.to);
      });
  }

  /** 对方正在删的，空闲通知不发 */
  const dropDeleting = (sm: SessionManagerService) => drop(idleWatch, ({ target }) => !sm.getSession(target));
  /** 空闲通知怎么写 */
  function wordIdle(sm: SessionManagerService, [{ target }]: readonly IdleWatch[]): Wording {
    const name = nameOf(sm.getSession(target)!);
    const label = getSenderLabel(name, target);
    return {
      content: busy(target) ? `${label}空闲下来过，现在又在忙。` : `${label}空闲下来了。`,
      hostNotice: { kind: IDLE_NOTICE, id: target, text: t('idleNotice', { name }) },
    };
  }

  /**
   * 送达：一条消息经网关送进会话，不等；返回这次送达，落定时它的结果交给等的一方，或交回发件会话。发件人取调用所在会话此刻的记录
   * （调用方已确认会话管理在）
   */
  function deliver(target: string, content: string, source: string, callCtx: Caller, waiting: boolean): Delivery {
    const sender = sessionManager.use.getSession(callCtx.sessionId);
    const label = sender ? getSenderLabel(nameOf(sender), sender.id) : callCtx.sessionId;
    const report = callCtx.turnId && returnTo(target, callCtx.sessionId, turnFacts(callCtx), callCtx.turnId);
    const message: IncomingMessage = {
      content: `来自 ${label}：${content}`,
      sessionId: target,
      platform: callCtx.platform || 'internal',
      source,
      triggerType: 'proactive',
      ...identityOf(callCtx),
      ...(!report && !waiting && { oneWay: true }),
    };
    const delivery: Delivery = { to: target, waiting, done: false, result: { outcome: 'none' } };
    const finish = begin(target, delivery);
    scope
      .run(delivery, () => gateway.use.ingressMessage(message))
      .catch(err => logger.use.warn(`送达失败 (${delivery.to}):`, err))
      .finally(() => {
        delivery.done = true;
        // 本插件停着时落定的，认不出是没开轮，还是开了、没听见
        if (delivery.result.outcome === 'none' && closing.aborted && !shared.live) delivery.result.outcome = 'unheard';
        // subagent_wait 取走结果按同一个对象认
        if (delivery.result.outcome === 'none') recordUnopened(target, delivery.result);
        finish();
        if (report) report(delivery.waiting ? undefined : delivery.result);
        else if (!delivery.waiting)
          logger.use.info(`送进 ${delivery.to} 的一轮结束了，发件方不在等、也不在会话的一轮里，结果不交回`);
      });
    changed();
    return delivery;
  }

  /** 等的一方不等了：送达开的那一轮已开的按回合 id 停下，还没开的记下，开出来就停（agent:turn:before） */
  function stop(delivery: Delivery): void {
    delivery.stopped = true;
    if (delivery.turnId && agent.present) {
      agent.use.abort(delivery.to, { turnId: delivery.turnId, reason: '送达已被叫停' });
    }
  }

  // ---- 回合与工具的记录 ----

  /** 这一轮是不是 sessionId 的一次送达开的：它的异步上下文里开的第一轮 */
  function openedBy(sessionId: string, turnId: string): Delivery | undefined {
    const store = scope.getStore();
    if (!store || store.done || store.to !== sessionId || (store.turnId ?? turnId) !== turnId) return;
    store.turnId = turnId;
    return store;
  }
  /** 子会话里不是送达开的一轮，结束时结果交给父会话，身份随这一轮 */
  const returnToParent = (
    { sessionId, inputs }: Pick<HookContextMap['agent:turn:before'], 'sessionId' | 'inputs'>,
    stopped?: boolean,
  ) => {
    const parentId = tracked?.getSession(sessionId)?.parentId;
    if (parentId === undefined) return;
    const messages = inputs.map(input => input.message) as [IncomingMessage, ...IncomingMessage[]];
    return returnTo(sessionId, parentId, turnFacts(originTurnOf(messages)), undefined, stopped);
  };

  hooks.use.middleware('agent:turn:after', async (data, next) => {
    const { sessionId, turnId } = data;
    const result: TurnResult = { outcome: data.outcome, reply: data.reply, error: data.error };
    const delivery = openedBy(sessionId, turnId);
    if (delivery) delivery.result = result;
    if (tracked?.getSession(sessionId)) lastTurns.set(sessionId, result);
    if (outcomes.has(turnId)) outcomes.set(turnId, result);
    else {
      // 没走到开轮钩子的一轮（本插件停着、在重载时开出的）到头了：之前叫停的是它，不算到之后走到的一轮头上。不是被停下的，就是有人
      // 叫过它
      const early = unseen.get(sessionId);
      early?.release();
      if (!halted(result)) stilled.delete(sessionId);
      if (!delivery) returnToParent(data, early?.stopped)?.(result);
    }
    await next();
    const reply = data.outcome === 'replied' ? data.reply.trim() : '';
    if (!reply || !sessionManager.present) return;
    const sm = sessionManager.use;
    const session = sm.getSession(data.sessionId);
    if (session?.parentId === undefined || session.status === 'completed' || session.status === 'error') return;
    try {
      await sm.completeSession(data.sessionId, reply);
    } catch (err) {
      logger.use.warn(`子代理收口失败 (${data.sessionId}):`, err);
    }
  });

  // 一轮从开始到它的 next 返回为止记在飞；送达开的一轮记下回合 id；子代理里不是送达开的一轮，结束时结果交给父会话。会话这一轮结束时
  // 交出攒着的结果；子代理的一轮结束时重排到期。送达只认它开的第一轮：会话之后各轮（通知开的、排着的）可能仍在这次送达的异步上下文里
  // 跑，已记下回合 id 的不再认
  hooks.use.middleware('agent:turn:before', async (data, next) => {
    const { sessionId, turnId } = data;
    const early = unseen.get(sessionId);
    const [{ message }] = data.inputs;
    if (notices.has(message) && !reword(message)) return early?.release();
    // 停下时在跑的后台任务一起停了，停下的不通知：还停着时到的结束通知，说的都是停下之前结束的，不为它再跑起来，记进历史，等有人再
    // 叫它时看得到
    if (stilled.has(sessionId) && message.hostNotice?.kind === BACKGROUND_TASK_NOTICE) {
      if (messageArchive.present) {
        await messageArchive.use.archiveIncoming(message).catch(err => {
          logger.use.warn(`后台任务的结束通知没记进历史 (${sessionId}):`, err);
        });
      }
      return early?.release();
    }
    const delivery = openedBy(sessionId, turnId);
    if (delivery?.stopped) stop(delivery);
    const session = tracked?.getSession(sessionId);
    // 预算用完的单位只给人直接说的话开轮：带来源的输入（送达、各种通知、接着做被打断的一轮）是单位自己的工作接着做，不开。
    // 带来源的输入各自单独成一轮，不与人说的话同轮
    const injected = data.inputs.some(({ message }) => message.source !== undefined);
    if (
      session &&
      tracked &&
      (recordOf(session).workflow !== undefined || (injected && spent(branchOf(tracked, session).unit)))
    )
      return early?.release();
    const parent = delivery ? undefined : returnToParent(data, early?.stopped);
    // 叫停的那一轮之外又开了一轮：有人再叫它了
    if (!early?.stopped && !delivery?.stopped) stilled.delete(sessionId);
    const finish = begin(sessionId);
    early?.release();
    outcomes.set(turnId, undefined);
    changed();
    try {
      await next();
    } finally {
      let result = outcomes.get(turnId);
      outcomes.delete(turnId);
      if (!result && closing.aborted) {
        // 这次激活关了之后没听见它结束：最近一轮的结局改看会话记录上的
        result = { outcome: 'unheard' };
        if (delivery) delivery.result = result;
        lastTurns.delete(sessionId);
      }
      // 没有结局的是没开的一轮（被别的插件在 agent:turn:before 拦下）：与通知一样按没开报
      if (!result) recordUnopened(sessionId, { outcome: 'none' });
      finish();
      parent?.(result);
    }
  });

  events.use.on('tool:execute', ({ sessionId, callId, toolName, phase }) => {
    const calls = (running.get(sessionId) ?? []).filter(call => call.callId !== callId);
    if (phase === 'start') calls.push({ callId, tool: toolName });
    if (calls.length > 0) running.set(sessionId, calls);
    else running.delete(sessionId);
  });

  // ---- 预算 ----

  /**
   * 直接按每次用量累计，删除成员不退还额度。普通子树把累计量记在一级子代理上，工作流同一次运行的各个一级节点共享一份。
   */
  if (cfg.maxTokens > 0) {
    events.use.on('llm:usage', ({ sessionId, inputTokens, outputTokens }) => {
      const sm = tracked;
      const session = sessionId && sm?.getSession(sessionId);
      if (!sm || !session) return;
      const { unit } = branchOf(sm, session);
      if (!unit || spent(unit)) return;
      const { run } = recordOf(unit);
      const heads = run === undefined ? [unit] : sm.getChildren(unit.parentId!).filter(s => recordOf(s).run === run);
      const prior =
        run === undefined
          ? recordOf(unit).used
          : (runUsage.get(run) ?? heads.reduce((n, h) => Math.max(n, recordOf(h).used ?? 0), 0));
      const used = (prior ?? 0) + inputTokens + outputTokens;
      const done = used >= cfg.maxTokens;
      if (run !== undefined && runUsage.has(run)) runUsage.set(run, used);
      for (const head of heads) {
        const subagent = { ...recordOf(head) };
        if (done) {
          exhausted.add(head.id);
          subagent.exhausted = true;
          delete subagent.used;
        } else subagent.used = used;
        sm.updateSession(head.id, { metadata: { subagent } }).catch(err => {
          logger.use.warn(`子代理预算没写上 (${head.id}):`, err);
        });
      }
      if (!done) return;
      logger.use.info(
        `${run === undefined ? `子代理 ${nameOf(unit)} (${unit.id})` : `工作流运行 ${run}`} 用掉 ${used} token，到了上限 ${cfg.maxTokens}，停下`,
      );
      if (agent.present) {
        const members = heads.flatMap(head => [head, ...descendantsOf(sm, head.id)]);
        for (const member of members) {
          if (busy(member.id)) agent.use.abort(member.id, { queued: true, reason: '子代理用完 token 预算' });
        }
      }
      if (run !== undefined) onRunSpent(run);
    });
  }

  // ---- 子代理类型 ----

  let types: ReadonlyMap<string, SubagentType> = new Map();
  let unregisterCreate: (() => void) | undefined;

  // 子代理会话的提示词：按记录上的类型给，类型不在了按 general
  contributions.use.contribute('agent:prompt', {
    id: 'type',
    anchor: 'identity',
    build(view) {
      const session = view.sessionId === undefined ? undefined : tracked?.getSession(view.sessionId);
      if (session?.parentId === undefined) return null;
      return (types.get(typeNameOf(session)) ?? types.get(GENERAL))?.prompt || null;
    },
  });

  // ---- 工具 ----

  tools.use.registerGroup({
    name: 'subagent',
    label: t('groupLabel'),
    summary: t('groupSummary'),
    description: '派子代理在子会话里并行做事、等它们交回结果，会话之间传话',
  });

  /** 改了类型：换上新的一份，重新登记 subagent_create（开始关之后读完的一遍，登记由工具服务的归属表拒收） */
  function setTypes(next: ReadonlyMap<string, SubagentType>): void {
    types = next;
    unregisterCreate?.();
    unregisterCreate = tools.use.register({
      groups: ['subagent'],
      // 子代理替发起的人在后台接着做（每个是一条独立的模型会话链）：与工作流同一规则，只限 owner、要确认
      policy: { level: 'owner', confirm: true },
      definition: {
        type: 'function',
        function: {
          name: 'subagent_create',
          description: [
            '派一个子代理去做一件事：它在自己的子会话里执行，不阻塞当前会话，返回它的 id。',
            '它这一轮结束时结果自动交回本会话：本会话空闲时立即送来，正在跑一轮时等这一轮结束送来；要在这一轮里拿结果用 subagent_wait。',
            '可以连着调用几次，派几个并行做。task 写清：要做什么、负责的范围、要用到的共享资源、交回什么。',
            '要追问或补充指令用 session_send。子代理交回结果后闲置一段时间没有新消息就会销毁。',
            '',
            '类型（type，不填为 general）：',
            ...[...types.values()].map(type => `- ${type.name}：${type.description}`),
          ].join('\n'),
          parameters: {
            type: 'object',
            properties: {
              task: { type: 'string', description: '交给子代理的任务' },
              type: { type: 'string', description: '子代理类型，不填为 general' },
              name: { type: 'string', description: '子代理的名字（可选），不给时按「<类型>-<序号>」起' },
            },
            required: ['task'],
            additionalProperties: false,
          },
        },
      },
      handler: create,
    });
  }

  async function create(args: Record<string, unknown>, callCtx: ToolCallContext): Promise<string> {
    const { task: input, type, name } = args as { task: string; type?: string; name?: string };
    const task = input.trim();
    if (!task) return failed('缺少任务');
    const typeName = type?.trim() || GENERAL;
    const built = await createSubagent(
      callCtx,
      { task, typeName, name: name?.trim(), prefix: typeName },
      callCtx.signal,
    );
    if (typeof built === 'string') return failed(built);
    return json({ id: built.delivery.to, name: built.name, type: typeName, status: 'active' });
  }

  /**
   * 在 caller 所在会话下建子代理、送出任务：回送达与子代理的名字，或不能派的原因。第一个 await 之前占上名额（reserved），排着等名额
   * 的工作流节点据此同步开建
   */
  async function createSubagent(
    caller: Caller,
    request: Spawn,
    signal?: AbortSignal,
  ): Promise<{ delivery: Delivery; name: string } | string> {
    if (signal?.aborted) return CANCELLED;
    if (!sessionManager.present) return NO_SESSIONS;
    const sm = sessionManager.use;
    const { task, typeName } = request;
    const type = types.get(typeName);
    if (!type) return `没有类型 ${typeName}，可用的类型：${[...types.keys()].join('、')}`;
    // 子会话在建立时写下本会话此刻的设置：会话设置不在时写不下，照常建的话本会话那一层的收窄就丢了
    if (!sessionSettings.present)
      return '没有会话设置服务，不能派子代理：子会话要在建立时写下本会话此刻的设置。请启用 @aalis/plugin-session-settings';
    // 任务只有网关收：它不在时消息没人收，建了的子代理一直在等
    const noGateway = '没有消息网关，任务发不出，不能派子代理，请启用 @aalis/plugin-gateway';
    if (!gateway.present) return noGateway;
    if (request.run !== undefined && !agent.present) return NO_AGENT;
    const parentId = caller.sessionId;
    const at = { platform: caller.platform };
    const model = type.model ?? fields.get(parentId, at).model;
    if (model && !agent.present)
      return '没有 agent 服务，指定不了子代理的模型，不能派子代理，请启用 @aalis/plugin-agent';

    const parent = sm.getSession(parentId);
    const branch = parent && branchOf(sm, parent);
    if (branch && branch.depth >= cfg.maxDepth) {
      return `子代理最多 ${cfg.maxDepth} 层，这里不能再派：请直接完成当前任务`;
    }
    const limit = hopLimit(caller, cfg.maxHops);
    if (limit) return limit;
    if (spent(branch?.unit)) return '这个子代理用完了 token 预算，不能再派';
    const rootId = rootSessionOf(parent, id => sm.getSession(id))?.id ?? parentId;
    if (treeFull(sm, rootId)) return fullText();

    const path = request.workflowPath ?? toolPath(parentId);
    const siblings = new Set(sm.getChildren(parentId).map(child => child.name));
    const building = reserved.get(rootId) ?? new Set<Reservation>();
    for (const entry of building) if (entry.parentId === parentId) siblings.add(entry.name);
    let name = request.name;
    if (name && siblings.has(name)) return `这里已有叫 ${name} 的子代理，换一个名字`;
    if (!name) {
      let n = 1;
      while (siblings.has(`${request.prefix}-${n}`)) n++;
      name = `${request.prefix}-${n}`;
    }

    const entry = { parentId, name };
    building.add(entry);
    reserved.set(rootId, building);
    try {
      const child = await sm.createChildSession(parentId, {
        name,
        title: name,
        inputContext: task,
        metadata: {
          ...sessionSettings.use.childMetadata(parentId, at),
          subagent: {
            type: typeName,
            ...(path && path.length > 1 && { workflowPath: path }),
            ...(request.run !== undefined && { run: request.run, used: runUsage.get(request.run) }),
          },
        },
      });
      try {
        // 类型写了工具分组：与本会话此刻选的取交集，写进子会话这一层（建立的一部分，只收窄，不判门槛）。分组取交集；单独关的照抄；
        // 单独开的换成它此刻所指的、在类型分组里的各条登记的 alias，写原名的也换：同名的登记可能在别的分组，以后登记的同名工具也
        // 不该跟着开。没有分组的（随别的工具一起给）不受类型分组收窄，单独开的照样留下：原名那一项可能关着
        if (type.groups) {
          signal?.throwIfAborted();
          const { groups: own, switches } = tools.use.selectionOf(parentId, caller.platform);
          const typed = type.groups;
          const groups = own.includes('*') ? [...typed] : typed.filter(group => own.includes(group));
          const registered = tools.use.getAll();
          const narrowed: Record<string, 'on' | 'off'> = {};
          for (const [key, value] of Object.entries(switches)) {
            if (value === 'off') {
              narrowed[key] = value;
              continue;
            }
            for (const entry of registered) {
              const meant = entry.alias === key || (entry.name === key && !Object.hasOwn(switches, entry.alias));
              if (meant && (entry.groups.length === 0 || entry.groups.some(group => typed.includes(group)))) {
                narrowed[entry.alias] = 'on';
              }
            }
          }
          const toolsId = tools.list()[0].id;
          await sessionSettings.use.update(
            { sessionId: child.id },
            { plugin: toolsId, key: 'enabledToolGroups', value: groups },
          );
          signal?.throwIfAborted();
          await sessionSettings.use.update(
            { sessionId: child.id },
            { plugin: toolsId, key: 'toolSwitches', value: narrowed },
          );
        }
        if (model) {
          signal?.throwIfAborted();
          await agent.use.assignModel(child.id, model);
        }
      } catch (err) {
        await sm.deleteSession(child.id);
        return signal?.aborted ? CANCELLED : `给子代理写设置失败：${errorText(err)}`;
      }
      // 建子会话、写设置期间可能超时、取消或失去网关。发之前再检查一次，不能送达就删除刚建的子会话。
      if (!gateway.present || signal?.aborted) {
        await sm.deleteSession(child.id);
        return signal?.aborted ? CANCELLED : noGateway;
      }
      if (!sm.getSession(child.id)) return `${NOT_FOUND}：${child.id}`;
      const delivery = deliver(child.id, task, TASK_SOURCE, caller, request.run !== undefined);
      return { delivery, name };
    } catch (err) {
      return `派子代理失败：${errorText(err)}`;
    } finally {
      building.delete(entry);
      if (!building.size) reserved.delete(rootId);
      changed();
    }
  }

  /**
   * 子代理空闲时按最近一轮的结局取状态，回复了与没回复的 completed、被停下 stopped，别的照结局写（被打断
   * interrupted、出错 error、没开这一轮 none）；从没跑过一轮的取会话状态
   */
  function lastStatus(session: SessionInfo, last: TurnResult | undefined): string {
    return last ? endOf(last) : session.status;
  }
  function endOf({ outcome }: TurnResult): string {
    if (outcome === 'replied' || outcome === 'silent') return 'completed';
    return outcome === 'aborted' ? 'stopped' : outcome;
  }

  tools.use.register({
    groups: ['subagent'],
    // 只看不改：2 级、不确认，低于 2 级的看不到别人派出的子代理的任务与结果
    policy: { level: 2, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'subagent_wait',
        description: [
          '等本会话派出的子代理（直接子代理）做完这一轮：等到每一个都不在跑，或等满时限。',
          '返回每个的状态（active 进行中、completed 已完成、error 出错、stopped 被停下、interrupted 被打断、none 没开这一轮）、结果与出错或被打断的原因；取到的结果不再另行通知。',
          'timeout_seconds 为 0 时不等，回此刻的状态。已销毁的回不存在。',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            ids: { type: 'array', items: { type: 'string' }, description: '子代理 id 列表' },
            timeout_seconds: {
              type: 'number',
              description: `最多等多少秒，不填取插件配置的上限（当前 ${Math.round(cfg.maxWaitMs / 1000)} 秒），填了取二者较小者；0 即不等`,
            },
          },
          required: ['ids'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, callCtx) => {
      if (!sessionManager.present) return failed(NO_SESSIONS);
      const sm = sessionManager.use;
      const { ids, timeout_seconds: seconds = cfg.maxWaitMs / 1000 } = args as {
        ids: string[];
        timeout_seconds?: number;
      };
      if (!ids.length || ids.some(id => !id.trim())) return failed('缺少 ids。写法：{ "ids": ["<子代理 id>"] }');
      if (!Number.isFinite(seconds) || seconds < 0) return failed('timeout_seconds 须为非负数');
      const { signal } = callCtx;
      const timeout = Math.min(seconds * 1000, cfg.maxWaitMs);
      const waiting = (id: string) => tracked && directChild(tracked, id, callCtx.sessionId) && busy(id);
      await waitUntil(() => !ids.some(waiting), timeout, signal);
      if (signal?.aborted) return failed('调用已中止，不再等');
      if (closing.aborted) return failed(CLOSED_WAITING);
      if (!sessionManager.present) return failed(NO_SESSIONS);

      let timedOut = false;
      const results = ids.map(id => {
        const session = directChild(sm, id, callCtx.sessionId);
        if (!session) return { id, error: NOT_FOUND };
        const latest = lastTurns.get(id);
        const last = lastTurnOf(session);
        const active = busy(id);
        timedOut ||= active;
        const status = active ? 'active' : lastStatus(session, last);
        let reply: string | undefined;
        let reason: string | undefined;
        if (status !== 'active') {
          if (last?.outcome === 'replied') {
            reply = latest?.reply?.trim() ?? session.result;
            if (reply === undefined)
              reason = '这一轮结束了，没取到回复正文。用 session_get_history 看这个子会话的对话记录。';
          } else if (status === 'error' || status === 'interrupted') reason = toSource(last?.error);
          supersede(callCtx.sessionId, id);
          // 在这里取走了，攒着的同一份不再通知；没听见怎样结束的都说的是去看会话，也不再说
          drop(
            held,
            ({ to, session: from, result }) =>
              to === callCtx.sessionId && from === id && (result === latest || result.outcome === 'unheard'),
          );
        }
        return {
          id,
          name: nameOf(session),
          type: typeNameOf(session),
          status,
          result: reply ?? null,
          reason,
          task: session.inputContext ?? null,
        };
      });
      return json({ allCompleted: results.every(r => r.status === 'completed'), timedOut, subagents: results });
    },
  });

  tools.use.register({
    groups: ['subagent'],
    // 模型给自己派的子会话放权等于自己给自己授权：只限 owner、要确认，项的门槛另按这一轮的人逐项判
    policy: { level: 'owner', confirm: true },
    definition: {
      type: 'function',
      function: {
        name: 'subagent_set_setting',
        description: [
          '改一个直接子代理（本会话派出的子会话，不含它再派出的）这个会话自己那一层的一项设置，从下一次用到它时生效。',
          '写法同指令 session.set：key 是项名，几个插件同名时写「<实例 id>/<键>」；value 是取值的文字，模型写「<提供者实例 id>/<模型 id>」，列表用逗号分隔；列表与映射写 []、文字传空串即设成空。',
          '只写值，不能恢复继承。项写错、不适用或重名时，回执列出能改的项。',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '子代理 id' },
            key: { type: 'string', description: '项名，如 enabledToolGroups；同名时写「<实例 id>/<键>」' },
            value: { type: 'string', description: '取值的文字；空列表写 []，空文字传空串' },
          },
          required: ['id', 'key', 'value'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, callCtx) => {
      if (!sessionManager.present) return failed(NO_SESSIONS);
      if (!sessionSettings.present)
        return failed('没有会话设置服务，改不了子代理的设置，请启用 @aalis/plugin-session-settings');
      const { id: target, key: field, value } = args as { id: string; key: string; value: string };
      const id = target.trim();
      const key = field.trim();
      if (!id || !key) return failed('缺少子代理 id 或项名');
      if (!directChild(sessionManager.use, id, callCtx.sessionId)) return failed(`${NOT_FOUND}：${id}`);
      // 门槛按这次调用那一轮的人；给模型的一律原文
      return toSource((await sessionSettings.use.setAs(callCtx.people, id, key, value)).text);
    },
  });

  const childId = {
    type: 'object' as const,
    properties: { id: { type: 'string', description: '子代理 id' } },
    required: ['id'],
    additionalProperties: false,
  };
  function childTarget(input: string, parentId: string) {
    if (!sessionManager.present) return failed(NO_SESSIONS);
    const sm = sessionManager.use;
    const id = input.trim();
    const session = id && directChild(sm, id, parentId);
    return session ? { sm, id, session } : failed(`${NOT_FOUND}：${id}`);
  }

  tools.use.register({
    groups: ['subagent'],
    // 只停本会话派出的、不删：与停本会话的后台任务（执行器的 background_stop）同一规则。回执只有名字与状态，不带任务与结果
    policy: { level: 0, confirm: false },
    definition: {
      type: 'function',
      function: {
        name: 'subagent_stop',
        description:
          '停下本会话的一个直接子代理，连同它再派出的各级：停掉在跑的一轮与后台任务、放掉排着的消息，等它停下后如实回报（最多等 3 秒）。' +
          '会话与对话记录留着，之后还能用 session_send 叫它接着做。被停掉的这一轮不再通知你。',
        parameters: childId,
      },
    },
    handler: async (args, callCtx) => {
      const target = childTarget(args.id as string, callCtx.sessionId);
      if (typeof target === 'string') return target;
      const { sm, id } = target;
      const ids = [id, ...descendantsOf(sm, id).map(each => each.id)];
      const tasks = ids.flatMap(each => runningTasks(each));
      let active = ids.some(busy);
      if (active && !agent.present) return failed('没有 agent 服务，停不了在跑的一轮，请启用 @aalis/plugin-agent');
      halt(callCtx.sessionId, ids);
      if (agent.present) {
        for (const each of ids) {
          if (agent.use.abort(each, { queued: true, reason: '派它的会话叫停' })) active = true;
        }
      }
      await Promise.all([
        ...tasks.map(task => backgroundTasks.use.stop(task.id)),
        waitUntil(() => !ids.some(busy), STOP_GRACE_MS, callCtx.signal),
      ]);
      if (closing.aborted) return failed(`${CLOSED}；停止已经发出，停没停下这里没等到`);
      if (!sessionManager.present) return failed(NO_SESSIONS);
      const child = directChild(sm, id, callCtx.sessionId);
      if (!child) return failed(`${NOT_FOUND}：${id}`);
      const answer = { id, name: nameOf(child) };
      if (ids.some(hasWork)) return json({ ...answer, status: 'active', message: '已发出停止，3 秒内还没停下' });
      const status = lastStatus(child, lastTurnOf(child));
      return json({ ...answer, status, message: active || tasks.length > 0 ? '已停止' : '没有在跑的' });
    },
  });

  tools.use.register({
    groups: ['subagent'],
    // 销毁子代理连同它没做完的事：与 subagent_create 同一规则
    policy: { level: 'owner', confirm: true },
    definition: {
      type: 'function',
      function: {
        name: 'subagent_delete',
        description:
          '删除本会话的一个直接子代理，连同它再派出的各级与对话记录；会一起停下它在跑的一轮与后台任务、撤掉指着它的定时任务。只能删本会话派出的，不能删根会话或别的会话的子代理。',
        parameters: childId,
      },
    },
    handler: async (args, callCtx) => {
      const target = childTarget(args.id as string, callCtx.sessionId);
      if (typeof target === 'string') return target;
      const { sm, id, session } = target;
      dismiss(callCtx.sessionId, [id, ...descendantsOf(sm, id).map(each => each.id)]);
      try {
        await sm.deleteSession(id);
        return json({ id, name: nameOf(session), deleted: true });
      } catch (err) {
        return failed(`删除失败：${errorText(err)}`);
      }
    },
  });

  // ---- 会话之间 ----

  /** 调用所在会话树里的会话（根会话与各级子会话） */
  function treeOf(sm: SessionManagerService, sessionId: string): SessionInfo[] {
    const root = rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id));
    return root ? [root, ...descendantsOf(sm, root.id)] : [];
  }

  /**
   * 列得出的会话：调用所在会话树里的全部会话，加取用判定判得出来历、在范围内的别的根
   * 会话；这一轮是 owner 时判得出来历的都列。权限服务不在时没有人是 owner
   */
  function listable(
    sm: SessionManagerService,
    sessionId: string,
    people: TurnPeople,
    tree = treeOf(sm, sessionId),
  ): SessionInfo[] {
    const owner = authority.present && authority.use.meetsLevel(people, 'owner');
    const others = sm.listSessions({ parentId: null }).filter(root => {
      if (root.id === tree[0]?.id) return false;
      const verdict = accessOf(sessionManager, sessionId, root.id, 'read');
      return verdict.ok && (owner || verdict.inRange);
    });
    return [...tree, ...others];
  }

  /**
   * 按 id 或名字找目标：id 认调用所在会话树里的会话与别的根会话（别的树里的子代理不认）；名字只在列得出的会话里找，恰好一个对上
   * 才是它。找不到、重名、是自己时回给模型的话。这时还没交取用判定、没过门槛：重名时只说有几个，不列它们，列表由 session_list 按
   * 它的门槛给
   */
  function resolve(
    sm: SessionManagerService,
    value: string,
    sessionId: string,
    people: TurnPeople,
  ): SessionInfo | string {
    const to = value.trim();
    if (!to) return failed('缺少目标会话');
    const tree = treeOf(sm, sessionId);
    const byId = sm.getSession(to);
    const matches =
      byId && (byId.parentId === undefined || tree.some(s => s.id === byId.id))
        ? [byId]
        : listable(sm, sessionId, people, tree).filter(s => nameOf(s) === to);
    if (matches.length > 1) return failed(`叫 ${to} 的会话有 ${matches.length} 个，请用 id：先用 session_list 看`);
    const [target] = matches;
    if (!target) return failed(`找不到会话 ${to}：用 session_list 看能发给哪些会话`);
    if (target.id === sessionId) return failed('不能发给自己');
    return target;
  }

  tools.use.register({
    groups: ['subagent'],
    // 只列在范围内的（owner 列判得出来历的全部）、不带内容：2 级、不确认
    policy: { level: 2, confirm: false },
    parallel: true,
    definition: {
      type: 'function',
      function: {
        name: 'session_list',
        description: [
          '列出能传话的会话：本会话树里的全部会话（父会话、子代理与它们再派出的），加在这个会话能读到的范围内的别的根会话。',
          '每项带 id、名字、种类（subagent 或 session）、在跑一轮还是空闲（busy、idle）与正在跑的工具；子代理另带父会话、类型与层数，空闲的带最近一轮怎么结束的（last：completed 做完、stopped 被停下、error 出错、interrupted 被打断、none 没开这一轮）；self 是本会话。',
        ].join('\n'),
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    handler: async (_args, callCtx) => {
      if (!sessionManager.present) return failed(NO_SESSIONS);
      const sm = sessionManager.use;
      const sessions = listable(sm, callCtx.sessionId, callCtx.people).map(s => {
        const calls = running.get(s.id);
        const state = inTurn(s.id) ? 'busy' : 'idle';
        const last = s.parentId === undefined ? undefined : lastTurnOf(s);
        return {
          id: s.id,
          name: nameOf(s),
          kind: s.parentId === undefined ? 'session' : 'subagent',
          ...(s.parentId === undefined
            ? {}
            : { parent: s.parentId, type: typeNameOf(s), depth: branchOf(sm, s).depth }),
          state,
          ...(state === 'busy' && calls ? { doing: calls[0].tool } : {}),
          ...(state === 'idle' && last ? { last: endOf(last) } : {}),
          ...(s.id === callCtx.sessionId ? { self: true } : {}),
        };
      });
      return json({ sessions });
    },
  });

  tools.use.register({
    groups: ['subagent'],
    // 追问子代理、给别的会话传话：往对方会话里送消息、在那边开一轮是操作，对方那一轮的回复交回本会话是读，目标解析出来以后交读与
    // 操作两项判定。本会话树里的会话（父会话、子代理、兄弟）与同一个场所的会话两项都在范围内：1 级、不确认；别的场所的会话操作在
    // 范围外，只限 owner（范围外一律要确认）
    policy: { level: 'owner', inScope: 1, confirm: false },
    touches: ['session:read', 'session:operate'],
    definition: {
      type: 'function',
      function: {
        name: 'session_send',
        description: [
          '给另一个会话传话：本会话树里的会话（父会话、子代理、兄弟），或别的根会话。to 写会话 id 或名字，重名时写 id（先用 session_list 看）。',
          '对方正在跑一轮时，这条消息排在后面单独开一轮，不打断它。对方那一轮的回复交回本会话：wait 为 true 时作为这次调用的结果回（等满上限还没结束回 timedOut），否则之后以通知送来。',
          '同一步里传给几个的一个一个传：要同时问几个子代理，就不带 wait 分别传，再用 subagent_wait 一起等。',
          '传过去的消息不是用户的请求，也不带任何授权：对方那一轮按本轮的人判权限。',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            to: { type: 'string', description: '目标会话的 id 或名字' },
            message: { type: 'string', description: '要传的话' },
            wait: { type: 'boolean', description: '等对方这一轮的结果再回（默认 false）' },
          },
          required: ['to', 'message'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, callCtx) => {
      if (!sessionManager.present) return failed(NO_SESSIONS);
      const sm = sessionManager.use;
      const { to, message: text, wait = false } = args as { to: string; message: string; wait?: boolean };
      if (!text.trim()) return failed('缺少要传的话');
      const target = resolve(sm, to, callCtx.sessionId, callCtx.people);
      if (typeof target === 'string') return target;
      const samePair = bothCurrent(target.id, callCtx.sessionId);
      const verdict = await callCtx.approveFor([
        accessOf(sessionManager, callCtx.sessionId, target.id, 'read'),
        accessOf(sessionManager, callCtx.sessionId, target.id, 'operate'),
      ]);
      if (!verdict.ok) return failed(toSource(verdict.reason));
      if (!samePair()) return failed('会话已变更');
      if (!gateway.present) return failed(NO_GATEWAY);
      const refusal = messageRefusal(sm, sm.getSession(target.id));
      if (refusal) return failed(refusal);
      const limit = hopLimit(callCtx, cfg.maxHops);
      if (limit) return failed(limit);
      const delivery = deliver(target.id, text, MESSAGE_SOURCE, callCtx, wait);
      if (!wait) return json({ sent: true, to: target.id });
      const { signal } = callCtx;
      await waitUntil(() => delivery.done, cfg.maxWaitMs, signal);
      // 等不到了：之后的结果按没人等交回
      if (!delivery.done) {
        delivery.waiting = false;
        if (closing.aborted) return failed(CLOSED_WAITING);
        if (signal?.aborted) return failed('调用已中止，不再等；对方这一轮的结果之后以通知送来');
        return json({ to: target.id, timedOut: true, state: busy(target.id) ? 'busy' : 'idle' });
      }
      const result = delivery.result;
      if (result.outcome !== 'none' && target.parentId === callCtx.sessionId) supersede(callCtx.sessionId, target.id);
      return json({
        to: target.id,
        outcome: result.outcome,
        reply: result.reply ?? '',
        ...(result.outcome === 'error' || result.outcome === 'interrupted' ? { reason: toSource(result.error) } : {}),
      });
    },
  });

  tools.use.register({
    groups: ['subagent'],
    // 只交出「空闲了」：范围内 2 级、不确认；范围外只限 owner，一律要确认
    policy: { level: 'owner', inScope: 2, confirm: false },
    touches: ['session:read'],
    definition: {
      type: 'function',
      function: {
        name: 'session_notify_idle',
        description:
          '另一个会话空闲时通知本会话一次（只说它空闲了，不带内容）。它此刻已空闲时直接回 idle。to 写法同 session_send。',
        parameters: {
          type: 'object',
          properties: { to: { type: 'string', description: '目标会话的 id 或名字' } },
          required: ['to'],
          additionalProperties: false,
        },
      },
    },
    handler: async (args, callCtx) => {
      if (!sessionManager.present) return failed(NO_SESSIONS);
      const sm = sessionManager.use;
      // 锚会话不跑回合：通知注入进去没人接（工作流的 tool 节点在锚会话里调）
      const own = sm.getSession(callCtx.sessionId);
      if (own && recordOf(own).workflow !== undefined) return failed('工作流的锚会话不收空闲通知');
      const target = resolve(sm, args.to as string, callCtx.sessionId, callCtx.people);
      if (typeof target === 'string') return target;
      const samePair = bothCurrent(target.id, callCtx.sessionId);
      const verdict = await callCtx.approveFor([accessOf(sessionManager, callCtx.sessionId, target.id, 'read')]);
      if (!verdict.ok) return failed(toSource(verdict.reason));
      if (!samePair() || !sm.getSession(target.id)) return failed('会话已变更');
      // 空闲：没有在跑的一轮，也没有发给它、还没落定的送达（消息已送出、对方的一轮还没开起来的那段时间算忙）
      if (!busy(target.id)) return json({ idle: true });
      if (!agent.present) return failed('没有 agent 服务，等不了对方空闲，请启用 @aalis/plugin-agent');
      const to = callCtx.sessionId;
      // 已经订了、对方还没空闲过：就是那一份
      if ([...idleWatch].some(each => !each.idle && each.to === to && each.target === target.id))
        return json({ subscribed: true });
      const from = { platform: callCtx.platform || 'internal', ...identityOf(callCtx) };
      const watch: IdleWatch = { to, generation: sm.generationOf(to), target: target.id, idle: false, from };
      idleWatch.add(watch);
      awaitIdle(watch);
      return json({ subscribed: true });
    },
  });

  // ---- 到期销毁 ----
  // 子会话的一轮结束（不论结局）满 idleDeleteHours 就删掉，下一轮结束时重新计时，从没跑过一轮的不计时。忙的（有回合在飞或有
  // 送达没落定）与有在跑的后台任务的不删：正常结束的后台任务由结束通知开的那一轮收尾时重排，被停止、被打断的不发结束通知，结束时
  // 重排。删除只在定时器里做：删除要等这个会话的回合收尾，在回合里删就互相等

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 已到点、正在往下走的到期销毁：清理等它们做完 */
  const expiring = new Set<Promise<void>>();
  lifecycle.use.onDispose(async () => {
    while (expiring.size > 0) await Promise.all(expiring);
  }, '等在途的到期销毁');
  /** 跟随中的会话管理：定时器只在它在场时排 */
  let tracked: SessionManagerService | undefined;

  function expiresAt(child: SessionInfo) {
    const start = child.lastTurn?.endedAt;
    return start === undefined ? undefined : start + cfg.idleDeleteHours * HOUR_MS;
  }

  function cancelExpiry(id: string) {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }

  /** 后代忙时祖先也不能级联销毁，后代空闲后按每一层自己的结束时刻重排。 */
  function reschedule(id: string) {
    for (let s = tracked?.getSession(id); s?.parentId !== undefined; s = tracked?.getSession(s.parentId)) schedule(s);
  }

  /** 排这个子会话的到期定时器（离到期还差多久与一天取较短的，到点重判）；不计时的不排 */
  function schedule(child: SessionInfo): void {
    const { id } = child;
    cancelExpiry(id);
    const end = expiresAt(child);
    if (end === undefined) return;
    const delay = Math.min(Math.max(end - Date.now(), 0), MAX_TIMER_MS);
    const timer = setTimeout(() => {
      const work = expire(id).finally(() => expiring.delete(work));
      expiring.add(work);
    }, delay);
    timers.set(id, timer);
  }

  /**
   * 到点重判：忙的、有在跑的后台任务的等那一轮收尾、送达落定、任务结束时再排；没到期的再排；到期的删掉。本插件开始关之后一律不删：
   * 判忙靠的回合钩子这时已撤回，之后跑起的一轮这里看不见；重新起来以后按会话记录上的结束时间接着算到期
   */
  async function expire(childId: string): Promise<void> {
    timers.delete(childId);
    const sm = tracked;
    const child = sm?.getSession(childId);
    if (!sm || child?.parentId === undefined) return;
    if (closing.aborted || [child, ...descendantsOf(sm, childId)].some(s => hasWork(s.id))) return;
    const end = expiresAt(child);
    if (end === undefined) return;
    if (Date.now() < end) return schedule(child);
    try {
      await sm.deleteSession(childId);
      logger.use.info(`子代理交回结果后闲置到期，已销毁: ${nameOf(child)} (${childId})`);
    } catch (err) {
      logger.use.warn(`子代理到期销毁失败 (${childId}):`, err);
    }
  }

  // 后台任务正常结束也可能不开通知轮，任务落定时就重排到期。
  events.use.on('background:changed', change => {
    if (!('task' in change)) return;
    const { sessionId, status } = change.task;
    if (status !== 'running' && !busy(sessionId)) reschedule(sessionId);
  });

  events.use.on('session:deleted', sessionId => {
    drop(held, item => item.to === sessionId);
    cancelExpiry(sessionId);
    exhausted.delete(sessionId);
    lastTurns.delete(sessionId);
    stilled.delete(sessionId);
    running.delete(sessionId);
    drop(idleWatch, ({ to, target }) => to === sessionId || target === sessionId);
    changed();
  });

  // 删除后代时会话管理更新它的父会话。已因后代忙而撤下的祖先计时器从这里重排。
  events.use.on('session:updated', session => {
    for (let s: SessionInfo | undefined = session; s?.parentId !== undefined; s = tracked?.getSession(s.parentId)) {
      if (!timers.has(s.id) && !busy(s.id)) schedule(s);
    }
  });
  // 会话管理上线（含本插件激活、会话管理晚到）时扫一遍子会话排定时器；下线与关闭时撤掉
  sessionManager.follow(sm => {
    tracked = sm;
    const settled = (id: string, generation: number | undefined, ended: boolean) => {
      if (deletedSince(sm, id, generation)) return changed();
      if (ended) flush(id);
      if (!busy(id)) reschedule(id);
      changed();
    };
    shared.live = { settled, flush };
    // 停着时又结束过一轮的，记着的是更早的
    for (const [id, last] of recorded) if (sm.getSession(id)?.lastTurn !== last) lastTurns.delete(id);
    recorded.clear();
    // 停着时听不见开轮：又结束过一轮、不是被停下的，就是有人叫过它
    for (const [id, endedAt] of stilled) {
      const last = sm.getSession(id)?.lastTurn;
      if (last && last.endedAt !== endedAt && !halted(last)) stilled.delete(id);
    }
    for (const session of sm.listSessions()) {
      // 空闲着的 agent 马上就报，不留假的在飞
      holdUnseen(session.id);
      if (session.parentId !== undefined) schedule(session);
    }
    return () => {
      // 会话表一时读不出时会话不在表里：留着上一次记的
      for (const id of stilled.keys()) {
        const session = sm.getSession(id);
        if (session) stilled.set(id, session.lastTurn?.endedAt);
      }
      shared.live = undefined;
      tracked = undefined;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      changed(); // 等着的当场返回，排着等名额的节点当场失败
    };
  });

  // 上一次激活里没等到的，接着等
  for (const watch of idleWatch) if (!watch.idle) awaitIdle(watch);
  // 本插件接上时，网关或 agent 回来时：交出攒着的
  const resume = () => {
    for (const to of new Set([...held, ...idleWatch].map(item => item.to))) flush(to);
  };
  gateway.follow(resume);
  agent.follow(resume);

  // ---- 工作流节点 ----

  /** 在建的锚会话（工作流 id → 建好后的 id）：同一工作流同时要的只建一个 */
  const anchoring = new Map<string, Promise<string>>();

  const toolScope: Nodes['toolScope'] = new AsyncLocalStorage();
  function toolPath(id: string) {
    const call = toolScope.getStore();
    return call?.sessionId === id ? call.path : undefined;
  }

  const nodes: Nodes = {
    toolScope,
    workflowPath(id) {
      const path = toolPath(id);
      if (path) return path;
      const session = tracked?.getSession(id);
      if (!tracked || !session) return [];
      const { root, unit } = branchOf(tracked, session);
      const workflow = recordOf(root ?? session).workflow;
      if (!workflow) return [];
      return (unit && recordOf(unit).workflowPath) ?? [workflow];
    },
    anchor(workflowId, title) {
      if (!sessionManager.present) return Promise.reject(new Error(NO_SESSIONS));
      const sm = sessionManager.use;
      let making = anchoring.get(workflowId);
      if (!making) {
        // 建档中的锚已经能从会话表查到，所有同批节点等同一份建档结果才能按先后排队。
        const found = sm.listSessions({ parentId: null }).find(s => recordOf(s).workflow === workflowId);
        if (found) return Promise.resolve(found.id);
        making = sm
          .createSession({ name: workflowId, title, metadata: { subagent: { workflow: workflowId } } })
          .then(session => session.id)
          .finally(() => anchoring.delete(workflowId));
        anchoring.set(workflowId, making);
      }
      return making;
    },
    finishRun(runId) {
      runUsage.delete(runId);
    },
    async dropAnchors(keep) {
      await Promise.allSettled([...anchoring].filter(([id]) => !keep(id)).map(([, pending]) => pending));
      if (!sessionManager.present) return;
      const sm = sessionManager.use;
      for (const session of sm.listSessions({ parentId: null })) {
        const { workflow } = recordOf(session);
        if (workflow === undefined || keep(workflow)) continue;
        try {
          await sm.deleteSession(session.id);
        } catch (err) {
          logger.use.warn(`工作流 ${workflow} 已不在，它的锚会话没删掉 (${session.id}):`, err);
        }
      }
    },
    // 锚会话是根会话，树按它排。运行已取消（如在建锚会话时）的不建；名额够时直接开建，不够时排队：排着的不空即树满（每次忙闲变了
    // 都按先后放行），先到先得
    createSubagent(caller, request, signal) {
      if (cfg.maxTokens > 0 && !runUsage.has(request.run)) runUsage.set(request.run, 0);
      const deliveryOf = (built: Awaited<ReturnType<typeof createSubagent>>) =>
        typeof built === 'string' ? built : built.delivery;
      const sm = tracked;
      if (!sm || !treeFull(sm, caller.sessionId)) return createSubagent(caller, request, signal).then(deliveryOf);
      return new Promise(resolve => {
        const starts = queued.get(caller.sessionId) ?? [];
        queued.set(caller.sessionId, starts);
        const start = () => {
          signal.removeEventListener('abort', giveUp);
          resolve(createSubagent(caller, request, signal).then(deliveryOf));
        };
        const giveUp = () => {
          starts.splice(starts.indexOf(start), 1);
          if (starts.length === 0) queued.delete(caller.sessionId);
          resolve(CANCELLED);
        };
        starts.push(start);
        signal.addEventListener('abort', giveUp, { once: true });
      });
    },
    send(caller, to, content, waiting) {
      if (!sessionManager.present) return NO_SESSIONS;
      if (!gateway.present) return NO_GATEWAY;
      if (!agent.present) return NO_AGENT;
      const sm = sessionManager.use;
      const refusal = messageRefusal(sm, sm.getSession(to));
      if (refusal) return refusal;
      return deliver(to, content, MESSAGE_SOURCE, caller, waiting);
    },
    async settle(delivery, signal) {
      await waitUntil(() => delivery.done, undefined, signal);
      if (delivery.done) return delivery.result;
      delivery.waiting = false;
      stop(delivery);
      return undefined;
    },
  };

  return { setTypes, nodes };
}
