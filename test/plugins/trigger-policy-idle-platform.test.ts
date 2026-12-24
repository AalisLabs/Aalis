import { App, logger } from '@aalis/core';
import type { IncomingMessage } from '@aalis/schema-message';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowControlService } from '../../packages/api-flow-control/src/index.js';
import {
  clearSessionIdle,
  type IdleCaps,
  PlatformIdleScheduler,
  restartSessionIdle,
} from '../../packages/plugin-trigger-policy/src/idle-scheduler.js';
import { createState, type TriggerSessionState } from '../../packages/plugin-trigger-policy/src/state.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { resolveTriggerPolicySettings } from './trigger-policy-config.js';

// 背景：platform 档 all-quiet 策略在「已达标但无候选」和「根本没有活动记录」两种情形下
// 都把重排间隔压成 1s，形成 1 Hz 死转（每秒一个 timer + 一条 debug）。契约是**每轮之间至少隔
// 一个阈值量级**，一轮只发一条。
// 背景：platform 档挑候选时不看按会话设的参数，单独设了 idleTriggerScope:'off'
// 的会话照样被主动开聊，提示词也恒用全局的那份。参数按会话现读，这里给全局层与各会话的值。
// 背景（BQ）：stop() 只清当前 timer，飞行中的 tick 回来照样 schedule() —— 拆卸后留下僵尸定时器，
// 一直把闲置消息注进已停的插件。契约：stop() 之后任何重排都是空操作。
// 流控状态（禁言/冷却/限速）归 flow-control，调度器只经服务读取；这里用可控的假服务。
// 触发策略是否生效（trigger 服务胜者）也经 caps 读取，这里用可控的开关。

interface FakeFlow {
  muted: Set<string>;
  cooling: Set<string>;
  limited: Set<string>;
}

/** global 是全局层的参数，sessions 是各会话自己设的（会话 id → 值）；调度器按会话现读 */
function setup(global: Record<string, unknown>, sessions: Record<string, Record<string, unknown>> = {}) {
  const app = new App({ logger: silentLogger() });
  const bound = app.bind({ logger });
  const flow: FakeFlow = { muted: new Set(), cooling: new Set(), limited: new Set() };
  const trigger = { active: true };
  const service: FlowControlService = {
    isMuted: sid => flow.muted.has(sid),
    isCoolingDown: sid => flow.cooling.has(sid),
    isRateLimited: sid => flow.limited.has(sid),
    setMuted: () => {},
    noteCall: () => false,
  };
  // gateway 用记录型替身：注入走它的 ingressMessage（与生产同一条路），hold 可卡住注入
  const seen: IncomingMessage[] = [];
  const gw = { hold: async (_msg: IncomingMessage): Promise<void> => {} };
  const caps: IdleCaps = {
    logger: bound.logger.use,
    gateway: fixedRef({
      async ingressMessage(msg: IncomingMessage) {
        seen.push(msg);
        await gw.hold(msg);
      },
    } as never),
    agent: fixedRef({} as never),
    flowControl: fixedRef(service),
    isActive: () => trigger.active,
    settingsOf: sessionId => resolveTriggerPolicySettings({ ...global, ...(sessionId ? sessions[sessionId] : {}) }),
    idleBarred: () => undefined,
  };
  return { app, caps, seen, flow, gw, trigger };
}

const CHAT = { platform: 'onebot', type: 'group', multiParty: true, targetId: '20001' };

/** 造一个「很久没动过」的状态（满足 all-quiet） */
function quietState(minutesAgo = 10): TriggerSessionState {
  const s = createState(CHAT);
  s.lastMessageTime = Date.now() - minutesAgo * 60_000;
  return s;
}

describe('PlatformIdleScheduler：无候选 / 无活动记录时不得 1 Hz 死转', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('候选被禁言挤出后退避到阈值量级，解除禁言也不会在 1s 内开聊', async () => {
    const { app, caps, seen, flow } = setup({
      idleTriggerScope: 'platform',
      idleTriggerMinutes: 1,
    });
    const strategy = 'all-quiet';
    const states = new Map<string, TriggerSessionState>([['S1', quietState()]]);
    flow.muted.add('S1');
    const sched = new PlatformIdleScheduler(caps, strategy, states);
    sched.start();

    // 第一次 tick：静默已达标但唯一候选被禁言 → 无候选
    await vi.advanceTimersByTimeAsync(1_100);
    expect(seen).toHaveLength(0);

    // 解除禁言：修复前 1s 后就会开聊（死转），修复后要等一个阈值量级
    flow.muted.delete('S1');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen, '无候选后应退避，不该 1s 就回来开聊').toHaveLength(0);

    // 退避到期后仍会开聊（只是慢，不是停），且一轮只发一条
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.length, '退避到期应开聊，且一轮只发一条').toBe(1);
    sched.stop();
    await app.stop();
  });

  it('会话无任何活动记录时按整个阈值等，而非立刻开聊', async () => {
    const { app, caps, seen } = setup({
      idleTriggerScope: 'platform',
      idleTriggerMinutes: 1,
    });
    const strategy = 'all-quiet';
    const states = new Map<string, TriggerSessionState>();
    states.set('S1', createState(CHAT)); // lastMessageTime/lastBotActivityAt 全 0
    const sched = new PlatformIdleScheduler(caps, strategy, states);
    sched.start();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen, '无活动记录不等于静默达标').toHaveLength(0);

    await vi.advanceTimersByTimeAsync(55_000);
    expect(seen.length, '阈值到了应开聊，且一轮只发一条').toBe(1);
    sched.stop();
    await app.stop();
  });
});

