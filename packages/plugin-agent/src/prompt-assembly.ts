// ============================================================
// prompt-assembly.ts — agent:prompt 贡献点的组装器（收集方策略）
//
// 贡献点服务（@aalis/api-contributions）只管登记与确定性枚举；如何执行 build（并行、错误隔离、
// 幂等重跑、锚位排布、物化形态）全在这里——这是贡献点 owner 的策略层。
//
// 回合内各次调用与快照组装时运行，followUp 复用请求时跳过。幂等靠全局键：messages 中已带
// 同一全局键的贡献默认不再 build。返回 null 的贡献在下次组装时再试，超时的贡献等到下一回合。
// 回合中途才交料的贡献（如 load_skill
// 激活新技能）在下一次调用前增量物化，落在一次组装就会放的位置（placeOf）。
// ============================================================

import type { PromptAnchor, PromptContribution, PromptContributionView } from '@aalis/api-agent';
import type { Contributions } from '@aalis/api-contributions';
import type { ToolDefinition } from '@aalis/api-tools';
import type { Logger, ServiceSelection } from '@aalis/core';
import { DIRECTIVE_KINDS, type Message } from '@aalis/schema-message';

/** 锚位排布次序（同一轮组装内生效；语义见 api-agent 的 PromptAnchor 文档） */
const ANCHOR_ORDER: readonly PromptAnchor[] = ['identity', 'knowledge', 'context', 'turn-context', 'turn-hint'];

/**
 * 组装器要的能力只有两样：枚举 agent:prompt 的交付、把缺席与非法锚位记成日志。
 * 只收 collect 不收 contribute——组装器是收集方，不该有往贡献点塞东西的口子。
 */
export interface PromptAssemblyCaps {
  contributions: ServiceSelection<Pick<Contributions, 'collect'>>;
  logger: ServiceSelection<Logger>;
}

/**
 * 易变块（时间/会话环境/上一轮状态）的 injector 标识——buildMessages 注入、
 * 本组装器给 turn-context 定位用。两处同包，此常量是唯一事实来源。
 */
export const VOLATILE_INJECTOR = 'persona-volatile';

interface BuildOptions {
  /** 单个 build 的等待上限（毫秒），缺省或 0 不设限。 */
  buildTimeoutMs?: number;
  /** 所属回合取消时停止全部贡献构建，并中止本轮组装。 */
  signal?: AbortSignal;
  /** 本回合已超时的贡献全局键。回合外的估算不共用这份记录。 */
  timedOut?: Set<string>;
}

/**
 * 执行单个 build：超时取消该贡献并返回 null，回合取消则向上传递。
 * race 同时保护尚未支持 signal 的贡献；底层请求通过传入的 signal 协作取消。
 */
