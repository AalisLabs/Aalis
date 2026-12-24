import { gateway } from '@aalis/api-gateway';
import { storage } from '@aalis/api-storage';
import { App, provide } from '@aalis/core';
import type { IncomingMessage } from '@aalis/schema-message';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type FlowControlService, flowControl } from '../../packages/api-flow-control/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 回复闸门：trigger-policy 决定要不要开口，flow-control 只做节流硬闸。
//
// 全部经真实插件（gateway + trigger-policy + flow-control）走 gateway 入站相位链驱动；
// agent 是记录型假件，只在测试指定时回复（回复走 gateway.dispatchOutbound，source='agent'，
// 与真实 agent 同路）。
//
// 「缺陷」与「相位」两组是重组前的复现用例：在旧代码（flow 先于 trigger、idle 在 flow-control、
// 委派经适配器 checkAndRecordProactiveSend 预记一次回复）上逐条确认为断言失败；缺陷 4 原经委派工具
// 复现，委派工具删除后改用内部注入守同一不变量，见该组说明。
// 两个插件的配置分开下发：core 不按 schema 校验，混发会掩盖字段放错插件。生效范围与参数是按会话字段，插件配置是全局层；
// 按会话设的值经会话设置的替身给（sessions，会话 id → 本会话层的值，两个插件读同一份，各取自己 schema 里的键）。
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const AT = `<at self id="${SELF}">Aalis</at> `;
const sid = (groupId: string) => `onebot:${SELF}:group:${groupId}`;
const privateSid = (userId: string) => `onebot:${SELF}:private:${userId}`;

const groupMsg = (groupId: string, content: string, userId = '30001'): IncomingMessage => ({
  content,
  platform: 'onebot',
  sessionType: 'group',
  sessionId: sid(groupId),
  groupId,
  userId,
  nickname: '群友',
});

const privateMsg = (userId: string, content: string): IncomingMessage => ({
  content,
  platform: 'onebot',
  sessionType: 'private',
  sessionId: privateSid(userId),
  userId,
  nickname: '网友',
});

/** 与工作流写了 sessionId 的 agent 节点投递的消息同形：带 source、triggerType 为 proactive、无 sessionType */
const agentNode = (sessionId: string, content: string, platform = 'onebot'): IncomingMessage => ({
  content,
  sessionId,
  platform,
  source: 'subagent:message',
  triggerType: 'proactive',
});

/** 与 onebot 适配器合成的群聊戳一戳同形：昵称内嵌在 content 里，用户可控 */
const pokeMsg = (groupId: string, nickname: string, userId = '30001'): IncomingMessage => ({
  ...groupMsg(groupId, `[戳一戳: ${nickname}(${userId}) 戳了你]`, userId),
  said: '',
  nickname,
  noticeType: 'poke',
});

interface Harness {
  app: App;
  /** 抵达 dispatch（agent.handleMessage）的全部消息 */
  received: IncomingMessage[];
  /** 抵达 agent 的消息正文（按内容比对，不依赖相位链是否透传同一对象引用） */
  contents: () => string[];
  /** 抵达 agent 的 idle 注入 */
  idles: () => IncomingMessage[];
  /** 真人入站：走 gateway.ingressMessage（等整条相位链执行完毕） */
  send: (msg: IncomingMessage) => Promise<void>;
  /** agent 对某会话的真实回复：gateway.dispatchOutbound，source='agent' */
  reply: (sessionId: string, platform?: string) => Promise<void>;
  /** 流控服务（模拟平台禁言、读禁言状态） */
  flow: () => FlowControlService;
}

interface SetupOptions {
  /** 下发给 plugin-flow-control 的配置 */
  flow?: Record<string, unknown>;
  /** 下发给 plugin-trigger-policy 的配置 */
  trigger?: Record<string, unknown>;
  /** agent 收到这条消息时是否立即回复 */
  autoReply?: (msg: IncomingMessage) => boolean;
  /** 提供 message-archive：收集影子归档的消息 */
  archived?: IncomingMessage[];
  /** 内存 data 根存储（禁言落盘）的文件表，缺省为空；同一个 Map 传给下一个 App 即模拟重启 */
  files?: Map<string, string>;
  /** agent 收到消息后先等它（模拟回合在途） */
  hold?: (msg: IncomingMessage) => Promise<void>;
  /** 装上会话管理，会话表里预置这些房间（带出生平台与聊天窗口） */
  rooms?: string[];
  /** 会话设置的替身：会话 id → 本会话层的值 */
  sessions?: Record<string, Record<string, unknown>>;
  /** 各平台档的设置 */
  platforms?: Record<string, Record<string, unknown>>;
  /** owner 的账号（权限服务的替身，只用 isOwner） */
  owner?: string;
}

function memoryStorage(files: Map<string, string>): never {
  return {
    async readFile(uri: string) {
      const data = files.get(uri);
      if (data === undefined) throw Object.assign(new Error(`不存在: ${uri}`), { code: 'ENOENT' });
      return data;
    },
    async writeFile(uri: string, data: string) {
      files.set(uri, String(data));
    },
  } as never;
}

const booted: App[] = [];

/** 刷掉微任务与 fire-and-forget 的入站处理（setImmediate 不在假时钟内） */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>(r => setImmediate(r));
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
}

async function setup(opts: SetupOptions = {}): Promise<Harness> {
  const app = new App({ logger: silentLogger() });
  booted.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, gateway, flowControl });

  const received: IncomingMessage[] = [];
  const reply = async (sessionId: string, platform = 'onebot'): Promise<void> => {
    await host.gateway.use.dispatchOutbound({ content: '好的', sessionId, platform, source: 'agent' });
  };
  host.provide.use(agent, {
    abort: () => false,
    arrive: async () => undefined,
    async handleMessage(msg: IncomingMessage) {
      received.push(msg);
      await opts.hold?.(msg);
      if (opts.autoReply?.(msg)) await reply(msg.sessionId, msg.platform);
    },
  } as never);

  if (opts.archived) {
    const archived = opts.archived;
    host.provide.use(messageArchive, {
      async archiveIncoming(m: IncomingMessage) {
        archived.push(m);
      },
    } as never);
  }
  host.provide.use(storage, memoryStorage(opts.files ?? new Map()));
  if (opts.rooms) {
    host.provide.use(memory, fakeMemory(Object.fromEntries(opts.rooms.map(id => [id, storedRoom(id)]))) as never);
    await app.plugins.register(sessionManagerPlugin, {});
  }

  if (opts.sessions) await app.plugins.register(sessionValuesPlugin(opts.sessions, opts.platforms), {});
  if (opts.owner) {
    host.provide.use(authority, { isOwner: (_: string, userId?: string) => userId === opts.owner } as never);
  }

  const plugins = [gatewayPlugin, flowControlPlugin, triggerPolicyPlugin];
  await app.plugins.register(gatewayPlugin, {});
  await app.plugins.register(flowControlPlugin, opts.flow ?? {});
  await app.plugins.register(triggerPolicyPlugin, opts.trigger ?? {});
  // 激活闸：required 依赖缺席时插件停在 pending 而不报错，不核状态会让整组用例伪装成绿
  for (const p of plugins) {
    const state = app.plugins.getPlugin(p.name)?.state;
    if (state !== 'active') throw new Error(`${p.name} 未激活（state=${state}）`);
  }

  return {
    app,
    received,
    contents: () => received.map(m => m.content),
    idles: () => received.filter(m => m.source === 'idle-trigger'),
    send: msg => host.gateway.use.ingressMessage(msg),
    reply,
    flow: () => host.flowControl.use,
  };
}

