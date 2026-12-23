import { describe, expect, it } from 'vitest';
import { type PersonaService, persona } from '../../packages/api-persona/src/index.js';
import {
  applyScoreDecay,
  calculateScoreIncrement,
  createState,
  getCurrentThreshold,
  SESSION_TTL_MS,
  sweepStaleStates,
} from '../../packages/plugin-trigger-policy/src/state.js';
import { defaultTriggerPolicySettings, resolveTriggerPolicySettings } from './trigger-policy-config.js';

describe('trigger-policy 按会话的参数（全局层）', () => {
  it('resolve 默认值', () => {
    const c = resolveTriggerPolicySettings({});
    expect(c.intervalMode).toBe(defaultTriggerPolicySettings.intervalMode);
    expect(c.triggerOnAt).toBe(true);
  });

  it('评分与闲置触发字段（自 flow-control 迁入）字段名与默认值不变', () => {
    const c = resolveTriggerPolicySettings({});
    expect(c).toMatchObject({
      fixedInterval: 5,
      activityScoreLower: 0.3,
      activityScoreUpper: 0.85,
      activityDecayMinutes: 10,
      scoreDecayMinutes: 0,
      idleTriggerScope: 'off',
      idleTriggerMinutes: 180,
      idleTriggerStyle: 'exponential',
      idleTriggerMaxMinutes: 1440,
      idleTriggerJitter: true,
      idleTriggerPrompt: '',
    });
    const set = resolveTriggerPolicySettings({
      fixedInterval: 100,
      scoreDecayMinutes: 10,
      idleTriggerScope: 'session',
    });
    expect(set).toMatchObject({ fixedInterval: 100, scoreDecayMinutes: 10, idleTriggerScope: 'session' });
  });

  it('resolve 逗号分隔 triggerNames', () => {
    const c = resolveTriggerPolicySettings({ triggerNames: 'aalis, alice\nbob' });
    expect(c.triggerNames).toEqual(['aalis', 'alice', 'bob']);
  });

  it('resolve 逗号分隔 muteKeywords', () => {
    const c = resolveTriggerPolicySettings({ muteKeywords: '闭嘴,别说话' });
    expect(c.muteKeywords).toEqual(['闭嘴', '别说话']);
  });

  it('别名与禁言关键词的全角逗号、顿号也算分隔', () => {
    expect(
      resolveTriggerPolicySettings({ triggerNames: '小艾，艾艾、阿艾', muteKeywords: '闭嘴， 安静、停,别说' }),
    ).toMatchObject({
      triggerNames: ['小艾', '艾艾', '阿艾'],
      muteKeywords: ['闭嘴', '安静', '停', '别说'],
    });
  });

  it('生效范围默认只管多方房间；不认识的取值回退默认', () => {
    expect(resolveTriggerPolicySettings({}).audience).toBe('multiParty');
    expect(resolveTriggerPolicySettings({ audience: 'everyone' }).audience).toBe('multiParty');
  });

  it('两个闲置分钟最大 28800（20 天），超出时回退默认', () => {
    const minutes = (value: number) => {
      const c = resolveTriggerPolicySettings({ idleTriggerMinutes: value, idleTriggerMaxMinutes: value });
      return [c.idleTriggerMinutes, c.idleTriggerMaxMinutes];
    };
    expect(minutes(28_800)).toEqual([28_800, 28_800]);
    expect(minutes(28_801)).toEqual([180, 1440]);
  });

  it.each([
    ['muteTimeSeconds', 60],
    ['fixedInterval', 5],
    ['activityDecayMinutes', 10],
    ['idleTriggerMaxMinutes', 1440],
  ] as const)('%s 不小于 1：写 0、负数或 0 与 1 之间的小数回退默认，1 照用', (key, fallback) => {
    const read = (value: number) => resolveTriggerPolicySettings({ [key]: value })[key];
    expect([0, -1, 0.5].map(read)).toEqual([fallback, fallback, fallback]);
    expect(read(1)).toBe(1);
  });

  it('intervalMode 非法值回退', () => {
    const c = resolveTriggerPolicySettings({ intervalMode: 'bogus' });
    expect(c.intervalMode).toBe(defaultTriggerPolicySettings.intervalMode);
  });

  it('idleTriggerScope 非法值回退默认', () => {
    const c = resolveTriggerPolicySettings({ idleTriggerScope: 'bogus' });
    expect(c.idleTriggerScope).toBe(defaultTriggerPolicySettings.idleTriggerScope);
  });
});

const CHAT = { platform: 'onebot', type: 'group', multiParty: true, targetId: '20001' };

