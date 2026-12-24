import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, pluginsService, provide, services } from '../../packages/core/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 宿主注入的话（带 source）没有谁会再说一遍：派发时 agent 不在的、它停下时还没进一轮交回来的，网关留着，agent 回来时按到达的先后
// 再交，网关自己停下过的也一样；期间会话删过的、清了消息历史的不交。留着的不挡后到的。人说的话照旧当场回一句「没有 agent 服务」。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const tick = () => new Promise(resolve => setImmediate(resolve));

async function setup() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, gateway });
  let generation: number | undefined = 0;
  const sessionsDown = host.provide.use(sessionManager, {
    ...sessionTableManager([storedRoom(ROOM)]),
    recordInbound: async () => true,
    generationOf: () => generation,
  } as never);
  await app.plugins.register(gatewayPlugin);
  /** 各家 agent 收到的，按先后；写成「名字:正文」 */
  const calls: string[] = [];
  /** 让一家 agent 上线，返回它的下线。take 是它怎么了结一条，不给时当场落定 */
  const agentUp = (name = '她', take: (content: string) => Promise<'returned' | undefined> = async () => undefined) =>
    host.provide.use(agent, {
      arrive: async () => {},
      idle: async () => {},
      handleMessage: ({ content }: IncomingMessage) => {
        calls.push(`${name}:${content}`);
        return take(content);
      },
    } as never);
  const replies: string[] = [];
  host.events.use.on('outbound:message', msg => void replies.push(msg.content));
  /** 注入一条，交回它落没落定 */
  const inject = (content: string) => {
    const state = { settled: false };
    void host.gateway.use
      .ingressMessage({ sessionId: ROOM, platform: 'onebot', content, source: 'scheduler' })
      .then(() => (state.settled = true));
    return state;
  };
  const say = (content: string, sessionId = ROOM) =>
    host.gateway.use.ingressMessage({ sessionId, platform: 'onebot', userId: '30001', content });
  return {
    app,
    host,
    calls,
    replies,
    agentUp,
    sessionsDown,
    inject,
    say,
    /** 会话管理此刻记的删过的次数；读不出会话表时没有 */
    generation: (times: number | undefined) => {
      generation = times;
    },
  };
}

/** 清一个会话（undefined 即全部会话）的消息历史，与 /clear 一样包在网关的 clearing 里 */
const clear = (
  s: Awaited<ReturnType<typeof setup>>,
  sessionId: string | undefined,
  { success = true, during = () => {} }: { success?: boolean; during?(): unknown } = {},
) =>
  s.host.gateway.use.clearing(sessionId, async () => {
    await during();
    await tick();
    return success;
  });

