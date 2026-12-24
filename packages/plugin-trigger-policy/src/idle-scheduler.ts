// ----- 闲置触发调度器 -----
//
// session 范围：每会话一个 setTimeout，触发时合成 system 提示注入 gateway。
// platform 范围：跨平台一个 tick，挑"最久未联系"的 session 主动开聊。
// 参数不在这里存：每次排定时器与到点时都现读，改了随即重排；platform 范围的开关与间隔取全局层。
// 到点时本插件不是生效的触发插件（trigger 服务胜者），或 agent 不在，就不开口：不注入，也不记为 bot 开口。agent 不在时网关会把
// 注入留到它回来，那时开口已经过时，本插件其间又重载过的还会攒出几条。
// 此刻不许开口的会话（受众只有 owner、不在生效范围内、一对一的对方被封禁）两档都不排、不挑、不注入。

import type { AgentService } from '@aalis/api-agent';
import type { FlowControlService } from '@aalis/api-flow-control';
import type { GatewayService } from '@aalis/api-gateway';
import type { Logger, ServiceSelection } from '@aalis/core';
import type { IncomingMessage } from '@aalis/schema-message';
import type { TriggerPolicyConfig, TriggerPolicySettings } from './config.js';
import { lastActivityOf, type TriggerSessionState } from './state.js';

/** 调度器用到的能力：日志、网关、agent（只看在不在）与流控闸门（只读当前提供者）、本插件此刻是否生效，按会话现读参数，以及会话此刻许不许开口 */
export interface IdleCaps {
  logger: Logger;
  gateway: Pick<ServiceSelection<GatewayService>, 'present' | 'use'>;
  agent: Pick<ServiceSelection<AgentService>, 'present'>;
  flowControl: Pick<ServiceSelection<FlowControlService>, 'present' | 'use'>;
  isActive(): boolean;
  /** 一个会话此刻的参数；不给会话时取全局层 */
  settingsOf(sessionId?: string, platform?: string): TriggerPolicySettings;
  /** 此刻不许主动往这个会话里开口时交回原因 */
  idleBarred(sessionId: string, state: TriggerSessionState): string | undefined;
}

/** 闲置间隔的下限，两档同一个 */
const IDLE_MIN_MS = 60_000;

const DEFAULT_PROMPT =
  '当前会话已长时间无消息，请根据人设主动开启一个轻松的话题或问候。不要提及「系统提示」或表明你是被触发发言的。';

function buildIdleMessage(sessionId: string, platform: string, prompt: string): IncomingMessage {
  return {
    content: prompt?.trim() ? prompt : DEFAULT_PROMPT,
    sessionId,
    platform,
    source: 'idle-trigger',
    triggerType: 'idle',
  };
}

/**
 * 经 gateway 注入，走完整入站相位链。gateway 是本插件的必需依赖，只在它丢失到本插件被拿下之间可能短暂缺席；
 * 那时 inbound:message 同样无人消费（消费方就是 gateway 插件），这次注入只记一条 debug 放弃
 */
async function injectIdle(caps: IdleCaps, msg: IncomingMessage): Promise<void> {
  if (!caps.gateway.present) {
    caps.logger.debug(`[trigger] 空闲触发放弃（gateway 缺席）: session=${msg.sessionId}`);
    return;
  }
  const gateway = caps.gateway.use;
  await gateway.ingressMessage(msg);
}

// ===== session 范围调度 =====

/** 会话里有人说话、bot 开口之后：从此刻起算，重排 */
export function restartSessionIdle(
  caps: IdleCaps,
  state: TriggerSessionState,
  sessionId: string,
  restart: () => void,
): void {
  state.idleSince = Date.now();
  state.idleJitter = 0.1 * (Math.random() * 2 - 1);
  scheduleSessionIdle(caps, state, sessionId, restart);
}

/** 设置变了（改的不一定是闲置触发的）：按此刻的参数重排，没在排的从此刻起算 */
export function wakeSessionIdle(
  caps: IdleCaps,
  state: TriggerSessionState,
  sessionId: string,
  restart: () => void,
): void {
  if (state.idleTimer) scheduleSessionIdle(caps, state, sessionId, restart);
  else restart();
}

