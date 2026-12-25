import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { flowControl } from '../../packages/api-flow-control/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import { type IncomingMessage, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { provideHome } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { adapterPlugin, openRoom } from '../fixtures/rooms.js';
import { client } from '../fixtures/session-client.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// agent 停着（重载途中）时叫停：排着的话此刻留在网关，与 agent 在时排着的一样放掉，它回来不再开轮，历史里各一条、是最终的样子。
// 网关、agent、会话管理、存档、子代理、会话服务与流控都是真的，模型是替身
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const homes: string[] = [];
const held: Array<() => void> = [];
afterEach(async () => {
  for (const release of held.splice(0)) release();
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** 该发生的都发生完 */
const quiet = () => new Promise(resolve => setTimeout(resolve, 40));

/** 会话 to 的一轮停在调模型上，后面排着一条提醒与一句人说的话；然后 agent 停下，宿主里还有插件在起 */
async function setup(to: 'child' | 'room') {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  const { plugins } = app;
  await registerHubs(app);
  provideHome(app, homes);
  const model = new StepModel(() => ({ content: '<回复>' }));
  const first = model.hold(1);
  await plugins.register(storageLocalPlugin, {});
  await plugins.register(stepModelPlugin(model));
  await registerAgentStack(app);
  for (const plugin of [gatewayPlugin, flowControlPlugin, cronEnginePlugin, subagentPlugin, sessionServerPlugin])
    await plugins.register(plugin, {});
  await plugins.register(adapterPlugin('zz-onebot', { platform: 'onebot' }));
  await pluginsSettled(app);
  const host = app.bind({
    events,
    hooks,
    gateway,
    memory,
    messageArchive,
    flowControl,
    sessionManager,
    sessionProtocol,
    tools,
  });
  const room = await openRoom(host.sessionManager.use, 'onebot:10000:group:20001');
  const child = (await host.sessionManager.use.createChildSession(room, { name: '<子代理>' })).id;
  const sessionId = to === 'child' ? child : room;
  const turns: string[] = [];
  host.hooks.use.middleware('agent:turn:after', async ({ inputs, outcome }, next) => {
    turns.push(`${inputs.map(({ message }) => message.content).join()} ${outcome}`);
    await next();
  });
  const archived: string[] = [];
  host.events.use.on('inbound:message:archived', ({ incoming }) => void archived.push(incoming.content));
  const say = (content: string, more: Partial<IncomingMessage> = { userId: '30001', nickname: '甲' }) =>
    void host.gateway.use.ingressMessage({
      sessionId,
      content,
      ...(to === 'child'
        ? { platform: 'webui' }
        : { platform: 'onebot', selfId: '10000', sessionType: 'group', groupId: '20001', triggerType: 'immediate' }),
      ...more,
    });
  say('<先说的>');
  await first.entered;
  say('<提醒>', { source: 'scheduler' });
  say('<排着的>');
  await quiet();
  const gate = deferred();
  held.push(gate.resolve);
  void plugins.register(definePlugin({ name: 'zz-busy', apply: () => gate.promise }));
  await plugins.disable(agentPlugin.name);
  await quiet();
  /** agent 回来，宿主里的都落定 */
  const back = async () => {
    await plugins.enable(agentPlugin.name);
    gate.resolve();
    await quiet();
  };
  /** 历史里含 text 的各条是不是还停在刚到的样子 */
  const arrivedOf = async (text: string) =>
    (await host.memory.use.getFullHistory(sessionId, Infinity))
      .filter(({ role, content }) => role !== 'assistant' && content?.includes(text))
      .map(({ metadata }) => metadata?.[WellKnownMetadataKeys.Arrived] === true);
  return { host, room, child, turns, archived, say, back, arrivedOf };
}
type World = Awaited<ReturnType<typeof setup>>;

/** 往会话 P 里写的「全部停止」汇总 */
async function stopAll({ host, room }: World) {
  const c = client(host.sessionProtocol.use);
  await c.init();
  await c.call('background/stopAll', { sessionId: room });
  return (await host.memory.use.getFullHistory(room, Infinity)).map(({ content }) => content).at(-1);
}
const stopChild = async ({ host, room, child }: World) => {
  const request = toolRequest({ sessionId: room, platform: 'onebot', userId: '30001' });
  return JSON.parse((await host.tools.use.execute('subagent_stop', { id: child }, request)).content);
};

const cases: Array<[string, 'child' | 'room', (w: World) => Promise<unknown>, unknown]> = [
  ['全部停止', 'child', stopAll, '已全部停止：子代理 1 个（<子代理>）'],
  ['subagent_stop', 'child', stopChild, expect.objectContaining({ message: '已停止' })],
  ['禁言', 'room', async ({ host, room }) => host.flowControl.use.setMuted(room, 60, 'onebot'), undefined],
  [
    '禁言、随即解除',
    'room',
    async ({ host, room }) => {
      host.flowControl.use.setMuted(room, 60, 'onebot');
      host.flowControl.use.setMuted(room, 0, 'onebot');
    },
    undefined,
  ],
];

describe.each(cases)('agent 停着时%s', (_name, to, stop, said) => {
  it('排着的话与提醒都放掉：它回来不开轮，历史里各一条、是最终的样子；如实说停了', async () => {
    const w = await setup(to);
    expect(await stop(w)).toEqual(said);
    await w.back();
    expect(w.turns).toEqual(['<先说的> interrupted']);
    expect([await w.arrivedOf('<排着的>'), await w.arrivedOf('<提醒>')]).toEqual([[false], [false]]);
    expect(w.archived.slice(1)).toEqual(['<提醒>', '<排着的>']);
  });

  it('agent 一直没回来、都落定了：不回「没有 agent 服务」，不留着', async () => {
    const w = await setup(to);
    const replies: string[] = [];
    w.host.events.use.on('outbound:message', ({ content }) => void replies.push(content));
    await stop(w);
    for (const release of held.splice(0)) release();
    await quiet();
    expect(w.archived.slice(1)).toEqual(['<提醒>', '<排着的>']);
    expect(replies).toEqual([]);
    await w.back();
    expect(w.turns).toEqual(['<先说的> interrupted']);
  });
});

it('全部停止之后才说的话照常答', async () => {
  const w = await setup('child');
  await stopAll(w);
  w.say('<之后说的>');
  await w.back();
  // 之后还有一轮：它的结果照常交给父会话
  await vi.waitFor(() => expect(w.turns.slice(0, 2)).toEqual(['<先说的> interrupted', '<之后说的> replied']));
});

it('放掉的一句正写进历史时别处清全部：等它写完再清，清成了不留', async () => {
  const w = await setup('room');
  // 存档一条写完、通知完才写下一条：别的一条停在通知那一步时，放掉的已经开始记、还没写进去
  const notified = deferred();
  w.host.events.use.on('message-archive:written', () => notified.promise);
  void w.host.messageArchive.use.saveMessage(w.room, { role: 'assistant', content: '[她先前的一条]' });
  w.say('<又一句>');
  await quiet();
  w.host.gateway.use.abort(w.room);
  await quiet();
  expect(await w.arrivedOf('<又一句>')).toEqual([]);
  const data: HookContextMap['memory:clear'] = { scope: 'all', results: [] };
  const cleared = w.host.gateway.use.clearing(undefined, async () => {
    await w.host.hooks.use.run('memory:clear', data, async () => {
      await w.host.memory.use.clearAll();
      data.results.push({ source: 'memory', type: 'context', success: true, message: '' });
    });
    return true;
  });
  await quiet();
  notified.resolve();
  await cleared;
  await quiet();
  expect(await w.arrivedOf('<')).toEqual([]);
});
