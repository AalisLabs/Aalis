// ============================================================
// prompt-assembly.ts — agent:prompt 贡献点的组装器（收集方策略）
//
// 贡献点服务（@aalis/api-contributions）只管登记与确定性枚举；如何执行 build（并行、错误隔离、
// 幂等重跑、锚位排布、物化形态）全在这里——这是贡献点 owner 的策略层。
//
// 每次 LLM 调用前运行（含工具循环各轮）。幂等靠全局键：messages 中已带
// `metadata.injector === 全局键` 的贡献不再 build（向量检索等昂贵构建
// 物化一次后不再重跑）；返回 null 的贡献因键未物化，下一轮会再试——与旧
// middleware 的逐轮重查行为一致。回合中途才交料的贡献（如 load_skill
// 激活新技能）在下一次调用前增量物化，落在一次组装就会放的位置（placeOf）。
// ============================================================

import type { PromptAnchor, PromptContribution, PromptContributionView } from '@aalis/api-agent';
import type { Contributions } from '@aalis/api-contributions';
import type { Logger, ServiceSelection } from '@aalis/core';
import { DIRECTIVE_KINDS, type Message } from '@aalis/schema-message';

/** 锚位排布次序（同一轮组装内生效；语义见 agent-api 的 PromptAnchor 文档） */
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

/**
 * 执行单个 build：超时取消该贡献并返回 null，回合取消则向上传递。
 * race 同时保护尚未支持 signal 的贡献；底层请求通过传入的 signal 协作取消。
 */
async function buildWithTimeout(
  logger: Logger,
  key: string,
  run: (signal: AbortSignal) => ReturnType<PromptContribution['build']>,
  timeoutMs?: number,
  parentSignal?: AbortSignal,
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
function anchorInsertAt(anchor: PromptAnchor, messages: readonly Message[]): number {
  switch (anchor) {
    case 'identity': {
      const idx = messages.findIndex(m => m.role === 'system');
      return idx >= 0 ? idx + 1 : 0;
    }
    case 'knowledge':
    case 'context': {
      // 头部 system 区末尾：第一条非 system 或第一条本轮块（易变块、指令块）之前，历史为空时
      // 也落在本轮诸块之前。顺序靠 ANCHOR_ORDER 串行插入保证：knowledge 先落位，context 再
      // 定位时自然排在其后。
      const idx = messages.findIndex(
        m => m.role !== 'system' || m.metadata?.injector === VOLATILE_INJECTOR || isDirective(m),
      );
      return idx === -1 ? messages.length : idx;
    }
    case 'turn-context': {
      // 每轮取材的背景材料：落在历史结束处（缓存断点之后）、当前轮诸块之前。
      // 三级定位，取首个命中：
      // 1. 易变块（persona-volatile）之前——普通轮与空闲开话题那一轮的历史/当前轮分界线。
      //    材料在此刻事实（时间/状态）之前、focus 与 turn-hint 之前：焦点
      //    指引与平台提示（「本轮上下文中的群聊历史记录」）保持先行语邻接，
      //    不被整批材料隔断。
      // 2. 指令块（proactive 任务块、宿主通知块）之前——这类回合没有易变块与
      //    当前 user 消息，历史里却有旧 user 消息；若按「最后一条 user」定位会把
      //    材料 splice 进历史**内部**，既割裂转录又在 append-only 区制造新的缓存断点。
      // 3. 兜底：最后一条 user 之前；全列表无 user（空历史特殊形状）落尾。
      const volatileIdx = messages.findIndex(m => m.metadata?.injector === VOLATILE_INJECTOR);
      if (volatileIdx >= 0) return volatileIdx;
      const directive = messages.findIndex(isDirective);
      if (directive >= 0) return directive;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') return i;
      }
      return messages.length;
    }
    case 'turn-hint': {
      // 指令块之前（理由同 turn-context 第 2 级；同一次组装内 turn-context 已先落在它之前，
      // hint 因此紧贴指令块）；没有指令块时落在最后一条 user 之前
      const directive = messages.findIndex(isDirective);
      if (directive >= 0) return directive;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') return i;
      }
      return -1; // 无 user 消息，弃置
    }
  }
}

/** 已登记贡献的排位：锚位在 ANCHOR_ORDER 里的次序，与它在 collect 结果（全局键序）里的次序 */
type Rank = { readonly anchor: number; readonly order: number };

/**
 * 一份贡献（全局键 key，已在 ranks 里）的落点，与 messages 里已落位的块对齐：同一锚位已有块时排在第一个排位比它大的之前，没有更大的就在这一锚位最后一块
 * 之后；这一锚位还没有块时取 anchorInsertAt，已落位的后面几个锚位的块在那之前时排在它们之前。一次组装里各块依次放下，
 * 与整槽一起放的结果相同；回合中途补进来的块落在下一轮重新组装时它会在的位置，头部的缓存只在补进来的那一次断。
 * 返回 -1 = 本轮弃置
 */