/** 每次从起算的时刻算，所以重排多少次都是同一时刻，已经过了的当即到点。上一次到点的还没说完时不排，说完自会重排 */
function scheduleSessionIdle(caps: IdleCaps, state: TriggerSessionState, sessionId: string, restart: () => void): void {
  clearSessionIdle(state);
  if (state.idleSpeaking) return;
  const cfg = caps.settingsOf(sessionId, state.chat.platform);
  if (cfg.idleTriggerScope !== 'session') return;
  if (cfg.idleTriggerMinutes <= 0) return;
  if (caps.idleBarred(sessionId, state)) return;

  let delayMs: number;
  if (cfg.idleTriggerStyle === 'exponential') {
    delayMs = Math.min(cfg.idleTriggerMinutes * state.idleBackoff * 60 * 1000, cfg.idleTriggerMaxMinutes * 60 * 1000);
  } else {
    delayMs = cfg.idleTriggerMinutes * 60 * 1000;
  }
  if (cfg.idleTriggerJitter) delayMs += delayMs * state.idleJitter;
  delayMs = Math.max(IDLE_MIN_MS, delayMs);

  state.idleTimer = setTimeout(
    async () => {
      state.idleSpeaking = true;
      try {
        // 排着的时候变成不许开口的，本插件不生效、agent 不在、或禁言期（flow 相位也会吞，这里省掉一次注入）的，都跳过本次并按原退避重排
        const skip =
          caps.idleBarred(sessionId, state) ??
          (!caps.isActive()
            ? '触发策略未生效'
            : !caps.agent.present
              ? 'agent 不在'
              : (caps.flowControl.present ? caps.flowControl.use.isMuted(sessionId) : undefined)
                ? '禁言中'
                : '');
        if (skip) {
          caps.logger.debug(`[trigger] 空闲触发跳过（${skip}）: session=${sessionId}`);
          return;
        }
        caps.logger.info(`[trigger] 空闲触发: session=${sessionId} (退避 x${state.idleBackoff})`);
        if (cfg.idleTriggerStyle === 'exponential') {
          state.idleBackoff = Math.min(state.idleBackoff * 2, 64);
        }
        state.lastBotActivityAt = Date.now();
        await injectIdle(caps, buildIdleMessage(sessionId, state.chat.platform, cfg.idleTriggerPrompt));
      } catch (err) {
        caps.logger.warn(`空闲触发执行失败: ${err}`);
      } finally {
        state.idleSpeaking = false;
        restart();
      }
    },
    Math.max(0, state.idleSince + delayMs - Date.now()),
  );

  caps.logger.debug(`[trigger] 空闲触发已调度: session=${sessionId}, 静默 ${Math.round(delayMs / 60_000)} 分钟后`);
}

export function clearSessionIdle(state: TriggerSessionState): void {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
}

// ===== platform 范围调度 =====