describe('宿主注入的话到时 agent 不在', () => {
  it('留着，不往会话里发「没有 agent 服务」；它回来时按到达的先后交，交出的各自落定', async () => {
    const s = await setup();
    const states = [s.inject('<提醒一>'), s.inject('<提醒二>')];
    await tick();
    expect(states.map(({ settled }) => settled)).toEqual([false, false]);
    s.agentUp();
    await vi.waitFor(() => expect(states.map(({ settled }) => settled)).toEqual([true, true]));
    expect(s.calls).toEqual(['她:<提醒一>', '她:<提醒二>']);
    expect(s.replies).toEqual([]);
  });

  it('它回来时，等它登记服务的那一段走完才交：接着的初始化先做完', async () => {
    const s = await setup();
    s.inject('<提醒>');
    await tick();
    s.agentUp();
    expect(s.calls).toEqual([]);
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<提醒>']));
  });

  it.each<[string, (s: Awaited<ReturnType<typeof setup>>, up: () => void) => unknown]>([
    ['留到 agent 回来', (_s, up) => up()],
    ['留到清完', (s, up) => clear(s, ROOM, { success: false, during: up })],
  ])('%s才交的，在交来它的那次调用的异步上下文里交：按它认是谁送的', async (_when, release) => {
    const s = await setup();
    const sender = new AsyncLocalStorage<string>();
    const seen: unknown[] = [];
    sender.run('甲', () => s.inject('<甲的>'));
    sender.run('乙', () => s.inject('<乙的>'));
    await tick();
    const up = () => void s.agentUp('她', async content => void seen.push([content, sender.getStore()]));
    await sender.run('放行的一方', () => release(s, up));
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual([
      ['<甲的>', '甲'],
      ['<乙的>', '乙'],
    ]);
  });

  it('留着的不挡后到的：人接着说的话当场回「没有 agent 服务」', async () => {
    const s = await setup();
    s.inject('<提醒>');
    await s.say('<在吗>');
    expect(s.replies).toEqual([expect.stringContaining('没有 agent 服务')]);
  });

  it('留着的不算还没定位置：往历史里补旧消息的不等它', async () => {
    const s = await setup();
    s.inject('<提醒>');
    await expect(s.host.gateway.use.placed(ROOM)).resolves.toBeUndefined();
  });

  it('期间会话删了：回来也不交', async () => {
    const s = await setup();
    const state = s.inject('<提醒>');
    await tick();
    s.generation(1);
    s.agentUp();
    await vi.waitFor(() => expect(state.settled).toBe(true));
    expect(s.calls).toEqual([]);
  });

  it.each<[string, number | undefined, number | undefined]>([
    ['到时读得出、它回来时读不出', 1, undefined],
    ['到时读不出、它回来时读出来了', undefined, 1],
  ])('会话早先删过又建回来，会话表%s：不算删过，回来照样交', async (_name, before, after) => {
    const s = await setup();
    s.generation(before);
    const state = s.inject('<提醒>');
    await tick();
    s.generation(after);
    s.agentUp();
    await vi.waitFor(() => expect(state.settled).toBe(true));
    expect(s.calls).toEqual(['她:<提醒>']);
  });

  it.each<[string, string | undefined]>([
    ['清了这个会话', ROOM],
    ['清了全部会话', undefined],
  ])('期间%s的消息历史：随之放掉，当场落定，回来也不交', async (_name, sessionId) => {
    const s = await setup();
    const state = s.inject('<提醒>');
    await tick();
    await clear(s, sessionId);
    await tick();
    expect(state.settled).toBe(true);
    s.agentUp();
    await tick();
    expect(s.calls).toEqual([]);
  });

  it.each<[string, (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]>([
    ['清的是别的会话', s => clear(s, 'onebot:10000:group:20002')],
    ['消息历史没清成', s => clear(s, ROOM, { success: false })],
  ])('期间%s：回来照样交', async (_name, act) => {
    const s = await setup();
    s.inject('<提醒>');
    await tick();
    await act(s);
    s.agentUp();
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<提醒>']));
  });

  it('清空之前到、还在判定的：清成了也不交', async () => {
    const s = await setup();
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async (_data, next) => {
      await judging.promise;
      await next();
    });
    s.agentUp();
    const state = s.inject('<提醒>');
    await tick();
    await clear(s, ROOM);
    judging.resolve();
    await vi.waitFor(() => expect(state.settled).toBe(true));
    expect(s.calls).toEqual([]);
  });

  it('会话管理不在时照样清', async () => {
    const s = await setup();
    s.sessionsDown();
    const state = s.inject('<提醒>');
    await tick();
    await clear(s, ROOM);
    await vi.waitFor(() => expect(state.settled).toBe(true));
  });

  it('正在清时才到的：回来照样交，与 agent 在时清空期间到的一样', async () => {
    const s = await setup();
    s.inject('<清之前的>');
    await tick();
    await clear(s, ROOM, { during: () => void s.inject('<正在清时的>') });
    s.agentUp();
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<正在清时的>']));
  });

  it('别的会话里敲指令清全部，指令之后才到的：回来照样交', async () => {
    const s = await setup();
    const slow = deferred();
    s.host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
      if (message.content !== '/clear all') return next();
      await slow.promise;
      await clear(s, undefined);
    });
    s.inject('<清之前的>');
    const cleared = s.say('/clear all', 'onebot:10000:group:20002');
    await tick();
    s.inject('<指令之后的>');
    await tick();
    slow.resolve();
    await cleared;
    s.agentUp();
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<指令之后的>']));
  });

  it('处理一条入站时排的定时器，那条处理完之后才到点清空：到点之前到的都放掉', async () => {
    const s = await setup();
    let due: (() => Promise<void>) | undefined;
    s.host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
      if (message.content !== '<每晚清一次>') return next();
      due = AsyncResource.bind(() => clear(s, ROOM));
    });
    await s.say('<每晚清一次>');
    s.inject('<到点之前的>');
    await tick();
    await due?.();
    s.agentUp();
    await tick();
    expect(s.calls).toEqual([]);
  });

  it('别的会话里清全部的指令还等着执行时网关重载过：指令之后才到的照样留着', async () => {
    const s = await setup();
    const gate = deferred();
    s.host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
      if (message.content !== '/clear all') return next();
      await gate.promise;
      await clear(s, undefined);
    });
    const cleared = s.say('/clear all', 'onebot:10000:group:20002');
    await tick();
    await s.app.plugins.reload(gatewayPlugin.name);
    s.inject('<指令之后的>');
    await tick();
    gate.resolve();
    await cleared;
    s.agentUp();
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<指令之后的>']));
  });

  it.each([
    [true, ['她:<正在清时的>']],
    [false, ['她:<提醒一>', '她:<提醒二>', '她:<正在清时的>']],
  ])('正在清时 agent 回来：清完再按到达的先后交（清成了为 %s）', async (success, calls) => {
    const s = await setup();
    const states = [s.inject('<提醒一>'), s.inject('<提醒二>')];
    await tick();
    await clear(s, ROOM, {
      success,
      during: async () => {
        s.agentUp();
        states.push(s.inject('<正在清时的>'));
        await tick();
        expect(s.calls).toEqual([]);
      },
    });
    await vi.waitFor(() => expect(states.map(({ settled }) => settled)).toEqual([true, true, true]));
    expect(s.calls).toEqual(calls);
  });

  it('正在清时 agent 回来，之后人说的话也等清完，跟在留着的注入后面；排在它后面的指令等它交出才轮到', async () => {
    const s = await setup();
    const order: string[] = [];
    s.host.hooks.use.middleware('inbound:command', async ({ message, preceding }, next) => {
      if (message.content !== '<指令>') return next();
      await preceding();
      order.push(...s.calls, '<指令>');
    });
    let later: Promise<unknown> | undefined;
    await clear(s, ROOM, {
      during: async () => {
        s.inject('<提醒>');
        await tick();
        s.agentUp();
        later = Promise.all([s.say('<人说的>'), s.say('<指令>')]);
        await tick();
        expect(s.calls).toEqual([]);
      },
    });
    await later;
    expect(order).toEqual(['她:<提醒>', '她:<人说的>', '<指令>']);
  });

  it('等清完的途中会话删了：人说的话不交', async () => {
    const s = await setup();
    s.agentUp();
    let said: Promise<unknown> | undefined;
    await clear(s, ROOM, {
      during: async () => {
        said = s.say('<人说的>');
        await tick();
        s.generation(1);
      },
    });
    await said;
    expect(s.calls).toEqual([]);
  });

  it('叠着清两次：两次都清完，人说的话才交', async () => {
    const s = await setup();
    s.agentUp();
    const last = deferred();
    const first = clear(s, ROOM, { during: () => void s.say('<人说的>') });
    const both = clear(s, undefined, { during: () => last.promise });
    await first;
    await tick();
    expect(s.calls).toEqual([]);
    last.resolve();
    await both;
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<人说的>']));
  });

  it('agent 不在、又正在清：人说的话也等清完，才回「没有 agent 服务」', async () => {
    const s = await setup();
    let said: Promise<unknown> | undefined;
    await clear(s, ROOM, {
      during: async () => {
        said = s.say('<在吗>');
        await tick();
        expect(s.replies).toEqual([]);
      },
    });
    await said;
    expect(s.replies).toEqual([expect.stringContaining('没有 agent 服务')]);
  });

  it('还在判定时才开始清：判完了也等清完再交', async () => {
    const s = await setup();
    s.agentUp();
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async (_data, next) => {
      await judging.promise;
      await next();
    });
    const said = s.say('<人说的>');
    await tick();
    await clear(s, ROOM, {
      during: async () => {
        judging.resolve();
        await tick();
        expect(s.calls).toEqual([]);
      },
    });
    await said;
    expect(s.calls).toEqual(['她:<人说的>']);
  });

  it('正在清别的会话：这个会话的当场交', async () => {
    const s = await setup();
    s.agentUp();
    await clear(s, 'onebot:10000:group:20002', {
      during: async () => {
        s.inject('<提醒>');
        await tick();
        expect(s.calls).toEqual(['她:<提醒>']);
      },
    });
  });

  it.each([
    ['先结束的一次没清成，等另一次', { success: false }, { success: true }, []],
    ['两次都没清成', { success: false }, { success: false }, ['她:<提醒>']],
  ])('同时清两次，%s', async (_name, first, second, calls) => {
    const s = await setup();
    const state = s.inject('<提醒>');
    await tick();
    const last = deferred();
    const both = clear(s, ROOM, { ...second, during: () => last.promise });
    await clear(s, undefined, { ...first, during: () => void s.agentUp() });
    await tick();
    expect(s.calls).toEqual([]);
    last.resolve();
    await both;
    await vi.waitFor(() => expect(state.settled).toBe(true));
    expect(s.calls).toEqual(calls);
  });

  it('清到一半抛错：不卡住，回来照样交', async () => {
    const s = await setup();
    s.inject('<提醒>');
    await tick();
    const failed = clear(s, ROOM, { during: () => Promise.reject(new Error('<清不了>')) });
    await expect(failed).rejects.toThrow('<清不了>');
    s.agentUp();
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<提醒>']));
  });

  it('正在清时网关重载、agent 回来：清完照样放掉', async () => {
    const s = await setup();
    const state = s.inject('<提醒>');
    await tick();
    await clear(s, ROOM, {
      during: async () => {
        await s.app.plugins.reload(gatewayPlugin.name);
        s.agentUp();
      },
    });
    await vi.waitFor(() => expect(state.settled).toBe(true));
    expect(s.calls).toEqual([]);
  });

  it('正在清时网关停用、agent 回来：没清成的留着，网关启用之后才交', async () => {
    const s = await setup();
    s.inject('<提醒>');
    await tick();
    await clear(s, ROOM, {
      success: false,
      during: async () => {
        await s.app.plugins.disable(gatewayPlugin.name);
        s.agentUp();
      },
    });
    await tick();
    expect(s.calls).toEqual([]);
    await s.app.plugins.enable(gatewayPlugin.name);
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<提醒>']));
  });

  it.each(['在等的时候', '之后才到派发的'])('网关停用，%s：照样留着，它与 agent 都回来时交', async when => {
    const s = await setup();
    const gate = deferred();
    if (when === '之后才到派发的')
      s.host.hooks.use.middleware('inbound:trigger', async (_data, next) => {
        await gate.promise;
        await next();
      });
    const state = s.inject('<提醒>');
    await tick();
    await s.app.plugins.disable(gatewayPlugin.name);
    gate.resolve();
    s.agentUp();
    await tick();
    await s.app.plugins.enable(gatewayPlugin.name);
    await vi.waitFor(() => expect(state.settled).toBe(true));
    expect(s.calls).toEqual(['她:<提醒>']);
  });

  it.each([
    ['重载', async () => gatewayPlugin],
    [
      '换上新代码（模块另起一份）',
      async () => {
        const { default: definition } = await vi.importActual<{ default: typeof gatewayPlugin }>(
          '../../packages/plugin-gateway/src/index.js?updated',
        );
        expect(definition, '确是另一份').not.toBe(gatewayPlugin);
        return definition;
      },
    ],
  ])('网关%s前后各留着一条：回来时照样按到达的先后交', async (_how, code) => {
    const s = await setup();
    const stopped = deferred();
    const down = s.agentUp('她', async () => {
      await stopped.promise;
      return 'returned';
    });
    s.inject('<先到>');
    await tick();
    down();
    expect(await s.app.plugins.reload(gatewayPlugin.name, { definition: await code() })).toBe(true);
    s.inject('<后到>');
    await tick();
    stopped.resolve();
    await tick();
    s.agentUp('重载后的她');
    await vi.waitFor(() => expect(s.calls).toHaveLength(3));
    expect(s.calls).toEqual(['她:<先到>', '重载后的她:<先到>', '重载后的她:<后到>']);
  });
});

