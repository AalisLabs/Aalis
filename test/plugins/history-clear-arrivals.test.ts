import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { type IncomingMessage, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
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

/** 过 n 个微任务 */
const beats = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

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
  await host.sessionManager.use.roomSettled(room);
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

/** 每一条落库都慢一拍 */
function slowStore({ store }: Setup) {
  const saveMessage = store.saveMessage.bind(store);
  store.saveMessage = async (id, message) => {
    await new Promise(resolve => setImmediate(resolve));
    await saveMessage(id, message);
  };
}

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

it('群里几句在判定里、别处清了全部，之后判下来都不回：清空之前说的不冒回来', async () => {
  const s = await setup();
  const judged = deferred();
  s.judging.until = judged.promise;
  const said = ['<一>', '<二>'].map(s.inRoom);
  await quiet();
  expect(await s.history(s.room)).toEqual(['[30001]: <一>', '[30001]: <二>']);
  await s.send(s.other, '/clear all');
  judged.resolve();
  await Promise.all(said);
  expect(await s.history(s.room)).toEqual([]);
});

it('agent 停着，群里一句在判定里、没有一到就记，别处清了全部，之后判下来不回：不写回历史', async () => {
  const s = await setup();
  await s.app.plugins.disable(agentPlugin.name);
  const judged = deferred();
  s.judging.until = judged.promise;
  const said = [s.inRoom('<清空之前说的>')];
  await quiet();
  await s.send(s.other, '/clear all');
  said.push(s.inRoom('<清空之后说的>'));
  judged.resolve();
  await Promise.all(said);
  expect(await s.history(s.room)).toEqual(['[30001]: <清空之后说的>']);
});

describe('不用她回的一句，记进历史与别处清全部撞在一起：清空之前说的不写回', () => {
  it('agent 停着，历史已经清掉、清理链还没走完时才判下来', async () => {
    const s = await setup();
    await s.app.plugins.disable(agentPlugin.name);
    const [judged, cleared, rest] = [deferred(), deferred(), deferred()];
    s.judging.until = judged.promise;
    const said = s.inRoom('<清空之前说的>');
    await quiet();
    // 历史清掉之后还要做一阵的一家（会话管理删子会话就是这样）
    s.host.hooks.use.middleware('memory:clear', async (_data, next) => {
      await next();
      cleared.resolve();
      await rest.promise;
    });
    const clearing = s.send(s.other, '/clear all');
    await cleared.promise;
    judged.resolve();
    await quiet();
    rest.resolve();
    await Promise.all([said, clearing]);
    expect(await s.history(s.room)).toEqual([]);
  });

  it.each<[string, (s: Setup) => unknown]>([
    ['判定里吞掉的，agent 停着', s => s.app.plugins.disable(agentPlugin.name)],
    [
      '指令相位里吞掉的（说话的人被封禁），agent 在',
      s => s.host.hooks.use.middleware('inbound:command', async ({ keep }) => keep()),
    ],
  ])('正往历史里写着时开始清，%s', async (_name, before) => {
    const s = await setup();
    const save = s.store.saveMessage.bind(s.store);
    const [writing, written] = [deferred(), deferred()];
    s.store.saveMessage = async (id, message) => {
      writing.resolve();
      await written.promise;
      await save(id, message);
    };
    const off = await before(s);
    const said = s.inRoom('<清空之前说的>');
    await writing.promise;
    if (typeof off === 'function') off();
    const clearing = s.send(s.other, '/clear all');
    await quiet();
    written.resolve();
    await Promise.all([said, clearing]);
    expect(await s.history(s.room)).toEqual([]);
  });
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

it('消息历史清成了、别家随后清理出错：早到的提醒照样放掉，错误照样回给敲的人', async () => {
  const s = await setup();
  await s.app.plugins.disable(agentPlugin.name);
  const kept = s.send(s.chat, '<提醒>', { source: 'scheduler' });
  s.host.hooks.use.middleware('memory:clear', async (_data, next) => {
    await next();
    throw new Error('zz-没清完');
  });
  await s.send(s.other, '/clear all');
  expect(s.said.join()).toContain('zz-没清完');
  await kept;
  await s.app.plugins.enable(agentPlugin.name);
  await quiet();
  expect([s.turns, await s.history(s.chat)]).toEqual([[], []]);
});

it('等着 agent 回来的一句随清空放掉：当场落定，不等满时限', async () => {
  const s = await setup();
  const gate = deferred();
  stops.unshift(gate.resolve);
  void s.app.plugins.register(definePlugin({ name: 'zz-starting', apply: () => gate.promise }));
  await s.app.plugins.disable(agentPlugin.name);
  const said = s.send(s.chat, '<话>');
  await quiet();
  await s.send(s.other, '/clear all');
  await said;
  expect(await s.history(s.chat)).toEqual([]);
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

  it('等它回来时网关也重载了（连同指令服务）：照样执行，不当成一句话', async () => {
    const s = await setup();
    const gate = deferred();
    stops.unshift(gate.resolve);
    void s.app.plugins.register(definePlugin({ name: 'zz-starting', apply: () => gate.promise }));
    await s.app.plugins.disable(agentPlugin.name);
    const said = s.send(s.chat, '/stop');
    await quiet();
    await s.app.plugins.reload(gatewayPlugin.name);
    await s.app.plugins.enable(agentPlugin.name);
    await said;
    expect([s.turns, s.said.length]).toEqual([[], 1]);
  });
});

it('群里头一句到时 agent 停着、派发时它回来了，后一句到时它在：历史里头一句在前', async () => {
  const s = await setup();
  await s.app.plugins.disable(agentPlugin.name);
  const judged = deferred();
  Object.assign(s.judging, { until: judged.promise, answer: true });
  const said = [s.inRoom('<一>')];
  await quiet();
  said.push(s.inRoom('<二>'));
  await s.app.plugins.enable(agentPlugin.name);
  judged.resolve();
  await Promise.all(said);
  expect((await s.history(s.room)).filter(line => line?.startsWith('[30001]'))).toEqual([
    '[30001]: <一>',
    '[30001]: <二>',
  ]);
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
  /** 记忆清不了，直到交回的函数调了为止 */
  const breakStore = (s: Setup) => {
    const { clearAll } = s.store;
    s.store.clearAll = async () => {
      throw new Error('库连不上');
    };
    return () => {
      s.store.clearAll = clearAll;
    };
  };
  /** 会话里别人说的、注入的与她回的 */
  const lines = async (s: Setup, id = s.chat) =>
    (await s.history(id)).filter(line => /^(\[console\]|<)/.test(line ?? ''));

  /** 一轮在跑，后面排着一条提醒与两句人话 */
  async function queued(s: Setup) {
    const held = s.model.hold(1);
    void s.send(s.chat, '<在跑的>');
    await held.entered;
    void s.send(s.chat, '<提醒>', { source: 'scheduler' });
    void s.send(s.chat, '<一>');
    void s.send(s.chat, '<二>');
    await quiet();
  }

  it('没清成：排着的提醒照常交，人说的与停下时一样归档、不开轮，都只有一份，人说的只逐条处理一次', async () => {
    const s = await setup();
    breakStore(s);
    const processed: string[] = [];
    s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      processed.push(message.content);
      await next();
    });
    await queued(s);
    await s.send(s.other, '/clear all');
    await quiet();
    expect(await lines(s)).toEqual(['[console]: <在跑的>', '[console]: <一>', '[console]: <二>', '<提醒>', '<回复>']);
    expect(s.turns).toEqual(['<在跑的> aborted', '<提醒> replied']);
    expect(processed.filter(content => content !== '<提醒>')).toEqual(['<在跑的>', '<一>', '<二>']);
  });

  it('清成了：提醒不再交，人说的不归档', async () => {
    const s = await setup();
    await queued(s);
    await s.send(s.other, '/clear all');
    await quiet();
    expect(await s.history(s.chat)).toEqual([]);
    expect(s.turns).toEqual(['<在跑的> aborted']);
  });

  it('没清成，开轮的那一句还在逐条处理：清空不等它，处理完归档，后到的排在它后面', async () => {
    const s = await setup();
    breakStore(s);
    const release = slowInput(s, '<带图的>');
    void s.send(s.chat, '<带图的>');
    void s.send(s.chat, '<排着的>', { source: 'scheduler' });
    void s.send(s.chat, '<也排着的>');
    await quiet();
    await s.send(s.other, '/clear all');
    void s.send(s.chat, '<后到的>');
    await quiet();
    expect(await lines(s)).toEqual([]);
    release();
    await quiet();
    expect((await lines(s)).filter(line => line?.startsWith('[console]'))).toEqual([
      '[console]: <带图的>',
      '[console]: <也排着的>',
      '[console]: <后到的>',
    ]);
  });

  /** 没清成、放掉的一句还在逐条处理，会话还按着：提醒与后到的一句都已交给 agent、在它那里等放开。交回放开它的函数 */
  async function waitingInAgent(s: Setup) {
    breakStore(s);
    const release = slowInput(s, '<带图的>');
    void s.send(s.chat, '<带图的>');
    void s.send(s.chat, '<提醒>', { source: 'scheduler' });
    await quiet();
    await s.send(s.other, '/clear all');
    void s.send(s.chat, '<后到的>');
    await quiet();
    return release;
  }

  it('没清成，放掉的一句还在逐条处理时叫停：等放开的也不开轮，各记一条；之后说的照常答，排在它们后面', async () => {
    const s = await setup();
    const release = await waitingInAgent(s);
    s.host.agent.use.abort(s.chat, { queued: true });
    s.host.gateway.use.abort(s.chat);
    await s.host.agent.use.idle(s.chat);
    void s.send(s.chat, '<之后的>');
    await quiet();
    release();
    await quiet();
    expect(s.turns).toEqual(['<之后的> replied']);
    const history = await lines(s);
    expect(history.slice(0, 3).sort()).toEqual(['<提醒>', '[console]: <后到的>', '[console]: <带图的>']);
    expect(history.slice(3)).toEqual(['[console]: <之后的>', '<回复>']);
  });

  it('没清成，放掉的一句还在逐条处理时 agent 重载：等放开的由它交回来，更后的一句不越过', async () => {
    const s = await setup();
    const release = await waitingInAgent(s);
    const heard: string[] = [];
    s.host.hooks.use.middleware('agent:turn:after', async ({ inputs }, next) => {
      heard.push(...inputs.map(({ message }) => message.content));
      await next();
    });
    // 停下的那个往历史里记它们要一阵
    const save = s.store.saveMessage.bind(s.store);
    s.store.saveMessage = async (id, message) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      await save(id, message);
    };
    const reloading = s.app.plugins.reload(agentPlugin.name);
    await quiet();
    void s.send(s.chat, '<更后的>');
    await quiet();
    release();
    await reloading;
    await vi.waitFor(() => expect(heard).toHaveLength(3));
    expect(heard).toEqual(['<提醒>', '<后到的>', '<更后的>']);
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
    expect((await lines(s)).filter(line => line?.startsWith('[console]'))).toEqual([
      '[console]: <带图的>',
      '[console]: <后到的>',
    ]);
  });

  it.each([
    ['只停在跑的一轮', {}],
    ['指明的那一轮不在跑', { turnId: 'zz-none', queued: true }],
  ])('没清成，放掉的一句还在逐条处理时叫停，%s：等放开的照常开轮', async (_name, options) => {
    const s = await setup();
    const release = await waitingInAgent(s);
    s.host.agent.use.abort(s.chat, options);
    release();
    await quiet();
    expect(s.turns).toEqual(['<提醒> replied', '<后到的> replied']);
  });

  it('没清成，几个会话里放掉的都还在逐条处理：没有放掉什么的会话不等，别的各等各的', async () => {
    const s = await setup();
    breakStore(s);
    const [first, second] = [slowInput(s, '<带图一>'), slowInput(s, '<带图二>')];
    const { id: third } = await s.host.sessionManager.use.createSession({ name: '<第三个>' });
    void s.send(s.chat, '<带图一>');
    void s.send(third, '<带图二>');
    await quiet();
    await s.send(s.other, '/clear all');
    for (const id of [s.other, s.chat, third]) void s.send(id, '<后到的>');
    await quiet();
    const asked = async () => Promise.all([s.other, s.chat, third].map(async id => (await lines(s, id)).length));
    expect(await asked()).toEqual([2, 0, 0]);
    first();
    await quiet();
    expect(await asked()).toEqual([2, 3, 0]);
    second();
    await quiet();
    expect(await lines(s, third)).toEqual(['[console]: <带图二>', '[console]: <后到的>', '<回复>']);
  });

  it.each([
    '网页会话',
    '群',
  ])('没清成，放掉的一句还在逐条处理，这时到的几句等着；再清、清成了：都不开轮、不进历史（%s）', async kind => {
    const s = await setup();
    s.judging.answer = true;
    const id = kind === '群' ? s.room : s.chat;
    const say = kind === '群' ? s.inRoom : (content: string) => s.send(s.chat, content);
    const repair = breakStore(s);
    const release = slowInput(s, '<带图的>');
    const said = [say('<带图的>')];
    await quiet();
    await s.send(s.other, '/clear all');
    said.push(say('<等着的>'), s.send(id, '<等着的提醒>', { source: 'scheduler' }));
    await quiet();
    repair();
    await s.send(s.other, '/clear all');
    release();
    await Promise.all(said);
    expect([s.turns, await s.history(id)]).toEqual([[], []]);
    await say('<清空之后说的>');
    expect(s.turns).toEqual(['<清空之后说的> replied']);
  });

  it.each([
    '网页会话',
    '群',
  ])('没清成，放掉的一句处理出错时正在再清：等着的几句接着等这一次，清成了都不开轮、不进历史（%s）', async kind => {
    const s = await setup();
    s.judging.answer = true;
    const id = kind === '群' ? s.room : s.chat;
    const say = kind === '群' ? s.inRoom : (content: string) => s.send(s.chat, content);
    const repair = breakStore(s);
    const failing = deferred();
    s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      if (message.content === '<读不了的>') await failing.promise;
      await next();
    });
    const said = [say('<读不了的>')];
    await quiet();
    await s.send(s.other, '/clear all');
    said.push(say('<等着的>'), s.send(id, '<等着的提醒>', { source: 'scheduler' }));
    await quiet();
    repair();
    const { clearAll } = s.store;
    const cleaning = deferred();
    s.store.clearAll = async () => {
      await cleaning.promise;
      await clearAll.call(s.store);
    };
    const again = s.send(s.other, '/clear all');
    await quiet();
    failing.reject(new Error('读不了'));
    await quiet();
    cleaning.resolve();
    await Promise.all([again, ...said]);
    expect([s.turns, await s.history(id)]).toEqual([[], []]);
  });

  it('没清成，放掉的一句逐条处理出错：记一条告警，别的照样归档', async () => {
    const s = await setup();
    breakStore(s);
    const failing = deferred();
    s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      if (message.content === '<一>') await failing.promise;
      await next();
    });
    await queued(s);
    await s.send(s.other, '/clear all');
    failing.reject(new Error('识别不了'));
    await quiet();
    expect((await lines(s)).filter(line => line?.startsWith('[console]'))).toEqual([
      '[console]: <在跑的>',
      '[console]: <二>',
    ]);
  });

  it('停下时放掉的一句正在归档，这时清、没清成：只一份，排在它后面的照样归档', async () => {
    const s = await setup();
    breakStore(s);
    await queued(s);
    const [writing, written] = [deferred(), deferred()];
    const saveMessage = s.store.saveMessage.bind(s.store);
    s.store.saveMessage = async (id, message) => {
      if (message.content?.includes('<一>')) {
        writing.resolve();
        await written.promise;
      }
      await saveMessage(id, message);
    };
    s.host.agent.use.abort(s.chat, { queued: true });
    await writing.promise;
    const clearing = s.send(s.other, '/clear all');
    await quiet();
    written.resolve();
    await clearing;
    await quiet();
    expect(await lines(s)).toEqual(['[console]: <在跑的>', '<提醒>', '[console]: <一>', '[console]: <二>']);
  });

  it('没清成，开轮的那条提醒还在逐条处理：再交一次，只一份', async () => {
    const s = await setup();
    breakStore(s);
    const release = slowInput(s, '<提醒>');
    void s.send(s.chat, '<提醒>', { source: 'scheduler' });
    await quiet();
    const clearing = s.send(s.other, '/clear all');
    await quiet();
    release();
    await clearing;
    await quiet();
    expect(await lines(s)).toEqual(['<提醒>', '<回复>']);
  });

  it('没清成，群里一到就记下的一句排着：补成最终的样子，只一份', async () => {
    const s = await setup();
    breakStore(s);
    s.judging.answer = true;
    const held = s.model.hold(1);
    void s.inRoom('<在跑的>');
    await held.entered;
    void s.send(s.room, '<提醒>', { source: 'scheduler', platform: 'onebot' });
    await quiet();
    s.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      if (message.content === '<排着的>') message.nickname = '改过的';
      await next();
    });
    await s.host.sessionManager.use.betweenClears(s.room, async () => {});
    void s.inRoom('<排着的>');
    await quiet();
    await s.send(s.other, '/clear all');
    await quiet();
    const said = (await s.store.getHistory(s.room, Infinity)).filter(m => m.content?.includes('<排着的>'));
    expect(said).toHaveLength(1);
    expect(said[0].metadata?.[WellKnownMetadataKeys.Arrived]).toBeUndefined();
  });

  it('没清成的这次叠着另一次、另一次清成了：人说的不归档', async () => {
    const s = await setup();
    await queued(s);
    const clearAll = s.store.clearAll.bind(s.store);
    const second = deferred();
    let times = 0;
    s.store.clearAll = async () => {
      if (++times === 1) throw new Error('库连不上');
      await clearAll();
      await second.promise;
    };
    const first = s.send(s.other, '/clear all');
    const { id: third } = await s.host.sessionManager.use.createSession({ name: '<又一个会话>' });
    const both = [first, s.send(third, '/clear all')];
    await quiet();
    second.resolve();
    await Promise.all(both);
    await quiet();
    expect((await lines(s)).filter(line => line?.startsWith('[console]'))).toEqual([]);
  });

  it('停下时放掉、还没归档的提醒，随后没清成：照样归档，不再交', async () => {
    const s = await setup();
    breakStore(s);
    const ending = deferred();
    s.host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
      await ending.promise;
      await next();
    });
    await queued(s);
    s.host.agent.use.abort(s.chat, { queued: true });
    const clearing = s.send(s.other, '/clear all');
    await quiet();
    ending.resolve();
    await clearing;
    await quiet();
    expect(await lines(s)).toEqual(['[console]: <在跑的>', '<提醒>', '[console]: <一>', '[console]: <二>']);
    expect(s.turns).toEqual(['<在跑的> aborted']);
  });

  it('没清成，放掉的一句还在逐条处理时停机：停机等它归档完', async () => {
    const s = await setup();
    breakStore(s);
    const release = slowInput(s, '<带图的>');
    void s.send(s.chat, '<带图的>');
    await quiet();
    await s.send(s.other, '/clear all');
    const stopping = s.app.stop();
    await quiet();
    release();
    await stopping;
    expect(await lines(s)).toEqual(['[console]: <带图的>']);
  });

  it('正在清时停机，随后没清成，放掉的一句还在逐条处理：停机等它归档完', async () => {
    const s = await setup();
    breakStore(s);
    const cleaning = hanging('memory:clear');
    await cleaning.install(s.app);
    const release = slowInput(s, '<带图的>');
    void s.send(s.chat, '<带图的>');
    await quiet();
    void s.send(s.other, '/clear all');
    await cleaning.entered;
    let stopped = false;
    const stopping = s.app.stop().then(() => (stopped = true));
    await quiet();
    cleaning.release();
    await quiet();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(await lines(s)).toEqual(['[console]: <带图的>']);
  });
});

