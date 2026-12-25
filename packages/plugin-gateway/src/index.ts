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
import {
  type BoundOf,
  definePlugin,
  lifecycle,
  logger,
  optional,
  pluginsService,
  provide,
  services,
} from '@aalis/core';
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

// gateway 不强依赖 agent —— 没有 agent 时仍可处理出站、运行钩子链；宿主注入的话（带 source）留到它回来，人说的话与它登记的指令在宿主里
// 还有插件在关或在起时等它一阵（看 plugins）。
// 会话管理在场时入站相位之前先等它收录这条消息的会话（它说不往下交的放掉），每个前置相位之前与交给 agent 之前按它给的代号认出删除
// 之前的一代；会话管理与 authority 还用来判房间类别（结构性放行），authority 缺席时没有人是 owner。没有 source 的入站按这个平台
// 适配器的类型声明算聊天窗口（data.chat），平台服务缺席时按没声明类型算。
// 出站消息带文字对象时按会话的语言渲染进 content；i18n 缺席或渲染抛错时按原文。经存档记的有两样：不交给 agent 的话，与她发进房间、没有
// 适配器接手的消息留下的投递失败，存档缺席时不记。services 取宿主实例：入站的先后与留着的注入按宿主记
const uses = {
  events,
  hooks,
  lifecycle,
  logger,
  provide,
  services,
  plugins: pluginsService,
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
/** 人说的话至多等 agent 这么久，叫停时放掉的等存档同样。重载多半几秒内做完，模型插件起来时要逐个查模型的更久些 */
const AWAIT_MS = 30_000;

/**
 * placed 等本条和前面各条都定了位置（记入聊天记录、指令调用 preceding、派发或处理结束）。handed 等它们都判完
 * （被相位挡下、处理出错、会话删过或派发）。派发时调了 handleMessage 就算判完，agent 缺席时也不等兜底回复
 */
interface InLine {
  placed: Promise<void>;
  /** 交给了 agent，或知道不会交了：判完了，或在指令相位里等前面的都处理完 */
  given: Promise<void>;
  handed: Promise<void>;
  /** handed 已落定：后到的据此知道要不要等它（只给日志） */
  settled?: boolean;
}

/** 一条收下了、还没落定的入站 */
interface Inflight {
  readonly message: IncomingMessage;
  /** 落定时兑现 */
  readonly done: Promise<void>;
  /** 过了指令相位：是一句话，不是指令 */
  talk?: boolean;
  /** 叫停的时刻（performance.now 的读数，见 abort）：走到下一步时放掉，记进历史 */
  stoppedAt?: number;
  /** 宿主注入留着时才有：不再留着，还要交的交给 agent，不交的落定 */
  release?(): void;
}

/** 人说的一句，agent 停下时还没进一轮、交了回来，等着再交 */
interface Returned {
  readonly message: IncomingMessage;
  /** 再交了，或不再交了 */
  release(): void;
  readonly released: Promise<void>;
}

/** 一个宿主上的入站：网关重载时在途的旧处理与重载之后到的排同一条队、按同一串序号，留着的注入由接着的那次激活放行 */
interface Inbound {
  /** 各会话的队尾（会话 id → 这个会话最后排进来、还没判完的一条） */
  readonly lines: Map<string, InLine>;
  /** 收下了、还没落定的，按到达的先后。随清空放掉的当场拿掉，不在里面的不论走到哪一步都不再交 */
  readonly inflight: Set<Inflight>;
  /** 正在清的消息历史，一次清空一份：管到一个会话，或全部会话（没有 sessionId）；done 在清完、留着的注入放行之后兑现 */
  readonly clears: Set<{ readonly sessionId: string | undefined; readonly done: Promise<void> }>;
  /** 等着 agent 或存档回来的：插件状态可能变了、叫停了、清空了时各看一次还等不等 */
  readonly waiting: Set<() => void>;
  /** agent 交回来、还没再交的，人说的话：同会话里比它晚到的等它 */
  readonly returned: Set<Returned>;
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
const HOSTS = Symbol.for('@aalis/plugin-gateway.inbound');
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
  lifecycle,
  logger,
  provide,
  services,
  plugins,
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
    inflight: new Set(),
    clears: new Set(),
    waiting: new Set(),
    returned: new Set(),
    arrivals: 0,
    processing: new AsyncLocalStorage(),
  };
  if (host) hosts.set(host, inbound);
  const { lines, inflight, clears, waiting, returned, processing } = inbound;

  /** 交回前一条与本条的 place、give、hand（见 {@link InLine}）。被挡下的消息也传递前面的等待，handed 落定时仍是队尾就摘掉 */
  function enqueue(sessionId: string) {
    let place!: () => void;
    let give!: () => void;
    let judged!: () => void;
    const before = lines.get(sessionId);
    const mine: InLine = {
      placed: new Promise<void>(r => (place = r)).then(() => before?.placed),
      given: new Promise<void>(r => (give = r)).then(() => before?.given),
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
      give,
      hand: () => {
        place();
        give();
        judged();
      },
    };
  }

  /** 一次清空管不管这个会话 */
  const covers = (cleared: string | undefined, sessionId: string) => cleared === undefined || cleared === sessionId;

  /** 正在清这个会话的消息历史的一次；没有在清时没有。叠着的几次一次次取 */
  const clearOf = (sessionId: string) => [...clears].find(clear => covers(clear.sessionId, sessionId));

  /** earlier 是不是同会话里比 message 早到的 */
  const precedes = (earlier: IncomingMessage, message: IncomingMessage) =>
    earlier.sessionId === message.sessionId && earlier.arrival! < message.arrival!;

  /** 同会话里比这条早到、agent 交回来还没再交的一句 */
  const aheadOf = (message: IncomingMessage) => [...returned].find(back => precedes(back.message, message));

  /** 留着的注入里能交的，按到达的先后交出：网关与 agent 都在，它的会话没有正在清消息历史，也没有比它早到的话等着再交 */
  function admit(): void {
    if (!inbound.deliver) return;
    for (const { message, release } of inflight)
      if (release && !clearOf(message.sessionId) && !aheadOf(message)) release();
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
  async function handOver(injection: Inflight, gone: () => boolean): Promise<void> {
    const { message } = injection;
    while (!gone()) {
      const settled = new Promise<'returned' | undefined>(resolve => {
        // 放行的是别处（agent 回来、清完），交还在交来这条的那次调用的异步上下文里：送达的一方按它认出开的是哪一轮
        injection.release = AsyncResource.bind(() => {
          injection.release = undefined;
          resolve(gone() ? undefined : inbound.deliver!(message));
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
   * 期间网关重载过也由接着的那次激活放行；这里只等清理做完，不等哪一条入站：它们等清空，清空不等它们。会话管理在时
   * 同时经它的 clearing：往历史里补写旧消息的一方、agent 停下时的收尾经 betweenClears 与整次清空错开。它正在重载的先等它回来，至多
   * {@link AWAIT_MS}：它关完之前等在做的各步写完，这时就清的话，正写着的那一条清完又冒出来
   */
  async function clearing(sessionId: string | undefined, clear: () => Promise<boolean>): Promise<void> {
    const before = processing.getStore()?.arrival ?? inbound.arrivals + 1;
    let finish!: () => void;
    const scope = { sessionId, done: new Promise<void>(resolve => (finish = resolve)) };
    clears.add(scope);
    try {
      await awaitService(performance.now(), () => sessionManager.present);
      if (!(await (sessionManager.present ? sessionManager.use.clearing(sessionId, clear) : clear()))) return;
      for (const kept of inflight) {
        const { message } = kept;
        if (message.arrival! >= before || !covers(sessionId, message.sessionId)) continue;
        logger.use.info(
          `消息历史清空了，之前到的不再交给 agent${arrivalTag(message)}: session=${message.sessionId} source=${message.source ?? 'platform'}`,
        );
        message.cleared = true;
        inflight.delete(kept);
        kept.release?.();
      }
      wake();
    } finally {
      clears.delete(scope);
      admit();
      finish();
    }
  }

  /** 叫停（契约见 api-gateway 的 abort）：在途的各条标上，各自走到下一步时放掉（见 {@link stow}）。等着 agent 的当场叫起来，不等它回来 */
  function abort(sessionId: string): boolean {
    let talk = false;
    for (const kept of inflight) {
      if (kept.message.sessionId !== sessionId) continue;
      kept.stoppedAt = performance.now();
      talk ||= !!kept.talk;
      kept.release?.();
    }
    wake();
    return talk;
  }

  /** 等着 agent 或存档的各看一次还等不等 */
  const wake = () => {
    for (const look of waiting) look();
  };
  plugins.use.watch(wake);

  /** 宿主里还有插件正在关或在起：agent、它靠的模型或别的服务在重载，或宿主刚启动 */
  const unsettled = () =>
    plugins.use.getStatus().some(({ state }) => state === 'activating' || state === 'deactivating');

  /**
   * 人说的话轮到交给 agent、或认不出一条指令而它不在时，等到它回来（ready，叫停时放掉的等的是存档）、都落定了、或从 since
   * （performance.now 的读数）起满 {@link AWAIT_MS}。只看宿主落没落定，不认是谁在重载。等着的按宿主记：期间本插件重载过的由接着的那次
   * 激活叫，停用着的到时限再看。交回等过没有：假即已经落定了或过了时限
   */
  async function awaitService(since: number, ready: () => boolean): Promise<boolean> {
    // 看着都落定的再过一拍才算数：重载的那个关完与再起之间有一拍，那时排着的评估做完，条件成立的都已在起（见 PluginManagerService.watch）
    if (!unsettled()) await Promise.resolve();
    const left = since + AWAIT_MS - performance.now();
    if (left <= 0 || !unsettled()) return false;
    await new Promise<void>(resolve => {
      const stop = () => {
        clearTimeout(timer);
        waiting.delete(look);
        resolve();
      };
      const look = () => {
        if (ready() || !unsettled()) stop();
      };
      const timer = setTimeout(stop, left);
      timer.unref();
      waiting.add(look);
    });
    return true;
  }

  /** agent 交回来的、人说的一句（它停下了，或叫停时还等在它的入口）：留到再交、不再交时为止，同会话里后到的等它 */
  function takeBack(message: IncomingMessage): Returned {
    logger.use.info(`agent 交回了这一条，还没进一轮${arrivalTag(message)}: session=${message.sessionId}`);
    let resolve!: () => void;
    const back: Returned = {
      message,
      released: new Promise<void>(r => (resolve = r)),
      release: () => {
        returned.delete(back);
        resolve();
        admit();
      },
    };
    returned.add(back);
    return back;
  }

  /**
   * 不交给她的一句记进历史，不带回合：挡下时登记了 keep 的（契约见 api-gateway），与叫停时放掉的。正在清消息历史的等清完，清成了的（不在
   * inflight 里了）不记；存档在重载的等它回来，会话管理也是：写在两次清空之间靠它，正写着时开始的清空等写完再清。叫停时放掉的等同会话里
   * 更早的话先落定：它可能还在 agent 手里收尾，记在这一条后面就颠倒了。几样等的合起来不过 {@link AWAIT_MS}，从叫停时、调用时算。都落定了
   * 还没有会话管理的当场写。写不进的告警，不抛
   */
  async function stow(mine: Inflight, superseded: () => boolean): Promise<void> {
    const { message, stoppedAt } = mine;
    const { sessionId } = message;
    const since = stoppedAt ?? performance.now();
    try {
      const ready = () => messageArchive.present && sessionManager.present;
      for (let late = false; ; late = !(await awaitService(since, ready))) {
        for (let clear = clearOf(sessionId); clear; clear = clearOf(sessionId)) await clear.done;
        if (!inflight.has(mine) || superseded()) return;
        if (ready() || (late && messageArchive.present)) break;
        if (late) return;
      }
      const write = () => messageArchive.use.archiveIncoming(message);
      await (sessionManager.present ? sessionManager.use.betweenClears(sessionId, write) : write());
    } catch (err) {
      logger.use.warn(`不交给 agent 的一句没能记进历史${arrivalTag(message)}: session=${sessionId}`, err);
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
    message.receivedAt = Date.now();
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
   * recordedAt 上，读聊天记录当上下文的相位据它截到这一条之前）；那时 agent 不在、派发时它回来了的，派发之前补交一次。派发时 agent 不在的，
   * 人说的话先等它回来（见 {@link awaitService}）；交给它之后它停下、交了回来的，留着等它回来再交（见 {@link takeBack}）。在指令相位里
   * 处理掉的标上 takenAsCommand。
   * 等收录之前按会话排队，没收录的在收尾时交出位置。arrive 等前一条的 placed，dispatch 等前一条的 handed（见 {@link InLine}）。前一条还在判定时，后到的
   * 可以记下和判定，交给 agent 的次序仍与聊天记录一致。排队的指令经 preceding 等前面的都判完、人说的都落定、agent 那里这个会话也空了再执行。
   * 指令执行完、这次入站处理结束之前，后到的不交给 agent。别的会话不等。
   * 房间类别为 owner-only 的会话跳过 trigger 与 flow（结构性放行），这两个相位不运行、不发 gateway:phase:done。
   * 会话管理在场时，收到消息就记下会话代号，再等 recordInbound 收录。新房间等建档落定（记录落盘、建档通知与窗口的场所记录），
   * 各读取方在相位里按记下的字段取。收录交回 false 或收到之后会话删过就放掉，不再跑后续相位、不交给 agent、不回兜底的那句。
   * 每个相位、arrive 与 handleMessage 之前都按记下的代号判（deletedSince），避免触发判定和流控给已删除的会话建状态、排定时器；判的时候
   * 会话管理不在（如它重载的空档）的照常往下走。过了指令相位的同时看随清空放掉、叫停了没有（见 {@link clearing}、{@link abort}）。
   * 没有 source 的入站带上聊天窗口（data.chat），回复策略据它判生效范围。判定、吞噬、开轮与回合结束各行日志据到达序号串起
   * 这一条。处理到此为止时（被相位挡下或吞掉、处理出错、按代号放掉、
   * agent 不在，或交给 agent 的这条落定了：handleMessage 在它所在的一轮结束、它被放掉或丢掉之后才返回）还没标交接完的标上此刻
   * （handedOver；交给了 agent 的由 agent 在交进通道时标）
   */
  async function processInbound(message: IncomingMessage): Promise<void> {
    const { before, place, give, hand } = enqueue(message.sessionId);
    let settle!: () => void;
    const mine: Inflight = { message, done: new Promise(resolve => (settle = resolve)) };
    inflight.add(mine);
    const injected = !!message.source;
    /** 不交给她、要留在历史里的才有（叫停了的，挡下时登记了 keep 的）：收尾时把这一句记进历史 */
    let record: (() => Promise<void>) | undefined;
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
      /** 随清空放掉了（见 {@link clearing}），或叫停了（见 {@link abort}）。只管话：指令不进历史、不开轮，之前到的照样执行 */
      const dropped = () => mine.stoppedAt !== undefined || !inflight.has(mine);
      /** 看到 agent 不在的时刻：等它的时限从这时算，排在前一条后面的那段也算在内。在指令相位里等到了它的，之后再不在时另算 */
      let away: number | undefined;
      /** superseded，或过了指令相位、随清空放掉或叫停了的，记一行并交回 true */
      const stale = (phase: InboundPhase): boolean => {
        if (!superseded() && (phase === INBOUND_PHASE.COMMAND || !dropped())) return false;
        logger.use.debug(
          `[${phase}] 收到之后会话删过、消息历史清空了或叫停了${arrivalTag(message)}，放掉、未触达 agent: session=${message.sessionId} platform=${message.platform}`,
        );
        if (mine.stoppedAt !== undefined) record = () => stow(mine, superseded);
        return true;
      };
      /** 正在走的相位里有谁登记了 keep */
      let keep = false;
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
          give();
          await before?.handed;
          await Promise.all(
            [...inflight].map(({ message: earlier, done }) => !earlier.source && precedes(earlier, message) && done),
          );
          await data.agent?.idle(message.sessionId);
          return !superseded();
        },
        keep: () => {
          keep = true;
        },
      };
      /** 等 agent 在，再等排在这一条前面的话都交给了它：由它登记的指令这时才认得出，也才停得下那些话开的一轮。等不到或会话删过为假 */
      const agentBack = async () => {
        away ??= performance.now();
        do {
          while (!agent.present) if (!(await awaitService(away, () => agent.present))) return false;
          await before?.given;
          await Promise.all([...returned].map(back => precedes(back.message, message) && back.released));
        } while (!agent.present);
        return !superseded();
      };
      const phaseDone = (phase: InboundPhase, reachedEnd: boolean, start: number) => {
        // 挡下的一方登记了留在历史里：等更早的都定了位置再记，历史里照到达的先后
        if (!reachedEnd && keep)
          record = async () => {
            await before?.placed;
            await stow(mine, superseded);
          };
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
      /** 本插件随重载停下过的，走下一个相位之前等宿主都落定、判定的几方都回来。作废了的不等；钩子等不回来的照常往下，走相位时抛错、告警 */
      const steady = async () => {
        away ??= performance.now();
        await awaitService(away, lapsed);
        if (!unsettled()) away = undefined;
      };
      let arrived = false;
      /** 在清的清完、会话没删过、agent 在，才交给它记下 */
      const arrive = async () => {
        // 看到没有在清的与交出在同一拍：隔一拍的话，这中间开始的清空不知道有这一条
        for (let clear = clearOf(message.sessionId); clear; clear = clearOf(message.sessionId)) await clear.done;
        if (superseded() || dropped() || !agent.present) return;
        arrived = true;
        await agent.use.arrive(message);
      };
      for (const phase of PRE_DISPATCH) {
        if (parting()) await steady();
        if (stale(phase)) return;
        if (OWNER_ONLY_SKIPPED.has(phase)) {
          ownerOnly ??= isOwnerOnly(data.message.sessionId);
          if (ownerOnly) continue;
        }
        const t0 = performance.now();
        let reachedEnd: boolean;
        for (;;) {
          const { deliver } = inbound;
          data.unknownCommand = false;
          keep = false;
          reachedEnd = await hooks.use.run(phase, data);
          // 认不出、也没有谁处理掉的指令可能是 agent 登记的，随它停下撤回了：它不在，或这期间换过，等它在了整个相位再走一遍，由那时在的
          // 指令服务认
          if (!reachedEnd || !data.unknownCommand) break;
          if ((deliver && inbound.deliver === deliver) || !(await agentBack())) break;
        }
        phaseDone(phase, reachedEnd, t0);
        if (!reachedEnd) {
          if (phase === INBOUND_PHASE.COMMAND) message.takenAsCommand = true;
          logger.use.debug(
            `[${phase}] 消息被 swallow${arrivalTag(message)}，未触达 agent: session=${message.sessionId} platform=${message.platform} source=${message.source ?? 'platform'}`,
          );
          return;
        }
        // 过了指令相位：等前面的都定了位置、在清的清完，再交给 agent 记下这一条（群里的话一到就进聊天记录），记完再判要不要回。清着时
        // 先记下的会被一起清掉。会话删除之前的一代不记、不再往下走
        if (phase === INBOUND_PHASE.COMMAND) {
          mine.talk = true;
          away = agent.present ? undefined : (away ?? performance.now());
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
      if (parting()) await steady();
      if (stale(INBOUND_PHASE.DISPATCH)) return;

      // 终相：dispatch —— 默认动作为调用 agent
      const t0 = performance.now();
      keep = false;
      const reachedEnd = await hooks.use.run(INBOUND_PHASE.DISPATCH, data, async () => {
        /** agent 停下时交回来过的，等着再交 */
        let back: Returned | undefined;
        const gone = () => stale(INBOUND_PHASE.DISPATCH);
        try {
          for (;;) {
            /** agent 不在，也不等它了：都落定了还没有它，或过了时限。宿主注入的话不在这里等，见 {@link handOver} */
            let settled = false;
            // 判定期间才开始清的：清完再看交不交，后到的跟着等。agent 不一定按着这个会话（清到一半才回来，或清空还在等补写的一步），不等的
            // 话她回了话又被清掉。每等过一步都从头看：记到一半、清到一半它都可能又停下，或回来
            for (;;) {
              for (let clear = clearOf(message.sessionId); clear; clear = clearOf(message.sessionId)) await clear.done;
              if (gone()) return;
              const ahead = aheadOf(message);
              if (!ahead && (agent.present ? arrived : injected || settled)) break;
              settled = false;
              if (ahead) await ahead.released;
              // 过指令相位时 agent 不在、这时回来了：先记下再交，后到的才排在它后面
              else if (agent.present) await arrive();
              else {
                away ??= performance.now();
                settled = !(await awaitService(away, () => agent.present || dropped()));
              }
            }
            // 调了 handleMessage 就算判完（agent 按调用的先后交进通道），不等它返回：它在这条所在的一轮结束之后才返回。留着的注入也
            // 算，后到的不等它；agent 刚回来、还没轮到放行的，在这里先交，它们早于这一条。人说的话等不到 agent 时回兜底的那句
            admit();
            const handled = injected
              ? handOver(mine, gone)
              : agent.present
                ? agent.use.handleMessage(message)
                : replyUnavailable(message);
            hand();
            back?.release();
            if ((await handled) !== 'returned') return;
            back = takeBack(message);
            away = undefined;
          }
        } finally {
          back?.release();
        }
      });
      phaseDone(INBOUND_PHASE.DISPATCH, reachedEnd, t0);
    } catch (err) {
      logger.use.warn(`入站处理异常: ${err}`);
    } finally {
      await record?.();
      inflight.delete(mine);
      hand();
      message.handedOver ??= Date.now();
      processing.getStore()!.arrival = undefined;
      settle();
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
    abort,
    placed: async sessionId => lines.get(sessionId)?.placed,
  };

  provide.use(gateway, service);
}