describe('trigger-policy state', () => {
  it('calculateScoreIncrement 默认权重 = 1/fixedInterval', () => {
    const s = createState(CHAT);
    const inc = calculateScoreIncrement(s, defaultTriggerPolicySettings);
    expect(inc).toBeCloseTo(1 / defaultTriggerPolicySettings.fixedInterval, 5);
  });

  it('calculateScoreIncrement 用户高频时权重抬升', () => {
    const s = createState(CHAT);
    s.userInteractions.set('u1', 20);
    const incHigh = calculateScoreIncrement(s, defaultTriggerPolicySettings, 'u1');
    const incBase = calculateScoreIncrement(s, defaultTriggerPolicySettings);
    expect(incHigh).toBeGreaterThan(incBase);
    // 上限 1.5×
    expect(incHigh).toBeLessThanOrEqual(incBase * 1.5 + 1e-6);
  });

  it('applyScoreDecay 在 scoreDecayMinutes=0 时不衰减', () => {
    const s = createState(CHAT);
    s.activityScore = 0.8;
    s.lastMessageTime = Date.now() - 60_000;
    applyScoreDecay(s, defaultTriggerPolicySettings);
    expect(s.activityScore).toBe(0.8);
  });

  it('applyScoreDecay 时间过去半周期 ≈ 半值', () => {
    const cfg = { ...defaultTriggerPolicySettings, scoreDecayMinutes: 10 };
    const s = createState(CHAT);
    s.activityScore = 1.0;
    s.lastMessageTime = Date.now() - 5 * 60 * 1000; // 半个衰减周期
    applyScoreDecay(s, cfg);
    expect(s.activityScore).toBeGreaterThan(0.4);
    expect(s.activityScore).toBeLessThan(0.6);
  });

  it('applyScoreDecay 超过周期清零', () => {
    const cfg = { ...defaultTriggerPolicySettings, scoreDecayMinutes: 1 };
    const s = createState(CHAT);
    s.activityScore = 1.0;
    s.lastMessageTime = Date.now() - 10 * 60 * 1000;
    applyScoreDecay(s, cfg);
    expect(s.activityScore).toBe(0);
  });

  it('getCurrentThreshold 首次触发前 = lower', () => {
    const s = createState(CHAT);
    expect(getCurrentThreshold(s, defaultTriggerPolicySettings)).toBe(defaultTriggerPolicySettings.activityScoreLower);
  });

  it('getCurrentThreshold 刚触发后 ≈ upper；bot 开口不影响阈值', () => {
    const s = createState(CHAT);
    s.lastBotActivityAt = Date.now();
    expect(getCurrentThreshold(s, defaultTriggerPolicySettings)).toBe(defaultTriggerPolicySettings.activityScoreLower);
    s.lastTriggerTime = Date.now();
    const t = getCurrentThreshold(s, defaultTriggerPolicySettings);
    expect(t).toBeGreaterThan(defaultTriggerPolicySettings.activityScoreUpper - 0.01);
  });
});

describe('trigger-policy TTL 清扫', () => {
  it('超过 TTL 无活动且无 idle 定时器的会话被删；bot 开口算活动；有定时器的保留', () => {
    const now = Date.now();
    const stale = createState(CHAT);
    stale.lastMessageTime = now - SESSION_TTL_MS - 1;
    const botSpoke = createState(CHAT);
    botSpoke.lastMessageTime = now - SESSION_TTL_MS - 1;
    botSpoke.lastBotActivityAt = now - 60_000;
    const scheduled = createState(CHAT);
    scheduled.lastMessageTime = now - SESSION_TTL_MS - 1;
    scheduled.idleTimer = setTimeout(() => {}, 0);
    clearTimeout(scheduled.idleTimer);
    const states = new Map([
      ['stale', stale],
      ['botSpoke', botSpoke],
      ['scheduled', scheduled],
    ]);

    expect(sweepStaleStates(states, now)).toBe(1);
    expect([...states.keys()].sort()).toEqual(['botSpoke', 'scheduled']);
  });
});

// ════════════════════════════════════════════════════════════
// inbound:trigger 相位（走真实插件装配，不装 gateway 插件 / flow-control）
// ════════════════════════════════════════════════════════════

import { App, provide } from '@aalis/core';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type Hooks, hooks } from '../../packages/api-hooks/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import { DefaultLogger, type LogEntry, LogHub } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { phaseData } from '../fixtures/inbound-phase.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { silentLogger } from '../helpers/silent-logger.js';

/** 每条消息都达到计数阈值：非直触发的群消息一律判 interval，用来观察是否走到了意愿评估 */
const EVERY_MESSAGE = { intervalMode: 'fixed', fixedInterval: 1 };