async function buildWithTimeout(
  logger: Logger,
  key: string,
  run: (signal: AbortSignal) => ReturnType<PromptContribution['build']>,
  { signal: parentSignal, buildTimeoutMs: timeoutMs, timedOut }: BuildOptions,
): Promise<Awaited<ReturnType<PromptContribution['build']>>> {
  parentSignal?.throwIfAborted();
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        controller.abort(new DOMException(`Prompt build timed out after ${timeoutMs}ms`, 'TimeoutError'));
      }, timeoutMs);
    }
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run(signal);
    });
    return await Promise.race([pending, interrupted]);
  } catch (err) {
    parentSignal?.throwIfAborted();
    if (controller.signal.aborted) {
      timedOut?.add(key);
      logger.warn(`agent:prompt 贡献 "${key}" 构建超过 ${timeoutMs}ms，已取消，本轮缺席（下一轮重试）`);
      return null;
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 是不是本轮指令块（proactive 任务块、宿主通知块、空闲开话题的提示）。
 * 这类回合没有当前 user 消息，历史里却有旧 user 消息。
 */
function isDirective(m: Message): boolean {
  const injector = m.metadata?.injector;
  return typeof injector === 'string' && DIRECTIVE_KINDS.includes(injector);
}

/** 各锚位在 messages 中的插入位置；返回 -1 = 本轮弃置该槽 */
function anchorInsertAt(anchor: PromptAnchor, messages: readonly Message[], history: ReadonlySet<Message>): number {
  switch (anchor) {
    case 'identity':
      return messages.findIndex(m => m.role === 'system') + 1;
    case 'knowledge':
    case 'context': {
      // 头部 system 区末尾：第一条历史、非 system 或本轮块（易变块、指令块）之前，历史为空时
      // 也落在本轮诸块之前。顺序靠 ANCHOR_ORDER 串行插入保证：knowledge 先落位，context 再
      // 定位时自然排在其后。
      const idx = messages.findIndex(
        m =>
          m.role !== 'system' ||
          history.has(m) ||
          m.metadata?.injector === VOLATILE_INJECTOR ||
          m.metadata?.injector === 'system-other' ||
          m.metadata?.injector === 'focus-guidance' ||
          isDirective(m),
      );
      return idx === -1 ? messages.length : idx;
    }
    case 'turn-context':
    case 'turn-hint': {
      // 本轮材料在易变块前，提示紧贴输入。没有当前 user 的指令轮要贴指令，不能插进历史。
      if (anchor === 'turn-context') {
        const volatileIdx = messages.findIndex(m => m.metadata?.injector === VOLATILE_INJECTOR);
        if (volatileIdx >= 0) return volatileIdx;
      }
      const directive = messages.findIndex(isDirective);
      if (directive >= 0) return directive;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') return i;
      }
      return anchor === 'turn-context' ? messages.length : -1;
    }
  }
}

/** 已登记贡献的排位：锚位在 ANCHOR_ORDER 里的次序，与它在 collect 结果（全局键序）里的次序 */
type Rank = { readonly anchor: number; readonly order: number; readonly spec: PromptContribution };

/**
 * 一份贡献（排位 rank）的落点，与 messages 里已落位的块对齐：同一锚位已有块时排在第一个排位比它大的之前，没有更大的就在这一锚位最后一块
 * 之后；这一锚位还没有块时取 anchorInsertAt，已落位的后面几个锚位的块在那之前时排在它们之前。一次组装里各块依次放下，
 * 与整槽一起放的结果相同；回合中途补进来的块落在下一轮重新组装时它会在的位置，头部的缓存只在补进来的那一次断。
 * 返回 -1 = 本轮弃置
 */
function placeOf(
  rank: Rank,
  messages: readonly Message[],
  ranks: ReadonlyMap<string, Rank>,
  history: ReadonlySet<Message>,
): number {
  let afterSame = -1;
  let laterAnchor = -1;
  for (let i = 0; i < messages.length; i++) {
    const injector = messages[i].role === 'system' ? messages[i].metadata?.injector : undefined;
    const placed = typeof injector === 'string' ? ranks.get(injector) : undefined;
    if (placed === undefined) continue;
    if (placed.anchor === rank.anchor) {
      if (placed.order > rank.order) return i;
      afterSame = i + 1;
    } else if (placed.anchor > rank.anchor && laterAnchor < 0) laterAnchor = i;
  }
  if (afterSame >= 0) return afterSame;
  const at = anchorInsertAt(ANCHOR_ORDER[rank.anchor]!, messages, history);
  return laterAnchor >= 0 && laterAnchor < at ? laterAnchor : at;
}

/**
 * 收集 agent:prompt 贡献并物化进 messages（原地 splice）。
 *
 * - 并行 build，单个贡献抛错仅自身缺席（warn 日志），不连坐、不中断；
 * - 返回 null / 空数组 = 本次不交料；返回多块保序、共用同一全局键；
 * - 排布：锚位按 ANCHOR_ORDER，槽内按全局键码元序（collect 已排好），与已落位的块对齐（placeOf）；
 * - 每块用 system 消息承载，metadata.injector 记全局键。需要逐次重建的块另标 refreshPrompt。
 */
export async function assemblePromptContributions(
  caps: PromptAssemblyCaps,
  data: {
    messages: Message[];
    /** 这一轮给模型的工具（视图的 tools） */
    tools: readonly ToolDefinition[];
    /** 历史可能以系统记录开头，稳定贡献仍放在历史之前。 */
    history: ReadonlySet<Message>;
    sessionId?: string;
    platform?: string;
    dryRun?: boolean;
    /** 这一次调用的模型的上下文窗口（视图的 contextWindow） */
    contextWindow?: number;
  },
  /** 这一轮的输入（视图的 inputs）：不在回合里的估算（token:request 的快照）给空数组 */
  inputs: PromptContributionView['inputs'],
  opts: BuildOptions = {},
): Promise<void> {
  opts.signal?.throwIfAborted();
  const { messages } = data;
  // 标记随块保留，来源已撤回、这一次 collect 里没有它时也能移走。
  const placed = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'system') continue;
    const { refreshPrompt, injector } = messages[i].metadata ?? {};
    if (refreshPrompt === true) messages.splice(i, 1);
    else if (typeof injector === 'string') placed.add(injector);
  }
  const pending = caps.contributions.use
    .collect('agent:prompt')
    .filter(e => !opts.timedOut?.has(e.key) && !placed.has(e.key));
  if (pending.length === 0) return;

  const view: PromptContributionView = {
    sessionId: data.sessionId,
    platform: data.platform,
    inputs,
    dryRun: data.dryRun === true,
    tools: new Set(data.tools.map(tool => tool.function.name)),
    contextWindow: data.contextWindow,
    // 各贡献共享同一份只读快照。浅拷贝隔开组装器的原数组，消息对象仍共享。
    messages: [...messages],
  };

  type Built = { key: string; spec: PromptContribution; blocks: string[] };
  const built = (
    await Promise.all(
      pending.map(async ({ key, spec }): Promise<Built | null> => {
        try {
          const out = await buildWithTimeout(caps.logger.use, key, signal => spec.build({ ...view, signal }), opts);
          if (out == null) return null;
          const blocks = (typeof out === 'string' ? [out] : out).filter(b => b.length > 0);
          return blocks.length > 0 ? { key, spec, blocks } : null;
        } catch (err) {
          opts.signal?.throwIfAborted();
          caps.logger.use.warn(`agent:prompt 贡献 "${key}" 构建失败（本次缺席）:`, err);
          return null;
        }
      }),
    )
  ).filter(r => r !== null);
  opts.signal?.throwIfAborted();
  if (built.length === 0) return;

  const ranks = new Map<string, Rank>();
  // 并行构建期间来源可以撤回或替换贡献。落位时只认此刻仍登记在原键上的那份 spec。
  caps.contributions.use.collect('agent:prompt').forEach(({ key, spec }, order) => {
    const anchor = ANCHOR_ORDER.indexOf(spec.anchor);
    if (anchor >= 0) ranks.set(key, { anchor, order, spec });
  });
  for (const anchor of ANCHOR_ORDER) {
    // pending 继承 collect 的键序 → 槽内自然按全局键码元序
    for (const { key, blocks, spec } of built) {
      if (spec.anchor !== anchor) continue;
      const rank = ranks.get(key);
      if (rank?.spec !== spec) continue;
      const insertAt = placeOf(rank, messages, ranks, data.history);
      if (insertAt < 0) {
        caps.logger.use.debug(`agent:prompt 锚位 "${anchor}" 本轮无落点，弃置贡献 "${key}"`);
        continue;
      }
      messages.splice(
        insertAt,
        0,
        ...blocks.map(
          (content): Message => ({
            role: 'system',
            content,
            metadata: { injector: key, ...(spec.rebuildEachCall && { refreshPrompt: true }) },
          }),
        ),
      );
    }
  }

  // 锚位拼错（PromptAnchor 是编译期联合，JS 侧第三方可传任意串）会让产物无声
  // 蒸发：既不物化、键也不落，下一轮还会重跑 build。点名报出，别让它静默。
  const stray = built.filter(r => !ANCHOR_ORDER.includes(r.spec.anchor));
  for (const r of stray) {
    caps.logger.use.warn(`agent:prompt 贡献 "${r.key}" 的 anchor "${r.spec.anchor}" 不是合法锚位，本轮产物已丢弃`);
  }
}
