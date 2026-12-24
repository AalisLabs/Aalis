import { afterEach, describe, expect, it } from 'vitest';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { hanging } from '../fixtures/clearing.js';
import { registerHubs } from '../fixtures/hubs.js';
import { adapterPlugin, roomAddress } from '../fixtures/rooms.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 真的网关、agent、指令、会话管理与存档：从敲下 /clear 到整次清空放开，管到的会话里到的话都等它做完，再照到达的先后记、判、处理。
// 清空在等一步补写、agent 停着或清到一半才回来的一样。
// ════════════════════════════════════════════════════════════

const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** 该发生的都发生完 */
const quiet = () => new Promise(resolve => setTimeout(resolve, 30));

async function setup() {
  const app = new App({ logger: silentLogger() });
  stops.push(() => app.stop());
  await registerHubs(app);
  const model = new StepModel(() => ({ content: '<回复>' }));
  await app.plugins.register(stepModelPlugin(model));
  await registerAgentStack(app);
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin, {});
  await app.plugins.register(adapterPlugin('zz-onebot', { platform: 'onebot' }));
  const host = app.bind({ provide, events, hooks, gateway, commands, messageArchive, services, sessionManager });
  (host.commands.use as unknown as CommandRegistry).setExecutionGuard(async () => ({ ok: true }));
  const { id: chat } = await host.sessionManager.use.createSession({ name: '<会话>' });
  const { id: other } = await host.sessionManager.use.createSession({ name: '<别的会话>' });
  const { id: room } = host.sessionManager.use.openRoom(roomAddress('onebot:10000:group:20001'));
  await host.sessionManager.use.roomSettled(room);
  /** 判群里要不要回：等 until 落定，answer 为假的（缺省）照样归档，再吞掉 */
  const judging: { until?: Promise<unknown>; answer?: boolean } = {};
  host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
    if (message.sessionId !== room) return next();
    await judging.until;
    if (judging.answer) return next();
    await host.messageArchive.use.archiveIncoming(message);
  });
  const turns: string[] = [];
  host.hooks.use.middleware('agent:turn:after', async ({ inputs, outcome }, next) => {
    turns.push(`${inputs[0].message.content} ${outcome}`);
    await next();
  });
  const said: string[] = [];
  host.events.use.on('outbound:message', ({ content }) => void said.push(content));
  const send = (sessionId: string, content: string, more: Partial<IncomingMessage> = {}) =>
    host.gateway.use.ingressMessage({ sessionId, content, platform: 'webui', userId: 'console', ...more });
  const inRoom = (content: string) => send(room, content, { platform: 'onebot', userId: '30001', groupId: '20001' });
  // 实例本身：停机之后还读得出
  const store = host.services.use.get(memory)!;
  const history = async (id: string) => (await store.getHistory(id, Infinity)).map(({ content }) => content);
  /** 往群里补写旧消息的一步，做到交回的函数调了为止 */
  const writing = () => {
    const held = deferred();
    void host.sessionManager.use.betweenClears(room, () => held.promise);
    return () => held.resolve();
  };
  return { app, host, model, turns, said, send, inRoom, writing, history, chat, other, room };
}
type Setup = Awaited<ReturnType<typeof setup>>;

describe('清空途中群里到的一句，不用她回的：清完还在历史里', () => {
  it.each<[string, (s: Setup) => unknown, (s: Setup) => unknown]>([
    ['一直在', () => {}, () => {}],
    ['停着', s => s.app.plugins.disable(agentPlugin.name), () => {}],
    ['清到一半才回来', s => s.app.plugins.disable(agentPlugin.name), s => s.app.plugins.enable(agentPlugin.name)],
  ])('清理链上排在前面的一家还在清，agent %s', async (_name, before, during) => {
    const s = await setup();
    const first = hanging('memory:clear');
    await first.install(s.app);
    await before(s);
    await s.inRoom('<清空之前说的>');
    const clearing = s.send(s.other, '/clear all');
    await first.entered;
    await during(s);
    const said = s.inRoom('<清空途中说的>');
    await quiet();
    first.release();
    await Promise.all([clearing, said]);
    expect(await s.history(s.room)).toEqual(['[30001]: <清空途中说的>']);
  });

  it.each<[string, (s: Setup) => Promise<unknown>]>([
    ['别的会话里清全部', s => s.send(s.other, '/clear all')],
    ['群里自己清', s => s.send(s.room, '/clear', { platform: 'onebot', userId: '30002', groupId: '20001' })],
  ])('%s，还在等一步补写', async (_name, clear) => {
    const s = await setup();
    await s.inRoom('<清空之前说的>');
    const written = s.writing();
    const clearing = clear(s);
    await quiet();
    const said = s.inRoom('<清空途中说的>');
    await quiet();
    written();
    await Promise.all([clearing, said]);
    const left = (await s.history(s.room)).join();
    expect(left).not.toContain('<清空之前说的>');
    expect(left).toContain('<清空途中说的>');
  });
});

it('清空途中的指令照样当场执行', async () => {
  const s = await setup();
  const first = hanging('memory:clear');
  await first.install(s.app);
  const clearing = s.send(s.other, '/clear all');
  await first.entered;
  await s.send(s.chat, '/stop');
  expect(s.said).toHaveLength(1);
  first.release();
  await clearing;
});

it('清空途中网关重载：等着的话清完照样处理，先后不变', async () => {
  const s = await setup();
  const first = hanging('memory:clear');
  await first.install(s.app);
  const clearing = s.send(s.other, '/clear all');
  await first.entered;
  const said = [s.send(s.chat, '<重载之前说的>')];
  await quiet();
  await s.app.plugins.reload(gatewayPlugin.name);
  said.push(s.send(s.chat, '<重载之后说的>'));
  await quiet();
  expect(s.turns).toEqual([]);
  first.release();
  await Promise.all([clearing, ...said]);
  expect(await s.history(s.chat)).toEqual(['[console]: <重载之前说的>', '[console]: <重载之后说的>', '<回复>']);
});

it('清全部还在等一步补写时 agent 重载：在跑的一轮收尾写完了才清，历史里不留清空之前的', async () => {
  const s = await setup();
  const held = s.model.hold(1);
  const ending = deferred();
  s.host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
    await ending.promise;
    await next();
  });
  void s.send(s.chat, '<先说的>');
  await held.entered;
  void s.send(s.chat, '<排着的提醒>', { source: 'scheduler' });
  await quiet();
  const written = s.writing();
  const clearing = s.send(s.other, '/clear all');
  await quiet();
  const reloading = s.app.plugins.reload(agentPlugin.name);
  await quiet();
  written();
  await quiet();
  ending.resolve();
  await Promise.all([clearing, reloading]);
  await quiet();
  expect(await s.history(s.chat)).toEqual([]);
});