describe('PlatformIdleScheduler：候选筛选', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('单独关掉闲置触发的会话不被抓来开聊，提示词取该会话的有效配置', async () => {
    const { app, caps, seen } = setup(
      { idleTriggerScope: 'platform', idleTriggerMinutes: 1, idleTriggerPrompt: '全局提示' },
      { 'S-off': { idleTriggerScope: 'off' }, 'S-on': { idleTriggerPrompt: '本会话专属提示' } },
    );
    const strategy = 'all-quiet';
    // 关掉的那个「更久没联系」，修复前必被选中
    const states = new Map<string, TriggerSessionState>([
      ['S-off', quietState(60)],
      ['S-on', quietState(10)],
    ]);

    const sched = new PlatformIdleScheduler(caps, strategy, states);
    sched.start();
    await vi.advanceTimersByTimeAsync(1_100);
    sched.stop();

    expect(seen).toHaveLength(1);
    expect(seen[0].sessionId, 'idleTriggerScope:off 的会话不该被主动开聊').toBe('S-on');
    expect(seen[0].content, '提示词应取候选会话的参数').toBe('本会话专属提示');
    await app.stop();
  });

  it('禁言、冷却、限速中的会话都不当候选', async () => {
    const { app, caps, seen, flow } = setup({
      idleTriggerScope: 'platform',
      idleTriggerMinutes: 1,
    });
    const strategy = 'fixed';
    // 三个过不了流控硬闸的会话都比可选的那个更久没联系
    const states = new Map<string, TriggerSessionState>([
      ['S-muted', quietState(60)],
      ['S-cooling', quietState(50)],
      ['S-limited', quietState(40)],
      ['S-ok', quietState(10)],
    ]);
    flow.muted.add('S-muted');
    flow.cooling.add('S-cooling');
    flow.limited.add('S-limited');

    const sched = new PlatformIdleScheduler(caps, strategy, states);
    sched.start();
    await vi.advanceTimersByTimeAsync(60_500);
    sched.stop();

    expect(seen.map(m => m.sessionId)).toEqual(['S-ok']);
    await app.stop();
  });

  it('agent 对闲置提示沉默时，注入本身记为开口，下一轮轮到其他会话', async () => {
    const { app, caps, seen } = setup({
      idleTriggerScope: 'platform',
      idleTriggerMinutes: 1,
    });
    const strategy = 'fixed';
    const states = new Map<string, TriggerSessionState>([
      ['S-A', quietState(60)],
      ['S-B', quietState(30)],
    ]);

    const sched = new PlatformIdleScheduler(caps, strategy, states);
    sched.start();
    // 没有任何 agent 回复：只有注入本身能刷新活动时间
    await vi.advanceTimersByTimeAsync(60_500);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    sched.stop();

    expect(seen.map(m => m.sessionId)).toEqual(['S-A', 'S-B', 'S-A']);
    expect(states.get('S-A')?.lastBotActivityAt, '注入时刻应记为 bot 开口').toBeGreaterThan(0);
    await app.stop();
  });
});

describe('闲置触发只在触发策略生效时开口', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('platform 档：未生效时到点不注入、不记 bot 开口；重新生效后照常', async () => {
    const { app, caps, seen, trigger } = setup({
      idleTriggerScope: 'platform',
      idleTriggerMinutes: 1,
    });
    const strategy = 'fixed';
    const states = new Map<string, TriggerSessionState>([['S1', quietState()]]);
    trigger.active = false;
    const sched = new PlatformIdleScheduler(caps, strategy, states);
    sched.start();

    await vi.advanceTimersByTimeAsync(60_500);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toHaveLength(0);
    expect(states.get('S1')?.lastBotActivityAt, '没开口不记为 bot 开口').toBe(0);

    trigger.active = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.map(m => m.sessionId)).toEqual(['S1']);
    sched.stop();
    await app.stop();
  });

  it('session 档：未生效时到点跳过、按原退避重排，不记 bot 开口；重新生效后照常', async () => {
    const { app, caps, seen, trigger } = setup({
      idleTriggerScope: 'session',
      idleTriggerStyle: 'exponential',
      idleTriggerMinutes: 1,
      idleTriggerJitter: false,
    });
    const state = quietState();
    const reschedule = () => restartSessionIdle(caps, state, 'S1', reschedule);
    trigger.active = false;
    reschedule();

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toHaveLength(0);
    expect(state.idleBackoff, '没开口不退避').toBe(1);
    expect(state.lastBotActivityAt).toBe(0);
    expect(state.idleTimer, '跳过后仍按原退避重排').not.toBeNull();

    trigger.active = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.map(m => m.sessionId)).toEqual(['S1']);
    expect(state.idleBackoff).toBe(2);
    clearSessionIdle(state);
    await app.stop();
  });
});

