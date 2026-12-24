import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { type AgentService, agent } from '@aalis/api-agent';
import { authority } from '@aalis/api-authority';
import { events } from '@aalis/api-events';
import type { GatewayService, InboundPhase, InboundPhaseData } from '@aalis/api-gateway';
import { chatScopeOf, gateway, INBOUND_PHASE, INBOUND_PHASE_ORDER } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { i18n, localizeFor } from '@aalis/api-i18n';
import { messageArchive } from '@aalis/api-message-archive';
import { getPlatformAdapters, platform, sessionTypesOf } from '@aalis/api-platform';
import { deletedSince, roomClass, sessionManager } from '@aalis/api-session-manager';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, definePlugin, logger, optional, pluginsService, provide, services } from '@aalis/core';
import { toSource } from '@aalis/schema-i18n';
import {
  arrivalTag,
  type IncomingMessage,
  type OutgoingMessage,
  WellKnownKinds,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { t } from './texts.js';

// ----- 入口 -----

// gateway 不强依赖 agent —— 没有 agent 时仍可处理出站、运行钩子链；宿主注入的话（带 source）留到它回来。
// 会话管理在场时入站相位之前先等它收录这条消息的会话（它说不往下交的放掉），每个前置相位之前与交给 agent 之前按它给的代号认出删除
// 之前的一代；会话管理与 authority 还用来判房间类别（结构性放行），authority 缺席时没有人是 owner。没有 source 的入站按这个平台
// 适配器的类型声明算聊天窗口（data.chat），平台服务缺席时按没声明类型算。
// 出站消息带文字对象时按会话的语言渲染进 content；i18n 缺席或渲染抛错时按原文。她发进房间的消息没有适配器接手时经存档记一条投递
// 失败，存档或会话管理缺席时不记。services 取宿主实例：入站的先后与留着的注入按宿主记
const uses = {
  events,
  hooks,
  logger,
  provide,
  services,
  agent: optional(agent),
  sessionManager: optional(sessionManager),
  authority: optional(authority),
  i18n: optional(i18n),
  platform: optional(platform),
  messageArchive: optional(messageArchive),
};
type Caps = BoundOf<typeof uses>;

/**
 * 结构性放行跳过的相位：受众只有 owner 的会话（房间类别 owner-only）没有「要不要开口」的问题，也没有刷屏要限，
 * 指令相位之后直接派发
 */
const OWNER_ONLY_SKIPPED: ReadonlySet<InboundPhase> = new Set([INBOUND_PHASE.TRIGGER, INBOUND_PHASE.FLOW]);
const PRE_DISPATCH = INBOUND_PHASE_ORDER.filter(p => p !== INBOUND_PHASE.DISPATCH);

/**
 * placed 等本条和前面各条都定了位置（记入聊天记录、指令调用 preceding、派发或处理结束）。handed 等它们都判完
 * （被相位挡下、处理出错、会话删过或派发）。派发时调了 handleMessage 就算判完，agent 缺席时也不等兜底回复
 */
interface InLine {
  placed: Promise<void>;
  handed: Promise<void>;
  /** handed 已落定：后到的据此知道要不要等它（只给日志） */
  settled?: boolean;
}

/** 一条还没落定的宿主注入 */
interface Injection {
  readonly message: IncomingMessage;
  /** 留着时才有：不再留着，还要交的交给 agent，不交的落定 */
  release?(): void;
}

/** 一个宿主上的入站：网关重载时在途的旧处理与重载之后到的排同一条队、按同一串序号，留着的注入由接着的那次激活放行 */
interface Inbound {
  /** 各会话的队尾（会话 id → 这个会话最后排进来、还没判完的一条） */
  readonly lines: Map<string, InLine>;
  /** 收下了、还没落定的宿主注入，按到达的先后。随清空放掉的当场拿掉，不在里面的不论走到哪一步都不再交 */
  readonly injections: Set<Injection>;
  /** 正在清的消息历史，一次清空一份：管到一个会话，或全部会话（没有 sessionId）；done 在清完、留着的注入放行之后兑现 */
  readonly clears: Set<{ readonly sessionId: string | undefined; readonly done: Promise<void> }>;
  /** 到达序号记到几：每条入站在所有相位之前加一，清空按它认之前到的，日志按它关联 */
  arrivals: number;
  /** 正在处理的那条入站的到达序号，它触发的事里取得到；处理完就去掉，它排的定时器这类之后才跑的取不到 */
  readonly processing: AsyncLocalStorage<{ arrival?: number }>;
  /** 把一条注入交给 agent：网关与 agent 都在时才有 */
  deliver?(message: IncomingMessage): ReturnType<AgentService['handleMessage']>;
}
/**
 * 按宿主身份记，弱引用不延长宿主寿命。进程内本模块的各份共用一张表（经全局符号表取同一个对象）：从市场更新本插件时换上的新代码是另起
 * 的一份模块，旧代码留着的注入由它接着交。Inbound 的形状变了，符号名一起换：新代码接上旧形状的会读错
 */
const HOSTS = Symbol.for('@aalis/plugin-gateway.hosts');
const kept = globalThis as Record<symbol, WeakMap<object, Inbound> | undefined>;
kept[HOSTS] ??= new WeakMap();
const hosts = kept[HOSTS];

export default definePlugin({
  name: '@aalis/plugin-gateway',
  displayName: t('displayName'),
  subsystem: 'core',
  uses,
  apply: runGateway,
});

function runGateway({
  events,
  hooks,
  logger,
  provide,
  services,
  agent,
  sessionManager,
  authority,
  i18n,
  platform,
  messageArchive,
}: Caps): void {
  logger.use.info(`消息网关已启动 (入站相位: ${INBOUND_PHASE_ORDER.join(' → ')}, 出站: outbound:dispatch)`);

  /** 会话的房间类别是不是 owner-only（子会话取根会话的）；会话管理缺席时判不出，按否 */
  function isOwnerOnly(sessionId: string): boolean {
    const lookup = (id: string) => (sessionManager.present ? sessionManager.use.getSession(id) : undefined);
    return (
      roomClass(lookup(sessionId), lookup, (p, u) => authority.present && authority.use.isOwner(p, u)) === 'owner-only'
    );
  }

  /** 入站所在的聊天窗口：带 source 的内部注入没有 */
  function chatOf(message: IncomingMessage): InboundPhaseData['chat'] {
    if (message.source) return undefined;
    const adapter = getPlatformAdapters(platform).find(a => a.platform === message.platform);
    return chatScopeOf(message, sessionTypesOf(adapter));
  }

  // 记的是根提供的插件管理服务实例（每个 App 一个；业务句柄每次激活各一个，认不出同一个宿主）
  const host = services.use.get(pluginsService);
  const inbound: Inbound = (host && hosts.get(host)) ?? {
    lines: new Map(),
    injections: new Set(),
    clears: new Set(),
    arrivals: 0,
    processing: new AsyncLocalStorage(),
  };
  if (host) hosts.set(host, inbound);
  const { lines, injections, clears, processing } = inbound;

  /** 交回前一条与本条的 place、hand（见 {@link InLine}）。被挡下的消息也传递前面的等待，handed 落定时仍是队尾就摘掉 */
  function enqueue(sessionId: string) {
    let place!: () => void;
    let judged!: () => void;
    const before = lines.get(sessionId);
    const mine: InLine = {
      placed: new Promise<void>(r => (place = r)).then(() => before?.placed),
      handed: new Promise<void>(r => (judged = r)).then(() => before?.handed),
    };
    lines.set(sessionId, mine);
    void mine.handed.then(() => {
      mine.settled = true;
      if (lines.get(sessionId) === mine) lines.delete(sessionId);
    });
    return {
      before,
      place,
      hand: () => {
        place();
        judged();
      },
    };
  }

  /** 一次清空管不管这个会话 */
  const covers = (cleared: string | undefined, sessionId: string) => cleared === undefined || cleared === sessionId;

  /** 正在清这个会话的消息历史的一次；没有在清时没有 */
  const clearOf = (sessionId: string) => [...clears].find(clear => covers(clear.sessionId, sessionId));

  /** 没有在清这个会话的消息历史时兑现，叠着的几次都等 */
  const cleared = async (sessionId: string) => {
    for (let clear = clearOf(sessionId); clear; clear = clearOf(sessionId)) await clear.done;
  };

  /** 留着的注入里能交的，按到达的先后交出：网关与 agent 都在，它的会话没有正在清消息历史 */
  function admit(): void {
    if (!inbound.deliver) return;
    for (const { message, release } of injections) if (release && !clearOf(message.sessionId)) release();
  }

  agent.follow(current => {
    inbound.deliver = message => current.handleMessage(message);
    // 等提供 agent 的那一步走完再交
    queueMicrotask(admit);
    return () => {
      inbound.deliver = undefined;
    };
  });

  /**
   * 把一条宿主注入（带 source，如提醒、任务结束的通知、别的会话传的话）交给 agent，等它落定。没有谁会再说一遍，这时不能交的（见
   * {@link admit}）留到能交，agent 停下时还没进一轮、交回来的一样。不设时限：按时会来的不会在 agent 停着时越攒越多（定时任务随它停下，
   * 工作流的节点当场失败，闲置触发到点跳过），留着的是已到点的提醒、做完的结果、好友申请这类，晚到也要到。
   * 本插件停下时照样留着：分不清是停用还是重载，靠的服务重载时也会与 agent 先后停下，由接着的那次激活放行。期间会话删过的
   * （superseded）、清了消息历史的（见 {@link clearing}）不交
   */
  async function handOver(injection: Injection, superseded: () => boolean): Promise<void> {
    const { message } = injection;
    while (injections.has(injection)) {
      const settled = new Promise<'returned' | undefined>(resolve => {
        // 放行的是别处（agent 回来、清完），交还在交来这条的那次调用的异步上下文里：送达的一方按它认出开的是哪一轮
        injection.release = AsyncResource.bind(() => {
          injection.release = undefined;
          resolve(injections.has(injection) && !superseded() ? inbound.deliver!(message) : undefined);
        });
      });
      admit();
      if (injection.release)
        logger.use.info(
          `agent 不在或在清消息历史，留着这条注入${arrivalTag(message)}: session=${message.sessionId} source=${message.source}`,
        );
      if ((await settled) !== 'returned') return;
    }
  }

  /**
   * 清消息历史（契约见 api-gateway 的 clearing）。早不早按发起清空的那条指令的到达序号认，不是由入站发起的取此刻。状态按宿主记，
   * 期间网关重载过也由接着的那次激活放行；这里只等清理做完，不等哪一条入站：它们等清空（见 {@link cleared}），清空不等它们。会话管理在时
   * 同时经它的 clearing：往历史里补写旧消息的一方、agent 停下时的收尾经 betweenClears 与整次清空错开
   */
  async function clearing(sessionId: string | undefined, clear: () => Promise<boolean>): Promise<void> {
    const before = processing.getStore()?.arrival ?? inbound.arrivals + 1;
    let finish!: () => void;
    const scope = { sessionId, done: new Promise<void>(resolve => (finish = resolve)) };
    clears.add(scope);
    try {
      if (!(await (sessionManager.present ? sessionManager.use.clearing(sessionId, clear) : clear()))) return;
      for (const injection of injections) {
        const { message } = injection;
        if (message.arrival! >= before || !covers(sessionId, message.sessionId)) continue;
        logger.use.info(
          `消息历史清空了，放掉之前到的注入${arrivalTag(message)}: session=${message.sessionId} source=${message.source}`,
        );
        injections.delete(injection);
        injection.release?.();
      }
    } finally {
      clears.delete(scope);
      admit();
      finish();
    }
  }

  /** agent 不可用：给出兜底回复 */
  async function replyUnavailable(message: IncomingMessage): Promise<void> {
    logger.use.warn('Agent 服务不可用，消息将不会被处理');
    const text = t('agentUnavailable');
    await dispatchOutbound({
      content: toSource(text),
      text,
      sessionId: message.sessionId,
      platform: message.platform,
      source: 'system',
    });
  }

  /**
   * 收下一条入站，所有相位之前先打到达序号（网关重载过也接着数）与收到的时刻。服务的 ingressMessage 就是它：直接走内部处理路径，避免事件总线
   * 递归带来的歧义；这条输入落定（所在的一轮结束、被放掉或在相位里被挡下）时返回
   */
  function ingress(message: IncomingMessage): Promise<void> {
    message.arrival = ++inbound.arrivals;
    return processing.run({ arrival: message.arrival }, processInbound, message);
  }

  /**
   * 入站处理：按 INBOUND_PHASE_ORDER 顺序运行四个命名相位。
   *
   * 相位规则（hooks.run 返回 false 即被某 handler swallow，整个管道立即停止）：
   *   1. inbound:command  — plugin-commands 在此拦截指令与意图确认的回复；命中则不进入后续相位
   *   2. inbound:trigger  — 生效的触发插件（trigger 服务胜者，如 plugin-trigger-policy）在此判定要不要开口
   *   3. inbound:flow     — plugin-flow-control 在此做禁言/冷却/限速闸门
   *   4. inbound:dispatch — 默认动作：调用 agent.handleMessage（plugin-gateway 提供）
   *
   * 前三相位任一被 swallow 即视为"消息已被中间件处理"，不进入 dispatch。
   * 指令相位放行、会话没删过时，等在清的消息历史清完，判定之前先交给 agent 的 arrive（群里不带来源的话在这里记进聊天记录，记下的时间戳写在消息的
   * recordedAt 上，读聊天记录当上下文的相位据它截到这一条之前）；那时 agent 不在、派发时它回来了的，派发之前补交一次。
   * 等收录之前按会话排队，没收录的在收尾时交出位置。arrive 等前一条的 placed，dispatch 等前一条的 handed（见 {@link InLine}）。前一条还在判定时，后到的
   * 可以记下和判定，交给 agent 的次序仍与聊天记录一致。排队的指令经 preceding 等前面的都判完、agent 那里这个会话也空了再执行。
   * 指令执行完、这次入站处理结束之前，后到的不交给 agent。别的会话不等。
   * 房间类别为 owner-only 的会话跳过 trigger 与 flow（结构性放行），这两个相位不运行、不发 gateway:phase:done。
   * 会话管理在场时，收到消息就记下会话代号，再等 recordInbound 收录。新房间等建档落定（记录落盘、建档通知与窗口的场所记录），
   * 各读取方在相位里按记下的字段取。收录交回 false 或收到之后会话删过就放掉，不再跑后续相位、不交给 agent、不回兜底的那句。
   * 每个相位、arrive 与 handleMessage 之前都按记下的代号判（deletedSince），避免触发判定和流控给已删除的会话建状态、排定时器、影子
   * 归档；判的时候会话管理不在（如它重载的空档）的照常往下走。
   * 没有 source 的入站带上聊天窗口（data.chat），回复策略据它判生效范围。判定、吞噬、开轮与回合结束各行日志据到达序号串起
   * 这一条。处理到此为止时（被相位挡下或吞掉、处理出错、按代号放掉、
   * agent 不在，或交给 agent 的这条落定了：handleMessage 在它所在的一轮结束、它被放掉或丢掉之后才返回）还没标交接完的标上此刻
   * （handedOver；交给了 agent 的由 agent 在交进通道时标）
   */
  async function processInbound(message: IncomingMessage): Promise<void> {
    const { before, place, hand } = enqueue(message.sessionId);
    const injection: Injection | undefined = message.source ? { message } : undefined;
    if (injection) injections.add(injection);
    try {
      logger.use.debug(`排进会话的队${arrivalTag(message)}: session=${message.sessionId}`);
      const generation = sessionManager.present ? sessionManager.use.generationOf(message.sessionId) : undefined;
      if (sessionManager.present && !(await sessionManager.use.recordInbound(message))) {
        logger.use.debug(
          `会话管理不收这一条${arrivalTag(message)}（删除之前的一代或建档没能落盘），放掉、未触达 agent: session=${message.sessionId} platform=${message.platform}`,
        );
        return;
      }
      /** 收到消息之后会话删过；此刻会话管理不在的不算 */
      const superseded = () =>
        sessionManager.present && deletedSince(sessionManager.use, message.sessionId, generation);
      /** superseded 时记一行并交回 true */
      const stale = (phase: InboundPhase): boolean => {
        if (!superseded()) return false;
        logger.use.debug(
          `[${phase}] 会话删除之前的一代${arrivalTag(message)}，放掉、未触达 agent: session=${message.sessionId} platform=${message.platform}`,
        );
        return true;
      };
      // 相位之间与中间件等待期间 agent 都可能换人，交接时取当前服务。
      const data: InboundPhaseData = {
        message,
        metadata: {},
        get agent() {
          return agent.present ? agent.use : undefined;
        },
        chat: chatOf(message),
        preceding: async () => {
          place();
          await before?.handed;
          await data.agent?.idle(message.sessionId);
          return !superseded();
        },
      };
      const phaseDone = (phase: InboundPhase, reachedEnd: boolean, start: number) => {
        events.use.emit('gateway:phase:done', {
          phase,
          reachedEnd,
          durationMs: performance.now() - start,
          sessionId: message.sessionId,
          platform: message.platform,
        });
      };
      // 房间类别到第一个可跳过的相位才判，只判一次（指令相位之后；会话在相位之前已收录）
      let ownerOnly: boolean | undefined;
      let arrived = false;
      /** 在清的清完、会话没删过、agent 在，才交给它记下 */
      const arrive = async () => {
        await cleared(message.sessionId);
        if (superseded() || !agent.present) return;
        arrived = true;
        await agent.use.arrive(message);
      };
      for (const phase of PRE_DISPATCH) {
        if (stale(phase)) return;
        if (OWNER_ONLY_SKIPPED.has(phase)) {
          ownerOnly ??= isOwnerOnly(data.message.sessionId);
          if (ownerOnly) continue;
        }
        const t0 = performance.now();
        const reachedEnd = await hooks.use.run(phase, data);
        phaseDone(phase, reachedEnd, t0);
        if (!reachedEnd) {
          if (phase === INBOUND_PHASE.COMMAND) message.takenAsCommand = true;
          logger.use.debug(
            `[${phase}] 消息被 swallow${arrivalTag(message)}，未触达 agent: session=${message.sessionId} platform=${message.platform} source=${message.source ?? 'platform'}`,
          );
          return;
        }
        // 过了指令相位：等前面的都定了位置、在清的清完，再交给 agent 记下这一条（群里的话一到就进聊天记录），记完再判要不要回。清着时
        // 先记下的（agent 不在时由影子归档记）会被一起清掉。会话删除之前的一代不记、不再往下走
        if (phase === INBOUND_PHASE.COMMAND) {
          await before?.placed;
          await arrive();
          if (message.recordedAt !== undefined) place();
        }
      }
      if (before && !before.settled) {
        logger.use.debug(
          `[${INBOUND_PHASE.DISPATCH}] 判完了，等前面的话${arrivalTag(message)}: session=${message.sessionId}`,
        );
      }
      await before?.handed;
      if (stale(INBOUND_PHASE.DISPATCH)) return;

      // 终相：dispatch —— 默认动作为调用 agent
      const t0 = performance.now();
      const reachedEnd = await hooks.use.run(INBOUND_PHASE.DISPATCH, data, async () => {
        const gone = () => stale(INBOUND_PHASE.DISPATCH);
        // 判定期间才开始清的：清完再交，后到的跟着等。agent 不一定按着这个会话（清到一半才回来，或清空还在等补写的一步），不等的话她
        // 回了话又被清掉
        await cleared(message.sessionId);
        // 过指令相位时 agent 不在、这时回来了：先记下再交，后到的才排在它后面
        if (!arrived && agent.present) {
          await arrive();
          await cleared(message.sessionId);
        }
        if (gone()) return;
        // 调了 handleMessage 就算判完（agent 按调用的先后交进通道），不等它返回：它在这条所在的一轮结束之后才返回。留着的注入也算，
        // 后到的不等它。人说的话在 agent 不在时回兜底的那句
        const handled = injection
          ? handOver(injection, gone)
          : agent.present
            ? agent.use.handleMessage(message)
            : replyUnavailable(message);
        hand();
        await handled;
      });
      phaseDone(INBOUND_PHASE.DISPATCH, reachedEnd, t0);
    } catch (err) {
      logger.use.warn(`入站处理异常: ${err}`);
    } finally {
      if (injection) injections.delete(injection);
      hand();
      message.handedOver ??= Date.now();
      processing.getStore()!.arrival = undefined;
    }
  }

  /** i18n 渲染出站文字抛错时告警过了：之后再出错不再告警 */
  let renderWarned = false;
  const onRenderError = (err: unknown) => {
    if (renderWarned) return;
    renderWarned = true;
    logger.use.warn('按会话的语言渲染出站消息出错，按原文发出（之后再出错不再告警）:', err);
  };

  /**
   * 她发进房间（会话管理记的类别是 room，与会话服务实时标「没有发出」的同一个判法）的消息没有适配器接手：经存档记一条投递失败，
   * 与平台适配器记的同一种，带 Unclaimed 而不带原因；记进存档才返回（schema-message 的 OutboundDeliveryFailed）。存档或会话管理
   * 缺席时不记，写不进时告警
   */
  async function recordUnclaimed(message: OutgoingMessage): Promise<void> {
    if (message.source !== 'agent' || !messageArchive.present || !sessionManager.present) return;
    if (sessionManager.use.getSession(message.sessionId)?.kind !== 'room') return;
    try {
      await messageArchive.use.saveMessage(message.sessionId, {
        role: 'system',
        kind: WellKnownKinds.OutboundDeliveryFailed,
        content: toSource(t('noAdapterNote')),
        timestamp: Date.now(),
        metadata: {
          [WellKnownMetadataKeys.Source]: '@aalis/plugin-gateway',
          [WellKnownMetadataKeys.Unclaimed]: true,
          ...(message.turnId ? { [WellKnownMetadataKeys.TurnId]: message.turnId } : {}),
          ...(message.callId ? { [WellKnownMetadataKeys.CallId]: message.callId } : {}),
        },
      });
    } catch (err) {
      logger.use.warn(`没有适配器接手的投递失败没能记进存档 [${message.sessionId}]: ${err}`);
    }
  }

  /**
   * 出站派发：带文字对象的消息先按所在会话（{ sessionId, platform }）的语言把它渲染进 content（就地改写，发起方之后等的
   * delivery 写在同一个对象上；i18n 缺席或渲染抛错时按原文），再运行 `outbound:dispatch` 钩子链，默认动作为 emit 到
   * outbound:message，没有适配器接手的见 recordUnclaimed。
   */
  async function dispatchOutbound(message: OutgoingMessage): Promise<void> {
    const data = { message, metadata: {} as Record<string, unknown> };
    try {
      if (message.text) {
        const reader = { sessionId: message.sessionId, platform: message.platform };
        message.content = localizeFor(i18n, message.text, reader, { onError: onRenderError });
      }
      await hooks.use.run('outbound:dispatch', data, async () => {
        await events.use.emit('outbound:message', data.message);
        if (!data.message.delivery) await recordUnclaimed(data.message);
      });
    } catch (err) {
      logger.use.warn(`outbound:dispatch 处理异常: ${err}`);
    }
  }

  // 入站入口：core 不做默认路由，消息全部由这里消费；退订随这次激活撤回。
  events.use.on('inbound:message', msg => {
    void ingress(msg);
  });

  const service: GatewayService = {
    ingressMessage: ingress,
    dispatchOutbound,
    clearing,
    placed: async sessionId => lines.get(sessionId)?.placed,
  };

  provide.use(gateway, service);
}