/** sessions 是会话设置的替身：会话 id → 本会话层的值 */
async function setupPolicy(
  config: Record<string, unknown> = {},
  personas: PersonaService[] = [],
  sessions?: Record<string, Record<string, unknown>>,
) {
  const app = new App({ logger: silentLogger() });
  await registerHubs(app);
  const host = app.bind({ provide, hooks });
  host.provide.use(gateway, {} as never); // 满足 required 依赖；相位判定本身不经过 gateway
  // 同一激活登记多家：各给一个条目 id，list() 才分得清
  for (const [i, p] of personas.entries()) host.provide.use(persona, p, { entryId: `persona-${i}` });
  if (sessions) await app.plugins.register(sessionValuesPlugin(sessions), {});
  await app.plugins.register(triggerPolicyPlugin, config);
  // 激活闸：required 依赖缺席时插件停在 pending 而不报错，不核状态会让整组用例伪装成绿
  const state = app.plugins.getPlugin(triggerPolicyPlugin.name)?.state;
  if (state !== 'active') throw new Error(`trigger-policy 插件未激活（state=${state}）`);
  return { app, host };
}

/** 直接驱动 inbound:trigger 钩子链 */
async function runTriggerPhase(
  chain: Hooks,
  message: IncomingMessage,
): Promise<{ reached: boolean; message: IncomingMessage }> {
  let reached = false;
  await chain.run('inbound:trigger', phaseData(message), async () => {
    reached = true;
  });
  return { reached, message };
}

const pokeMsg = (platform = 'onebot'): IncomingMessage =>
  ({
    platform,
    sessionType: 'group',
    sessionId: `${platform}:bot:group:g1`,
    groupId: 'g1',
    userId: 'u1',
    role: 'notice',
    content: '',
    noticeType: 'poke',
  }) as unknown as IncomingMessage;

describe('trigger-policy inbound:trigger（poke）', () => {
  it('群友互戳按普通入站累计计数，不享受点名直触发', async () => {
    const { app, host } = await setupPolicy({ intervalMode: 'fixed', fixedInterval: 2 });
    try {
      const message = () => ({ ...pokeMsg(), noticeTargetIsSelf: false });
      expect((await runTriggerPhase(host.hooks.use, message())).reached).toBe(false);
      const second = await runTriggerPhase(host.hooks.use, message());
      expect(second.reached).toBe(true);
      expect(second.message.triggerType).toBe('interval');
      expect(second.message.people).toBeUndefined();
    } finally {
      await app.stop();
    }
  });

  it('生效范围设成不生效：戳一戳也直接放行，不写 triggerType', async () => {
    const { app, host } = await setupPolicy({ audience: 'off', ...EVERY_MESSAGE });
    try {
      const { reached, message } = await runTriggerPhase(host.hooks.use, pokeMsg());
      expect(reached).toBe(true);
      expect(message.triggerType).toBeUndefined();
    } finally {
      await app.stop();
    }
  });

  it('默认：poke 直触发（immediate）', async () => {
    const { app, host } = await setupPolicy();
    const { reached, message } = await runTriggerPhase(host.hooks.use, pokeMsg());
    await app.stop();
    expect(reached).toBe(true);
    expect(message.triggerType).toBe('immediate');
  });

  it('triggerOnPoke=false：不直触发，落回正常意愿评估', async () => {
    const { app, host } = await setupPolicy({ triggerOnPoke: false, ...EVERY_MESSAGE });
    const { reached, message } = await runTriggerPhase(host.hooks.use, pokeMsg());
    await app.stop();
    expect(reached).toBe(true);
    expect(message.triggerType, '走到了计数判定而不是直触发').toBe('interval');
  });

  it('triggerOnPoke=false 且未到阈值：poke 被吞', async () => {
    const { app, host } = await setupPolicy({ triggerOnPoke: false });
    const { reached } = await runTriggerPhase(host.hooks.use, pokeMsg());
    await app.stop();
    expect(reached).toBe(false);
  });

  it('按会话设：只在那个会话关闭 poke 直触发，别的会话不受影响', async () => {
    const { app, host } = await setupPolicy(EVERY_MESSAGE, [], { 'onebot:bot:group:g1': { triggerOnPoke: false } });
    const onebot = await runTriggerPhase(host.hooks.use, pokeMsg('onebot'));
    const telegram = await runTriggerPhase(host.hooks.use, pokeMsg('telegram'));
    await app.stop();
    expect(onebot.message.triggerType).toBe('interval');
    expect(telegram.message.triggerType).toBe('immediate');
  });

  it('非 poke 的 noticeType 不享受直触发（谓词只认词汇表里的 poke）', async () => {
    const { app, host } = await setupPolicy(EVERY_MESSAGE);
    const msg = { ...pokeMsg(), noticeType: 'group_increase' } as IncomingMessage;
    const { message } = await runTriggerPhase(host.hooks.use, msg);
    await app.stop();
    expect(message.triggerType).toBe('interval');
  });

  it('关闭后戳者昵称含 bot 名也不得经名字检测绕回直触发（合成文案是元数据非发言）', async () => {
    const { app, host } = await setupPolicy({ triggerOnPoke: false, triggerNames: 'Aalis', ...EVERY_MESSAGE });
    // adapter 真实合成格式：昵称内嵌在 content 里，用户可控
    const msg = { ...pokeMsg(), content: '[戳一戳: Aalis的小跟班(12345) 戳了你]' } as IncomingMessage;
    const poke = await runTriggerPhase(host.hooks.use, msg);
    // 对照：同样内容的普通消息（非 poke）该命中名字检测
    const normal = await runTriggerPhase(host.hooks.use, { ...msg, noticeType: undefined } as IncomingMessage);
    await app.stop();
    expect(poke.message.triggerType, '昵称含 bot 名的用户不得让开关对自己失效').toBe('interval');
    expect(normal.message.triggerType).toBe('immediate');
  });
});

