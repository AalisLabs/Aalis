import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway, INBOUND_PHASE_ORDER } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 网关按先后：同一个会话的入站收录之后就排进一条队。记进聊天记录（agent 的 arrive）等前面的都定了位置（记下了；没记的到交给
// agent、或在指令相位里处理掉为止），交给 agent 等它前面的都判完（被挡下、出错、放掉，或已交给 agent）。指令相位里处理掉、又要等
// 前面的先处理的一条（排队的指令）经 preceding 等前面的都判完、agent 那里这个会话空了；它处理完之前后到的不交给 agent。别的会话
// 不等；网关重载时在途的旧一条与新到的照样排在同一条队里。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

async function setup() {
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
  host.provide.use(agent, {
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
  host.provide.use(sessionManager, {
    ...sessionTableManager([storedRoom(ROOM)]),
    recordInbound: async () => true,
    generationOf: () => generation,
  } as never);
  await app.plugins.register(gatewayPlugin);
  await pluginsSettled(app);
  /** 卡住正文是 content 的那条在 phase 相位，release 放它往下走 */
  const holdAt = (phase: 'inbound:command' | 'inbound:trigger', content: string) => {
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
  /** 指令相位里处理掉正文是 content 的那条：经 preceding 等，记下它交回的 */
  const consume = (content: string) =>
    host.hooks.use.middleware('inbound:command', async (data, next) => {
      if (data.message.content !== content) return next();
      calls.push(`指令:${await data.preceding()}`);
    });
  return {
    app,
    host,
    calls,
    arriveGates,
    holdAt,
    send,
    consume,
    holdIdle(gate: Promise<void>) {
      idleGate = gate;
    },
    /** 会话管理开始删这个会话：换代号 */
    retire() {
      generation++;
    },
  };
}

describe('网关按先后', () => {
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

  it('preceding：指令相位里处理掉的一条等前面的判完、agent 那里空了才往下做；后到的照样记，等它做完才交给 agent', async () => {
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
    expect(s.calls).toEqual(['arrive:<甲>', 'arrive:<乙>', 'handle:<甲>', 'idle', '指令:true', 'handle:<乙>']);
  });

  it('preceding 交回会话是不是还是这一条到时的那一代：等的期间会话开始删了，交回假', async () => {
    const s = await setup();
    const idle = deferred();
    s.holdIdle(idle.promise);
    s.consume('<指令>');
    const command = s.send('<指令>');
    await tick();
    expect(s.calls).toEqual(['idle']);
    s.retire();
    idle.resolve();
    await command;
    expect(s.calls).toEqual(['idle', '指令:false']);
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
