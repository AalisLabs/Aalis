import { agent } from '@aalis/api-agent';
import { authority } from '@aalis/api-authority';
import { events } from '@aalis/api-events';
import { flowControl } from '@aalis/api-flow-control';
import { audienceIncludes, gateway, INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { messageArchive } from '@aalis/api-message-archive';
import { persona } from '@aalis/api-persona';
import { fromElsewhere, roomClass, sessionManager } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import {
  archiveSwallowed,
  createBotNames,
  hitsMuteKeyword,
  imageNote,
  isActiveTrigger,
  isAddressed,
  markTriggered,
  type TriggerService,
  trigger,
} from '@aalis/api-trigger';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, lifecycle, logger, optional, ownHostConfig, provide } from '@aalis/core';
import { parseConfig } from '@aalis/schema-config';
import { arrivalTag, type OutgoingMessage } from '@aalis/schema-message';
import { configSchema, normalizeSettings, type TriggerPolicySettings } from './config.js';
import {
  clearSessionIdle,
  type IdleCaps,
  PlatformIdleScheduler,
  restartSessionIdle,
  wakeSessionIdle,
} from './idle-scheduler.js';
import {
  applyScoreDecay,
  calculateScoreIncrement,
  createState,
  getCurrentThreshold,
  sweepStaleStates,
  type TriggerSessionState,
} from './state.js';
import { t } from './texts.js';

// ----- 元数据 -----

// ----- 入口 -----

const uses = {
  logger,
  events,
  hooks,
  lifecycle,
  config,
  provide,
  gateway,
  /** 只看它在不在：不在时闲置到点不开口 */
  agent: optional(agent),
  /**
   * trigger 由本插件自己提供，只能声明成 optional：写 required 会把激活闸架在自己的产出上。
   * 经它判断本插件是不是生效的触发插件（服务胜者）。
   */
  trigger: optional(trigger),
  // 缺席时不设禁言：关键词照样吞掉本条，但不会写入禁言期
  flowControl: optional(flowControl),
  persona: optional(persona),
  // 缺席时被吞掉的消息不进档，判定照常
  messageArchive: optional(messageArchive),
  // 判从别的平台往房间里插话（入口平台与房间的出生平台不同），认出删过、不会再回来的会话（不再给它建状态），判房间类别；缺席时判
  // 不出，按消息自身判，没有删除，房间类别按不是 owner-only
  sessionManager: optional(sessionManager),
  /** 判房间类别时认 owner（与网关同一判法）；缺席时没有人是 owner */
  authority: optional(authority),
  /** 按会话读生效范围与参数；缺席时取插件配置里的值 */
  sessionFields: optional(sessionFields),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-trigger-policy',
  displayName: t('displayName'),
  subsystem: 'scheduler',
  configSchema,
  uses,
  apply: run,
});