it.each(['网页会话', '群'])('%s里一句刚到，别处接着清全部，不论差几拍：清成了历史里不留它', async kind => {
  for (let beat = 0; beat < 60; beat++) {
    const s = await setup();
    s.judging.answer = true;
    slowStore(s);
    const said = kind === '群' ? s.inRoom('<先到的>') : s.send(s.chat, '<先到的>');
    await beats(beat);
    await Promise.all([s.send(s.other, '/clear all'), said]);
    expect(await s.history(kind === '群' ? s.room : s.chat), `第 ${beat} 拍`).toEqual([]);
    await s.app.stop();
  }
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
        await s.host.sessionManager.use.roomSettled(id);
        return content => s.send(id, content, { platform: 'onebot', userId: '30001', sessionType: 'private' });
      },
    ],
  ];

  it.each(kinds)('%s，排在它后面的一句，清成了：指令做完不开轮、不进历史，之后说的照常', async (_name, open) => {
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

  it('清成了，指令做完交回的那段话不接着走：不开轮、不进历史', async () => {
    const s = await setup();
    const release = slowCommand(s, { continueWith: '<指令后面的话>' });
    const said = s.send(s.chat, '/zz-slow');
    await quiet();
    await s.send(s.other, '/clear all');
    release();
    await said;
    expect([s.turns, await s.history(s.chat)]).toEqual([[], []]);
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

it('一轮在跑、后面排着一条提醒时 agent 重载，不论关到哪一拍清全部：收尾写完了才清，历史里不留清空之前的', async () => {
  for (let beat = -90; beat < 30; beat++) {
    const s = await setup();
    slowStore(s);
    const held = s.model.hold(1);
    void s.send(s.chat, '<先说的>');
    await held.entered;
    void s.send(s.chat, '<排着的提醒>', { source: 'scheduler' });
    const steps = [() => s.app.plugins.reload(agentPlugin.name), () => s.send(s.other, '/clear all')];
    if (beat < 0) steps.reverse();
    const first = steps[0]();
    await beats(Math.abs(beat));
    await Promise.all([first, steps[1]()]);
    expect(await s.history(s.chat), `第 ${beat} 拍`).toEqual([]);
    await s.app.stop();
  }
});

it('agent 停下时记过、随后被清空清掉的注入，再交之后又没轮到就停机：历史里留着它', async () => {
  const s = await setup();
  const first = s.model.hold(1);
  const second = s.model.hold(2);
  const confirmed = deferred();
  s.host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
    if (message.content === '/clear all') await confirmed.promise;
    await next();
  });
  const clearing = s.send(s.other, '/clear all');
  void s.send(s.chat, '<先说的>');
  await first.entered;
  for (const reminder of ['<提醒一>', '<提醒二>']) void s.send(s.chat, reminder, { source: 'scheduler' });
  await quiet();
  await s.app.plugins.disable(agentPlugin.name);
  confirmed.resolve();
  await clearing;
  await s.app.plugins.enable(agentPlugin.name);
  await second.entered;
  await s.app.stop();
  expect((await s.history(s.chat)).filter(line => line?.startsWith('<提醒'))).toEqual(['<提醒一>', '<提醒二>']);
});
