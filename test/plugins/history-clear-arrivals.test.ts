import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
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
import { WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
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
  const host = app.bind({ provide, events, hooks, gateway, agent, commands, messageArchive, services, sessionManager });
  (host.commands.use as unknown as CommandRegistry).setExecutionGuard(async () => ({ ok: true }));
  const { id: chat } = await host.sessionManager.use.createSession({ name: '<会话>' });
  const { id: other } = await host.sessionManager.use.createSession({ name: '<别的会话>' });
  const { id: room } = host.sessionManager.use.openRoom(roomAddress('onebot:10000:group:20001'));
  /** 判群里要不要回：等 until 落定，answer 为假的（缺省）留在历史里，再吞掉 */
  const judging: { until?: Promise<unknown>; answer?: boolean } = {};
  host.hooks.use.middleware('inbound:trigger', async ({ message, keep }, next) => {
    if (message.sessionId !== room) return next();
    await judging.until;
    if (judging.answer) return next();
    keep();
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
  return { app, host, store, judging, model, turns, said, send, inRoom, writing, history, chat, other, room };
}
type Setup = Awaited<ReturnType<typeof setup>>;

describe('清空途中群里到的一句，不用她回的：清完还在历史里', () => {
  it('清理链上排在前面的一家还在清', async () => {
    const s = await setup();
    const first = hanging('memory:clear');
    await first.install(s.app);
    await s.inRoom('<清空之前说的>');
    const clearing = s.send(s.other, '/clear all');
    await first.entered;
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

it.each([
  ['都不回', false],
  ['都要回', true],
])('群里几句在判定里、别处清了全部，之后判下来%s：清空之前说的不冒回来，也不开轮', async (_name, answer) => {
  const s = await setup();
  s.judging.answer = answer;
  const judged = deferred();
  s.judging.until = judged.promise;
  const said = ['<一>', '<二>'].map(s.inRoom);
  await quiet();
  expect(await s.history(s.room)).toEqual(['[30001]: <一>', '[30001]: <二>']);
  await s.send(s.other, '/clear all');
  judged.resolve();
  await Promise.all(said);
  expect([s.turns, await s.history(s.room)]).toEqual([[], []]);
});

it('清空等着第二步补写时 agent 重载，收尾落在清空之后：放掉的提醒不写回历史', async () => {
  const s = await setup();
  const [running, ending] = [s.model.hold(1), deferred()];
  s.host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
    await ending.promise;
    await next();
  });
  const said = [s.send(s.chat, '<开头>')];
  await running.entered;
  said.push(s.send(s.chat, '<提醒>', { source: 'scheduler' }));
  await quiet();
  const first = s.writing();
  const clearing = s.send(s.other, '/clear all');
  await quiet();
  const second = s.writing();
  first();
  await quiet();
  const reloading = s.app.plugins.reload(agentPlugin.name);
  await quiet();
  second();
  await quiet();
  ending.resolve();
  await Promise.all([...said, clearing, reloading]);
  expect(await s.history(s.chat)).toEqual([]);
});

it('消息历史清成了、别家随后清理出错：错误照样回给敲的人', async () => {
  const s = await setup();
  s.host.hooks.use.middleware('memory:clear', async (_data, next) => {
    await next();
    throw new Error('zz-没清完');
  });
  await s.send(s.other, '/clear all');
  expect(s.said.join()).toContain('zz-没清完');
});

it('一轮在跑时敲的、没有谁登记过的带前缀的字：当一句话交给她，不等这一轮做完', async () => {
  const s = await setup();
  const running = s.model.hold(1);
  const heard: string[] = [];
  s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
    heard.push(message.content);
    await next();
  });
  void s.send(s.chat, '<开头>');
  await running.entered;
  void s.send(s.chat, '/没有这条');
  await quiet();
  expect(heard).toEqual(['<开头>', '/没有这条']);
});

describe('agent 登记的指令，敲的时候它正随模型插件重载', () => {
  it('排着等前面的一轮、轮到时它换过了：等它回来照样执行', async () => {
    const s = await setup();
    const running = s.model.hold(1);
    const said = [s.send(s.chat, '<开头>')];
    await running.entered;
    said.push(s.send(s.chat, '/model'));
    await quiet();
    await s.app.plugins.reload(s.model.providerId);
    await Promise.all(said);
    expect(s.said.join()).toContain(s.model.id);
    expect(s.turns).not.toContain('/model replied');
  });
});

describe('清全部时已经交给 agent 的', () => {
  /** 逐条处理正文是 content 的那一条时停住，交回放开它的函数 */
  function slowInput(s: Setup, content: string) {
    const gate = deferred();
    s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      if (message.content === content) await gate.promise;
      await next();
    });
    return () => gate.resolve();
  }

  it('一轮在跑、后面排着提醒与人说的话：都不再来，不归档', async () => {
    const s = await setup();
    const held = s.model.hold(1);
    void s.send(s.chat, '<在跑的>');
    await held.entered;
    void s.send(s.chat, '<提醒>', { source: 'scheduler' });
    void s.send(s.chat, '<一>');
    void s.send(s.chat, '<二>');
    await quiet();
    await s.send(s.other, '/clear all');
    await quiet();
    expect(await s.history(s.chat)).toEqual([]);
    expect(s.turns).toEqual(['<在跑的> aborted']);
  });

  it('一轮还在逐条处理时 agent 随模型重载，后到的一句等着它，这时连排着的一起停：历史里照到达的先后', async () => {
    const s = await setup();
    const release = slowInput(s, '<带图的>');
    void s.send(s.chat, '<带图的>');
    await quiet();
    const reloading = s.app.plugins.reload(s.model.providerId);
    await quiet();
    void s.send(s.chat, '<后到的>');
    await quiet();
    s.host.gateway.use.abort(s.chat);
    await quiet();
    release();
    await reloading;
    await quiet();
    expect((await s.history(s.chat)).filter(line => line?.startsWith('[console]'))).toEqual([
      '[console]: <带图的>',
      '[console]: <后到的>',
    ]);
  });
});

