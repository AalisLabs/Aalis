import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import {
  gateway,
  INBOUND_PHASE_ORDER,
  type InboundPhase,
  type InboundPhaseData,
} from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeCommands } from '../fixtures/inbound-commands.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 网关按先后：同一个会话的入站等收录之前就排进一条队。记进聊天记录（agent 的 arrive）等前面的都定了位置（记下了；没记的到交给
// agent、或在指令相位里处理掉为止），交给 agent 等它前面的都判完（被挡下、出错、放掉，或已交给 agent）。排队的指令等前面的都判完、
// agent 那里这个会话空了才执行；它处理完之前后到的不交给 agent。别的会话不等；网关重载时在途的旧一条与新到的照样排在同一条队里。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

async function setup(recordInbound: (message: IncomingMessage) => Promise<boolean> = async () => true) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, gateway });
  /** agent 替身收到的调用，按先后：arrive:正文、handle:正文 */
  const calls: string[] = [];
  /** 卡住 arrive 的正文与它们的门 */
  const arriveGates = new Map<string, ReturnType<typeof deferred<void>>>();
  let at = 0;
  /** 卡住 agent 的 idle 的门：不给时当场落定 */
  let idleGate: Promise<void> | undefined;
  let generation = 0;
  const withdraw = host.provide.use(agent, {
    async idle() {
      calls.push('idle');
      await idleGate;
    },
    async arrive(message: IncomingMessage) {
      calls.push(`arrive:${message.content}`);
      await arriveGates.get(message.content)?.promise;
      // 群里不带来源的记进聊天记录，像存档那样写上记下的时间戳
      if (!message.source) message.recordedAt = ++at;
    },
    async handleMessage(message: IncomingMessage) {
      calls.push(`handle:${message.content}`);
      message.handedOver = Date.now();
    },
  } as never);
  const sm = { ...sessionTableManager([storedRoom(ROOM)]), recordInbound, generationOf: () => generation };
  let withdrawSm = host.provide.use(sessionManager, sm as never);
  await app.plugins.register(gatewayPlugin);
  await pluginsSettled(app);
  /** 卡住正文是 content 的那条在 phase 相位，release 放它往下走 */
  const holdAt = (phase: InboundPhase, content: string) => {
    const reached = deferred();
    const gate = deferred();
    host.hooks.use.middleware(phase, async ({ message }, next) => {
      if (message.content === content) {
        reached.resolve();
        await gate.promise;
      }
      await next();
    });
    return { reached: reached.promise, release: () => gate.resolve() };
  };
  const send = (content: string, extra: Partial<IncomingMessage> = {}) =>
    host.gateway.use.ingressMessage({ sessionId: ROOM, platform: 'onebot', userId: '1', content, ...extra });
  const registry = fakeCommands();
  host.provide.use(commands, registry.service);
  /** 正文是 content 的那条是排队的指令：执行时记下 */
  const consume = (content: string) => registry.on(content, () => void calls.push('指令'), { queued: true });
  return {
    app,
    host,
    calls,
    arriveGates,
    withdraw,
    holdAt,
    send,
    registry,
    consume,
    holdIdle(gate: Promise<void>) {
      idleGate = gate;
    },
    /** 会话管理开始删这个会话：换代号 */
    retire() {
      generation++;
    },
    /** 会话管理下线（重载的空档）；smBack 让它回来，代号照旧 */
    smGone: () => withdrawSm(),
    smBack() {
      withdrawSm = host.provide.use(sessionManager, sm as never);
    },
  };
}