function run(caps: Caps): void {
  const { logger, events, hooks, lifecycle, provide, flowControl, messageArchive } = caps;
  const cfg = parseConfig(configSchema, caps.config.use, logger.use);
  const fields = caps.sessionFields.use.fields(configSchema, caps);
  /** 一个会话此刻的参数，每次现读（改了下一条消息起生效）；不给会话时取全局层 */
  const settingsOf = (sessionId?: string, platform?: string): TriggerPolicySettings =>
    normalizeSettings(fields.get(sessionId, { platform }));
  const states = new Map<string, TriggerSessionState>();
  /** 名字表：别名与在用的人设按会话取的名字、昵称；人设读名字出错时只剩别名 */
  const botNames = createBotNames(caps.persona, logger.use, '[trigger]');

  // 本插件在 trigger 服务里的实例：服务选中的是它（条目 id 即本插件的实例 id）时本插件生效，否则对每条消息直接放行、
  // 闲置也不开口
  const self: TriggerService = { label: t('triggerLabel') };
  const selfId = lifecycle.use.id;
  provide.use(trigger, self, { label: self.label });
  const isActive = (): boolean => caps.trigger.list().find(p => p.selected)?.id === selfId;

  /** 删掉会话的状态：session 档的闲置定时器停掉，platform 档也不再挑中它；在途的闲置注入回来时取不到状态，不再重排 */
  function dropState(sessionId: string): void {
    const s = states.get(sessionId);
    if (!s) return;
    clearSessionIdle(s);
    states.delete(sessionId);
  }

  /**
   * 此刻许不许主动往这个会话里开口，不许时交回原因；闲置的两档排定、挑选与注入之前都问这里。不许的三种：
   * - 房间类别是 owner-only（判法与网关相同，子会话取根会话的），它的状态随之删掉：网关对这类会话跳过触发相位，状态是网关还判
   *   不出时（会话管理或 authority 未到位）进来的消息建的；
   * - 不在生效范围内，同入站那一侧；
   * - 一对一的对方被封禁（等级低于 0）：他说的话 authority 在指令相位截下，也不主动找他。
   */
  function idleBarred(sessionId: string, { chat }: TriggerSessionState): string | undefined {
    const authority = caps.authority.present ? caps.authority.use : undefined;
    const lookup = (id: string) => (caps.sessionManager.present ? caps.sessionManager.use.getSession(id) : undefined);
    const isOwner = (platform: string, userId: string) => authority?.isOwner(platform, userId) === true;
    if (roomClass(lookup(sessionId), lookup, isOwner) === 'owner-only') {
      logger.use.debug(`[trigger] 受众只有 owner，不做闲置注入，状态已删: session=${sessionId}`);
      dropState(sessionId);
      return '受众只有 owner';
    }
    if (!audienceIncludes(settingsOf(sessionId, chat.platform).audience, chat.multiParty)) return '不在生效范围内';
    const peer = { platform: chat.platform, userId: chat.targetId };
    if (!chat.multiParty && authority && !authority.meetsLevel([peer], 0)) return '对方被封禁';
    return undefined;
  }

  const idleCaps: IdleCaps = {
    logger: logger.use,
    gateway: caps.gateway,
    agent: caps.agent,
    flowControl,
    isActive,
    settingsOf,
    idleBarred,
  };
  const platformIdle = new PlatformIdleScheduler(idleCaps, cfg.idleTriggerStrategy, states);

  /** 计数与活跃指数清零（禁言与判定放行时） */
  function resetCounters(s: TriggerSessionState): void {
    s.messageCount = 0;
    s.activityScore = 0;
  }

  /** 从此刻起重排这个会话的 session 档 idle（非 session 档时只清定时器）；参数按会话现读 */
  function rescheduleIdle(sessionId: string): void {
    const s = states.get(sessionId);
    if (!s) return;
    restartSessionIdle(idleCaps, s, sessionId, () => rescheduleIdle(sessionId));
  }

  /** 设置变了：各会话的 session 档 idle 按此刻的参数重排 */
  function wakeSessions(): void {
    for (const [sessionId, s] of states) wakeSessionIdle(idleCaps, s, sessionId, () => rescheduleIdle(sessionId));
  }

  /** 记一条真人入站的计数：评分衰减、计数、评分增量、用户交互。衰减按上一条消息的时间算，须在 recordActivity 之前调用 */
  function recordIncoming(s: TriggerSessionState, e: TriggerPolicySettings, userId: string | undefined): void {
    applyScoreDecay(s, e);
    if (userId) s.userInteractions.set(userId, (s.userInteractions.get(userId) ?? 0) + 1);
    s.messageCount++;
    s.activityScore += calculateScoreIncrement(s, e, userId);
  }

  /**
   * 记一次真人活动：最近消息时间、闲置退避复位为 1，并从现在起重排 session 档 idle。
   * 生效范围内的真人消息都算，禁言期内与命中禁言关键词的也算（它们只是不计数）
   */
  function recordActivity(sessionId: string, s: TriggerSessionState): void {
    s.lastMessageTime = Date.now();
    s.idleBackoff = 1;
    rescheduleIdle(sessionId);
  }

  /** 要不要开口：点名直接开口，否则按会话此刻的计数与评分判定 */
  function decide(
    s: TriggerSessionState,
    e: TriggerPolicySettings,
    addressed: boolean,
  ): { speak: boolean; reason: string } {
    if (addressed) return { speak: true, reason: '点名' };
    const threshold = getCurrentThreshold(s, e);
    const fixedOk = s.messageCount >= e.fixedInterval;
    const dynamicOk = s.activityScore >= threshold;
    let speak = false;
    switch (e.intervalMode) {
      case 'fixed':
        speak = fixedOk;
        break;
      case 'dynamic':
        speak = dynamicOk;
        break;
      case 'both':
        speak = fixedOk || dynamicOk;
        break;
    }
    // 让运维一眼看到"还差多少条/多少分会触发"
    const reason = `计数=${s.messageCount}/${e.fixedInterval} 指数=${s.activityScore.toFixed(3)} (阈值=${threshold.toFixed(3)})`;
    return { speak, reason };
  }

  // 启动日志写全局层；按会话设的另在各层
  const global = settingsOf();
  logger.use.info(
    `[trigger] 已启用 (生效范围=${global.audience}, 模式=${global.intervalMode}, 固定间隔=${global.fixedInterval}, ` +
      `阈值=${global.activityScoreLower}~${global.activityScoreUpper}, @提及=${global.triggerOnAt}, ` +
      `别名=${global.triggerNames.length}, mute关键词=${global.muteKeywords.length}, mute时长=${global.muteTimeSeconds}s, ` +
      `idle=${global.idleTriggerScope}/${cfg.idleTriggerStrategy})`,
  );

  // ===== inbound:trigger 相位：要不要开口 =====
  // 由 plugin-gateway 在 inbound:command 之后、inbound:flow 之前触发。放行的消息写好 triggerType，
  // 交给 flow 相位做节流硬闸（immediate 穿透冷却与限速）。判定是同步的：记入站、判定、清零在同一拍做完，
  // 同一会话接连到达的消息按到达顺序逐条判定，放行顺序即到达顺序。
  hooks.use.middleware(INBOUND_PHASE.TRIGGER, async (data, next) => {
    // 不是生效的触发插件：什么都不做（不计数、不识别、不归档），交给生效者或往下走
    if (!isActiveTrigger(data, caps.trigger, selfId)) return next();
    const { message, chat } = data;
    // 内部注入（闲置触发、定时任务、工作流）都带 source（网关不给聊天窗口），跳过策略：不计数、不改 triggerType。
    // 真人消息由平台适配器投递，不设 source。从别的平台往房间里插话（owner 从 WebUI 往群里发）同样直接放行
    if (!chat || fromElsewhere(message, caps.sessionManager)) return next();

    const sessionId = message.sessionId;
    const e = settingsOf(sessionId, message.platform);
    // 不在生效范围内（默认只管多方房间）：直接放行。
    // 必须在 mute 检查之前进行，否则群里的 mute 关键词会泄漏到私聊等不在范围内的会话。
    // 之前在范围内时建的状态随之删掉：不在范围内的话不记活动，留着的话改回来时会把刚还在聊的群当成久没人说话。
    if (!audienceIncludes(e.audience, chat.multiParty)) {
      dropState(sessionId);
      return next();
    }

    const flow = flowControl.present ? flowControl.use : undefined;
    // 范围内的真人消息都是会话活动，禁言期内的也是：会话还没有状态（如平台禁言先于任何消息）就在这里建。删过的会话不建：它的状态
    // 已随删除事件清掉，走到这里的是删除之前已收录、在相位里等过删除开始的旧一代，网关会在之后放掉它
    let s = states.get(sessionId);
    if (!s) {
      if (caps.sessionManager.present && caps.sessionManager.use.isRetired(sessionId)) return next();
      s = createState(chat);
      states.set(sessionId, s);
    }

    // 禁言期：不累计计数，已累计的计数与评分清零（平台禁言只能在这里清：禁言期来消息时）；
    // 也不再识别禁言关键词，避免缩短平台禁言。仍记为真人活动，放行给 flow 相位吞掉并归档。
    if (flow?.isMuted(sessionId)) {
      resetCounters(s);
      recordActivity(sessionId, s);
      return next();
    }

    // 禁言关键词：设置自禁言、计数与评分当场清零，记为真人活动，吞掉本条
    if (hitsMuteKeyword(message, e.muteKeywords)) {
      logger.use.info(`[trigger] mute 关键词命中 → swallow + setMuted(${e.muteTimeSeconds}s): ${sessionId}`);
      flow?.setMuted(sessionId, e.muteTimeSeconds, message.platform);
      resetCounters(s);
      recordActivity(sessionId, s);
      await archiveSwallowed(message, messageArchive, logger.use, '[trigger]');
      return; // swallow
    }

    recordIncoming(s, e, message.userId);
    recordActivity(sessionId, s);

    // 预设了 immediate 的（指令服务的接着走）已定为点名她，不再按正文识别
    const addressed =
      message.triggerType === 'immediate' ||
      (isAddressed(message, botNames(e.triggerNames, message), e) && !flow?.noteCall(message, chat.multiParty));
    const decision = decide(s, e, addressed);
    // 判定日志：不含消息正文，带到达序号与这句的图当时有没有描述（不等识别，判的是这时的样子）
    logger.use.debug(
      `[trigger] 判定${arrivalTag(message)} | session=${sessionId} | speak=${decision.speak} | addressed=${addressed} | reason=${decision.reason}${imageNote(message)}`,
    );
    if (!decision.speak) {
      await archiveSwallowed(message, messageArchive, logger.use, '[trigger]');
      return; // swallow
    }

    // 判定放行即复位：之后若被 flow 相位的冷却/限速吞掉，这次触发作废
    resetCounters(s);
    s.lastTriggerTime = Date.now();
    markTriggered(message, addressed);
    await next();
  });

  // agent 真实回复：记为 bot 开口并重排 session 档 idle。不复位退避——bot 回复闲置提示不算真人活动。
  // 不生效时不记（闲置也不开口）
  events.use.on('outbound:message', (msg: OutgoingMessage) => {
    if (msg.source !== 'agent' || !msg.sessionId || !isActive()) return;
    const s = states.get(msg.sessionId);
    if (!s) return;
    s.lastBotActivityAt = Date.now();
    rescheduleIdle(msg.sessionId);
  });

  // 会话删掉时清掉它的状态
  events.use.on('session:deleted', sessionId => dropState(sessionId));

  // 平台级 idle 启动；设置变了两档都随即按新值重排，会话与场所层的只影响 session 档
  platformIdle.start();
  // 会话设置下线时也发这个事件：它重载的空档里读不到按会话设的值，等它回来再排
  let settingsGone = false;
  events.use.on('session-settings:changed', () => {
    settingsGone = !caps.sessionFields.present;
    if (!settingsGone) wakeSessions();
  });
  caps.document.follow(document =>
    document.watch(() => {
      platformIdle.wake();
      if (!settingsGone) wakeSessions();
    }),
  );

  // 长寿进程下避免 states 无限增长：每天扫描一次，清理 30 天无活动且无 idle 定时器的会话
  const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const sweepTimer = setInterval(() => {
    const cleaned = sweepStaleStates(states, Date.now());
    if (cleaned > 0) logger.use.debug(`[trigger] TTL 清理已淘汰 ${cleaned} 个长期非活跃会话状态`);
  }, SWEEP_INTERVAL_MS);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  lifecycle.use.onDispose(() => {
    clearInterval(sweepTimer);
    platformIdle.stop();
    for (const s of states.values()) clearSessionIdle(s);
    // 清表：session 档闲置注入要等整个 agent 回合，停用时可能还在途；回来时 rescheduleIdle 取不到状态，
    // 不再排定时器（判定是同步的，入站中间件在 await 之后不再读写状态表）
    states.clear();
  });
}