describe('一条指令还没做完，别处清了全部', () => {
  const OPEN = { level: 0, confirm: false } as const;
  /** 登记一条做到放开为止的指令，交回放开它的函数 */
  function slowCommand(s: Setup, result?: { continueWith: string }) {
    const gate = deferred();
    s.host.commands.use
      .command('zz-slow', '慢指令', { policy: OPEN, immediate: result !== undefined })
      .action(() => gate.promise.then(() => result));
    return () => gate.resolve();
  }
  /** 三种会话：会话 id 与从它的平台发来的一句 */
  const kinds: Array<[string, (s: Setup) => Promise<(content: string) => Promise<void>>]> = [
    ['网页会话', async s => content => s.send(s.chat, content)],
    ['群', async s => s.inRoom],
    [
      '私聊',
      async s => {
        const { id } = s.host.sessionManager.use.openRoom(roomAddress('onebot:10000:private:30001'));
        return content => s.send(id, content, { platform: 'onebot', userId: '30001', sessionType: 'private' });
      },
    ],
  ];

  // 房间里的话一到就记，清掉的就是它；网页会话的那一句还没进历史，算清空之后说的
  it.each(
    kinds.slice(1),
  )('%s，排在它后面的一句，清成了：指令做完不开轮、不进历史，之后说的照常', async (_name, open) => {
    const s = await setup();
    s.judging.answer = true;
    const say = await open(s);
    const release = slowCommand(s);
    const said = [say('/zz-slow'), say('<清空之前说的>')];
    await quiet();
    await s.send(s.other, '/clear all');
    release();
    await Promise.all(said);
    await say('<清空之后说的>');
    expect(s.turns).toEqual(['<清空之后说的> replied']);
    const kept = await Promise.all((await s.host.sessionManager.use.listSessions()).map(({ id }) => s.history(id)));
    expect(kept.flat().filter(line => line?.includes('<清空'))).toEqual([expect.stringMatching(/<清空之后说的>$/)]);
  });

  it.each(kinds)('%s，排在它后面的一句，没清成：指令做完照样答，只记一份', async (_name, open) => {
    const s = await setup();
    s.judging.answer = true;
    s.store.clearAll = async () => {
      throw new Error('库连不上');
    };
    const say = await open(s);
    const release = slowCommand(s);
    const said = [say('/zz-slow'), say('<清空之前说的>')];
    await quiet();
    await s.send(s.other, '/clear all');
    release();
    await Promise.all(said);
    expect(s.turns).toEqual(['<清空之前说的> replied']);
    const kept = await Promise.all((await s.host.sessionManager.use.listSessions()).map(({ id }) => s.history(id)));
    expect(kept.flat().filter(line => line?.includes('<清空'))).toEqual([expect.stringMatching(/<清空之前说的>$/)]);
  });

  it('清成了，排在它后面的指令照样执行，不论人敲的还是注入的', async () => {
    const s = await setup();
    const release = slowCommand(s);
    const ran: unknown[] = [];
    s.host.commands.use
      .command('zz-mark <who:string>', '记一笔', { policy: OPEN })
      .action((_argv, who) => void ran.push(who));
    const said = [
      s.send(s.chat, '/zz-slow'),
      s.send(s.chat, '/zz-mark 人敲的'),
      s.send(s.chat, '/zz-mark 注入的', { source: 'scheduler', ownerApproved: true }),
    ];
    await quiet();
    await s.send(s.other, '/clear all');
    release();
    await Promise.all(said);
    expect(ran).toEqual(['人敲的', '注入的']);
  });
});

it('清空途中直接交给 agent 的一句：等清完照常处理', async () => {
  const s = await setup();
  const first = hanging('memory:clear');
  await first.install(s.app);
  const clearing = s.send(s.other, '/clear all');
  await first.entered;
  const message = { sessionId: s.chat, content: '<清空途中到的>', platform: 'webui', userId: 'console' };
  const handled = s.host.agent.use.handleMessage(message);
  first.release();
  await Promise.all([clearing, handled]);
  expect(await s.history(s.chat)).toEqual(['[console]: <清空途中到的>', '<回复>']);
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