describe('网关按先后', () => {
  it('派发期间 agent 下线，正在派发与随后收到的消息都回服务不可用', async () => {
    const { calls, host, holdAt, send, withdraw } = await setup();
    const replies: string[] = [];
    host.events.use.on('outbound:message', msg => void replies.push(msg.content));
    const gate = holdAt('inbound:dispatch', '甲');
    const first = send('甲');
    await gate.reached;
    withdraw();
    gate.release();
    await first;
    await send('乙');
    expect(replies).toEqual([expect.stringContaining('没有 agent 服务'), expect.stringContaining('没有 agent 服务')]);
    expect(calls).toEqual(['arrive:甲']);
  });

  it.each(['inbound:command', 'inbound:dispatch'] as const)('%s 等待期间 agent 换人，后续交给当前服务', async phase => {
    const { calls, host, holdAt, send, withdraw } = await setup();
    const gate = holdAt(phase, '甲');
    const pending = send('甲');
    await gate.reached;
    withdraw();
    host.provide.use(agent, {
      async arrive() {
        calls.push('新服务记下');
      },
      async handleMessage() {
        calls.push('新服务接收');
      },
    } as never);
    gate.release();
    await pending;
    expect(calls).toEqual([phase === 'inbound:command' ? '新服务记下' : 'arrive:甲', '新服务接收']);
  });

  it('相位数据的 agent 只读，类型上不许赋值', () => {
    const assign = (data: InboundPhaseData) => {
      // @ts-expect-error agent 只读
      data.agent = undefined;
    };
    void assign;
  });

  it('记下的先后：前一条还没记下时，后一条等它', async () => {
    const s = await setup();
    const gate = deferred();
    s.arriveGates.set('<甲>', gate);
    const first = s.send('<甲>');
    await tick();
    const second = s.send('<乙>');
    await tick();
    expect(s.calls).toEqual(['arrive:<甲>']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(s.calls).toEqual(['arrive:<甲>', 'arrive:<乙>', 'handle:<甲>', 'handle:<乙>']);
  });

  it('每个实际执行的相位各发一次完成事件，派发也记下本条消息和执行结果', async () => {
    const s = await setup();
    const done: unknown[] = [];
    s.host.events.use.on('gateway:phase:done', event => void done.push(event));
    await s.send('<甲>');
    expect(done).toEqual(
      INBOUND_PHASE_ORDER.map(phase => ({
        phase,
        reachedEnd: true,
        durationMs: expect.any(Number),
        sessionId: ROOM,
        platform: 'onebot',
      })),
    );
  });

  it('中间一条被指令相位吞掉，后到的话仍等最先到的记进历史', async () => {
    const s = await setup();
    const held = s.holdAt('inbound:command', '<甲>');
    s.host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
      if (message.content !== '<指令>') await next();
    });
    const first = s.send('<甲>');
    await held.reached;
    await s.send('<指令>');
    const last = s.send('<乙>');
    await tick();
    held.release();
    await Promise.all([first, last]);
    expect(s.calls.filter(call => call.startsWith('arrive:'))).toEqual(['arrive:<甲>', 'arrive:<乙>']);
    expect(s.calls.filter(call => call.startsWith('handle:'))).toEqual(['handle:<甲>', 'handle:<乙>']);
  });

  it.each([true, false])('先到的还在等收录，排队指令与后到的消息等它，其他会话照常派发（收录 %s）', async accept => {
    const gate = deferred<boolean>();
    const s = await setup(async message => (message.content === '先到' ? gate.promise : true));
    s.consume('指令');
    const first = s.send('先到');
    const command = s.send('指令');
    const last = s.send('后到');
    await s.send('别处', { sessionId: 'other' });
    await tick();
    expect(s.calls).toEqual(['arrive:别处', 'handle:别处']);
    gate.resolve(accept);
    await Promise.all([first, command, last]);
    expect(s.calls.slice(2).filter(call => call !== 'arrive:后到')).toEqual([
      ...(accept ? ['arrive:先到', 'handle:先到'] : []),
      'idle',
      '指令',
      'handle:后到',
    ]);
    expect(s.calls.filter(call => call.startsWith('arrive:'))).toEqual([
      'arrive:别处',
      ...(accept ? ['arrive:先到'] : []),
      'arrive:后到',
    ]);
  });

  it.each([
    'inbound:flow',
    'inbound:dispatch',
  ] as const)('%s 等待期间会话换代，后续派发中间件或默认动作不接收这条入站', async phase => {
    const s = await setup();
    const held = s.holdAt(phase, '删除前');
    const dispatched: string[] = [];
    s.host.hooks.use.middleware('inbound:dispatch', async ({ message }, next) => {
      dispatched.push(message.content);
      await next();
    });
    const pending = s.send('删除前');
    await held.reached;
    s.retire();
    held.release();
    await pending;
    expect(dispatched).toEqual(phase === 'inbound:flow' ? [] : ['删除前']);
    expect(s.calls).toEqual(['arrive:删除前']);
  });

  it('网关等收录返回时会话开始删除，这条消息不进指令相位，也不交给 agent', async () => {
    const s = await setup();
    s.host.hooks.use.middleware('inbound:command', async (_, next) => {
      s.calls.push('指令');
      await next();
    });
    const pending = s.send('<删除前>');
    s.retire();
    await pending;
    expect(s.calls).toEqual([]);
  });

  it('没记进聊天记录的一条（带来源的注入）：后到的话等它交给 agent 才记', async () => {
    const s = await setup();
    const held = s.holdAt('inbound:trigger', '<注入>');
    const injected = s.send('<注入>', { source: 'scheduler' });
    await held.reached;
    const later = s.send('<乙>');
    await tick();
    expect(s.calls).toEqual(['arrive:<注入>']);
    held.release();
    await Promise.all([injected, later]);
    expect(s.calls).toEqual(['arrive:<注入>', 'handle:<注入>', 'arrive:<乙>', 'handle:<乙>']);
  });

  it('先到的一条在指令相位里等着（如等意图确认）：后到的话等它，记与交都等', async () => {
    const s = await setup();
    const held = s.holdAt('inbound:command', '<指令>');
    const command = s.send('<指令>');
    await held.reached;
    const later = s.send('<乙>');
    await tick();
    expect(s.calls).toEqual([]);
    held.release();
    await Promise.all([command, later]);
    expect(s.calls.filter(call => call.startsWith('arrive:'))).toEqual(['arrive:<指令>', 'arrive:<乙>']);
    expect(s.calls.filter(call => call.startsWith('handle:'))).toEqual(['handle:<指令>', 'handle:<乙>']);
  });

  it('排队的指令等前面的判完、agent 那里空了才执行；后到的照样记，等它做完才交给 agent', async () => {
    const s = await setup();
    const idle = deferred();
    s.holdIdle(idle.promise);
    s.consume('<指令>');
    const held = s.holdAt('inbound:trigger', '<甲>');
    const first = s.send('<甲>');
    await held.reached;
    const command = s.send('<指令>');
    const later = s.send('<乙>');
    await tick();
    expect(s.calls).toEqual(['arrive:<甲>', 'arrive:<乙>']);
    held.release();
    await tick();
    expect(s.calls).toEqual(['arrive:<甲>', 'arrive:<乙>', 'handle:<甲>', 'idle']);
    idle.resolve();
    await Promise.all([first, command, later]);
    expect(s.calls).toEqual(['arrive:<甲>', 'arrive:<乙>', 'handle:<甲>', 'idle', '指令', 'handle:<乙>']);
  });

  it('排队的指令前面有一条注入还在判：等它判完、agent 那里空了才执行', async () => {
    const s = await setup();
    const held = s.holdAt('inbound:trigger', '<提醒>');
    const idle = deferred();
    s.holdIdle(idle.promise);
    s.consume('<指令>');
    const said = [s.send('<提醒>', { source: 'scheduler' }), s.send('<指令>')];
    await held.reached;
    await tick();
    expect(s.calls).toEqual(['arrive:<提醒>']);
    held.release();
    await tick();
    expect(s.calls).toEqual(['arrive:<提醒>', 'handle:<提醒>', 'idle']);
    idle.resolve();
    await Promise.all(said);
    expect(s.calls).toEqual(['arrive:<提醒>', 'handle:<提醒>', 'idle', '指令']);
  });

  it('排队的指令等的期间会话开始删了：不执行，也不往下走', async () => {
    const s = await setup();
    const idle = deferred();
    s.holdIdle(idle.promise);
    s.consume('<指令>');
    const phases: unknown[] = [];
    s.host.events.use.on('gateway:phase:done', ({ phase }) => void phases.push(phase));
    const command = s.send('<指令>');
    await tick();
    expect(s.calls).toEqual(['idle']);
    s.retire();
    idle.resolve();
    await command;
    expect([s.calls, phases]).toEqual([['idle'], ['inbound:command']]);
  });

  it('处理途中会话管理与 agent 一起下线（重载的空档）：会话没删，不按代号放掉，照常回服务不可用', async () => {
    const s = await setup();
    const replies: string[] = [];
    s.host.events.use.on('outbound:message', msg => void replies.push(msg.content));
    const held = s.holdAt('inbound:trigger', '<甲>');
    const pending = s.send('<甲>');
    await held.reached;
    s.smGone();
    s.withdraw();
    held.release();
    await pending;
    expect(s.calls).toEqual(['arrive:<甲>']);
    expect(replies).toEqual([expect.stringContaining('没有 agent 服务')]);
  });

  it('到达时会话管理不在、处理途中它回来：不按代号放掉，照常交给 agent', async () => {
    const s = await setup();
    s.smGone();
    const held = s.holdAt('inbound:trigger', '<乙>');
    const pending = s.send('<乙>');
    await held.reached;
    s.smBack();
    held.release();
    await pending;
    expect(s.calls).toEqual(['arrive:<乙>', 'handle:<乙>']);
  });

  it('排队的指令等的期间会话管理下线：会话没删，照常执行', async () => {
    const s = await setup();
    const idle = deferred();
    s.holdIdle(idle.promise);
    s.consume('<指令>');
    const command = s.send('<指令>');
    await tick();
    expect(s.calls).toEqual(['idle']);
    s.smGone();
    idle.resolve();
    await command;
    expect(s.calls).toEqual(['idle', '指令']);
  });

  it('前一条判定出错、派发相位不往下走：后一条照常交给 agent', async () => {
    const s = await setup();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content === '<出错>') throw new Error('判定出错');
      await next();
    });
    s.host.hooks.use.middleware('inbound:dispatch', async ({ message }, next) => {
      if (message.content !== '<吞掉>') await next();
    });
    await Promise.all([s.send('<出错>'), s.send('<吞掉>'), s.send('<乙>')]);
    expect(s.calls.filter(call => call.startsWith('handle:'))).toEqual(['handle:<乙>']);
  });

  it('先到的一条还在判定里、中间夹一条被挡下的：后到的不越过先到的', async () => {
    const s = await setup();
    const held = s.holdAt('inbound:trigger', '<甲>');
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content !== '<挡下>') await next();
    });
    const first = s.send('<甲>');
    await held.reached;
    await s.send('<挡下>');
    const later = s.send('<乙>');
    await tick();
    expect(s.calls.filter(call => call.startsWith('handle:'))).toEqual([]);
    held.release();
    await Promise.all([first, later]);
    expect(s.calls.filter(call => call.startsWith('handle:'))).toEqual(['handle:<甲>', 'handle:<乙>']);
  });

  it('placed 等此刻之前到的都定了位置：还没记下的等，记下了、还在判的不等', async () => {
    const s = await setup();
    const gate = deferred();
    s.arriveGates.set('<甲>', gate);
    const held = s.holdAt('inbound:trigger', '<甲>');
    const said = s.send('<甲>');
    await tick();
    let placed = false;
    const waiting = s.host.gateway.use.placed(ROOM).then(() => (placed = true));
    await tick();
    expect(placed).toBe(false);
    gate.resolve();
    await waiting;
    held.release();
    await said;
  });

  /** 清消息历史（不给会话即全部会话），做到交回的函数调了为止 */
  const clearing = (s: Awaited<ReturnType<typeof setup>>, sessionId?: string, success = true) => {
    const held = deferred();
    const done = s.host.gateway.use.clearing(sessionId, async () => {
      await held.promise;
      return success;
    });
    return () => {
      held.resolve();
      return done;
    };
  };

  it('收下时打上收到的时刻；在指令相位里处理掉的标上 takenAsCommand，之后的相位里挡下的、交给 agent 的不标', async () => {
    const { host, consume, send } = await setup();
    const seen: IncomingMessage[] = [];
    host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
      seen.push(message);
      if (message.content !== '同意') await next();
    });
    host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content !== '不回') await next();
    });
    consume('/指令');
    const before = Date.now();
    for (const content of ['/指令', '同意', '不回', '甲']) await send(content);
    expect(seen.map(({ content, takenAsCommand }) => [content, takenAsCommand])).toEqual([
      ['/指令', true],
      ['同意', true],
      ['不回', undefined],
      ['甲', undefined],
    ]);
    for (const { receivedAt } of seen) expect(receivedAt).toBeGreaterThanOrEqual(before);
  });

  it('过指令相位时 agent 不在、派发时它回来了：先记下再交，这时开始清、没清成的等清完；到的时候记过的只记一次', async () => {
    const { host, calls, holdAt, send, withdraw } = await setup();
    withdraw();
    const gate = holdAt('inbound:trigger', '甲');
    const first = send('甲');
    await gate.reached;
    const recorded = deferred();
    host.provide.use(agent, {
      idle: async () => {},
      arrive: async ({ content }: IncomingMessage) => {
        calls.push(`arrive:${content}`);
        await recorded.promise;
      },
      handleMessage: async ({ content }: IncomingMessage) => void calls.push(`handle:${content}`),
    } as never);
    gate.release();
    await tick();
    expect(calls).toEqual(['arrive:甲']);
    const cleared = deferred();
    const clearing = host.gateway.use.clearing(ROOM, async () => {
      await cleared.promise;
      return false;
    });
    recorded.resolve();
    await tick();
    expect(calls).toEqual(['arrive:甲']);
    cleared.resolve();
    await Promise.all([first, clearing]);
    await send('乙');
    expect(calls).toEqual(['arrive:甲', 'handle:甲', 'arrive:乙', 'handle:乙']);
  });

  it('派发的途中 agent 回来，不论在哪一拍：交给它的先记下过', async () => {
    for (let beat = 0; beat < 30; beat++) {
      const { host, calls, holdAt, send, withdraw } = await setup();
      withdraw();
      const gate = holdAt('inbound:dispatch', '甲');
      const first = send('甲');
      await gate.reached;
      gate.release();
      for (let i = 0; i < beat; i++) await Promise.resolve();
      host.provide.use(agent, {
        arrive: async ({ content }: IncomingMessage) => void calls.push(`arrive:${content}`),
        handleMessage: async ({ content }: IncomingMessage) => void calls.push(`handle:${content}`),
      } as never);
      await first;
      expect([[], ['arrive:甲', 'handle:甲']], `第 ${beat} 拍`).toContainEqual(calls);
    }
  });

  it('正在清消息历史时到的：叠着的几次都清完才记', async () => {
    const s = await setup();
    const [one, other] = [clearing(s, ROOM), clearing(s)];
    const said = s.send('<甲>');
    await tick();
    await one();
    await tick();
    expect(s.calls).toEqual([]);
    await other();
    await said;
    expect(s.calls).toEqual(['arrive:<甲>', 'handle:<甲>']);
  });

  it.each<[string, boolean, string[]]>([
    ['没清成：清完才记、才交', false, ['arrive:<甲>', 'handle:<甲>']],
    ['清成了：不记、不判、不交', true, []],
  ])('排在一条指令后面的，还没记下，指令做完时正在清消息历史，%s', async (_name, success, calls) => {
    const s = await setup();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      judged.push(message.content);
      await next();
    });
    const judged: string[] = [];
    const running = deferred();
    s.registry.on('<指令>', () => running.promise);
    void s.send('<指令>');
    const said = s.send('<甲>');
    await tick();
    const finish = clearing(s, undefined, success);
    running.resolve();
    await tick();
    expect(s.calls).toEqual([]);
    await finish();
    await said;
    expect(s.calls).toEqual(calls);
    expect(judged).toEqual(success ? [] : ['<甲>']);
  });

  it('还在收录时清成了消息历史：一句话不记、不交，指令照样执行', async () => {
    const recorded = deferred();
    const s = await setup(() => recorded.promise.then(() => true));
    s.consume('<指令>');
    const said = [s.send('<甲>'), s.send('<指令>')];
    await tick();
    await clearing(s)();
    recorded.resolve();
    await Promise.all(said);
    expect(s.calls).toEqual(['idle', '指令']);
  });

  it('等消息历史清完的途中会话开始删了：不记、不交', async () => {
    const s = await setup();
    const finish = clearing(s);
    const said = s.send('<甲>');
    await tick();
    s.retire();
    await finish();
    await said;
    expect(s.calls).toEqual([]);
  });

  it('网关重载时还在判定里的一条：重载之后到的话照样等它判完', async () => {
    const s = await setup();
    const held = s.holdAt('inbound:trigger', '<甲>');
    const first = s.send('<甲>');
    await held.reached;
    await s.app.plugins.reload(gatewayPlugin.name);
    await pluginsSettled(s.app);
    const second = s.send('<乙>');
    await tick();
    expect(s.calls.filter(call => call.startsWith('handle:'))).toEqual([]);
    held.release();
    await Promise.all([first, second]);
    expect(s.calls.filter(call => call.startsWith('handle:'))).toEqual(['handle:<甲>', 'handle:<乙>']);
  });

  it('交接完记的是时刻：网关处理完、没交给 agent 的（被相位挡下）补上', async () => {
    const s = await setup();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content !== '<挡下>') await next();
    });
    const message: IncomingMessage = { sessionId: ROOM, platform: 'onebot', userId: '1', content: '<挡下>' };
    const before = Date.now();
    await s.host.gateway.use.ingressMessage(message);
    expect(message.handedOver).toBeGreaterThanOrEqual(before);
  });
});

it('删除固定 ID 会话时已到的入站，不应被清理刚收尾才到的第二条抢先', async () => {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, sessionManager, gateway });
  const received: string[] = [];
  const cleared = deferred();
  host.provide.use(memory, fakeMemory() as never);
  host.provide.use(agent, {
    async clearing(_ids: readonly string[] | undefined, work: () => Promise<unknown>) {
      await work();
      cleared.resolve();
    },
    arrive: async () => {},
    handleMessage: async (m: IncomingMessage) => {
      received.push(m.content);
    },
  } as never);
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(gatewayPlugin);
  const sm = host.sessionManager.use;
  const send = (content: string) => host.gateway.use.ingressMessage({ sessionId: 'fixed', platform: 'test', content });
  await sm.ensureSession('fixed');
  const deletion = sm.deleteSession('fixed');
  const first = send('先到');
  await cleared.promise;
  await Promise.resolve();
  await Promise.all([deletion, first, send('后到')]);
  expect(received).toEqual(['先到', '后到']);
});