function placeOf(key: string, messages: readonly Message[], ranks: ReadonlyMap<string, Rank>): number {
  const rank = ranks.get(key)!;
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
  const at = anchorInsertAt(ANCHOR_ORDER[rank.anchor]!, messages);
  return at >= 0 && laterAnchor >= 0 && laterAnchor < at ? laterAnchor : at;
}

/**
 * 收集 agent:prompt 贡献并物化进 messages（原地 splice）。
 *
 * - 并行 build，单个贡献抛错仅自身缺席（warn 日志），不连坐、不中断；
 * - 返回 null / 空数组 = 本轮不交料；返回多块保序、共用同一全局键；
 * - 排布：锚位按 ANCHOR_ORDER，槽内按全局键码元序（collect 已排好），与已落位的块对齐（placeOf）；
 * - 物化形态与旧手搓注入一致：`{role:'system', content, metadata:{injector: 全局键}}`，
 *   trim / token 统计 / WebUI 零改动。
 */
export async function assemblePromptContributions(
  caps: PromptAssemblyCaps,
  data: {
    messages: Message[];
    sessionId?: string;
    platform?: string;
    dryRun?: boolean;
    /** 这一次调用的模型的上下文窗口（视图的 contextWindow） */
    contextWindow?: number;
  },
  /** 这一轮的输入（视图的 inputs）：不在回合里的估算（token:request 的快照）给空数组 */
  inputs: PromptContributionView['inputs'],
  opts?: {
    /**
     * 单个 build 的等待上限（毫秒；缺省/0 = 不设限）。一直阻塞的 build（如网络
     * embedding 卡住）会阻塞每一次 LLM 调用——超时后该贡献本轮缺席、warn
     * 点名、其余照常物化；键未物化，下一轮会重试。执行策略属收集方，故此
     * 护栏在组装器而非内核。
     */
    buildTimeoutMs?: number;
    /** 所属回合取消时停止全部贡献构建，并中止本轮组装。 */
    signal?: AbortSignal;
  },
): Promise<void> {
  opts?.signal?.throwIfAborted();
  const entries = caps.contributions.use.collect('agent:prompt');
  if (entries.length === 0) return;

  const { messages } = data;
  const pending = entries.filter(e => !messages.some(m => m.role === 'system' && m.metadata?.injector === e.key));
  if (pending.length === 0) return;

  const view: PromptContributionView = {
    sessionId: data.sessionId,
    platform: data.platform,
    inputs,
    dryRun: data.dryRun === true,
    contextWindow: data.contextWindow,
    // 浅拷贝快照：build 是并行执行的，把活数组递进去，某个 build 若强转
    // readonly 去 splice 会与其他 build 的读跨 await 竞态（旧串行中间件无此
    // 窗口）。快照杀掉数组层竞态；消息对象本身不深拷贝——与旧时代同信任级。
    messages: [...messages],
  };

  type Built = { key: string; anchor: PromptAnchor; blocks: string[] };
  const timeoutMs = opts?.buildTimeoutMs;
  const built = (
    await Promise.all(
      pending.map(async ({ key, spec }): Promise<Built | null> => {
        try {
          const out = await buildWithTimeout(
            caps.logger.use,
            key,
            signal => spec.build({ ...view, signal }),
            timeoutMs,
            opts?.signal,
          );
          if (out == null) return null;
          const blocks = (typeof out === 'string' ? [out] : out).filter(b => b.length > 0);
          return blocks.length > 0 ? { key, anchor: spec.anchor, blocks } : null;
        } catch (err) {
          opts?.signal?.throwIfAborted();
          caps.logger.use.warn(`agent:prompt 贡献 "${key}" 构建失败（本轮缺席）:`, err);
          return null;
        }
      }),
    )
  ).filter(r => r !== null);

  opts?.signal?.throwIfAborted();

  const ranks = new Map<string, Rank>();
  entries.forEach(({ key, spec }, order) => {
    const anchor = ANCHOR_ORDER.indexOf(spec.anchor);
    if (anchor >= 0) ranks.set(key, { anchor, order });
  });
  for (const anchor of ANCHOR_ORDER) {
    // pending 继承 collect 的键序 → 槽内自然按全局键码元序
    for (const { key, blocks } of built.filter(r => r.anchor === anchor)) {
      const insertAt = placeOf(key, messages, ranks);
      if (insertAt < 0) {
        caps.logger.use.debug(`agent:prompt 锚位 "${anchor}" 本轮无落点，弃置贡献 "${key}"`);
        continue;
      }
      messages.splice(
        insertAt,
        0,
        ...blocks.map((content): Message => ({ role: 'system', content, metadata: { injector: key } })),
      );
    }
  }

  // 锚位拼错（PromptAnchor 是编译期联合，JS 侧第三方可传任意串）会让产物无声
  // 蒸发：既不物化、键也不落，下一轮还会重跑 build。点名报出，别让它静默。
  const stray = built.filter(r => !ANCHOR_ORDER.includes(r.anchor));
  for (const r of stray) {
    caps.logger.use.warn(`agent:prompt 贡献 "${r.key}" 的 anchor "${r.anchor}" 不是合法锚位，本轮产物已丢弃`);
  }
}
