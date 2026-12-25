import { agent as agentService } from '@aalis/api-agent';
import { authority } from '@aalis/api-authority';
import { commands } from '@aalis/api-commands';
import { events } from '@aalis/api-events';
import type { GatewayService, InboundPhase, InboundPhaseData } from '@aalis/api-gateway';
import { chatScopeOf, gateway, INBOUND_PHASE, INBOUND_PHASE_ORDER } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { i18n, localizeFor } from '@aalis/api-i18n';
import { messageArchive } from '@aalis/api-message-archive';
import { getPlatformAdapters, platform, sessionTypesOf } from '@aalis/api-platform';
import { roomClass, sessionManager } from '@aalis/api-session-manager';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, definePlugin, lifecycle, logger, optional, pluginsService, provide } from '@aalis/core';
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

// 可选的几项缺席时：agent 不在，人说的话回一句、注入的只记进历史；指令服务不在，指令当普通的话；会话管理不在，不收录、判不出
// 会话删没删与房间类别；authority 不在，没有人是 owner；平台服务不在，聊天窗口按没声明类型算；i18n 不在，出站的文字对象按原文；
// 存档不在，不用她回的话与没有适配器接手的投递失败都不记。plugins 用来看宿主里有没有插件在关或在起
const uses = {
  events,
  hooks,
  lifecycle,
  logger,
  provide,
  plugins: pluginsService,
  agent: optional(agentService),
  commands: optional(commands),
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
/** 宿主里有插件在关或在起时，到的话至多等它们这么久；agent 在的时候不必为别的插件（如连不上外部服务的）等满 */
const AWAIT_MS = 30_000;
const AWAIT_WITH_AGENT_MS = 5_000;

/** 一条入站在它的会话里排的位置 */
interface InLine {
  /** 本条与前面各条都定了位置：记进了聊天记录，或不记（指令、被挡下、放掉） */
  placed: Promise<void>;
  /** 本条与前面各条都判完了：被挡下、放掉，或交给了 agent */
  handed: Promise<void>;
  /** handed 已落定（只给日志） */
  settled?: boolean;
}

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
  plugins,
  agent,
  commands,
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

  // ----- 入站的先后 -----

  /** 到达序号记到几：给日志关联同一条入站 */
  let arrivals = 0;
  /** 会话 id → 这个会话最后排进来、还没判完的一条 */
  const lines = new Map<string, InLine>();

  /** 排进会话的队，交回前一条，与本条定下位置（place）、判完（hand）时各调的一个 */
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

  // ----- 等宿主落定 -----

  /** 此刻在关、在起的插件 */
  const moving = () =>
    plugins.use
      .getStatus()
      .filter(({ state }) => state === 'activating' || state === 'deactivating')
      .map(({ instanceId }) => instanceId);
  /** 宿主从什么时候起一直有插件在关或在起（performance.now 的读数）；都落定着时没有 */
  let movingSince: number | undefined;
  /** 在等的各条，宿主动一下叫一次 */
  const waiting = new Set<() => void>();
  const wake = () => {
    for (const look of waiting) look();
  };
  plugins.use.watch(() => {
    movingSince = moving().length > 0 ? (movingSince ?? performance.now()) : undefined;
    wake();
  });
  lifecycle.use.signal.addEventListener('abort', wake);

  /**
   * 宿主里有插件在关或在起时等它们都落定：封禁、触发、流控、指令的登记方与 agent 都可能在其中，不在的时候往下走就少了它那一道。
   * 从这一段开始算起至多 {@link AWAIT_MS}（agent 在时 {@link AWAIT_WITH_AGENT_MS}），到时照常往下走：一直起不来的插件不该让所有会话都答不了话。本次激活开始关时不再等
   */
  async function hostSettled(message: IncomingMessage): Promise<void> {
    for (let waited = false; !lifecycle.use.signal.aborted; waited = true) {
      // 重载的那个关完与再起之间隔一拍：看着都落定了，再过一拍还是才算
      if (moving().length === 0) await Promise.resolve();
      const names = moving();
      if (names.length === 0) return;
      movingSince ??= performance.now();
      const limit = agent.present ? AWAIT_WITH_AGENT_MS : AWAIT_MS;
      const left = movingSince + limit - performance.now();
      if (left <= 0) {
        if (waited)
          logger.use.warn(`等了 ${limit / 1000} 秒还没落定，照常往下走${arrivalTag(message)}: ${names.join('、')}`);
        return;
      }
      if (!waited) logger.use.info(`有插件在关或在起，这一条先等着${arrivalTag(message)}: ${names.join('、')}`);
      await new Promise<void>(resolve => {
        const look = () => {
          clearTimeout(timer);
          waiting.delete(look);
          resolve();
        };
        const timer = setTimeout(look, left);
        waiting.add(look);
      });
    }
  }

  // ----- 入站 -----

  /** 各会话里 agent 停下时还没轮到、交了回来的最后一条：等 agent 回来再交这一条，前面的定稿在历史里，一轮一起答 */
  const left = new Map<string, IncomingMessage>();

  /** 不交给 agent 的一条记进历史；写不进的告警 */
  async function record(message: IncomingMessage): Promise<void> {
    if (!messageArchive.present) return;
    try {
      await messageArchive.use.archiveIncoming(message);
    } catch (err) {
      logger.use.warn(`没能记进历史${arrivalTag(message)}: session=${message.sessionId}`, err);
    }
  }

  /** agent 不在：人说的回一句，内部注入的（带 source）只记进历史，不往会话里发 */
  async function unanswered(message: IncomingMessage): Promise<void> {
    logger.use.warn(
      `agent 不在，这一条没有处理${arrivalTag(message)}: session=${message.sessionId} source=${message.source ?? 'platform'}`,
    );
    if (message.source) return record(message);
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
   * 收下一条入站，依次走四个相位（见 api-gateway 的 INBOUND_PHASE）；任一相位没走到底、或当指令执行掉了，就到此为止。这一条落定
   * （所在的一轮结束、被放掉或在相位里被挡下）时返回。
   *
   * 同一个会话里的先后：记进聊天记录等前一条的 placed，交给 agent 等前一条的 handed。前一条还在判定（模型触发要几秒）时，后到的照样
   * 记、照样判，交给 agent 的次序仍与聊天记录一致。指令不进聊天记录，认出来就定下位置；排队的等前面的都判完、agent 那里这个会话空了
   * 再执行，执行完之前后到的不交给 agent。别的会话不等。
   */
  async function ingress(message: IncomingMessage): Promise<void> {
    const { sessionId } = message;
    message.arrival = ++arrivals;
    message.receivedAt = Date.now();
    const where = `session=${sessionId} platform=${message.platform} source=${message.source ?? 'platform'}`;
    const { before, place, hand } = enqueue(sessionId);
    try {
      logger.use.debug(`排进会话的队${arrivalTag(message)}: session=${sessionId}`);
      const session = () => (sessionManager.present ? sessionManager.use.getSession(sessionId) : undefined);
      const known = session() !== undefined;
      if (sessionManager.present && !(await sessionManager.use.recordInbound(message))) {
        logger.use.debug(`会话管理不收这一条（会话删了，或建档没能落盘），放掉${arrivalTag(message)}: ${where}`);
        return;
      }
      /** 收下之后会话删了：不再记、不再判、不再开轮。新建的房间收录之后才取得到，删了的由会话管理认 */
      const gone = () => sessionManager.present && !session() && (known || sessionManager.use.isRetired(sessionId));
      /** 记进了聊天记录，随后清掉了：再往下走的话，它开的一轮会把它写回去 */
      const cleared = () => (message.recordedAt ?? Infinity) < (session()?.historyClearedAt ?? 0);
      /** 不能再往下走了，写一行日志。网关在关时钩子上的登记也在撤，接着走的话封禁、触发与流控那几道就没人守：话只记进历史 */
      const over = (phase: InboundPhase) => {
        if (gone() || cleared())
          logger.use.debug(`[${phase}] 会话删了，或它随消息历史清掉了，放掉${arrivalTag(message)}: ${where}`);
        else if (lifecycle.use.signal.aborted) {
          logger.use.warn(`[${phase}] 网关在关，这一条不再处理${arrivalTag(message)}: ${where}`);
          if (!commands.present || commands.use.recognize(message) === 'talk') void record(message);
        } else return false;
        return true;
      };
      let keep = false;
      const data: InboundPhaseData = {
        message,
        metadata: {},
        get agent() {
          return agent.present ? agent.use : undefined;
        },
        chat: chatOf(message),
        keep: () => {
          keep = true;
        },
      };
      /** 指令相位没有谁挡下：是指令的执行掉。没有指令服务时都当普通的话 */
      const runCommand = async () => {
        const kind = commands.present ? commands.use.recognize(message) : 'talk';
        if (kind === 'talk') return;
        place();
        if (kind === 'queued') {
          await before?.handed;
          await data.agent?.idle(sessionId);
          await hostSettled(message);
        }
        if (over(INBOUND_PHASE.COMMAND) || (await commands.use.execute(message))) message.takenAsCommand = true;
      };
      const handToAgent = async () => {
        if (over(INBOUND_PHASE.DISPATCH)) return;
        // 调了 handleMessage 就算判完（agent 按调用的先后交进通道），不等它返回：它在这条所在的一轮结束之后才返回
        const answered = agent.present ? agent.use.handleMessage(message) : unanswered(message);
        hand();
        if ((await answered) !== 'returned') return;
        left.set(sessionId, message);
        await hostSettled(message);
        const last = left.get(sessionId) === message;
        if (last) left.delete(sessionId);
        if (over(INBOUND_PHASE.DISPATCH)) return;
        if (last && agent.present) await agent.use.handleMessage(message);
        else await record(message);
      };
      const actions: Partial<Record<InboundPhase, () => Promise<void>>> = {
        [INBOUND_PHASE.COMMAND]: runCommand,
        [INBOUND_PHASE.DISPATCH]: handToAgent,
      };
      let ownerOnly: boolean | undefined;
      for (const phase of INBOUND_PHASE_ORDER) {
        if (phase === INBOUND_PHASE.DISPATCH) {
          if (before && !before.settled)
            logger.use.debug(`[${phase}] 判完了，等前面的话${arrivalTag(message)}: session=${sessionId}`);
          await before?.handed;
        }
        await hostSettled(message);
        if (over(phase)) return;
        if (OWNER_ONLY_SKIPPED.has(phase)) {
          ownerOnly ??= isOwnerOnly(sessionId);
          if (ownerOnly) continue;
        }
        keep = false;
        const start = performance.now();
        const passed = await hooks.use.run(phase, data, actions[phase]);
        if (!passed && phase === INBOUND_PHASE.COMMAND) message.takenAsCommand = true;
        const reachedEnd = passed && !message.takenAsCommand;
        events.use.emit('gateway:phase:done', {
          phase,
          reachedEnd,
          durationMs: performance.now() - start,
          sessionId,
          platform: message.platform,
        });
        if (!reachedEnd) {
          logger.use.debug(`[${phase}] 消息被 swallow${arrivalTag(message)}，未触达 agent: ${where}`);
          if (!passed && keep) {
            await before?.placed;
            await hostSettled(message); // 存档可能在重载
            if (!gone()) await record(message);
          }
          return;
        }
        if (phase === INBOUND_PHASE.COMMAND) {
          // 群里的话在判要不要回之前先记进聊天记录
          await before?.placed;
          if (!gone()) await data.agent?.arrive(message);
          if (message.recordedAt !== undefined) place();
        }
      }
    } catch (err) {
      logger.use.warn(`入站处理异常: ${err}`);
    } finally {
      hand();
      message.handedOver ??= Date.now();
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
    abort: () => false,
    placed: async sessionId => lines.get(sessionId)?.placed,
  };

  provide.use(gateway, service);
}