beforeEach(() => {
  // setImmediate 留真，供 flush() 让出事件循环
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

afterEach(async () => {
  for (const app of booted.splice(0)) await app.stop();
  vi.useRealTimers();
});

// ────────────────────────────────────────────────────────────
// 缺陷 1：idle 退避被回复重置
// 旧代码：agent 回复 idle 提示 → recordReply 把 idleBackoff 复位为 1 → 下一次 idle 仍按 1 倍间隔。
// ────────────────────────────────────────────────────────────
describe('缺陷1 idle 退避不被 agent 回复重置', () => {
  it('session 档 exponential：回复 idle 后下一次按翻倍后的退避计算', async () => {
    const h = await setup({
      trigger: {
        idleTriggerScope: 'session',
        idleTriggerStyle: 'exponential',
        idleTriggerMinutes: 1,
        idleTriggerMaxMinutes: 60,
        idleTriggerJitter: false,
      },
      autoReply: () => true,
    });
    const G = '20001';

    // t=0：真人 @ → agent 回复 → 排下第一次 idle（退避 x1 = 60s）
    await h.send(groupMsg(G, `${AT}在吗`));
    expect(h.received).toHaveLength(1);

    await advance(60_500); // t≈60.5s：第一次 idle 到点，agent 回复它
    expect(h.idles(), '第一次 idle 应在 60s 到点').toHaveLength(1);

    // 注入时退避已翻倍到 x2：下一次应在第一次之后 120s（t=180s），而不是 60s（t=120s）
    await advance(89_500); // t=150s
    expect(h.idles(), 'agent 回复 idle 不应把退避复位为 1（t=150s 时不该有第二次 idle）').toHaveLength(1);

    await advance(35_000); // t=185s
    expect(h.idles(), '退避 x2 到点后第二次 idle 应照常到来').toHaveLength(2);
  });
});

// ────────────────────────────────────────────────────────────
// 缺陷 2：platform 档反复选同一会话
// 旧代码：pickTarget 按 max(lastMessageTime, lastReplyTime) 选最久未活动者；agent 对 idle 提示
// 沉默时两者都不刷新，下一轮仍选 A。
// ────────────────────────────────────────────────────────────
describe('缺陷2 platform 档不反复选同一会话', () => {
  it('第一轮注入到最久未活动的 A、agent 沉默，第二轮应选 B', async () => {
    const h = await setup({
      trigger: { idleTriggerScope: 'platform', idleTriggerStrategy: 'fixed', idleTriggerMinutes: 1 },
    });
    const A = '20001';
    const B = '20002';

    // 两个会话各有一条真人消息（低于触发阈值被吞，agent 不回复），A 更早
    await h.send(groupMsg(A, '随便聊聊'));
    await advance(10_000);
    await h.send(groupMsg(B, '随便聊聊'));
    expect(h.received, '真人消息低于阈值，不应抵达 agent').toHaveLength(0);

    await advance(51_000); // t≈61s：第一轮 tick
    expect(h.idles().map(m => m.sessionId)).toEqual([sid(A)]);

    await advance(60_000); // t≈121s：第二轮 tick（agent 对第一轮沉默，无任何出站）
    expect(
      h.idles().map(m => m.sessionId),
      '刚被注入过的 A 应视为有活动，第二轮应选 B',
    ).toEqual([sid(A), sid(B)]);
  });
});

// ────────────────────────────────────────────────────────────
// 缺陷 3：禁言期间 idle 仍开口
// 旧代码：idle 注入消息无 sessionType，flow 相位按作用域外直接放行，禁言检查够不到它。
// ────────────────────────────────────────────────────────────
describe('缺陷3 禁言期间 idle 不开口', () => {
  it('session 档，muteTimeSeconds > idle 延迟，禁言期内无 idle 抵达 agent', async () => {
    const h = await setup({
      trigger: {
        idleTriggerScope: 'session',
        idleTriggerStyle: 'fixed',
        idleTriggerMinutes: 1,
        idleTriggerJitter: false,
        muteKeywords: '闭嘴',
        muteTimeSeconds: 600,
      },
    });
    const G = '20001';

    await h.send(groupMsg(G, '随便聊聊')); // 真人活动（低于阈值被吞）
    await advance(1_000);
    await h.send(groupMsg(G, '你闭嘴吧')); // 禁言 600s
    expect(h.received).toHaveLength(0);

    await advance(5 * 60_000); // 禁言期内走过 5 个 idle 周期
    expect(h.idles(), '禁言期内不应有 idle 注入抵达 agent').toHaveLength(0);

    // 非空转校验：禁言结束后 idle 应恢复（证明上面的「没有」不是因为 idle 根本没排上）
    await advance(8 * 60_000);
    expect(h.idles().length, '禁言结束后 idle 应恢复').toBeGreaterThan(0);
  });
});

// ────────────────────────────────────────────────────────────
// 缺陷 4：内部注入双计 + 预设冷却
// 旧代码：跨会话委派经 onebot.checkAndRecordProactiveSend 放行时就调 recordReply（计 1 次限速 + 设冷却），
// 目标会话真实回复时 outbound 再 recordReply 一次 → 同一次委派计 2 次；且回复落地前的冷却
// 把目标群的真人消息吞掉。委派工具已删除，这里用工作流的 agent 节点的注入守住同一不变量：
// 注入本身不计数，只有目标会话的真实回复计一次。
// ────────────────────────────────────────────────────────────
describe('缺陷4 内部注入不双计、不预设冷却', () => {
  it('放行一次注入 + 目标真实回复一次，限速窗口内只计 1 次', async () => {
    const h = await setup({ flow: { rateLimitWindow: 60, rateLimitMaxReplies: 2 } });
    const target = sid('20001');

    await h.send(agentNode(target, '第一次任务'));
    expect(
      h.received.map(m => m.sessionId),
      '注入应抵达目标会话 agent',
    ).toEqual([target]);

    await h.reply(target); // 目标会话对注入的真实回复

    // 只计 1 次（上限 2）→ 窗口内第二次注入仍应放行；双计则已顶到上限
    await h.send(agentNode(target, '第二次任务'));
    expect(h.contents(), '一次注入 + 一次回复应只占 1 个限速槽').toEqual(['第一次任务', '第二次任务']);
  });

  it('放行注入后、目标回复前，目标群真人消息不被冷却吞掉', async () => {
    const h = await setup({
      flow: { rateLimitWindow: 60, rateLimitMaxReplies: 2 },
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
    });
    const G = '20001';

    await h.send(agentNode(sid(G), '去群里发个公告'));
    expect(h.received).toHaveLength(1); // 注入的任务，agent 尚未回复

    // fixedInterval=1：这条真人消息本身满足 interval 触发
    await h.send(groupMsg(G, '随便聊聊'));
    expect(h.contents(), '注入放行不应给目标会话预设冷却').toContain('随便聊聊');
  });
});

// ────────────────────────────────────────────────────────────
// 相位对调（trigger 先于 flow）
// ────────────────────────────────────────────────────────────
describe('相位：immediate 穿透冷却、禁言关键词不被冷却吞、禁言期不计数', () => {
  it('冷却期内 @bot 的消息到达 dispatch', async () => {
    const h = await setup({ flow: { cooldownSeconds: 10 }, autoReply: () => true });
    const G = '20001';

    await h.send(groupMsg(G, `${AT}在吗`)); // agent 回复 → 进入 10s 冷却
    await advance(2_000);
    await h.send(groupMsg(G, `${AT}还在吗`));
    expect(h.contents(), '冷却期内被 @ 应穿透冷却抵达 agent').toContain(`${AT}还在吗`);
  });

  it('冷却期内的禁言关键词使 bot 进入禁言', async () => {
    const h = await setup({
      flow: { cooldownSeconds: 10 },
      trigger: { muteKeywords: '闭嘴', muteTimeSeconds: 600 },
      autoReply: () => true,
    });
    const G = '20001';

    await h.send(groupMsg(G, `${AT}在吗`)); // agent 回复 → 进入 10s 冷却
    await advance(2_000);
    await h.send(groupMsg(G, '你闭嘴吧')); // 冷却期内的禁言关键词

    await advance(15_000); // 冷却已过，仍在 600s 禁言期内
    await h.send(groupMsg(G, `${AT}说句话`));
    expect(h.contents(), '禁言关键词应在冷却期内照样生效：禁言期内被 @ 也不说话').not.toContain(`${AT}说句话`);
  });

  it('禁言期间的消息不累计计数（解禁后第一条普通消息不立即 interval 触发）', async () => {
    const h = await setup({
      trigger: { intervalMode: 'fixed', fixedInterval: 3, muteKeywords: '闭嘴', muteTimeSeconds: 60 },
    });
    const G = '20001';

    await h.send(groupMsg(G, '你闭嘴吧')); // 禁言 60s
    // 只发阈值减一条：若禁言期计数，解禁后第一条恰好凑满阈值
    for (let i = 0; i < 2; i++) {
      await advance(1_000);
      await h.send(groupMsg(G, `禁言期闲聊 ${i}`));
    }
    await advance(60_000); // 解禁

    await h.send(groupMsg(G, '解禁后第一条'));
    expect(h.contents(), '禁言期的 2 条不应计入间隔计数（解禁后计数应从 1 起）').not.toContain('解禁后第一条');

    // 正向对照：继续发到阈值应触发
    await h.send(groupMsg(G, '解禁后第二条'));
    await h.send(groupMsg(G, '解禁后第三条'));
    expect(h.contents()).toEqual(['解禁后第三条']);
  });
});

// ────────────────────────────────────────────────────────────
// 禁言
// ────────────────────────────────────────────────────────────
describe('禁言', () => {
  it('范围错位：flow-control 不生效，关键词写入的禁言照样吞掉后续 @', async () => {
    const h = await setup({
      flow: { audience: 'off' }, // 冷却与限速对任何会话都不生效
      trigger: { muteKeywords: '闭嘴', muteTimeSeconds: 600 },
    });
    const G = '20001';

    await h.send(groupMsg(G, '你闭嘴吧'));
    expect(h.flow().isMuted(sid(G)), '关键词应写入禁言').toBe(true);

    await advance(5_000);
    await h.send(groupMsg(G, `${AT}说句话`));
    expect(h.contents(), '禁言不看 flow-control 的生效范围').not.toContain(`${AT}说句话`);

    // 非空转：禁言结束后同一条 @ 能抵达
    await advance(600_000);
    await h.send(groupMsg(G, `${AT}说句话`));
    expect(h.contents()).toContain(`${AT}说句话`);
  });

  it('平台禁言期间的禁言关键词不缩短禁言', async () => {
    const h = await setup({ trigger: { muteKeywords: '闭嘴', muteTimeSeconds: 60 } });
    const G = '20001';

    h.flow().setMuted(sid(G), 3600, 'onebot'); // 平台禁言 1 小时（适配器收到 group_ban 时同样调用）
    await h.send(groupMsg(G, '你闭嘴吧')); // 若被当作关键词处理，禁言会被改写为 60s

    await advance(120_000);
    expect(h.flow().isMuted(sid(G)), '平台禁言应仍在生效').toBe(true);
    await h.send(groupMsg(G, `${AT}说句话`));
    expect(h.contents()).not.toContain(`${AT}说句话`);
  });

  it('禁言前累计的计数在禁言期清零（平台禁言同样适用）', async () => {
    const h = await setup({ trigger: { intervalMode: 'fixed', fixedInterval: 3 } });
    const G = '20001';

    await h.send(groupMsg(G, '禁言前 1'));
    await h.send(groupMsg(G, '禁言前 2')); // 计数 2/3
    h.flow().setMuted(sid(G), 60, 'onebot');
    await h.send(groupMsg(G, '禁言期闲聊'));
    await advance(61_000); // 解禁

    await h.send(groupMsg(G, '解禁后第一条'));
    expect(h.contents(), '禁言前的 2 条不应与解禁后的消息凑满阈值').not.toContain('解禁后第一条');
  });

  it('平台禁言先于任何消息：禁言期的消息不计数', async () => {
    const h = await setup({ trigger: { intervalMode: 'fixed', fixedInterval: 3 } });
    const G = '20001';

    h.flow().setMuted(sid(G), 60, 'onebot'); // 本插件此时还没有该会话的状态
    await h.send(groupMsg(G, '禁言期闲聊 1'));
    await h.send(groupMsg(G, '禁言期闲聊 2'));
    await advance(61_000); // 解禁

    await h.send(groupMsg(G, '解禁后第一条'));
    expect(h.contents(), '禁言期的 2 条不应计入间隔计数（解禁后计数应从 1 起）').not.toContain('解禁后第一条');

    // 正向对照：继续发到阈值应触发
    await h.send(groupMsg(G, '解禁后第二条'));
    await h.send(groupMsg(G, '解禁后第三条'));
    expect(h.contents()).toEqual(['解禁后第三条']);
  });

  it('戳一戳者昵称含禁言关键词：不触发禁言，戳一戳照常直触发', async () => {
    const h = await setup({ trigger: { muteKeywords: '闭嘴', muteTimeSeconds: 600 } });
    const G = '20001';

    await h.send(pokeMsg(G, '闭嘴怪'));
    expect(h.flow().isMuted(sid(G)), '合成文案里的昵称不当发言评估').toBe(false);
    expect(
      h.received.map(m => m.noticeType),
      '戳一戳应直触发抵达 agent',
    ).toEqual(['poke']);

    // 对照：同样的词出现在真人发言里应禁言
    await h.send(groupMsg(G, '你闭嘴吧'));
    expect(h.flow().isMuted(sid(G))).toBe(true);
  });

  it('关键词禁言当场清零计数：禁言期一条消息都没有，解禁后第一条也不因禁言前的计数触发', async () => {
    const h = await setup({
      trigger: { intervalMode: 'fixed', fixedInterval: 3, muteKeywords: '闭嘴', muteTimeSeconds: 60 },
    });
    const G = '20001';

    await h.send(groupMsg(G, '禁言前 1'));
    await h.send(groupMsg(G, '禁言前 2')); // 计数 2/3
    await h.send(groupMsg(G, '你闭嘴吧')); // 禁言 60s，禁言期内不再有消息
    await advance(61_000); // 解禁

    await h.send(groupMsg(G, '解禁后第一条'));
    expect(h.contents(), '禁言前的 2 条不应与解禁后的消息凑满阈值').not.toContain('解禁后第一条');

    // 正向对照：计数从 1 起，再发两条凑满阈值
    await h.send(groupMsg(G, '解禁后第二条'));
    await h.send(groupMsg(G, '解禁后第三条'));
    expect(h.contents()).toEqual(['解禁后第三条']);
  });

  it('生效范围外的禁言关键词不写入禁言（默认只管多方房间，私聊不在范围内）', async () => {
    const h = await setup({ trigger: { muteKeywords: '闭嘴', muteTimeSeconds: 600 } });

    await h.send(privateMsg('30009', '你闭嘴吧'));
    expect(h.flow().isMuted(privateSid('30009'))).toBe(false);

    // 对照：同一个词在范围内的群聊里生效
    await h.send(groupMsg('20001', '你闭嘴吧'));
    expect(h.flow().isMuted(sid('20001'))).toBe(true);
  });

  it('按会话设的禁言关键词只在那个会话生效（全局不配）', async () => {
    const h = await setup({ sessions: { [sid('20001')]: { muteKeywords: '闭嘴' } } });

    await h.send(groupMsg('20002', '你闭嘴吧'));
    expect(h.flow().isMuted(sid('20002')), '别的群沿用全局（没有禁言关键词）').toBe(false);

    await h.send(groupMsg('20001', '你闭嘴吧'));
    expect(h.flow().isMuted(sid('20001'))).toBe(true);
  });

  it('禁言压过 immediate：预置 triggerType=immediate 的消息在禁言期同样被吞', async () => {
    const h = await setup();
    const U = '30009';

    h.flow().setMuted(privateSid(U), 600, 'onebot');
    await h.send({ ...privateMsg(U, '禁言期的直触发'), triggerType: 'immediate' });
    expect(h.contents()).not.toContain('禁言期的直触发');

    // 对照：解禁后同样的消息放行
    await advance(601_000);
    await h.send({ ...privateMsg(U, '解禁后的直触发'), triggerType: 'immediate' });
    expect(h.contents()).toContain('解禁后的直触发');
  });

  it('setMuted(0) 解除禁言后 @ 可达（平台解禁同步）', async () => {
    const h = await setup();
    const G = '20001';

    h.flow().setMuted(sid(G), 3600, 'onebot');
    await h.send(groupMsg(G, `${AT}禁言中`));
    expect(h.contents()).not.toContain(`${AT}禁言中`);

    h.flow().setMuted(sid(G), 0, 'onebot');
    await h.send(groupMsg(G, `${AT}解禁了吗`));
    expect(h.contents()).toContain(`${AT}解禁了吗`);
  });

  it('禁言状态落盘，重启后恢复', async () => {
    const files = new Map<string, string>();
    const G = '20001';
    const first = await setup({ files });
    first.flow().setMuted(sid(G), 3600, 'onebot');
    await flush(); // 落盘走异步串行链
    await first.app.stop();

    const second = await setup({ files });
    expect(second.flow().isMuted(sid(G)), '重启后应恢复未过期的禁言').toBe(true);
    await second.send(groupMsg(G, `${AT}重启后说句话`));
    expect(second.contents()).not.toContain(`${AT}重启后说句话`);
  });
});

// ────────────────────────────────────────────────────────────
// 冷却与限速按真实回复计
// ────────────────────────────────────────────────────────────
describe('冷却与限速', () => {
  it('私聊按会话设成生效、设了冷却：经 outbound 记冷却时生效', async () => {
    const U = '30009';
    const h = await setup({
      flow: { cooldownSeconds: 0 },
      // 两个插件读同一份按会话的值：触发策略也管这个私聊，每条都放行
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
      sessions: { [privateSid(U)]: { audience: 'all', cooldownSeconds: 30 } },
      autoReply: () => true,
    });

    await h.send(privateMsg(U, '第一句')); // agent 回复 → 按这个私聊设的记 30s 冷却
    await advance(5_000);
    await h.send(privateMsg(U, '冷却中的第二句'));
    expect(h.contents(), '这个私聊设的 30s 冷却应生效（全局为 0）').not.toContain('冷却中的第二句');

    await advance(30_000);
    await h.send(privateMsg(U, '冷却过后的第三句'));
    expect(h.contents()).toContain('冷却过后的第三句');
  });

  it('生效范围为全部房间时，注入到没有真人消息经过的私聊：按会话记下的窗口判，真实回复计入限速，第 N+1 次注入被吞', async () => {
    const N = 2;
    const target = privateSid('30009');
    const h = await setup({
      flow: { audience: 'all', rateLimitWindow: 60, rateLimitMaxReplies: N },
      autoReply: () => true, // 目标会话收到注入即回复
      rooms: [target],
    });

    for (let i = 0; i < N; i++) await h.send(agentNode(target, `任务 ${i + 1}`));
    expect(h.contents(), '前 N 次注入应放行').toEqual(['任务 1', '任务 2']);
    await h.send(agentNode(target, '超限的任务'));
    expect(
      h.received.filter(m => m.sessionId === target),
      '限速窗口已满时注入被吞',
    ).toHaveLength(N);
  });

  it('回复计数只对生效范围内的房间：注入到 WebUI 会话（不是房间）不记冷却与限速，不被限速吞掉', async () => {
    // 旧行为：outbound 对任意会话计数，发往 WebUI 等不受控会话的回复也占限速槽，第 N+1 次被拒
    const N = 2;
    const h = await setup({
      flow: { cooldownSeconds: 30, rateLimitWindow: 60, rateLimitMaxReplies: N },
      autoReply: () => true,
    });
    const target = 'webui-default';

    for (let i = 0; i <= N; i++) await h.send(agentNode(target, `任务 ${i + 1}`, 'webui'));
    expect(h.received.filter(m => m.sessionId === target)).toHaveLength(N + 1);
    expect(h.flow().isRateLimited(target)).toBe(false);
    expect(h.flow().isCoolingDown(target)).toBe(false);
  });

  it('回复计数：生效范围为全部房间时，WebUI 会话（不是房间）照样不计', async () => {
    const h = await setup({ flow: { audience: 'all', cooldownSeconds: 30 } });
    await h.reply('webui-default', 'webui'); // 无任何入站经过 flow 相位
    expect(h.flow().isCoolingDown('webui-default')).toBe(false);
  });

  it('回复计数：没有真人消息经过 flow 的群按会话记下的聊天窗口判为群，注入的回复计入冷却与限速', async () => {
    // 旧行为：没有流控状态即类型未知，默认范围下不计数，发往这类群的注入不受限速
    const N = 2;
    for (const swallowedFirst of [false, true]) {
      const h = await setup({
        flow: { cooldownSeconds: 30, rateLimitWindow: 60, rateLimitMaxReplies: N },
        autoReply: () => true,
        rooms: [sid('20001')],
      });
      const target = sid('20001');
      const label = swallowedFirst ? '真人消息被 trigger 吞掉的群' : '安静群';
      // 默认 fixedInterval=5：未点名的一条被 trigger 吞掉，到不了 flow 相位
      if (swallowedFirst) await h.send(groupMsg('20001', '没到阈值'));

      for (let i = 0; i < N; i++) await h.send(agentNode(target, `任务 ${i + 1}`));
      expect(h.contents(), `${label}：前 N 次注入应放行`).toEqual(['任务 1', '任务 2']);
      expect(h.flow().isCoolingDown(target), label).toBe(true);
      await h.send(agentNode(target, '超限的任务'));
      expect(
        h.received.filter(m => m.sessionId === target),
        label,
      ).toHaveLength(N);
    }
  });

  it('回复计数：只有禁言记录、缺聊天窗口的群，回复时补全并计入，这个群设的冷却随之生效', async () => {
    // 旧行为：平台禁言建出的状态只有平台，默认范围下回复不计
    const G = '20001';
    const h = await setup({
      flow: { cooldownSeconds: 0, rateLimitWindow: 60, rateLimitMaxReplies: 1 },
      sessions: { [sid(G)]: { cooldownSeconds: 30 } },
      rooms: [sid(G)],
    });
    h.flow().setMuted(sid(G), 1, 'onebot'); // 适配器同步平台禁言：只知道 sessionId 与平台
    await advance(2_000); // 解禁

    await h.reply(sid(G));
    expect(h.flow().isRateLimited(sid(G)), '回复计入限速').toBe(true);
    expect(h.flow().isCoolingDown(sid(G)), '这个群设的 30s 冷却生效（全局为 0）').toBe(true);
  });

  it('回复计数：没有聊天窗口的会话（WebUI、会话表里没有记录的群）判不出多方与否，不计', async () => {
    const h = await setup({ flow: { cooldownSeconds: 30 }, rooms: [] });
    for (const [sessionId, platform] of [
      ['webui-default', 'webui'],
      [sid('20001'), 'onebot'],
    ]) {
      await h.reply(sessionId, platform);
      expect(h.flow().isCoolingDown(sessionId), `${platform} / ${sessionId}`).toBe(false);
    }
  });

  it('回复计数：子会话不按父会话的聊天窗口判，不计', async () => {
    const h = await setup({ flow: { cooldownSeconds: 30 }, rooms: [sid('20001')] });
    const sub = `${sid('20001')}::abcd1234`;
    await h.reply(sub);
    expect(h.flow().isCoolingDown(sub)).toBe(false);
  });

  it('回复计数：全局不生效、只在这个群设成生效的，回复进入冷却', async () => {
    const G = '20001';
    const h = await setup({
      flow: { audience: 'off', cooldownSeconds: 0 },
      sessions: { [sid(G)]: { audience: 'multiParty', cooldownSeconds: 30 } },
      autoReply: () => true,
    });
    await h.send(groupMsg(G, `${AT}在吗`));
    expect(h.contents()).toEqual([`${AT}在吗`]);
    expect(h.flow().isCoolingDown(sid(G))).toBe(true);
  });

  it('回复计数：全局不生效、只在这个群设成生效的安静群，按会话记下的窗口判', async () => {
    const G = '20001';
    const h = await setup({
      flow: { audience: 'off', cooldownSeconds: 0 },
      sessions: { [sid(G)]: { audience: 'multiParty', cooldownSeconds: 30 } },
      rooms: [sid(G)],
    });
    await h.reply(sid(G)); // 没有任何入站经过 flow 相位
    expect(h.flow().isCoolingDown(sid(G))).toBe(true);
  });

  it('回复计数：状态缺类型时按会话记下的出生平台与聊天窗口判，不看出站平台（只有禁言记录的群、没有状态的群，回复的平台为 internal）', async () => {
    const h = await setup({ flow: { cooldownSeconds: 30 }, rooms: [sid('20001'), sid('20002')] });
    h.flow().setMuted(sid('20001'), 1, 'onebot'); // 状态只有平台
    await advance(2_000);
    await h.reply(sid('20001'), 'internal');
    await h.reply(sid('20002'), 'internal');
    expect(h.flow().isCoolingDown(sid('20001'))).toBe(true);
    expect(h.flow().isCoolingDown(sid('20002'))).toBe(true);
  });

  it('回复计数：范围内的群照常计入冷却与限速，超限的注入被吞', async () => {
    const h = await setup({
      flow: { cooldownSeconds: 30, rateLimitWindow: 60, rateLimitMaxReplies: 1 },
      autoReply: () => true,
    });
    const G = '20001';

    await h.send(groupMsg(G, `${AT}在吗`)); // 真人消息经过 flow 相位，会话类型已知（group）→ agent 回复计 1 次
    expect(h.flow().isCoolingDown(sid(G))).toBe(true);
    expect(h.flow().isRateLimited(sid(G))).toBe(true);
    await h.send(agentNode(sid(G), '去群里发个公告'));
    expect(h.contents(), '限速窗口已满时注入被吞').toEqual([`${AT}在吗`]);
  });

  it('入站限速：非 immediate 被吞，immediate 穿透限速', async () => {
    const h = await setup({
      flow: { cooldownSeconds: 0, rateLimitWindow: 60, rateLimitMaxReplies: 1 },
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
      autoReply: () => true,
    });
    const G = '20001';

    await h.send(groupMsg(G, '第一条')); // agent 回复，占满限速窗口
    expect(h.contents()).toContain('第一条');
    await advance(1_000);
    await h.send(groupMsg(G, '限速中的普通消息'));
    expect(h.contents(), '限速窗口内 interval 应被吞').not.toContain('限速中的普通消息');
    await h.send(groupMsg(G, `${AT}限速中被点名`));
    expect(h.contents(), 'immediate 应穿透限速').toContain(`${AT}限速中被点名`);
  });

  it('入站范围：WebUI、CLI 发进已预热 onebot 群会话的真人消息按消息自身算的窗口判（一对一），默认范围外，冷却期内照常放行', async () => {
    // 这类消息不带 sessionType、也不带 source；若按状态里记下的群判，会落进多方房间，被默认 10s 冷却吞掉
    const archived: IncomingMessage[] = [];
    const h = await setup({ autoReply: () => true, archived });
    const G = '20001';

    await h.send(groupMsg(G, `${AT}在吗`)); // 真人 @ → 回复 → 默认 10s 冷却
    expect(h.flow().isCoolingDown(sid(G))).toBe(true);
    await advance(2_000);
    await h.send({ content: 'WebUI 主人的指令', sessionId: sid(G), platform: 'webui', userId: 'owner-1' });
    await h.send({ content: 'CLI 主人的指令', sessionId: sid(G), platform: 'cli', userId: 'owner-1' });
    expect(h.contents()).toEqual([`${AT}在吗`, 'WebUI 主人的指令', 'CLI 主人的指令']);
    expect(archived, '没有被吞、不做影子归档').toEqual([]);
  });

  it('入站范围：真人消息按网关算的窗口判，会话 ID 不符合约定的第三方适配器第一条群消息即在多方房间内', async () => {
    // 若按状态或会话记下的聊天窗口判：没有状态、也没有记录，这个群永远在范围外，回复也不计
    const h = await setup({
      flow: { cooldownSeconds: 30 },
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
      autoReply: () => true,
    });
    const room = 'example-room-20001';
    const msg = (content: string): IncomingMessage => ({
      content,
      platform: 'example',
      sessionType: 'group',
      sessionId: room,
      groupId: '20001',
      userId: '30001',
      nickname: '群友',
    });

    await h.send(msg('第一条')); // 范围内：记下平台与多方标记，回复按记下的计入 30s 冷却
    expect(h.flow().isCoolingDown(room)).toBe(true);
    await advance(1_000);
    await h.send(msg('冷却中的第二条'));
    expect(h.contents()).toEqual(['第一条']);
  });

  it('冷却取得到平台档设的', async () => {
    const h = await setup({
      flow: { cooldownSeconds: 0 },
      sessions: {},
      platforms: { onebot: { cooldownSeconds: 30 } },
      rooms: [sid('20001')],
    });
    await h.reply(sid('20001'));
    expect(h.flow().isCoolingDown(sid('20001'))).toBe(true);
  });

  it('冷却按此刻的设置算：回复之后调小、关掉、调大、打开，下一条消息起都生效', async () => {
    const G = '20001';
    const settings = { cooldownSeconds: 600 };
    const h = await setup({
      flow: { cooldownSeconds: 0 },
      sessions: { [sid(G)]: settings },
      rooms: [sid(G)],
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
    });
    await h.reply(sid(G));
    await advance(20_000);
    for (const [cooldownSeconds, content] of [
      [600, '原来的 600 秒'],
      [30, '调小，还没到'],
      [15, '调小，已经过了'],
      [0, '关掉'],
      [60, '重新打开，还没到'],
    ] as const) {
      settings.cooldownSeconds = cooldownSeconds;
      await h.send(groupMsg(G, content));
    }
    expect(h.contents()).toEqual(['调小，已经过了', '关掉']);
  });

  it('非 agent 出站（指令回复）不设冷却', async () => {
    const h = await setup({ trigger: { intervalMode: 'fixed', fixedInterval: 1 } });
    const G = '20001';
    const gw = h.app.bind({ gateway }).gateway.use;

    await gw.dispatchOutbound({ content: '指令结果', sessionId: sid(G), platform: 'onebot', source: 'command' });
    await h.send(groupMsg(G, '指令后的普通消息'));
    expect(h.contents()).toContain('指令后的普通消息');

    // 对照：agent 回复后同样的消息被冷却吞掉
    await h.reply(sid(G));
    await h.send(groupMsg(G, '回复后的普通消息'));
    expect(h.contents()).not.toContain('回复后的普通消息');
  });

  it('平台禁言建出的流控状态在首条入站后补全聊天窗口，回复随之计入冷却', async () => {
    const h = await setup({
      flow: { cooldownSeconds: 30 },
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
      autoReply: () => true,
    });
    const G = '20001';

    h.flow().setMuted(sid(G), 1, 'onebot'); // 适配器同步平台禁言：只知道 sessionId 与平台
    await advance(2_000); // 解禁

    await h.send(groupMsg(G, '解禁后第一条')); // agent 回复 → 按补全的窗口计入，记 30s 冷却
    await advance(5_000);
    await h.send(groupMsg(G, '冷却中的第二条'));
    expect(h.contents(), '30s 冷却应生效').toEqual(['解禁后第一条']);
  });

  it('只在一个群开启限速（全局关闭）：该群回复后限速、非 immediate 被吞，别的群不受影响', async () => {
    const G1 = '20001';
    const G2 = '20002';
    const h = await setup({
      flow: { cooldownSeconds: 0 },
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
      sessions: { [sid(G1)]: { rateLimitWindow: 60, rateLimitMaxReplies: 1 } },
      autoReply: () => true,
    });

    await h.send(groupMsg(G1, 'a1'));
    await h.send(groupMsg(G2, 'b1'));
    expect(h.flow().isRateLimited(sid(G1))).toBe(true);
    expect(h.flow().isRateLimited(sid(G2)), '全局 rateLimitWindow 为 0，别的群不限速').toBe(false);
    await h.send(groupMsg(G1, 'a2'));
    await h.send(groupMsg(G2, 'b2'));
    expect(h.contents()).toEqual(['a1', 'b1', 'b2']);
  });

  it('活跃会话跨过 30 天不被每日清扫删掉：每次过闸刷新最近活动，长窗口限速的计数保留', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const G = '20001';
    const h = await setup({
      flow: { cooldownSeconds: 0, rateLimitWindow: 3 * 24 * 60 * 60, rateLimitMaxReplies: 1 },
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
    });

    await h.send(groupMsg(G, '第 0 天')); // 建出流控状态
    await advance(29 * DAY);
    await h.send(groupMsg(G, '第 29 天'));
    await h.reply(sid(G));
    expect(h.flow().isRateLimited(sid(G))).toBe(true);
    await advance(2 * DAY); // 第 30 天的每日清扫：状态建出已满 30 天，但两天前刚过闸
    expect(h.flow().isRateLimited(sid(G)), '状态被清扫会让限速计数清零').toBe(true);
  });
});

// ────────────────────────────────────────────────────────────
// 内部注入：带 source 的消息（闲置触发、定时任务、工作流）不经触发策略，
// flow 相位对它不查回复后冷却，禁言与限速照常。网关不给它们聊天窗口，flow 判生效范围时与回复计数同一口径：
// 先用流控状态里记下的平台与多方标记，没有再取会话管理记下的出生平台与聊天窗口。真人消息由适配器投递，不设 source。
// ────────────────────────────────────────────────────────────
describe('内部注入（带 source）', () => {
  /** 与定时任务、工作流的节点投递的消息同形：无 sessionType */
  const scheduled = (sessionId: string, content: string): IncomingMessage => ({
    content,
    sessionId,
    platform: 'onebot',
    source: 'scheduler',
  });
  const workflow = (sessionId: string, content: string): IncomingMessage => ({
    content,
    sessionId,
    platform: 'onebot',
    source: 'workflow:wf-1',
  });

  it('trigger 生效范围为全部房间时，定时任务、工作流通知与 agent 节点消息不计数、不被吞，agent 节点的 triggerType 保持 proactive', async () => {
    const h = await setup({ trigger: { audience: 'all', intervalMode: 'fixed', fixedInterval: 5 } });
    const G = '20001';

    await h.send(scheduled(sid(G), '定时提醒'));
    await h.send(workflow(sid(G), '工作流通知'));
    await h.send(agentNode(sid(G), 'agent 节点任务'));
    expect(h.contents(), '内部注入不应被计数判定吞掉').toEqual(['定时提醒', '工作流通知', 'agent 节点任务']);
    expect(h.received.find(m => m.content === 'agent 节点任务')?.triggerType).toBe('proactive');

    // 不计数：真人消息的计数从 1 起，第 5 条才触发（若三条注入被计数，第 2 条就凑满阈值）
    for (let i = 1; i <= 4; i++) await h.send(groupMsg(G, `真人 ${i}`));
    expect(h.contents().filter(c => c.startsWith('真人'))).toEqual([]);
    await h.send(groupMsg(G, '真人 5'));
    expect(h.contents().filter(c => c.startsWith('真人'))).toEqual(['真人 5']);
  });

  it('trigger 生效范围为全部房间时，闲置注入同样跳过策略', async () => {
    const h = await setup({
      trigger: {
        audience: 'all',
        intervalMode: 'fixed',
        fixedInterval: 5,
        idleTriggerScope: 'session',
        idleTriggerStyle: 'fixed',
        idleTriggerMinutes: 1,
        idleTriggerJitter: false,
      },
    });

    await h.send(groupMsg('20001', '随便聊聊'));
    await advance(61_000);
    expect(h.idles()).toHaveLength(1);
  });

  it('flow：带 source 的消息不受冷却挡，但受禁言挡（按流控状态里记下的窗口判为多方房间）', async () => {
    const h = await setup({ flow: { cooldownSeconds: 60 }, autoReply: () => true });
    const G = '20001';

    await h.send(groupMsg(G, `${AT}在吗`)); // agent 回复 → 60s 冷却
    await advance(1_000);
    await h.send(scheduled(sid(G), '冷却中的定时提醒'));
    await h.send(workflow(sid(G), '冷却中的工作流通知'));
    expect(h.contents(), '冷却不应吞掉内部注入').toEqual([`${AT}在吗`, '冷却中的定时提醒', '冷却中的工作流通知']);

    h.flow().setMuted(sid(G), 600, 'onebot');
    await h.send(scheduled(sid(G), '禁言中的定时提醒'));
    expect(h.contents(), '禁言期内部注入同样不说话').not.toContain('禁言中的定时提醒');
  });

  it('定时任务发往安静群（按会话记下的聊天窗口判为多方房间）：不受冷却挡；限速窗口已满时被吞并影子归档，窗口过后放行', async () => {
    // 旧行为：入站只看消息自带的 sessionType，内部注入不带，算范围外、不过限速闸
    const archived: IncomingMessage[] = [];
    const h = await setup({
      flow: { cooldownSeconds: 60, rateLimitWindow: 60, rateLimitMaxReplies: 2 },
      autoReply: () => true,
      archived,
      rooms: [sid('20001')],
    });
    const G = '20001';

    await h.send(scheduled(sid(G), '提醒 1')); // 放行并回复 → 60s 冷却，占 1 个名额
    await advance(1_000);
    await h.send(scheduled(sid(G), '冷却中的提醒 2')); // 不受冷却挡；回复后占满 2 个名额
    expect(h.contents()).toEqual(['提醒 1', '冷却中的提醒 2']);

    await h.send(scheduled(sid(G), '限速中的提醒 3'));
    await h.send(workflow(sid(G), '限速中的工作流通知'));
    expect(h.contents(), '限速窗口已满时内部注入被吞').toEqual(['提醒 1', '冷却中的提醒 2']);
    expect(
      archived.map(m => m.content),
      '被吞的做影子归档',
    ).toEqual(['限速中的提醒 3', '限速中的工作流通知']);

    await advance(60_000);
    await h.send(scheduled(sid(G), '窗口过后的提醒 4'));
    expect(h.contents()).toContain('窗口过后的提醒 4');
  });

  it('发往私聊与 WebUI 的定时任务不受影响：聊天窗口是一对一或没有聊天窗口，默认范围外照常放行', async () => {
    const h = await setup({
      flow: { cooldownSeconds: 60, rateLimitWindow: 60, rateLimitMaxReplies: 1 },
      autoReply: () => true,
      rooms: [privateSid('30001')],
    });
    const webui = (content: string): IncomingMessage => ({
      content,
      sessionId: 'webui-default',
      platform: 'webui',
      source: 'scheduler',
    });

    for (const i of [1, 2]) {
      await h.send(scheduled(privateSid('30001'), `私聊提醒 ${i}`));
      await h.send(webui(`WebUI 提醒 ${i}`));
    }
    expect(h.contents()).toEqual(['私聊提醒 1', 'WebUI 提醒 1', '私聊提醒 2', 'WebUI 提醒 2']);
  });

  it('平台为 internal 的定时任务（WebUI 与配置文件里建的）发往安静群：按会话记下的出生平台与聊天窗口判，回复同样计入；会话表里没有记录的群维持范围外', async () => {
    const h = await setup({
      flow: { cooldownSeconds: 60, rateLimitWindow: 60, rateLimitMaxReplies: 1 },
      autoReply: () => true,
      rooms: [sid('20001')],
    });
    const internal = (groupId: string, content: string): IncomingMessage => ({
      ...scheduled(sid(groupId), content),
      platform: 'internal',
    });

    await h.send(internal('20001', '提醒 1'));
    await h.send(internal('20001', '限速中的提醒 2'));
    await h.send(internal('20002', '没有记录的群 1'));
    await h.send(internal('20002', '没有记录的群 2'));
    expect(h.contents()).toEqual(['提醒 1', '没有记录的群 1', '没有记录的群 2']);
    expect(h.flow().isRateLimited(sid('20001'))).toBe(true);
    expect(h.flow().isRateLimited(sid('20002'))).toBe(false);
  });

  it('流控状态已记下平台与窗口时，平台为 internal 的定时任务按记下的判，回复同样计入', async () => {
    const h = await setup({
      flow: { cooldownSeconds: 0, rateLimitWindow: 60, rateLimitMaxReplies: 2 },
      autoReply: () => true,
    });
    const G = '20001';
    const internal = (content: string): IncomingMessage => ({ ...scheduled(sid(G), content), platform: 'internal' });

    await h.send(groupMsg(G, `${AT}在吗`)); // 真人消息记下 onebot 与多方；回复占 1 个名额
    await h.send(internal('提醒 1')); // 放行；回复的平台是 internal，按记下的计入，占满 2 个名额
    await h.send(internal('限速中的提醒 2'));
    expect(h.contents()).toEqual([`${AT}在吗`, '提醒 1']);
  });

  it('定时注入到达 agent 时消息仍不带会话类型：按会话记下的窗口只进流控状态，不回写消息', async () => {
    const h = await setup({ flow: { rateLimitWindow: 60, rateLimitMaxReplies: 1 }, rooms: [sid('20001')] });
    await h.send(scheduled(sid('20001'), '提醒'));
    expect(h.contents()).toEqual(['提醒']);
    expect(h.received[0]?.sessionType).toBeUndefined();
  });

  it('闲置注入与 agent 节点消息发往限速已满的群同样被吞（按会话记下的聊天窗口判为多方房间）；被吞的都交给存档，落不落档由存档定', async () => {
    const archived: IncomingMessage[] = [];
    const h = await setup({
      flow: { rateLimitWindow: 60, rateLimitMaxReplies: 1 },
      autoReply: () => true,
      archived,
      rooms: [sid('20001')],
    });
    const G = '20001';

    await h.send(scheduled(sid(G), '提醒')); // 放行并回复，占满 1 个名额
    await h.send({
      content: 'idle',
      sessionId: sid(G),
      platform: 'onebot',
      source: 'idle-trigger',
      triggerType: 'idle',
    });
    await h.send(agentNode(sid(G), '限速中的 agent 节点任务'));
    expect(h.contents()).toEqual(['提醒']);
    expect(archived.map(m => m.content)).toEqual(['idle', '限速中的 agent 节点任务']);
  });

  it('flow 相位：禁言期闲置注入也被吞，解禁后放行', async () => {
    const h = await setup();
    const G = '20001';
    const idle = (): IncomingMessage => ({
      content: 'idle',
      sessionId: sid(G),
      platform: 'onebot',
      source: 'idle-trigger',
      triggerType: 'idle',
    });

    h.flow().setMuted(sid(G), 600, 'onebot');
    await h.send(idle());
    expect(h.idles()).toHaveLength(0);

    await advance(601_000);
    await h.send(idle());
    expect(h.idles()).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────
// 计数与判定
// ────────────────────────────────────────────────────────────
describe('计数与判定', () => {
  it('判定放行即复位计数', async () => {
    const h = await setup({ trigger: { intervalMode: 'fixed', fixedInterval: 3 } });
    const G = '20001';

    for (let i = 1; i <= 3; i++) await h.send(groupMsg(G, `m${i}`));
    expect(h.contents()).toEqual(['m3']);
    await h.send(groupMsg(G, 'm4'));
    expect(h.contents(), '触发后计数应从 0 起').toEqual(['m3']);
  });

  it('dynamic：放行后动态阈值回到上限', async () => {
    const h = await setup({ trigger: { intervalMode: 'dynamic' } });
    const G = '20001';

    await h.send(groupMsg(G, 'd1'));
    await h.send(groupMsg(G, 'd2')); // 0.21 + 0.22 ≥ 下限 0.3 → 放行
    expect(h.contents()).toEqual(['d2']);
    await h.send(groupMsg(G, 'd3'));
    await h.send(groupMsg(G, 'd4')); // 约 0.47，低于刚放行后的阈值（接近上限 0.85）
    expect(h.contents(), '刚放行后阈值应接近上限').toEqual(['d2']);
  });

  it('同一用户连续发言的活跃指数增量逐条抬高', async () => {
    // 增量 = 0.2 × (1 + 0.05 × 该用户累计条数)：同一人两条 0.21 + 0.22 = 0.43，两个人各一条 0.21 + 0.21 = 0.42
    const h = await setup({ trigger: { intervalMode: 'dynamic', activityScoreLower: 0.425 } });

    await h.send(groupMsg('20001', 'A1', '30001'));
    await h.send(groupMsg('20001', 'A2', '30001'));
    expect(h.contents(), '同一用户第二条应跨过阈值').toEqual(['A2']);

    await h.send(groupMsg('20002', 'B1', '30002'));
    await h.send(groupMsg('20002', 'C1', '30003'));
    expect(h.contents(), '两个人各一条不应跨过阈值').toEqual(['A2']);
  });

  it('scoreDecayMinutes：活跃指数按距上一条真人消息的时间衰减，隔 9 分钟的第二条不放行、连发的放行', async () => {
    // 衰减按上一条消息的时间算，须在记下本条的最近消息时间之前算；次序颠倒时间隔恒为 0、衰减失效
    const h = await setup({ trigger: { intervalMode: 'dynamic', scoreDecayMinutes: 10 } });

    await h.send(groupMsg('20001', 'A1'));
    await h.send(groupMsg('20001', 'A2')); // 0.21 + 0.22 = 0.43 ≥ 下限 0.3
    expect(h.contents()).toEqual(['A2']);

    await h.send(groupMsg('20002', 'B1')); // 0.21
    await advance(9 * 60_000); // 衰减到 0.1 倍
    await h.send(groupMsg('20002', 'B2')); // 0.021 + 0.22 = 0.241 < 0.3
    expect(h.contents(), '隔 9 分钟后活跃指数应已衰减，第二条不应放行').toEqual(['A2']);
  });

  it('30 天无活动的会话状态被清扫，旧计数不跨月残留', async () => {
    const h = await setup({ trigger: { intervalMode: 'fixed', fixedInterval: 3 } });
    const G = '20001';

    await h.send(groupMsg(G, 'a1'));
    await h.send(groupMsg(G, 'a2'));
    await advance(32 * 24 * 60 * 60 * 1000);
    await h.send(groupMsg(G, 'a3'));
    expect(h.contents(), '31 天前的计数应随状态淘汰').not.toContain('a3');
  });

  it('默认配置（intervalMode 为 both、fixedInterval 为 5）：第 2 条由活跃指数放行', async () => {
    const h = await setup();
    const G = '20001';

    await h.send(groupMsg(G, 'm1'));
    await h.send(groupMsg(G, 'm2')); // 0.2 × 1.05 + 0.2 × 1.1 = 0.43 ≥ 下限 0.3，计数只有 2
    expect(h.contents()).toEqual(['m2']);
  });

  it('both：计数先到、活跃指数未到时同样放行', async () => {
    // 上限抬到 5：放行后阈值回到 5，之后只有计数能先达标
    const h = await setup({ trigger: { fixedInterval: 2, activityScoreUpper: 5 } });
    const G = '20001';

    for (let i = 1; i <= 4; i++) await h.send(groupMsg(G, `m${i}`));
    // m1：0.5 × 1.05 ≥ 下限 0.3，由活跃指数放行；m3：计数 2，活跃指数约 1.1，远低于阈值，由计数放行
    expect(h.contents()).toEqual(['m1', 'm3']);
  });

  it('按群设的 fixedInterval 与 intervalMode：只影响该群', async () => {
    const G1 = '20001';
    const G2 = '20002';
    const G3 = '20003';
    const h = await setup({
      trigger: { intervalMode: 'fixed', fixedInterval: 100 },
      sessions: {
        [sid(G1)]: { fixedInterval: 1 },
        [sid(G2)]: { intervalMode: 'dynamic', fixedInterval: 5 },
      },
    });

    for (const g of [G1, G2, G3]) {
      await h.send(groupMsg(g, `${g}-1`));
      await h.send(groupMsg(g, `${g}-2`));
    }
    // G1：每条都放行；G2：按活跃指数第 2 条放行；G3 走全局（fixed、100 条）不放行
    expect(h.contents()).toEqual([`${G1}-1`, `${G1}-2`, `${G2}-2`]);
  });
});

// ────────────────────────────────────────────────────────────
// 闲置触发（session / platform 档）
// ────────────────────────────────────────────────────────────
describe('闲置触发', () => {
  const sessionIdle = (style: 'fixed' | 'exponential', extra: Record<string, unknown> = {}) => ({
    idleTriggerScope: 'session',
    idleTriggerStyle: style,
    idleTriggerMinutes: 1,
    idleTriggerMaxMinutes: 60,
    idleTriggerJitter: false,
    ...extra,
  });

  it('禁言期到点跳过、不翻倍退避：解禁后按基础间隔恢复', async () => {
    const h = await setup({ trigger: sessionIdle('exponential') });
    const G = '20001';

    await h.send(groupMsg(G, '随便聊聊'));
    h.flow().setMuted(sid(G), 600, 'onebot');
    await advance(601_000); // 解禁
    await advance(61_000);
    expect(h.idles().length, '解禁后一个基础间隔内应有 idle').toBeGreaterThan(0);
  });

  // 禁言期内的真人消息同样算闲置活动：只是不计数
  /** 禁言期内每 30s 一条真人消息，t=30s 到 t=270s（调用前处于 t=0） */
  async function chatDuringMute(h: Harness, groupId: string): Promise<void> {
    for (let t = 30; t <= 270; t += 30) {
      await advance(30_000);
      await h.send(groupMsg(groupId, `禁言期闲聊 ${t}`));
    }
  }

  it('关键词禁言期内的真人消息重排 session 档闲置：最后一条之后满间隔才发出', async () => {
    const h = await setup({
      trigger: sessionIdle('fixed', { idleTriggerMinutes: 3, muteKeywords: '闭嘴', muteTimeSeconds: 300 }),
    });
    const G = '20001';

    await h.send(groupMsg(G, '随便聊聊')); // t=0，闲置排在 t=180s
    await h.send(groupMsg(G, '你闭嘴吧')); // 禁言到 t=300s
    await chatDuringMute(h, G); // 最后一条在 t=270s
    await advance(179_000); // t=449s
    expect(h.idles(), '最后一条真人消息之后不满 3 分钟不应有闲置提示').toHaveLength(0);
    await advance(2_000); // t=451s
    expect(h.idles()).toHaveLength(1);
  });

  it('命中禁言关键词的那条本身算真人活动：闲置从它起算', async () => {
    const h = await setup({
      trigger: sessionIdle('fixed', { idleTriggerMinutes: 3, muteKeywords: '闭嘴', muteTimeSeconds: 30 }),
    });
    const G = '20001';

    await h.send(groupMsg(G, '随便聊聊')); // t=0，闲置排在 t=180s
    await advance(60_000);
    await h.send(groupMsg(G, '你闭嘴吧')); // t=60s，禁言到 t=90s，闲置改排在 t=240s
    await advance(179_000); // t=239s
    expect(h.idles(), '关键词那条之后不满 3 分钟不应有闲置提示').toHaveLength(0);
    await advance(2_000); // t=241s
    expect(h.idles()).toHaveLength(1);
  });

  it('平台禁言先于任何消息：禁言期的真人消息建起会话状态，解禁后从最后一条起满间隔发出闲置提示', async () => {
    const h = await setup({ trigger: sessionIdle('fixed', { idleTriggerMinutes: 3 }) });
    const G = '20001';

    h.flow().setMuted(sid(G), 300, 'onebot'); // t=0，本插件此时还没有该会话的状态
    await chatDuringMute(h, G);
    await advance(179_000); // t=449s
    expect(h.idles()).toHaveLength(0);
    await advance(2_000); // t=451s
    expect(h.idles(), '只在禁言期说过话的会话，解禁后同样有闲置提示').toHaveLength(1);
  });

  it('platform 档 all-quiet：禁言期内的真人消息推迟全部静默的计时', async () => {
    const h = await setup({
      trigger: { idleTriggerScope: 'platform', idleTriggerStrategy: 'all-quiet', idleTriggerMinutes: 3 },
    });
    const G = '20001';

    await h.send(groupMsg(G, '随便聊聊')); // t=0
    h.flow().setMuted(sid(G), 300, 'onebot'); // 平台禁言到 t=300s
    await chatDuringMute(h, G);
    await advance(179_000); // t=449s
    expect(h.idles(), '最后一条真人消息之后不满 3 分钟不算全部静默').toHaveLength(0);
    await advance(2_000); // t=451s
    expect(h.idles().map(m => m.sessionId)).toEqual([sid(G)]);
  });

  it('真人消息把退避复位为 1', async () => {
    const h = await setup({ trigger: sessionIdle('exponential') });
    const G = '20001';

    await h.send(groupMsg(G, '随便聊聊')); // t=0
    await advance(60_500); // 第一次 idle，退避 x2
    expect(h.idles()).toHaveLength(1);
    await advance(40_000); // t≈100.5s
    await h.send(groupMsg(G, '又来一条')); // 退避复位 → t≈160.5s 再次 idle
    await advance(62_000); // t≈162.5s（未复位则要到 t≈220.5s）
    expect(h.idles(), '真人活动后应按 x1 重排').toHaveLength(2);
  });

  it('平台禁言期内的真人消息同样把退避复位为 1', async () => {
    const h = await setup({ trigger: sessionIdle('exponential') });
    const G = '20001';

    await h.send(groupMsg(G, '随便聊聊')); // t=0
    await advance(60_500); // t=60s 第一次 idle，退避 x2，下一次排在 t=180s
    expect(h.idles()).toHaveLength(1);
    await advance(9_500); // t=70s
    h.flow().setMuted(sid(G), 30, 'onebot'); // 禁言到 t=100s
    await advance(20_000); // t=90s
    await h.send(groupMsg(G, '禁言期闲聊')); // 退避复位 → t=150s 再次 idle（未复位则要到 t=210s）
    await advance(59_000); // t=149s
    expect(h.idles()).toHaveLength(1);
    await advance(2_000); // t=151s
    expect(h.idles(), '禁言期的真人消息应把退避复位为 1').toHaveLength(2);
  });

  it('session 档：agent 回复后从回复时刻重排', async () => {
    const h = await setup({ trigger: sessionIdle('fixed') });
    const G = '20001';

    await h.send(groupMsg(G, '随便聊聊')); // t=0，排在 t=60s
    await advance(30_000);
    await h.reply(sid(G)); // t=30s，重排到 t=90s
    await advance(40_000); // t=70s
    expect(h.idles(), '回复后应从回复时刻重排').toHaveLength(0);
    await advance(25_000); // t=95s
    expect(h.idles()).toHaveLength(1);
  });

  it('全局关闭、只在一个群设成 session 档：只有该群按时收到闲置注入', async () => {
    const G1 = '20001';
    const G2 = '20002';
    const h = await setup({
      sessions: { [sid(G1)]: { idleTriggerScope: 'session', idleTriggerMinutes: 1, idleTriggerJitter: false } },
    });

    await h.send(groupMsg(G1, '随便聊聊'));
    await h.send(groupMsg(G2, '随便聊聊'));
    await advance(61_000);
    expect(h.idles().map(m => m.sessionId)).toEqual([sid(G1)]);
  });

  it('exponential 退避封顶 idleTriggerMaxMinutes', async () => {
    const h = await setup({ trigger: sessionIdle('exponential', { idleTriggerMaxMinutes: 2 }) });

    await h.send(groupMsg('20001', '随便聊聊')); // idle 于 t=60s、180s、300s、420s（封顶 2 分钟）
    await advance(7 * 60_000 + 1_000);
    expect(h.idles()).toHaveLength(4);
  });

  // 计时器的时长超过 2147483647 毫秒（约 24.8 天）时按 1 毫秒算
  const MONTH = 30 * 24 * 60;
  const DAYS = 24 * 60 * 60_000;

  it.each<[string, SetupOptions, number]>([
    [
      'session 档 fixed，写进插件配置：按默认的 180 分钟',
      { trigger: sessionIdle('fixed', { idleTriggerMinutes: MONTH }) },
      180,
    ],
    [
      'session 档 exponential，退避上限写成一个月：上限按默认的一天',
      { trigger: sessionIdle('exponential', { idleTriggerMinutes: 2 * 24 * 60, idleTriggerMaxMinutes: MONTH }) },
      1440,
    ],
    [
      'platform 档 fixed：按默认',
      { trigger: { idleTriggerScope: 'platform', idleTriggerStrategy: 'fixed', idleTriggerMinutes: MONTH } },
      180,
    ],
    ['platform 档 all-quiet：按默认', { trigger: { idleTriggerScope: 'platform', idleTriggerMinutes: MONTH } }, 180],
    [
      '只在一个会话上写：按插件配置里的',
      {
        trigger: sessionIdle('fixed', { idleTriggerMinutes: 5 }),
        sessions: { [sid('20001')]: { idleTriggerMinutes: MONTH } },
      },
      5,
    ],
  ])('闲置分钟写成一个月（超过上限）不会马上开口。%s', async (_name, opts, minutes) => {
    const h = await setup(opts);
    await h.send(groupMsg('20001', '随便聊聊'));
    await advance(1_000);
    expect(h.idles()).toHaveLength(0);
    await advance(minutes * 60_000 - 1_001);
    expect(h.idles()).toHaveLength(0);
    await advance(2);
    expect(h.idles()).toHaveLength(1);
  });

  it.each<[string, SetupOptions]>([
    [
      '插件配置里写 0',
      { trigger: { idleTriggerScope: 'session', idleTriggerJitter: false, idleTriggerMaxMinutes: 0 } },
    ],
    ['插件配置里写负数，开着抖动', { trigger: { idleTriggerScope: 'session', idleTriggerMaxMinutes: -1 } }],
    [
      '只在一个会话上写 0',
      {
        trigger: { idleTriggerScope: 'session', idleTriggerJitter: false },
        sessions: { [sid('20001')]: { idleTriggerMaxMinutes: 0 } },
      },
    ],
  ])('退避上限写 0 或负数：按没设处理，静默一天里按 180、360、720 分钟退避，不会一分钟开口一次。%s', async (_name, opts) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // 抖动取中间，不偏
    onTestFinished(() => void vi.restoreAllMocks());
    const h = await setup(opts);
    await h.send(groupMsg('20001', '随便聊聊'));
    await advance(180 * 60_000 - 1_000);
    expect(h.idles()).toHaveLength(0);
    await advance((24 - 3) * 60 * 60_000 + 1_000);
    expect(h.idles()).toHaveLength(3);
  });

  it.each<[string, Record<string, unknown>]>([
    ['session 档、关着抖动', sessionIdle('fixed')],
    ['platform 档 fixed', { idleTriggerScope: 'platform', idleTriggerStrategy: 'fixed' }],
    ['platform 档 all-quiet', { idleTriggerScope: 'platform' }],
  ])('闲置分钟写成不到一分钟的小数：间隔不低于 60 秒；写 0 或负数不排。%s', async (_name, trigger) => {
    const spoken = async (idleTriggerMinutes: number) => {
      const h = await setup({ trigger: { ...trigger, idleTriggerMinutes } });
      await h.send(groupMsg('20001', '随便聊聊'));
      const counts: number[] = [];
      for (const ms of [59_000, 2_000, 9 * 60_000]) {
        await advance(ms);
        counts.push(h.idles().length);
      }
      return counts;
    };
    expect(await spoken(0.01)).toEqual([0, 1, 10]);
    expect(await spoken(0)).toEqual([0, 0, 0]);
    expect(await spoken(-5)).toEqual([0, 0, 0]);
  });

  it.each([
    0,
    1 - Number.EPSILON,
  ])('闲置分钟写成上限 28800（20 天）、开着抖动：等足 18 到 22 天才开口（随机数 %d）', async random => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    onTestFinished(() => void vi.restoreAllMocks());
    const h = await setup({ trigger: sessionIdle('fixed', { idleTriggerMinutes: 28_800, idleTriggerJitter: true }) });
    await h.send(groupMsg('20001', '随便聊聊'));
    const due = (random === 0 ? 18 : 22) * DAYS;
    await advance(due - 1_000);
    expect(h.idles()).toHaveLength(0);
    await advance(2_000);
    expect(h.idles()).toHaveLength(1);
  });

  it('platform 档：agent 真实回复记为活动，下一轮不选刚回复过的会话', async () => {
    const h = await setup({
      trigger: { idleTriggerScope: 'platform', idleTriggerStrategy: 'fixed', idleTriggerMinutes: 1 },
    });
    const A = '20001';
    const B = '20002';

    await h.send(groupMsg(A, '随便聊聊'));
    await advance(10_000);
    await h.send(groupMsg(B, '随便聊聊'));
    await advance(20_000);
    await h.reply(sid(A)); // t=30s：A 有 bot 活动，比 B 新
    await advance(31_000); // t≈61s tick
    expect(h.idles().map(m => m.sessionId)).toEqual([sid(B)]);
  });

  it('插件停用时清掉 session 档定时器', async () => {
    const h = await setup({ trigger: sessionIdle('fixed') });

    const baseline = vi.getTimerCount(); // 两插件各有一个每日清扫定时器
    await h.send(groupMsg('20001', '随便聊聊'));
    expect(vi.getTimerCount(), '已排上 idle 定时器').toBe(baseline + 1);
    await h.app.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('闲置回合在途时停用插件：回合结束后不再排定时器', async () => {
    const turn = deferred();
    const h = await setup({
      trigger: sessionIdle('fixed'),
      hold: m => (m.source === 'idle-trigger' ? turn.promise : Promise.resolve()),
    });
    await h.send(groupMsg('20001', '随便聊聊'));
    await advance(60_500); // 闲置注入到达 agent，回合挂起
    expect(h.idles()).toHaveLength(1);

    expect(await h.app.plugins.disable(triggerPolicyPlugin.name)).toBe(true);
    await flush();
    const afterDisable = vi.getTimerCount(); // 只剩 flow-control 的每日清扫
    turn.resolve();
    await flush();
    expect(vi.getTimerCount(), '在途回合结束后不应给已停用的实例排定时器').toBe(afterDisable);
    await advance(5 * 61_000);
    expect(vi.getTimerCount()).toBe(afterDisable);
    expect(h.idles()).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────
// 影子归档：被吞掉的真人消息进档，下次触发时作为上下文
// ────────────────────────────────────────────────────────────
describe('影子归档', () => {
  it('未触发、禁言关键词、禁言期的消息都入档，禁言期消息只归档一次', async () => {
    const archived: IncomingMessage[] = [];
    const h = await setup({
      trigger: { muteKeywords: '闭嘴', muteTimeSeconds: 60 },
      archived,
    });
    const G = '20001';

    await h.send(groupMsg(G, '未触发的一条'));
    await h.send(groupMsg(G, '你闭嘴吧'));
    await h.send(groupMsg(G, '禁言期'));
    const got = archived.map(m => m.content);
    expect(got).toEqual(['未触发的一条', '你闭嘴吧', '禁言期']);
    expect(h.received).toHaveLength(0);
  });

  it('冷却吞掉的消息入档', async () => {
    const archived: IncomingMessage[] = [];
    const h = await setup({
      flow: { cooldownSeconds: 10 },
      trigger: { intervalMode: 'fixed', fixedInterval: 1 },
      autoReply: () => true,
      archived,
    });

    await h.send(groupMsg('20001', '第一条'));
    await h.send(groupMsg('20001', '冷却中'));
    expect(h.contents()).not.toContain('冷却中');
    expect(archived.map(m => m.content)).toContain('冷却中');
  });
});

// ────────────────────────────────────────────────────────────
// 同一个人叫得太勤：@、叫名字、戳一戳都算叫她，窗口内超过上限的那几次按没点名她的判，之后照常受冷却与限速
// ────────────────────────────────────────────────────────────
describe('同一个人在一个群里叫得太勤', () => {
  /** 没点名她的不开口：到得了 agent 的都是按点名放行的 */
  const trigger = { intervalMode: 'fixed', fixedInterval: 1000, triggerNames: '小艾' };
  const MIN = 60_000;
  const G = '20001';

  it('默认 10 分钟里前 6 次照常，之后的不再按点名放行，话照样存下；别的人与别的群不受影响；窗口过去又照常', async () => {
    const archived: IncomingMessage[] = [];
    const h = await setup({ trigger, archived });
    const calls = [
      groupMsg(G, `${AT}一`),
      groupMsg(G, '小艾二'),
      pokeMsg(G, '群友'),
      groupMsg(G, `${AT}四`),
      groupMsg(G, `${AT}五`),
      groupMsg(G, `${AT}六`),
    ];
    for (const call of calls) {
      await h.send(call);
      await advance(MIN);
    }
    expect(h.received).toHaveLength(6);
    await h.send(groupMsg(G, `${AT}七`));
    await h.send(pokeMsg(G, '群友'));
    expect(h.received).toHaveLength(6);
    expect(archived.map(m => m.content)).toContain(`${AT}七`);

    await h.send(groupMsg(G, `${AT}别人`, '30002'));
    await h.send(groupMsg('20002', `${AT}别的群`));
    expect(h.contents().slice(6)).toEqual([`${AT}别人`, `${AT}别的群`]);

    // 最早的几次出了窗口：10 分钟里连这一次不超过 6 次
    await advance(7 * MIN);
    await h.send(groupMsg(G, `${AT}又来`));
    expect(h.contents().at(-1)).toBe(`${AT}又来`);
  });

  it('按没点名的判时到了间隔照样放行，触发类型是 interval：受冷却管', async () => {
    const h = await setup({
      trigger: { ...trigger, fixedInterval: 1 },
      flow: { callLimitMaxCalls: 1, cooldownSeconds: 30 },
      autoReply: () => true,
    });
    await h.send(groupMsg(G, `${AT}一`));
    await h.send(groupMsg(G, `${AT}二`));
    expect(h.contents(), '回过之后在冷却').toEqual([`${AT}一`]);
    await advance(31_000);
    await h.send(groupMsg(G, `${AT}三`));
    expect(h.received.map(m => [m.content, m.triggerType])).toEqual([
      [`${AT}一`, 'immediate'],
      [`${AT}三`, 'interval'],
    ]);
  });

  it('次数按群设，设成 0 不限；owner 不算', async () => {
    const h = await setup({
      trigger,
      rooms: [sid(G), sid('20002')],
      sessions: { [sid(G)]: { callLimitMaxCalls: 1 }, [sid('20002')]: { callLimitMaxCalls: 0 } },
      owner: '30009',
    });
    for (const content of [`${AT}一`, `${AT}二`]) await h.send(groupMsg(G, content));
    for (let i = 0; i < 8; i++) await h.send(groupMsg('20002', `${AT}不限${i}`));
    for (let i = 0; i < 8; i++) await h.send(groupMsg(G, `${AT}主人${i}`, '30009'));
    expect(h.contents().filter(text => !/不限|主人/.test(text))).toEqual([`${AT}一`]);
    expect(h.contents().filter(text => text.includes('不限'))).toHaveLength(8);
    expect(h.contents().filter(text => text.includes('主人'))).toHaveLength(8);
  });

  it('只计点名她的：同一个人平常说的话不计；没有账号的认不出是谁，不计', async () => {
    const h = await setup({ trigger, flow: { callLimitMaxCalls: 1 } });
    for (let i = 0; i < 3; i++) await h.send(groupMsg(G, `闲聊${i}`));
    await h.send(groupMsg(G, `${AT}一`));
    for (let i = 0; i < 3; i++) await h.send({ ...groupMsg(G, `${AT}无名${i}`), userId: undefined });
    expect(h.contents()).toEqual([`${AT}一`, `${AT}无名0`, `${AT}无名1`, `${AT}无名2`]);
  });

  it('流控不管的房间（生效范围外）不限', async () => {
    const h = await setup({ trigger, flow: { audience: 'off', callLimitMaxCalls: 1 } });
    for (let i = 0; i < 3; i++) await h.send(groupMsg(G, `${AT}${i}`));
    expect(h.received).toHaveLength(3);
  });

  it('敲指令接着走的（预设了 immediate）不算叫她，也不受限', async () => {
    const h = await setup({ trigger, flow: { callLimitMaxCalls: 1 } });
    for (let i = 0; i < 3; i++) await h.send({ ...groupMsg(G, `指令${i}`), triggerType: 'immediate' });
    await h.send(groupMsg(G, `${AT}一`));
    expect(h.received).toHaveLength(4);
  });
});
