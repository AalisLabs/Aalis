import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { flowControl } from '../../packages/api-flow-control/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import layaPlugin from '../../packages/plugin-trigger-laya/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { registerNetwork } from '../fixtures/network.js';

// ════════════════════════════════════════════════════════════
// 指令的处理函数交回接着走（{ continueWith }）：入站消息里不排队的指令交回它时，这条消息以交回的那段话为正文接着往下走（触发
// 判定、流量控制、交给 agent），人、发言者、来源与平台不变，一到就记进聊天记录的也是这段话；注入的指令接着走的那条保持注入的
// 来源与这一轮的人；禁言期照样被流控挡下。没交回它的指令照旧到此为止；排队的指令交回它不往下走、记一条错误。真人的那条预设为
// 点名她（triggerType 为 immediate）：群里经触发插件时不再判要不要开口（规则的不看点名与计数，模型的不问侧车），禁言期与禁言
// 关键词照查，流控对它不查冷却。经真实的网关、指令、流控与触发插件，agent 是记下收到什么的替身，模型触发的侧车是本地假服务
// ════════════════════════════════════════════════════════════

const GROUP = {
  sessionId: 'onebot:10000:group:20001',
  platform: 'onebot',
  sessionType: 'group',
  groupId: '20001',
  selfId: '10000',
  userId: '30001',
  nickname: '群友',
};

const apps: App[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

/** 模型触发的假侧车：记下被问了几次，一律判不开口 */
async function startSidecar() {
  const sidecar = { url: '', requests: 0 };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      sidecar.requests++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ logit: -3, threshold: 0, version: 'v-test' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  sidecar.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return sidecar;
}

/** 只记 error 的 logger：排队的指令交回接着走时记的那条 */
function errorLogger(errors: string[]): Logger {
  const noop = () => undefined;
  const logger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: (message: string) => void errors.push(message),
    child: () => logger,
  } as unknown as Logger;
  return logger;
}

/** 群里生效的触发插件：规则的或模型的，带它的插件配置 */
type TriggerChoice = { kind: 'policy' | 'laya'; config?: Record<string, unknown> };

async function boot(trigger?: TriggerChoice) {
  const errors: string[] = [];
  const app = new App({ logger: errorLogger(errors) });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, gateway, commands, flowControl });
  /** 一到就交给 agent 记下的（gateway 在指令相位之后调 arrive），与交给 agent 开轮的 */
  const arrived: string[] = [];
  const handled: IncomingMessage[] = [];
  host.provide.use(agent, {
    arrive: async (message: IncomingMessage) => void arrived.push(message.content ?? ''),
    idle: async () => {},
    // 设禁言时流控停下这个会话在跑的一轮
    abort: () => false,
    handleMessage: async (message: IncomingMessage) => void handled.push(message),
  } as never);
  host.provide.use(storage, memoryStorage().service as never);
  await app.plugins.register(gatewayPlugin, {});
  await app.plugins.register(flowControlPlugin, {});
  let sidecar: Awaited<ReturnType<typeof startSidecar>> | undefined;
  if (trigger?.kind === 'policy') await app.plugins.register(triggerPolicyPlugin, trigger.config ?? {});
  if (trigger?.kind === 'laya') {
    sidecar = await startSidecar();
    // 模型触发的依赖：取判定窗口的历史（空）、归档吞掉的消息（不记）、连侧车的网络
    host.provide.use(memory, { getFullHistory: async () => [] } as never);
    host.provide.use(messageArchive, { archiveIncoming: async () => undefined } as never);
    await registerNetwork(app);
    await app.plugins.register(layaPlugin, { endpoint: sidecar.url, externalSidecar: true, ...trigger.config });
  }
  await app.plugins.register(commandsPlugin, {});
  const triggerPlugin = trigger && { policy: triggerPolicyPlugin, laya: layaPlugin }[trigger.kind];
  for (const p of [gatewayPlugin, flowControlPlugin, commandsPlugin, ...(triggerPlugin ? [triggerPlugin] : [])]) {
    const state = app.plugins.getPlugin(p.name)?.state;
    if (state !== 'active') throw new Error(`${p.name} 未激活（state=${state}）`);
  }
  // 不排队、交回接着走的指令（照原文截的与另写的）；排队、交回接着走的指令；只回一句话的指令
  host.commands.use
    .command('go [words:raw]', '接着走', { policy: { level: 0, confirm: false }, immediate: true })
    .action((_argv, words) => ({ continueWith: String(words) }));
  host.commands.use
    .command('late [words:raw]', '排队又接着走', { policy: { level: 0, confirm: false } })
    .action((_argv, words) => ({ continueWith: String(words) }));
  host.commands.use
    .command('brief [words:raw]', '只留开头两个字接着走', { policy: { level: 0, confirm: false }, immediate: true })
    .action((_argv, words) => ({ continueWith: `${String(words).slice(0, 2)}！` }));
  host.commands.use.command('plain', '只回一句', { policy: { level: 0, confirm: false } }).action(() => 'ok');
  const replies: string[] = [];
  host.events.use.on('outbound:message', (message: OutgoingMessage) => void replies.push(message.content));
  return {
    host,
    sidecar,
    errors,
    arrived,
    handled,
    replies,
    send: (message: IncomingMessage) => host.gateway.use.ingressMessage(message),
  };
}