export class PlatformIdleScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  /** stop() 之后不再重排——tick 回调可能已在飞行中，回来时要认这面旗，否则留下僵尸定时器 */
  private stopped = true;
  /** 开始排的时刻（启动，或从关闭改成 platform）：fixed 从它起算第一轮，all-quiet 无任何活动记录时拿它当「最后一次活动」 */
  private startedAt = 0;
  /** 上一轮跑完的时刻，还没跑过时为 0 */
  private lastRoundAt = 0;

  constructor(
    private readonly caps: IdleCaps,
    private readonly strategy: TriggerPolicyConfig['idleTriggerStrategy'],
    private readonly states: Map<string, TriggerSessionState>,
  ) {}

  start(): void {
    this.stopped = false;
    this.startedAt = Date.now();
    this.schedule();
  }

  /** 宿主配置文档变了（改的不一定是本插件的值）：按此刻的全局值重排；一轮正在跑的，跑完自会重排 */
  wake(): void {
    if (this.running) return;
    if (!this.timer) this.startedAt = Date.now();
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * 下一轮的时刻：离上一轮满一个阈值（没有候选、没发出去的一轮也算，否则静默达标之后会一轮接一轮地空转），all-quiet 另要全部会话
   * 静默满一个阈值。每次从头算，所以重排多少次都是同一时刻
   */
  private nextRoundAt(thresholdMs: number): number {
    let since = 0;
    if (this.strategy === 'all-quiet') for (const s of this.states.values()) since = Math.max(since, lastActivityOf(s));
    return Math.max(this.lastRoundAt, since || this.startedAt) + thresholdMs;
  }

  /** 选一个最适合主动开聊的会话（带该会话的有效提示词） */
  private pickTarget(): { sessionId: string; state: TriggerSessionState; lastActivity: number; prompt: string } | null {
    const flow = this.caps.flowControl.present ? this.caps.flowControl.use : undefined;
    let best: { sessionId: string; state: TriggerSessionState; lastActivity: number; prompt: string } | null = null;
    for (const [sid, s] of this.states) {
      // 受众只有 owner 的随之删掉状态：遍历中删掉当前这一项不影响往下走
      if (this.caps.idleBarred(sid, s)) continue;
      // 禁言会话选了也会被 flow 相位吞掉；冷却对闲置注入只在这里把关（flow 相位对内部注入不查冷却），限速在 flow 相位（生效范围内）还会再查一次
      if (flow?.isMuted(sid) || flow?.isCoolingDown(sid) || flow?.isRateLimited(sid)) continue;
      const e = this.caps.settingsOf(sid, s.chat.platform);
      // 按会话单独关掉（'off'）或改成 session 档的会话不能被 platform 档抓来开聊
      if (e.idleTriggerScope !== 'platform') continue;
      const lastActivity = lastActivityOf(s);
      if (!best || lastActivity < best.lastActivity) {
        best = { sessionId: sid, state: s, lastActivity, prompt: e.idleTriggerPrompt };
      }
    }
    return best;
  }

  /** 跑一次 tick（发没发出去都不影响重排间隔，故无返回值） */
  private async runOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (!this.caps.isActive()) {
        this.caps.logger.debug('[trigger] platform idle tick: 触发策略未生效，跳过');
        return;
      }
      if (!this.caps.agent.present) {
        this.caps.logger.debug('[trigger] platform idle tick: agent 不在，跳过');
        return;
      }
      const target = this.pickTarget();
      if (!target) {
        this.caps.logger.debug('[trigger] platform idle tick: 无可发送候选，跳过');
        return;
      }
      this.caps.logger.info(
        `[trigger] platform idle tick: 主动开聊 → ${target.sessionId} ` +
          `(idle=${Math.round((Date.now() - target.lastActivity) / 60_000)}min)`,
      );
      // 注入即记为 bot 开口：agent 对闲置提示沉默时，下一轮也不会再挑中同一会话
      target.state.lastBotActivityAt = Date.now();
      await injectIdle(this.caps, buildIdleMessage(target.sessionId, target.state.chat.platform, target.prompt));
    } catch (err) {
      this.caps.logger.warn(`[trigger] platform idle tick 失败: ${err}`);
    } finally {
      this.running = false;
      this.lastRoundAt = Date.now();
    }
  }

  /** 排下一轮，已在排的先撤掉 */
  private schedule(): void {
    if (this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // 开关与间隔取全局层，每次排时现读
    const global = this.caps.settingsOf();
    if (global.idleTriggerScope !== 'platform') return;
    if (global.idleTriggerMinutes <= 0) return;

    const thresholdMs = Math.max(IDLE_MIN_MS, global.idleTriggerMinutes * 60_000);
    const waitMs = () => this.nextRoundAt(thresholdMs) - Date.now();
    this.timer = setTimeout(
      async () => {
        this.timer = null;
        // 等的时候又有会话说过话的，还没静默满，接着等
        if (waitMs() <= 0) await this.runOnce();
        this.schedule();
      },
      Math.max(0, waitMs()),
    );
  }
}
