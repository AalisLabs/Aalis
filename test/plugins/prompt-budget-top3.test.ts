import { afterEach, describe, expect, it } from 'vitest';
import type { TokenUsageEvent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import {
  ACCESS_UNKNOWN,
  type AccessVerdict,
  type SessionManagerService,
  sessionManager,
} from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import promptBudget from '../../packages/plugin-prompt-budget/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { formatTimeLabel } from '../../packages/schema-message/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// prompt_budget_info 的 top3 与 advice：
//   - breakdown 里的 injectors 是 Record 而非 token 数，混进排序会让比较器返回 NaN，
//     排序结果按规范属未定义行为。本用例用生产量级的 breakdown 钉住"top3 恒等于真实
//     数值桶前三、tokens 恒为有限数"这条不变量——去掉数值过滤后，V8 实测会把最大桶
//     history(20000) 挤出前三，排序结果确实是错的。
//   - advice 不得再指模型去调全仓不存在的 memory.compress，也不得写死压缩阈值数字。
// 查别的会话的按会话管理的跨会话规则判（accessOf），拒了回原因，不交用量；查自己这个会话一直可以。
// ════════════════════════════════════════════════════════════

const usage: TokenUsageEvent = {
  sessionId: 'zz-budget',
  platform: 'test',
  contextWindow: 32_000,
  maxTokens: 4096,
  tokenBudget: 27_904,
  used: 27_000,
  usageRatio: 0.9,
  trimmed: false,
  untrimmedHistory: 23_000,
  reply: 0,
  historyMessages: 0,
  historyLimit: 0,
  breakdown: {
    system: 5000,
    persona: 2500,
    memorySummary: 1200,
    memoryVector: 800,
    skills: 400,
    platform: 100,
    systemOther: 0,
    injectors: {},
    history: 20_000,
    toolResults: 3000,
    toolDefs: 1500,
    reservedForReply: 4096,
  },
  parts: [],
};

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 起工具插件与本插件，发一次 usage；query 在会话 from 里按 args 调一次工具。canAccess 是会话管理的规则，没给时没有会话管理 */
async function start(canAccess?: SessionManagerService['canAccess']) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  provideEvents(app);
  if (canAccess) app.bind({ provide }).provide.use(sessionManager, { canAccess } as SessionManagerService);
  // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(toolsPlugin, {});
  await app.plugins.register(promptBudget, {});
  // 激活闸会把依赖不全的插件停在 pending 而不报错，那时工具不存在、事件也没人听——当场点名，
  // 免得后面的报错落在 registry.execute 上、指不出真正的原因
  for (const name of [toolsPlugin.name, promptBudget.name]) {
    const state = app.plugins.getPlugin(name)?.state;
    if (state !== 'active') throw new Error(`${name} 未激活（state=${state}）`);
  }
  const host = app.bind({ services, events });
  const registry = host.services.use.get(tools)!;
  const query = async (args: Record<string, unknown> = {}, from = usage.sessionId) => {
    const request = toolRequest({ sessionId: from, platform: 'test' });
    return JSON.parse((await registry.execute('prompt_budget_info', args, request)).content) as {
      tag: string;
      used: number;
      top3: Array<{ name: string; tokens: number }>;
      advice: string;
      observedAt: string;
      ageMs: number;
    };
  };
  await host.events.use.emit('token:usage', usage);
  return { host, query };
}

describe('prompt_budget_info 的 top3 与 advice', () => {
  it('top3 只含数值桶且等于真实前三；advice 不再教模型调 memory.compress', async () => {
    const { host, query } = await start();
    const payload = await query();

    // 0.75 落在 WARN 支路：这条支路与 CRITICAL 共用同一句 compressionNote，别漏改
    await host.events.use.emit('token:usage', { ...usage, usageRatio: 0.75 });
    const warn = await query();

    expect(payload.top3.map(b => b.name)).toEqual(['history', 'system', 'reservedForReply']);
    expect(payload.top3.every(b => Number.isFinite(b.tokens))).toBe(true);
    expect(payload.advice).not.toContain('memory.compress');
    expect(payload.advice, 'advice 不得写死压缩阈值').not.toContain('0.7');

    expect(warn.tag).toBe('WARN');
    expect(warn.advice, 'WARN 支路也要讲清压缩不归模型管').toContain('历史压缩不由模型发起');
    expect(warn.advice).not.toContain('memory.compress');
    expect(warn.advice, 'advice 不得写死压缩阈值').not.toContain('0.7');
  });
});

it('prompt_budget_info 的记录时刻写本地时间，过了多久看 ageMs', async () => {
  const { query } = await start();
  const { observedAt, ageMs } = await query();
  const now = Date.now();
  // 跨分钟的那一刻两处取的当前时刻可能差一分钟
  expect([now, now - 60_000].map(at => formatTimeLabel(at, now))).toContain(observedAt);
  expect(ageMs).toBeGreaterThanOrEqual(0);
});

describe('prompt_budget_info 查哪个会话', () => {
  const OTHER = 'zz-other';
  const IN: AccessVerdict = { ok: true, inRange: true, passive: true };
  const OUT: AccessVerdict = { ok: true, inRange: false, passive: false };

  it('查自己这个会话：会话管理不在时照样给，写不写自己的 id 都一样', async () => {
    const { query } = await start();
    expect((await query()).used).toBe(usage.used);
    expect((await query({ sessionId: usage.sessionId })).used).toBe(usage.used);
  });

  it('查别的会话按会话管理的规则读的一项判：在范围内的给；范围外的要人批、判不出来历的拒，都只回原因，不交用量', async () => {
    const asked: unknown[][] = [];
    const verdicts: AccessVerdict[] = [IN, OUT, { ok: false, reason: ACCESS_UNKNOWN }];
    const { query } = await start((...args) => {
      asked.push(args);
      return verdicts.shift() as AccessVerdict;
    });
    expect((await query({ sessionId: usage.sessionId }, OTHER)).used).toBe(usage.used);
    // 没装权限插件：要人批的一律拒绝
    expect(await query({ sessionId: usage.sessionId }, OTHER)).toEqual({
      error: expect.stringContaining('需要权限校验或确认'),
    });
    expect(await query({ sessionId: usage.sessionId }, OTHER)).toEqual({ error: toSource(ACCESS_UNKNOWN) });
    expect(asked).toEqual(Array(3).fill([OTHER, usage.sessionId, 'read']));
  });

  it('会话管理不在时别的会话判不出，拒', async () => {
    const { query } = await start();
    expect(await query({ sessionId: usage.sessionId }, OTHER)).toEqual({ error: toSource(ACCESS_UNKNOWN) });
  });
});