describe('处理函数交回接着走', () => {
  it('不排队的指令：同一条消息以那段话为正文往下走，人、发言者、来源与平台不变，预设为点名她，记进聊天记录的也是那段话，指令不回话', async () => {
    const s = await boot();
    const message: IncomingMessage = { ...GROUP, content: '/go 你好，"帮我" 看看' };
    await s.send(message);
    expect(s.handled).toHaveLength(1);
    expect(s.handled[0]).toBe(message);
    // 网关另写的只有到达序号、收到的时刻与交接时刻
    const { arrival: _arrival, receivedAt: _receivedAt, handedOver: _handedOver, ...rest } = message;
    expect(rest).toEqual({ ...GROUP, content: '你好，"帮我" 看看', triggerType: 'immediate' });
    expect(s.arrived).toEqual(['你好，"帮我" 看看']);
    expect(s.replies).toEqual([]);
  });

  it('没交回接着走的指令照旧到此为止：回它的话，不往下走', async () => {
    const s = await boot();
    await s.send({ ...GROUP, content: '/plain' });
    expect(s.replies).toEqual(['ok']);
    expect([s.handled, s.arrived]).toEqual([[], []]);
  });

  it('排队的指令交回接着走：不往下走、不回话，记一条错误', async () => {
    const s = await boot();
    await s.send({ ...GROUP, content: '/late 你好' });
    expect([s.handled, s.arrived, s.replies]).toEqual([[], [], []]);
    expect(s.errors).toEqual([expect.stringContaining('/late 你好')]);
  });

  it('注入的指令（声明了 ownerApproved）接着走：那一条保持注入的来源与这一轮的人，不预设触发类型', async () => {
    const s = await boot();
    const people = [{ platform: 'onebot', userId: '30001' }];
    await s.send({
      sessionId: GROUP.sessionId,
      platform: 'onebot',
      content: '/go 到点了',
      source: 'scheduler',
      ownerApproved: true,
      people,
    });
    expect(s.handled).toEqual([
      expect.objectContaining({ content: '到点了', source: 'scheduler', ownerApproved: true, people }),
    ]);
    expect(s.handled[0].userId).toBeUndefined();
    expect(s.handled[0].triggerType).toBeUndefined();
  });

  it('禁言期：接着走的那条照样被流控挡下', async () => {
    const s = await boot();
    s.host.flowControl.use.setMuted(GROUP.sessionId, 60, 'onebot');
    await s.send({ ...GROUP, content: '/go 你好' });
    expect(s.handled).toEqual([]);
  });
});

describe('群里经触发插件', () => {
  const kinds = ['policy', 'laya'] as const;

  it.each(
    kinds,
  )('%s：不点名敲的接着走按点名她算，照样开口，模型触发不问侧车；同样的话不带指令时照常判定', async kind => {
    const s = await boot({ kind, config: kind === 'policy' ? { intervalMode: 'fixed', fixedInterval: 5 } : {} });
    await s.send({ ...GROUP, content: '你好' });
    expect(s.handled).toEqual([]);
    const asked = s.sidecar?.requests;
    await s.send({ ...GROUP, content: '/go 你好' });
    expect(s.handled.map(m => [m.content, m.triggerType])).toEqual([['你好', 'immediate']]);
    if (kind === 'laya') expect([asked, s.sidecar?.requests]).toEqual([1, 1]);
  });

  it.each(kinds)('%s：禁言期里接着走的那条照样被吞', async kind => {
    const s = await boot({ kind });
    s.host.flowControl.use.setMuted(GROUP.sessionId, 60, 'onebot');
    await s.send({ ...GROUP, content: '/go 你好' });
    expect(s.handled).toEqual([]);
  });

  it.each(kinds)('%s：接着走的话里有禁言关键词：被吞，并设禁言', async kind => {
    const s = await boot({ kind, config: { muteKeywords: '闭嘴' } });
    await s.send({ ...GROUP, content: '/go 你闭嘴吧' });
    expect(s.handled).toEqual([]);
    expect(s.host.flowControl.use.isMuted(GROUP.sessionId)).toBe(true);
  });

  it('分不出后面哪些是他写的（交回的不是照原文截的，或指令那一截拆在两段文字里）：查的是交回的整段，不再查指令', async () => {
    const s = await boot({ kind: 'policy', config: { muteKeywords: '闭嘴、go' } });
    await s.send({ ...GROUP, content: '/go 你好', said: '/go\n 你好' });
    expect(s.handled.map(m => m.content)).toEqual(['你好']);
    await s.send({ ...GROUP, content: '/brief 闭嘴，别说了', said: '/brief 闭嘴，别说了' });
    expect(s.handled).toHaveLength(1);
    expect(s.host.flowControl.use.isMuted(GROUP.sessionId)).toBe(true);
  });

  it('回复后的冷却中：接着走的那条照样开口，不带指令的照常被冷却吞掉', async () => {
    const s = await boot({ kind: 'policy', config: { intervalMode: 'fixed', fixedInterval: 1 } });
    await s.send({ ...GROUP, content: '/go 第一句' });
    await s.host.events.use.emit('outbound:message', {
      sessionId: GROUP.sessionId,
      platform: 'onebot',
      content: '回',
      source: 'agent',
    } as OutgoingMessage);
    await s.send({ ...GROUP, content: '你好' });
    await s.send({ ...GROUP, content: '/go 再说一句' });
    expect(s.handled.map(m => m.content)).toEqual(['第一句', '再说一句']);
  });
});