describe('PlatformIdleScheduler：配置文档变了随即重排', () => {
  const MINUTE = 60_000;
  let opened: Awaited<ReturnType<typeof open>> | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(async () => {
    opened?.sched.stop();
    await opened?.app.stop();
    opened = undefined;
    vi.useRealTimers();
  });

  /** 开始排一个调度器，一个会话此刻说过话；global 可以就地改，改完调 sched.wake() 就是配置文档变了 */
  function open(strategy: 'all-quiet' | 'fixed', global: Record<string, unknown>) {
    const base = setup(global);
    const states = new Map<string, TriggerSessionState>([['S1', quietState(0)]]);
    const sched = new PlatformIdleScheduler(base.caps, strategy, states);
    const from = Date.now();
    /** 各轮开口的时刻，从开始排起算的分钟 */
    const times: number[] = [];
    base.gw.hold = async () => void times.push((Date.now() - from) / MINUTE);
    sched.start();
    return { ...base, sched, times };
  }

  it.each(['all-quiet', 'fixed'] as const)('%s：分钟数改短按新值，不等旧的到点；改长不照旧的提前', async strategy => {
    const global = { idleTriggerScope: 'platform', idleTriggerMinutes: 28_800 };
    opened = open(strategy, global);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    global.idleTriggerMinutes = 30;
    opened.sched.wake();
    await vi.advanceTimersByTimeAsync(25 * MINUTE);
    expect(opened.times).toEqual([30]);
    global.idleTriggerMinutes = 60;
    opened.sched.wake();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(opened.times).toEqual([30, 90]);
    // 新的到点时刻已经过了：当场开口
    global.idleTriggerMinutes = 2;
    opened.sched.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened.times).toEqual([30, 90, 95]);
  });

  it.each([
    'all-quiet',
    'fixed',
  ] as const)('%s：别处改了配置（值没变）重排多少次，都不推迟也不提前下一轮', async strategy => {
    opened = open(strategy, { idleTriggerScope: 'platform', idleTriggerMinutes: 5 });
    for (let second = 0; second < 20 * 60; second += 7) {
      opened.sched.wake();
      await vi.advanceTimersByTimeAsync(7_000);
    }
    expect(opened.times).toEqual([5, 10, 15, 20]);
  });

  it('没有候选的一轮之后别处改了配置：照样隔一个阈值才有下一轮', async () => {
    opened = open('all-quiet', { idleTriggerScope: 'platform', idleTriggerMinutes: 5 });
    opened.flow.muted.add('S1');
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    opened.flow.muted.delete('S1');
    opened.sched.wake();
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(opened.times).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened.times).toEqual([10]);
  });

  it('fixed 从关闭改成 platform：从打开那一刻起满一个阈值才开口；关上就停', async () => {
    const global = { idleTriggerScope: 'off', idleTriggerMinutes: 5 };
    opened = open('fixed', global);
    await vi.advanceTimersByTimeAsync(12 * MINUTE);
    global.idleTriggerScope = 'platform';
    opened.sched.wake();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(opened.times).toEqual([17]);
    global.idleTriggerScope = 'off';
    opened.sched.wake();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('一轮在途时配置变了：不另排，这一轮结束后从结束时刻起隔一个阈值', async () => {
    opened = open('fixed', { idleTriggerScope: 'platform', idleTriggerMinutes: 5 });
    const { gw, sched, times } = opened;
    const record = gw.hold;
    let release!: () => void;
    gw.hold = async msg => {
      await record(msg);
      await new Promise<void>(resolve => {
        release = resolve;
      });
    };
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    sched.wake();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    release();
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(times).toEqual([5]);
    await vi.advanceTimersByTimeAsync(1);
    expect(times).toEqual([5, 13]);
    release();
  });
});

describe('PlatformIdleScheduler：stop() 之后不再重排', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('tick 飞行中 stop() 后不再重排（无僵尸定时器）', async () => {
    const { app, caps, seen, gw } = setup({
      idleTriggerScope: 'platform',
      idleTriggerMinutes: 1,
    });
    let release!: () => void;
    const inFlight = new Promise<void>(r => {
      release = r;
    });
    gw.hold = () => inFlight; // 卡住注入，制造「tick 飞行中」的窗口
    const strategy = 'all-quiet';
    const states = new Map<string, TriggerSessionState>([['S1', quietState()]]);
    const sched = new PlatformIdleScheduler(caps, strategy, states);
    sched.start();

    await vi.advanceTimersByTimeAsync(1_100);
    expect(seen, 'tick 应已进入注入并卡住').toHaveLength(1);

    sched.stop();
    expect(vi.getTimerCount(), 'stop() 应清掉当前定时器').toBe(0);

    release();
    await vi.advanceTimersByTimeAsync(0); // 让飞行中的 tick 收尾
    expect(vi.getTimerCount(), 'stop() 后飞行中的 tick 不得再排新定时器').toBe(0);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(seen, 'stop() 后不该再有新一轮').toHaveLength(1);
    await app.stop();
  });
});