/** 网关按宿主记的那份状态 */
const kept = (app: App) =>
  (
    Reflect.get(globalThis, Symbol.for('@aalis/plugin-gateway.hosts')) as WeakMap<object, { injections: Set<unknown> }>
  ).get(app.bind({ services }).services.use.get(pluginsService)!)!;

it('落定了的注入不再记着', async () => {
  const { app, agentUp, inject } = await setup();
  const state = inject('<提醒>');
  await tick();
  expect(kept(app).injections.size).toBe(1);
  agentUp();
  await vi.waitFor(() => expect(state.settled).toBe(true));
  expect(kept(app).injections.size).toBe(0);
});

it('换上的新代码接着用的那份状态长这样：哪一项的形状变了，表的符号名一起换', async () => {
  const { app, agentUp } = await setup();
  agentUp();
  expect(Object.entries(kept(app)).map(([key, value]) => `${key}: ${value.constructor.name}`)).toEqual([
    'lines: Map',
    'injections: Set',
    'clears: Set',
    'arrivals: Number',
    'processing: AsyncLocalStorage',
    'deliver: Function',
  ]);
});

describe('agent 停下时把还没进一轮的注入交回来', () => {
  it('它回来时再交，排在它停着时才到的前面', async () => {
    const s = await setup();
    const stopped = deferred();
    const down = s.agentUp('她', async () => {
      await stopped.promise;
      return 'returned';
    });
    s.inject('<先到>');
    await tick();
    down();
    s.inject('<后到>');
    await tick();
    stopped.resolve();
    await tick();
    s.agentUp('重载后的她');
    await vi.waitFor(() => expect(s.calls).toHaveLength(3));
    expect(s.calls).toEqual(['她:<先到>', '重载后的她:<先到>', '重载后的她:<后到>']);
  });

  it.each([
    ['清成了：放掉', [true], ['她:<提醒>']],
    ['没清成：再交', [false], ['她:<提醒>', '重载后的她:<提醒>']],
    ['清成之后又清一次没清成：照样放掉', [true, false], ['她:<提醒>']],
  ])('它还没交回来时清了消息历史，%s', async (_name, outcomes, calls) => {
    const s = await setup();
    const stopped = deferred();
    const down = s.agentUp('她', async () => {
      await stopped.promise;
      return 'returned';
    });
    const state = s.inject('<提醒>');
    await tick();
    down();
    for (const success of outcomes) await clear(s, ROOM, { success });
    stopped.resolve();
    await tick();
    s.agentUp('重载后的她');
    await vi.waitFor(() => expect(state.settled).toBe(true));
    expect(s.calls).toEqual(calls);
  });

  it('交回来之前已经有别家接手：当场交给它', async () => {
    const s = await setup();
    const stopped = deferred();
    const down = s.agentUp('她', async () => {
      await stopped.promise;
      return 'returned';
    });
    const state = s.inject('<提醒>');
    await tick();
    down();
    s.agentUp('别家');
    await tick();
    stopped.resolve();
    await vi.waitFor(() => expect(state.settled).toBe(true));
    expect(s.calls).toEqual(['她:<提醒>', '别家:<提醒>']);
  });
});