describe('trigger-policy inbound:trigger（人设故障）', () => {
  it('在用人设读名字抛错：名字表只剩别名，照常判定，不直接放行', async () => {
    const broken: PersonaService = {
      getSystemPrompt: () => '',
      getPersonaName: () => {
        throw new Error('persona 故障');
      },
    };
    const other: PersonaService = { getSystemPrompt: () => '', getPersonaName: () => 'Aalis' };
    const { app, host } = await setupPolicy({ intervalMode: 'fixed', fixedInterval: 100, triggerNames: '阿狸' }, [
      broken,
      other,
    ]);
    const msg = (content: string) =>
      ({
        platform: 'onebot',
        sessionType: 'group',
        sessionId: 'onebot:bot:group:g1',
        groupId: 'g1',
        userId: 'u1',
        content,
      }) as IncomingMessage;
    const plain = await runTriggerPhase(host.hooks.use, msg('Aalis 在吗'));
    const named = await runTriggerPhase(host.hooks.use, msg('阿狸 在吗'));
    await app.stop();
    expect(plain.reached, '没在用的人设的名字不算点名，计数未到：照常判定后吞掉').toBe(false);
    expect(named.message.triggerType, '别名照常算点名').toBe('immediate');
  });
});

describe('trigger-policy 按会话的参数（triggerOnPoke）', () => {
  it('默认 true；显式 false 可关', () => {
    expect(resolveTriggerPolicySettings({}).triggerOnPoke).toBe(true);
    expect(resolveTriggerPolicySettings({ triggerOnPoke: false }).triggerOnPoke).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════
// inbound:trigger 中间件不动 message 的身份：点名与否，这一轮的人都是说这句话的人
// ════════════════════════════════════════════════════════════

const groupMsg = (content: string, userId = 'owner-1'): IncomingMessage =>
  ({
    platform: 'onebot',
    sessionType: 'group',
    sessionId: 'onebot:bot:group:g1',
    groupId: 'g1',
    userId,
    nickname: '群主',
    content,
  }) as unknown as IncomingMessage;

describe('trigger-policy inbound:trigger 这一轮的人', () => {
  it('interval 触发：不回填 people，这一轮的人是说这句话的人', async () => {
    // 点名只决定她回不回：被频率触发挑中的那句话按说它的人算（他的等级、组与免确认），只有没有人的话引起的一轮才是她自己开口
    const { app, host } = await setupPolicy(EVERY_MESSAGE);
    const { reached, message } = await runTriggerPhase(host.hooks.use, groupMsg('随便聊聊'));
    await app.stop();
    expect(reached).toBe(true);
    expect(message.triggerType).toBe('interval');
    expect(message.people).toBeUndefined();
    expect(message.userId).toBe('owner-1');
  });

  it('immediate（被 @）：点名者就是这一轮的人，people 维持缺省', async () => {
    const { app, host } = await setupPolicy();
    const { reached, message } = await runTriggerPhase(host.hooks.use, groupMsg('<at self id="bot">Aalis</at> 在吗'));
    await app.stop();
    expect(reached).toBe(true);
    expect(message.triggerType).toBe('immediate');
    expect(message.people).toBeUndefined();
  });
});

// ════════════════════════════════════════════════════════════
// 判定是同步的：记入站、判定、清零在同一拍做完，同一会话接连到达的消息逐条按计数判定
// （判定若在记入站之后异步进行，一簇消息会先全部记入再陆续判定，fixedInterval=2 的 4 条只放行第 2 条）
// ════════════════════════════════════════════════════════════

describe('trigger-policy inbound:trigger（同一会话突发）', () => {
  const EVERY_TWO = { intervalMode: 'fixed', fixedInterval: 2 };
  const AT = '<at self id="bot">Aalis</at> ';

  it('同一 tick 发 4 条、fixedInterval=2：逐条计数，放行第 2、4 条', async () => {
    const { app, host } = await setupPolicy(EVERY_TWO);
    const results = await Promise.all([1, 2, 3, 4].map(i => runTriggerPhase(host.hooks.use, groupMsg(`第 ${i} 条`))));
    await app.stop();
    expect(results.map(r => r.reached)).toEqual([false, true, false, true]);
    expect(results.map(r => r.message.triggerType)).toEqual([undefined, 'interval', undefined, 'interval']);
  });

  it('突发里被点名的消息照常放行（immediate），并清零计数', async () => {
    const { app, host } = await setupPolicy(EVERY_TWO);
    const contents = ['第 1 条', '第 2 条', `${AT}第 3 条`, '第 4 条', '第 5 条'];
    const results = await Promise.all(contents.map(c => runTriggerPhase(host.hooks.use, groupMsg(c))));
    await app.stop();
    expect(results.map(r => r.reached)).toEqual([false, true, true, false, true]);
    expect(results[2].message.triggerType).toBe('immediate');
  });
});

describe('trigger-policy inbound:trigger（判定日志）', () => {
  it('每条一行 debug：会话、speak、addressed、reason（计数与指数），不含正文', async () => {
    const logHub = new LogHub();
    const lines: LogEntry[] = [];
    logHub.onEntry(e => {
      if (e.message.startsWith('[trigger] 判定')) lines.push(e);
    });
    const app = new App({ logger: new DefaultLogger('app', 'debug', logHub) });
    await registerHubs(app);
    const host = app.bind({ provide, hooks });
    host.provide.use(gateway, {} as never);
    await app.plugins.register(triggerPolicyPlugin, { intervalMode: 'fixed', fixedInterval: 3 });
    await runTriggerPhase(host.hooks.use, groupMsg('这是一段不该进日志的正文'));
    await runTriggerPhase(host.hooks.use, groupMsg('<at self id="bot">Aalis</at> 在吗'));
    await app.stop();
    expect(lines.map(e => e.level)).toEqual(['debug', 'debug']);
    expect(lines[0].message).toMatch(
      /^\[trigger\] 判定 \| session=onebot:bot:group:g1 \| speak=false \| addressed=false \| reason=计数=1\/3 指数=[\d.]+ \(阈值=0\.300\)$/,
    );
    expect(lines[0].message).not.toContain('不该进日志');
    expect(lines[1].message).toContain('speak=true | addressed=true | reason=点名');
  });

  it('判定行写明这句的图当时有描述、只有图片引用还是还没有描述，不带图的不写', async () => {
    const logHub = new LogHub();
    const lines: string[] = [];
    logHub.onEntry(e => {
      if (e.message.startsWith('[trigger] 判定')) lines.push(e.message);
    });
    const app = new App({ logger: new DefaultLogger('app', 'debug', logHub) });
    await registerHubs(app);
    const host = app.bind({ provide, hooks });
    host.provide.use(gateway, {} as never);
    await app.plugins.register(triggerPolicyPlugin, { intervalMode: 'fixed', fixedInterval: 100 });
    const withImage = (content: string, desc?: string): IncomingMessage => ({
      ...groupMsg(content),
      attachments: [{ kind: 'image', data: 'https://example.invalid/a.jpg' }],
      ...(desc === undefined ? {} : { _attachmentDescriptions: [desc] }),
    });
    await runTriggerPhase(host.hooks.use, withImage('一', '[图片: 一只猫 | ref:https://example.invalid/a.jpg]'));
    await runTriggerPhase(host.hooks.use, withImage('二', '[图片 | ref:https://example.invalid/a.jpg]'));
    await runTriggerPhase(host.hooks.use, withImage('三'));
    await runTriggerPhase(host.hooks.use, groupMsg('四'));
    await app.stop();
    expect(lines.map(line => line.match(/ \| 图=([^ |]+)/)?.[1] ?? null)).toEqual([
      '有描述',
      '只有引用',
      '没有描述',
      null,
    ]);
  });
});
