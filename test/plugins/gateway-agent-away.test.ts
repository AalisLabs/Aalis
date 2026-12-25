import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { commands as commandsService } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import {
  App,
  definePlugin,
  lifecycle,
  optional,
  pluginsService,
  provide,
  services,
} from '../../packages/core/src/index.js';
import eventsPlugin from '../../packages/plugin-events/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import hooksPlugin from '../../packages/plugin-hooks/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeCommands } from '../fixtures/inbound-commands.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 宿主注入的话（带 source）没有谁会再说一遍：派发时 agent 不在的、它停下时还没进一轮交回来的，网关留着，agent 回来时按到达的先后
// 再交，网关自己停下过的也一样；期间会话删过的、清了消息历史的不交。留着的不挡后到的。
// 人说的话：宿主里有插件正在关或在起时等 agent 回来，至多 30 秒，后到的排在它后面；都落定了还没有 agent 的，回一句「没有 agent 服务」。
// 它停下时还没进一轮、交回来的一样。指令服务认不出的、指令服务不在的：宿主还没落定时，每动一下再问一次，认出了等前面的话都交给了 agent
// 再执行；拦截的几方每条只走一遍。
// 网关自己随重载停下时，还没走完相位的话接着走，等拦截的几方都回来了再判。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';

const apps: App[] = [];
/** 停在初始化里的插件都要放行，应用才停得下来 */
const held: Array<() => void> = [];
afterEach(async () => {
  for (const release of held.splice(0)) release();
  for (const app of apps.splice(0)) await app.stop();
});

const tick = () => new Promise(resolve => setImmediate(resolve));

async function setup({ commands = true } = {}) {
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
  const registry = fakeCommands();
  if (commands) host.provide.use(commandsService, registry.service);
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
    registry,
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

/** 宿主里另有一个插件停在初始化里，返回放行它的函数 */
async function busyHost({ app }: Awaited<ReturnType<typeof setup>>, name = 'zz-busy'): Promise<() => void> {
  const gate = deferred();
  held.push(gate.resolve);
  void app.plugins.register(definePlugin({ name, apply: () => gate.promise }));
  await tick();
  return gate.resolve;
}
const beats = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const NO_AGENT = [expect.stringContaining('没有 agent 服务')];

describe('人说的话到时 agent 不在', () => {
  it('宿主里有插件在起：等着，agent 回来了交给它，不回「没有 agent 服务」', async () => {
    const s = await setup();
    await busyHost(s);
    const said = s.say('<在吗>');
    await tick();
    expect(s.replies).toEqual([]);
    s.agentUp();
    await said;
    expect([s.calls, s.replies]).toEqual([['她:<在吗>'], []]);
  });

  it('都落定了还没有 agent：这时回「没有 agent 服务」，之后回来了也不再交', async () => {
    const s = await setup();
    const settle = await busyHost(s);
    const said = s.say('<在吗>');
    await tick();
    expect(s.replies).toEqual([]);
    settle();
    await said;
    s.agentUp();
    await tick();
    expect([s.calls, s.replies]).toEqual([[], NO_AGENT]);
  });

  it('提供 agent 的插件重载：不论关到、起到哪一拍轮到，都由它答', async () => {
    for (let beat = -40; beat < 40; beat++) {
      const s = await setup();
      const judging = deferred();
      s.host.hooks.use.middleware('inbound:dispatch', async (_data, next) => {
        await judging.promise;
        await next();
      });
      const provider = definePlugin({
        name: 'zz-agent',
        uses: { provide, lifecycle },
        async apply(caps) {
          caps.lifecycle.use.onDispose(() => Promise.resolve());
          await tick();
          caps.provide.use(agent, {
            arrive: async () => {},
            handleMessage: async ({ content }: IncomingMessage) => void s.calls.push(content),
          } as never);
        },
      });
      await s.app.plugins.register(provider);
      const said = s.say('<在吗>');
      await tick();
      const reload = () => s.app.plugins.reload('zz-agent');
      if (beat < 0) judging.resolve();
      else void reload();
      await beats(Math.abs(beat));
      if (beat < 0) void reload();
      else judging.resolve();
      await said;
      expect([s.calls, s.replies], `第 ${beat} 拍`).toEqual([['<在吗>'], []]);
    }
  });

  it('在关的也算没落定：关着的那段来的话等着', async () => {
    const s = await setup();
    const closing = deferred();
    held.push(closing.resolve);
    await s.app.plugins.register(
      definePlugin({
        name: 'zz-closing',
        uses: { lifecycle },
        apply: caps => void caps.lifecycle.use.onDispose(() => closing.promise),
      }),
    );
    void s.app.plugins.disable('zz-closing');
    const said = s.say('<在吗>');
    await tick();
    expect(s.replies).toEqual([]);
    closing.resolve();
    await said;
    expect(s.replies).toEqual(NO_AGENT);
  });

  it('一直没落定：从头一次看到它不在起满 30 秒回一句，排在后面的从自己到的时候算，不另等 30 秒', async () => {
    const s = await setup();
    await busyHost(s);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const first = s.say('<甲>');
      await tick();
      await vi.advanceTimersByTimeAsync(10_000);
      const second = s.say('<乙>');
      await tick();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(s.replies).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await first;
      await tick();
      expect(s.replies).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(9_999);
      await tick();
      expect(s.replies).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await second;
      expect(s.replies).toHaveLength(2);
      expect(vi.getTimerCount(), '不留定时器').toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('判定很久之后 agent 才停下的，从看到它不在时起等满 30 秒；提前等到的不留定时器', async () => {
    const s = await setup();
    await busyHost(s);
    const down = s.agentUp();
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async (_data, next) => {
      await judging.promise;
      await next();
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const said = s.say('<在吗>');
      await tick();
      down();
      await vi.advanceTimersByTimeAsync(20_000);
      judging.resolve();
      await tick();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(s.replies).toEqual([]);
      s.agentUp();
      await said;
      expect([s.calls, s.replies]).toEqual([['她:<在吗>'], []]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一个会话后到的排在它后面，按到达的先后交；别的会话的不等它', async () => {
    const s = await setup();
    const settle = await busyHost(s);
    const said = [s.say('<甲>'), s.say('<乙>')];
    await tick();
    s.inject('<提醒>');
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.sessionId === ROOM) await next();
    });
    const elsewhere = s.say('<别处的，判下来不回>', 'onebot:10000:group:20002');
    await elsewhere;
    s.agentUp();
    await Promise.all(said);
    await vi.waitFor(() => expect(s.calls).toEqual(['她:<甲>', '她:<乙>', '她:<提醒>']));
    expect(s.replies).toEqual([]);
    settle();
  });

  it('等着时会话删了：不交，也不回「没有 agent 服务」', async () => {
    const s = await setup();
    await busyHost(s);
    const said = s.say('<在吗>');
    await tick();
    s.generation(1);
    s.agentUp();
    await said;
    expect([s.calls, s.replies]).toEqual([[], []]);
  });

  it.each<[string, boolean, boolean, unknown[]]>([
    ['agent 回来了，没清成：清完再交给它', false, true, [['她:<在吗>'], []]],
    ['都落定了还没有它，没清成：清完才回一句', false, false, [[], NO_AGENT]],
    ['agent 回来了，清成了：放掉', true, true, [[], []]],
    ['都落定了还没有它，清成了：放掉，也不回一句', true, false, [[], []]],
  ])('等着时开始清消息历史，清到一半%s', async (_name, success, back, outcome) => {
    const s = await setup();
    const settle = await busyHost(s);
    const said = s.say('<在吗>');
    await tick();
    await clear(s, ROOM, {
      success,
      during: async () => {
        if (back) s.agentUp();
        else settle();
        await tick();
        expect([s.calls, s.replies]).toEqual([[], []]);
      },
    });
    await said;
    expect([s.calls, s.replies]).toEqual(outcome);
  });

  it('等着时开始清消息历史，清到一半 agent 回来了又停下，没清成：清完接着等', async () => {
    const s = await setup();
    await busyHost(s);
    const said = s.say('<在吗>');
    await tick();
    await clear(s, ROOM, {
      success: false,
      during: async () => {
        const down = s.agentUp();
        await tick();
        down();
      },
    });
    await tick();
    expect([s.calls, s.replies]).toEqual([[], []]);
    s.agentUp('重载后的她');
    await said;
    expect([s.calls, s.replies]).toEqual([['重载后的她:<在吗>'], []]);
  });

  it('等着时开始清消息历史，清到一半都落定了还没有它，清完之前又有插件在起：清完接着等', async () => {
    const s = await setup();
    const settle = await busyHost(s);
    const said = s.say('<在吗>');
    await tick();
    const during = async () => {
      settle();
      await tick();
      await busyHost(s, 'zz-busy-again');
    };
    await clear(s, ROOM, { success: false, during });
    await tick();
    expect([s.calls, s.replies]).toEqual([[], []]);
    s.agentUp();
    await said;
    expect([s.calls, s.replies]).toEqual([['她:<在吗>'], []]);
  });

  it('等它回来的它先记下、再交；记到一半它又下线的接着等', async () => {
    const s = await setup();
    await busyHost(s);
    const seen: string[] = [];
    const arriving = deferred();
    const up = (name: string, recorded?: Promise<void>) =>
      s.host.provide.use(agent, {
        arrive: async () => {
          seen.push(`${name}:记`);
          await recorded;
        },
        handleMessage: async () => void seen.push(`${name}:交`),
      } as never);
    const said = s.say('<在吗>');
    await tick();
    const down = up('她', arriving.promise);
    await tick();
    down();
    arriving.resolve();
    await tick();
    expect([seen, s.replies]).toEqual([['她:记'], []]);
    up('重载后的她');
    await said;
    expect(seen).toEqual(['她:记', '重载后的她:交']);
  });

  it('落定的宿主里它这时才来，记到一半又停下、有插件在起了：不论哪一拍来的，记过就接着等', async () => {
    for (let beat = 0; beat < 40; beat++) {
      const s = await setup();
      const said = s.say('<在吗>');
      await beats(beat);
      const recorded = deferred();
      let arriving = false;
      const down = s.host.provide.use(agent, {
        arrive: async () => {
          arriving = true;
          await recorded.promise;
        },
      } as never);
      await tick();
      if (arriving) {
        await busyHost(s);
        down();
        recorded.resolve();
        await tick();
        expect(s.replies, `第 ${beat} 拍`).toEqual([]);
        s.agentUp();
      }
      await said;
      expect([s.calls, s.replies], `第 ${beat} 拍`).toEqual(arriving ? [['她:<在吗>'], []] : [[], NO_AGENT]);
    }
  });

  it.each(['重载', '停用'])('等着时网关%s：接着等，agent 回来了照样交', async how => {
    const s = await setup();
    await busyHost(s);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const said = s.say('<在吗>');
      await tick();
      if (how === '重载') await s.app.plugins.reload(gatewayPlugin.name);
      else await s.app.plugins.disable(gatewayPlugin.name);
      s.agentUp();
      await tick();
      // 停用着的没有谁叫它看，到 30 秒才看见 agent 已经回来
      if (how === '停用') await vi.advanceTimersByTimeAsync(30_000);
      await said;
      expect([s.calls, s.replies]).toEqual([['她:<在吗>'], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('等着的不挡进程退出', async () => {
    const s = await setup();
    await busyHost(s);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      void s.say('<在吗>');
      await tick();
      const waiting = timers.mock.results.filter((_, i) => Number(timers.mock.calls[i][1]) > 29_000);
      expect(waiting.map(({ value }) => (value as NodeJS.Timeout).hasRef())).toEqual([false]);
    } finally {
      timers.mockRestore();
    }
  });

  it('等完就不再记着', async () => {
    const s = await setup();
    const settle = await busyHost(s);
    const said = s.say('<在吗>');
    await tick();
    expect(kept(s.app).waiting.size).toBe(1);
    settle();
    await said;
    expect(kept(s.app).waiting.size).toBe(0);
  });
});

/** agent 登记的指令：它在时才认得出，当场执行，记进 calls */
const withAgent = (
  { app, registry, calls }: Awaited<ReturnType<typeof setup>>,
  matches: (content: string) => boolean,
) => {
  const { her } = app.bind({ her: optional(agent) });
  registry.on(
    content => her.present && matches(content),
    ({ content }) => void calls.push(`执行:${content}`),
  );
};

describe('认不出的指令：宿主还没落定时等着，每动一下再问', () => {
  /** 斜杠开头的是指令，除了 /不是指令 都由 agent 登记 */
  const typing = async () => {
    const s = await setup();
    withAgent(s, content => content.startsWith('/') && content !== '/不是指令');
    return s;
  };

  it('等到它回来、前面的话都交给了它才执行，后到的话排在这一条后面', async () => {
    const s = await typing();
    await busyHost(s);
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content === '<乙>') await judging.promise;
      await next();
    });
    const said = ['<甲>', '<乙>', '/停', '<丙>'].map(content => s.say(content));
    await tick();
    s.agentUp();
    await tick();
    expect(s.calls).toEqual(['她:<甲>']);
    judging.resolve();
    await Promise.all(said);
    expect([s.calls, s.replies]).toEqual([['她:<甲>', '她:<乙>', '执行:/停', '她:<丙>'], []]);
  });

  it('不等前面排队的指令：它在等前面的那一轮做完，要停的正是那一轮', async () => {
    const s = await typing();
    await busyHost(s);
    s.registry.on('<排队的指令>', () => void s.calls.push('执行:<排队的指令>'), { queued: true });
    const said = ['<甲>', '<排队的指令>', '/停'].map(content => s.say(content));
    await tick();
    const turn = deferred();
    s.host.provide.use(agent, {
      arrive: async () => {},
      idle: () => turn.promise,
      handleMessage: async ({ content }: IncomingMessage) => void s.calls.push(`她:${content}`),
    } as never);
    await said[2];
    expect(s.calls).toEqual(['她:<甲>', '执行:/停']);
    turn.resolve();
    await said[1];
  });

  it('前面排队的指令还在等，这时叫停过：照样不等它', async () => {
    const s = await typing();
    await busyHost(s);
    s.host.hooks.use.middleware('inbound:command', async (data, next) => {
      if (data.message.content !== '<排队的指令>') return next();
      await data.preceding();
    });
    const turn = deferred();
    const down = s.host.provide.use(agent, { idle: () => turn.promise } as never);
    const queued = s.say('<排队的指令>');
    await tick();
    s.host.gateway.use.abort(ROOM);
    down();
    const said = s.say('/停');
    await tick();
    s.agentUp();
    await tick();
    expect(s.calls).toEqual(['执行:/停']);
    turn.resolve();
    await Promise.all([queued, said]);
  });

  it.each([
    ['要回', ['重载后的她:<甲>', '执行:/停']],
    ['不回', ['执行:/停']],
  ])('等着前面的话时它又停下，那句判下来%s：再等它回来', async (judged, calls) => {
    const s = await typing();
    await busyHost(s);
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async (_data, next) => {
      await judging.promise;
      if (judged === '要回') await next();
    });
    const said = ['<甲>', '/停'].map(content => s.say(content));
    await tick();
    const down = s.agentUp();
    await tick();
    down();
    judging.resolve();
    await tick();
    expect([s.calls, s.replies]).toEqual([[], []]);
    s.agentUp('重载后的她');
    await Promise.all(said);
    expect(s.calls).toEqual(calls);
  });

  it('宿主都落定着：问一次就算数，照普通的话往下走', async () => {
    const s = await typing();
    let walked = 0;
    s.host.hooks.use.middleware('inbound:command', async (_data, next) => {
      walked++;
      await next();
    });
    await s.say('/停');
    expect([s.calls, s.replies, walked]).toEqual([[], NO_AGENT, 1]);
    s.agentUp();
    await tick();
    await s.say('/不是指令');
    expect([s.calls, walked]).toEqual([['她:/不是指令'], 2]);
  });

  it('agent 一直在，宿主里有插件在起：每动一下再问；登记它的来了当场执行，不等到都落定。拦截的几方只走一遍', async () => {
    const s = await typing();
    s.agentUp();
    const settle = await busyHost(s);
    let [asked, walked] = [0, 0];
    s.registry.on(
      content => content === '/不是指令' && ++asked < 0,
      () => {},
    );
    s.host.hooks.use.middleware('inbound:command', async (_data, next) => {
      walked++;
      await next();
    });
    const said = s.say('/不是指令');
    await tick();
    expect(s.calls).toEqual([]);
    // 宿主动了一下，还是没有
    const before = asked;
    await s.app.plugins.register(definePlugin({ name: 'zz-other', apply() {} }));
    await tick();
    expect(s.calls).toEqual([]);
    expect(asked).toBeGreaterThan(before);
    s.registry.on('/不是指令', () => void s.calls.push('执行:/不是指令'));
    await s.app.plugins.register(definePlugin({ name: 'zz-registrar', apply() {} }));
    await said;
    expect([s.calls, walked]).toEqual([['执行:/不是指令'], 1]);
    settle();
  });

  it('agent 一直在，宿主里的插件起完了还没有谁认：这时照普通的话往下走', async () => {
    const s = await typing();
    s.agentUp();
    const settle = await busyHost(s);
    const said = s.say('/不是指令');
    await tick();
    expect(s.calls).toEqual([]);
    settle();
    await said;
    expect(s.calls).toEqual(['她:/不是指令']);
  });

  it('没有指令服务：宿主没落定时不当普通的话，落定了才往下走；落定着的不等', async () => {
    const s = await setup({ commands: false });
    s.agentUp();
    const settle = await busyHost(s);
    const said = s.say('<话>');
    await tick();
    expect(s.calls).toEqual([]);
    settle();
    await said;
    await s.say('<之后的>');
    expect(s.calls).toEqual(['她:<话>', '她:<之后的>']);
  });

  it('当了普通的话之后宿主才动：后面的判定不再走一遍', async () => {
    const s = await typing();
    const down = s.agentUp('停下的她');
    await tick();
    let judged = 0;
    s.host.hooks.use.middleware('inbound:trigger', async (_data, next) => {
      if (judged++ === 0) {
        down();
        await busyHost(s);
      }
      await next();
    });
    const said = s.say('/不是指令');
    await tick();
    await tick();
    s.agentUp('重载后的她');
    await said;
    expect([s.calls, judged]).toEqual([['重载后的她:/不是指令'], 1]);
  });

  it('拦截的一方挡下的（没往下走）：不问指令服务，不等', async () => {
    const s = await typing();
    await busyHost(s);
    let walked = 0;
    s.host.hooks.use.middleware('inbound:command', async () => void walked++);
    await s.say('/别家的');
    s.agentUp();
    await tick();
    expect([s.calls, s.replies, walked]).toEqual([[], [], 1]);
  });

  it('指令相位走着时它换过一个、走完时已经在了：照样认得出', async () => {
    const s = await setup();
    const down = s.agentUp('停下的她');
    const waiting = deferred();
    let known = false;
    s.registry.on(
      () => known,
      ({ content }) => void s.calls.push(`执行:${content}`),
    );
    s.host.hooks.use.middleware('inbound:command', async (_data, next) => {
      await waiting.promise;
      await next();
    });
    const said = s.say('/停');
    await tick();
    down();
    known = true;
    s.agentUp('重载后的她');
    waiting.resolve();
    await said;
    expect(s.calls).toEqual(['执行:/停']);
  });

  it('一直等不到：一句话总共只等 30 秒，其间宿主动过、到派发时都不从头再等', async () => {
    const s = await typing();
    await busyHost(s);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const said = s.say('/停');
      await tick();
      await vi.advanceTimersByTimeAsync(20_000);
      await s.app.plugins.register(definePlugin({ name: 'zz-another', apply() {} }));
      await tick();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(s.replies).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await said;
      expect([s.calls, s.replies, vi.getTimerCount()]).toEqual([[], NO_AGENT, 0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('等到了它、不是指令的一句，判定很久之后它又停下：另等满 30 秒', async () => {
    const s = await typing();
    await busyHost(s);
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async (_data, next) => {
      await judging.promise;
      await next();
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const said = s.say('/不是指令');
      await tick();
      const down = s.agentUp();
      await vi.advanceTimersByTimeAsync(30_000);
      down();
      await vi.advanceTimersByTimeAsync(40_000);
      judging.resolve();
      await tick();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(s.replies).toEqual([]);
      s.agentUp('重载后的她');
      await said;
      expect([s.calls, s.replies]).toEqual([['重载后的她:/不是指令'], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('等着时会话删了：不执行，也不往下走', async () => {
    const s = await typing();
    await busyHost(s);
    const said = s.say('/停');
    await tick();
    s.generation(1);
    s.agentUp();
    await said;
    expect([s.calls, s.replies]).toEqual([[], []]);
  });

  it('等着时清成了消息历史：指令照样执行，不论人敲的还是注入的', async () => {
    const s = await typing();
    await busyHost(s);
    const said = s.say('/停');
    const injected = s.inject('/注入的');
    await tick();
    await clear(s, ROOM);
    s.agentUp();
    await said;
    await vi.waitFor(() => expect(injected.settled).toBe(true));
    expect([s.calls, s.replies]).toEqual([['执行:/停', '执行:/注入的'], []]);
  });

  it('等着时清成了消息历史，它回来了也认不出来的：当一句话放掉', async () => {
    const s = await typing();
    const settle = await busyHost(s);
    const said = s.say('/不是指令');
    await tick();
    await clear(s, ROOM);
    s.agentUp();
    settle();
    await said;
    expect([s.calls, s.replies]).toEqual([[], []]);
  });

  it('等着时整个停机：不拖住停机，不执行，也不回一句', async () => {
    const s = await typing();
    await busyHost(s);
    void s.say('/停');
    await tick();
    for (const release of held.splice(0)) release();
    await s.app.stop();
    await tick();
    expect([s.calls, s.replies]).toEqual([[], []]);
  });

  it('等着时网关重载：接着等，它回来了照样执行', async () => {
    const s = await typing();
    await busyHost(s);
    const said = s.say('/停');
    await tick();
    await s.app.plugins.reload(gatewayPlugin.name);
    s.agentUp();
    await said;
    expect([s.calls, s.replies]).toEqual([['执行:/停'], []]);
  });
});

describe('网关随重载停下时还没走完相位的', () => {
  /** 甲字头的停在 at 那一步，release 放行；写着封禁、限速的由一个随网关重启、起得慢的插件挡下 */
  const parting = async (at: '收录' | '触发判定' = '触发判定', logger = silentLogger()) => {
    const s = await setup({ logger });
    s.agentUp();
    const gate = deferred();
    held.push(gate.resolve);
    const hold = async ({ content }: IncomingMessage) => /^.甲/.test(content) && (await gate.promise);
    if (at === '收录') {
      s.sessionsDown();
      s.host.provide.use(sessionManager, {
        ...sessionTableManager([storedRoom(ROOM)]),
        recordInbound: async (message: IncomingMessage) => {
          await hold(message);
          return true;
        },
      } as never);
    } else {
      s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
        await hold(message);
        await next();
      });
    }
    const blocked: string[] = [];
    await s.app.plugins.register(
      definePlugin({
        name: 'zz-gate',
        uses: { hooks, events, gateway, lifecycle },
        async apply(caps) {
          caps.lifecycle.use.onDispose(async () => void (await tick()));
          await tick();
          for (const phase of ['inbound:command', 'inbound:flow'] as const)
            caps.hooks.use.middleware(phase, async ({ message }, next) => {
              if (message.content.includes(phase === 'inbound:flow' ? '限速' : '封禁')) blocked.push(message.content);
              else await next();
            });
        },
      }),
    );
    return { ...s, blocked, release: gate.resolve };
  };

  it.each(
    (['收录', '触发判定'] as const).flatMap(at =>
      [hooksPlugin, eventsPlugin, gatewayPlugin].map(({ name }) => [at, name] as const),
    ),
  )('正在%s时重载 %s，不论关到、起到哪一拍判完：照到达的先后交给 agent，该挡的照样挡下', async (at, plugin) => {
    for (let turn = 0; turn < 8; turn++) {
      for (let beat = 0; beat < 6; beat++) {
        const s = await parting(at);
        const barred = at === '收录' ? ['<甲，封禁>', '<甲，限速>'] : ['<甲，限速>'];
        const said = ['<甲>', ...barred, '<乙>'].map(content => s.say(content));
        await tick();
        const reloading = s.app.plugins.reload(plugin);
        for (let i = 0; i < turn; i++) await tick();
        await beats(beat);
        s.release();
        await Promise.all([reloading, ...said]);
        expect([s.calls, s.blocked, s.replies], `第 ${turn} 轮第 ${beat} 拍`).toEqual([
          ['她:<甲>', '她:<乙>'],
          barred,
          [],
        ]);
      }
    }
  });

  it('钩子插件停用了、宿主都落定着：不等，告警', async () => {
    const warn = vi.fn();
    const logger = { ...silentLogger(), warn, child: () => logger };
    const s = await parting('触发判定', logger);
    const said = s.say('<甲>');
    await tick();
    await s.app.plugins.disable(hooksPlugin.name);
    s.release();
    await said;
    expect([s.calls, s.replies]).toEqual([[], []]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('入站处理异常'));
  });

  it.each([
    ['触发判定', '<甲>'],
    ['收录', '<甲>'],
    ['收录', '/甲'],
  ] as const)('宿主一直没落定，正在%s的 %s：总共只等 30 秒，之后照常往下走', async (at, content) => {
    const s = await parting(at);
    await busyHost(s);
    const said = s.say(content);
    await tick();
    await s.app.plugins.reload(hooksPlugin.name);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      s.release();
      await tick();
      await vi.advanceTimersByTimeAsync(29_999);
      await tick();
      expect(s.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await said;
      expect([s.calls, s.replies]).toEqual([[`她:${content}`], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('等到落定、判完很久之后 agent 又停下：另等满 30 秒', async () => {
    const s = await setup();
    const down = s.agentUp();
    const steps = [deferred(), deferred()];
    for (const [i, phase] of (['inbound:trigger', 'inbound:dispatch'] as const).entries())
      s.host.hooks.use.middleware(phase, async (_data, next) => {
        await steps[i].promise;
        await next();
      });
    const said = s.say('<甲>');
    await tick();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const reloading = s.app.plugins.reload(gatewayPlugin.name);
      steps[0].resolve();
      await reloading;
      await tick();
      await vi.advanceTimersByTimeAsync(40_000);
      await busyHost(s);
      down();
      steps[1].resolve();
      await tick();
      await vi.advanceTimersByTimeAsync(29_999);
      expect([s.calls, s.replies]).toEqual([[], []]);
      s.agentUp('重载后的她');
      await said;
      expect([s.calls, s.replies]).toEqual([['重载后的她:<甲>'], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('过完相位、排在前一条后面等交的：前一条判完时钩子插件停着，等它回来照样交给 agent', async () => {
    const s = await setup();
    const calls: string[] = [];
    let clock = 0;
    s.host.provide.use(agent, {
      arrive: async (message: IncomingMessage) => {
        message.recordedAt = ++clock;
      },
      idle: async () => {},
      handleMessage: async ({ content }: IncomingMessage) => void calls.push(content),
    } as never);
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:dispatch', async ({ message }, next) => {
      if (message.content !== '<甲>') return next();
      await judging.promise;
    });
    const said = [s.say('<甲>'), s.say('<乙>')];
    await tick();
    const settle = await busyHost(s);
    await s.app.plugins.disable(hooksPlugin.name);
    judging.resolve();
    await tick();
    expect(calls).toEqual([]);
    await s.app.plugins.enable(hooksPlugin.name);
    settle();
    await Promise.all(said);
    expect(calls).toEqual(['<乙>']);
  });

  it('等着时会话删了：不等落定，放掉', async () => {
    const s = await parting();
    await busyHost(s);
    const said = s.say('<甲>');
    await tick();
    await s.app.plugins.reload(gatewayPlugin.name);
    s.release();
    await tick();
    s.generation(1);
    await busyHost(s, 'zz-another');
    await said;
    expect([s.calls, s.replies]).toEqual([[], []]);
  });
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

  it('留着的不挡后到的：插件都落定了，人接着说的话当场回「没有 agent 服务」', async () => {
    const s = await setup();
    s.inject('<提醒>');
    await s.say('<在吗>');
    expect(s.replies).toEqual([expect.stringContaining('没有 agent 服务')]);
  });

  it('留着的不算还没定位置，宿主里有插件在起时也一样：往历史里补旧消息的不等它', async () => {
    const s = await setup();
    await busyHost(s);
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
    s.registry.on('/clear all', async () => {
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
    s.registry.on('<每晚清一次>', () => {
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
    s.registry.on('/clear all', async () => {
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
    s.registry.on('<指令>', () => void order.push(...s.calls, '<指令>'), { queued: true });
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
    const first = clear(s, ROOM);
    const both = clear(s, undefined, { during: () => last.promise });
    void s.say('<人说的>');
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

  it.each([
    ['没清成：等清完再交', false, ['她:<人说的>']],
    ['清成了：放掉', true, []],
  ])('还在判定时才开始清，清着时判完，%s', async (_name, success, calls) => {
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
      success,
      during: async () => {
        judging.resolve();
        await tick();
        expect(s.calls).toEqual([]);
      },
    });
    await said;
    expect(s.calls).toEqual(calls);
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

describe('agent 停下时把还没进一轮的、人说的话交回来', () => {
  /** agent 在，收下的停在 stopped 之后交回；down 是它下线 */
  const returning = async () => {
    const s = await setup();
    const stopped = deferred();
    const down = s.agentUp('她', async () => {
      await stopped.promise;
      return 'returned';
    });
    return { ...s, down, stopped };
  };

  it('它回来时再交，几条之间、与它停着时才到的话和注入之间照到达的先后', async () => {
    const s = await returning();
    await busyHost(s);
    const said = [s.say('<甲>'), s.say('<乙>')];
    await tick();
    s.inject('<通知>');
    s.down();
    said.push(s.say('<丙>'));
    s.stopped.resolve();
    await tick();
    said.push(s.say('<丁>'));
    await tick();
    const turn = deferred();
    s.agentUp('重载后的她', async () => void (await turn.promise));
    await tick();
    expect(s.calls.filter(call => call.startsWith('重载后的她'))).toEqual(
      ['<甲>', '<乙>', '<通知>', '<丙>', '<丁>'].map(content => `重载后的她:${content}`),
    );
    turn.resolve();
    await Promise.all(said);
    expect(s.replies).toEqual([]);
  });

  it('注入先到、话后到，都交了回来：照样注入在前', async () => {
    const s = await returning();
    await busyHost(s);
    s.inject('<通知>');
    await tick();
    const said = s.say('<甲>');
    await tick();
    s.down();
    s.stopped.resolve();
    await tick();
    s.agentUp('重载后的她');
    await said;
    expect(s.calls.slice(2)).toEqual(['重载后的她:<通知>', '重载后的她:<甲>']);
  });

  it('别的会话不等它们', async () => {
    const s = await returning();
    await busyHost(s);
    void s.say('<甲>');
    await tick();
    s.down();
    s.stopped.resolve();
    await tick();
    s.registry.on('/指令', () => {}, { queued: true });
    await s.say('/指令', 'onebot:10000:group:20002');
    expect(kept(s.app).inflight.size).toBe(1);
  });

  it('都落定了它还没回来：每条各回一句「没有 agent 服务」', async () => {
    const s = await returning();
    const said = [s.say('<甲>'), s.say('<乙>')];
    await tick();
    s.down();
    s.stopped.resolve();
    await Promise.all(said);
    expect(s.replies).toEqual([...NO_AGENT, ...NO_AGENT]);
    s.agentUp('重载后的她');
    await tick();
    expect(s.calls).toEqual(['她:<甲>', '她:<乙>']);
  });

  it('一直没落定：从交回来起等满 30 秒，到的时候等过它的也不接着那时算', async () => {
    const s = await setup();
    await busyHost(s);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const said = s.say('<甲>');
      await tick();
      await vi.advanceTimersByTimeAsync(20_000);
      const stopped = deferred();
      const down = s.agentUp('她', async () => {
        await stopped.promise;
        return 'returned';
      });
      await tick();
      expect(s.calls).toEqual(['她:<甲>']);
      await vi.advanceTimersByTimeAsync(60_000);
      down();
      stopped.resolve();
      await tick();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(s.replies).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await said;
      expect([s.replies, vi.getTimerCount(), kept(s.app).inflight.size]).toEqual([NO_AGENT, 0, 0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('再交之后又随它停下、又交回来：接着等下一次', async () => {
    const s = await returning();
    await busyHost(s);
    const said = s.say('<甲>');
    await tick();
    s.down();
    s.stopped.resolve();
    await tick();
    const again = deferred();
    const down = s.agentUp('重载后的她', async () => {
      await again.promise;
      return 'returned';
    });
    await tick();
    down();
    again.resolve();
    await tick();
    s.agentUp('最后的她');
    await said;
    expect([s.calls, s.replies]).toEqual([['她:<甲>', '重载后的她:<甲>', '最后的她:<甲>'], []]);
  });

  it.each([
    ['清成了：放掉，不交也不回一句，后到的不再等它', true, []],
    ['没清成：照样再交', false, ['重载后的她:<甲>']],
  ])('等着再交时清了消息历史，%s', async (_name, success, before) => {
    const s = await returning();
    await busyHost(s);
    const first = s.say('<甲>');
    await tick();
    s.down();
    s.stopped.resolve();
    await tick();
    await clear(s, ROOM, { success });
    const later = s.say('<清完才说的>');
    await tick();
    s.agentUp('重载后的她');
    await Promise.all([first, later]);
    expect(s.calls.slice(1)).toEqual([...before, '重载后的她:<清完才说的>']);
    expect(s.replies).toEqual([]);
  });

  it('等着再交时会话删了：不交，也不回一句；同一个 id 上之后到的不等它', async () => {
    const s = await returning();
    await busyHost(s);
    const said = [s.say('<甲>')];
    await tick();
    s.down();
    s.stopped.resolve();
    await tick();
    s.generation(1);
    said.push(s.say('<乙>'));
    await tick();
    s.agentUp('重载后的她');
    await Promise.all(said);
    expect([s.calls, s.replies]).toEqual([['她:<甲>', '重载后的她:<乙>'], []]);
  });

  it('等着再交时网关重载：接着等，照到达的先后交', async () => {
    const s = await returning();
    await busyHost(s);
    const said = [s.say('<甲>')];
    await tick();
    s.down();
    s.stopped.resolve();
    await tick();
    await s.app.plugins.reload(gatewayPlugin.name);
    said.push(s.say('<乙>'));
    await tick();
    s.agentUp('重载后的她');
    await Promise.all(said);
    expect(s.calls.slice(1)).toEqual(['重载后的她:<甲>', '重载后的她:<乙>']);
  });

  it('判完时 agent 正停着、比交回来的先等上的一句：照样排在它后面', async () => {
    const s = await returning();
    await busyHost(s);
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content === '<乙>') await judging.promise;
      await next();
    });
    const said = ['<甲>', '<乙>'].map(content => s.say(content));
    await tick();
    s.down();
    judging.resolve();
    await tick();
    s.stopped.resolve();
    await tick();
    s.agentUp('重载后的她');
    await Promise.all(said);
    expect(s.calls).toEqual(['她:<甲>', '重载后的她:<甲>', '重载后的她:<乙>']);
  });

  it.each<[string, 'returned' | undefined, string[]]>([
    ['交回来，再交', 'returned', ['重载后的她:<甲>', '重载后的她:<乙>', '重载后的她:<通知>']],
    ['在停下的那个手里了结', undefined, ['重载后的她:<乙>', '重载后的她:<通知>']],
  ])('还在停下的那个手里、新的已经在了：后到的话与注入都等它%s', async (_name, outcome, calls) => {
    const s = await setup();
    const stopped = deferred<'returned' | undefined>();
    const down = s.agentUp('她', () => stopped.promise);
    const said = [s.say('<甲>')];
    await tick();
    down();
    s.agentUp('重载后的她');
    said.push(s.say('<乙>'));
    s.inject('<通知>');
    await tick();
    expect(s.calls).toEqual(['她:<甲>']);
    stopped.resolve(outcome);
    await Promise.all(said);
    await tick();
    expect(s.calls.slice(1)).toEqual(calls);
  });

  it('停下的那个一直不了结：后到的话等满 30 秒，交给在的那个；那个也停下、交了回来的，重新等', async () => {
    const s = await setup();
    const down = s.agentUp('她', () => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      void s.say('<甲>');
      await tick();
      down();
      const back = deferred<'returned'>();
      const downAgain = s.agentUp('重载后的她', () => back.promise);
      const said = s.say('<乙>');
      await tick();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(s.calls).toEqual(['她:<甲>']);
      await vi.advanceTimersByTimeAsync(1);
      expect(s.calls).toEqual(['她:<甲>', '重载后的她:<乙>']);
      downAgain();
      back.resolve('returned');
      await tick();
      s.agentUp('又重载的她');
      await vi.advanceTimersByTimeAsync(30_000);
      await said;
      expect([s.calls, s.replies]).toEqual([['她:<甲>', '重载后的她:<乙>', '又重载的她:<乙>'], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('网关重载过、agent 一直在：前面的还在它手里，后到的照常交给它，不等', async () => {
    const s = await setup();
    const turn = deferred<undefined>();
    s.agentUp('她', content => (content === '<甲>' ? turn.promise : Promise.resolve(undefined)));
    const said = s.say('<甲>');
    await tick();
    await s.app.plugins.reload(gatewayPlugin.name);
    await s.say('<乙>');
    expect(s.calls).toEqual(['她:<甲>', '她:<乙>']);
    turn.resolve(undefined);
    await said;
  });

  it.each([
    ['等 agent 回来的', '/停'],
    ['等前面的都处理完的', '/清'],
  ])('指令相位里%s，等它们都再交了', async (_name, command) => {
    const s = await returning();
    await busyHost(s);
    withAgent(s, content => content === '/停');
    s.registry.on('/清', () => void s.calls.push('执行:/清'), { queued: true });
    const said = ['<甲>', '<乙>', '<丙>'].map(content => s.say(content));
    await tick();
    s.down();
    s.stopped.resolve();
    await tick();
    said.push(s.say(command));
    await tick();
    expect(s.calls).toEqual(['她:<甲>', '她:<乙>', '她:<丙>']);
    s.agentUp('重载后的她');
    await Promise.all(said);
    expect(s.calls.slice(3)).toEqual(['重载后的她:<甲>', '重载后的她:<乙>', '重载后的她:<丙>', `执行:${command}`]);
  });

  it('交回来的一句还等着一次清空：它再交了才认指令', async () => {
    const s = await returning();
    await busyHost(s);
    withAgent(s, content => content === '/停');
    const said = [s.say('<甲>')];
    await tick();
    s.down();
    s.stopped.resolve();
    await tick();
    const cleaned = deferred();
    const clearing = clear(s, ROOM, { success: false, during: () => cleaned.promise });
    said.push(s.say('/停'));
    await tick();
    s.agentUp('重载后的她');
    await tick();
    expect(s.calls.slice(1)).toEqual([]);
    cleaned.resolve();
    await Promise.all([...said, clearing]);
    expect(s.calls.slice(1)).toEqual(['重载后的她:<甲>', '执行:/停']);
  });
});

/** 网关按宿主记的那份状态 */
const kept = (app: App) =>
  (
    Reflect.get(globalThis, Symbol.for('@aalis/plugin-gateway.inflight')) as WeakMap<
      object,
      Record<'inflight' | 'waiting', { size: number }>
    >
  ).get(app.bind({ services }).services.use.get(pluginsService)!)!;

it('落定了的注入与人说的话不再记着', async () => {
  const { app, agentUp, inject, say } = await setup();
  const state = inject('<提醒>');
  await tick();
  expect(kept(app).inflight.size).toBe(1);
  agentUp();
  await vi.waitFor(() => expect(state.settled).toBe(true));
  expect(kept(app).inflight.size).toBe(0);
  const said = say('<在吗>');
  expect(kept(app).inflight.size).toBe(1);
  await said;
  expect(kept(app).inflight.size).toBe(0);
});

it('换上的新代码接着用的那份状态长这样：哪一项的形状变了，表的符号名一起换', async () => {
  const { app, agentUp } = await setup();
  agentUp();
  expect(Object.entries(kept(app)).map(([key, value]) => `${key}: ${value.constructor.name}`)).toEqual([
    'lines: Map',
    'inflight: Set',
    'clears: Set',
    'waiting: Set',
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

  it('后到的一句恰在它回来的那几拍里判完：注入照样先交', async () => {
    for (let beat = 0; beat < 20; beat++) {
      const s = await setup();
      const [stopped, judged] = [deferred<'returned'>(), deferred()];
      s.host.hooks.use.middleware('inbound:dispatch', async ({ message }, next) => {
        if (!message.source) await judged.promise;
        await next();
      });
      const down = s.agentUp('停下的她', () => stopped.promise);
      s.inject('<提醒>');
      const said = s.say('<话>');
      await tick();
      down();
      stopped.resolve('returned');
      await tick();
      await busyHost(s);
      judged.resolve();
      // 不经 beats：调它自己就多等一拍，恰好那一拍会错过
      for (let i = 0; i < beat; i++) await Promise.resolve();
      s.agentUp();
      await said;
      expect(s.calls.slice(1), `第 ${beat} 拍`).toEqual(['她:<提醒>', '她:<话>']);
    }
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

/** 存档上线，交回它的下线：记进历史的各条写进 calls */
const archiving =
  ({ host, calls }: Awaited<ReturnType<typeof setup>>) =>
  (write: () => Promise<unknown> = async () => {}) =>
    host.provide.use(messageArchive, {
      async archiveIncoming({ content }: IncomingMessage) {
        await write();
        calls.push(`记:${content}`);
      },
    } as never);

describe('她不回、照样留在历史里的一句（keep）', () => {
  /** 判定相位：<闲…> 的不回，留在历史里；kept 是其中落定了的各条 */
  async function judging() {
    const s = await setup();
    const archiveUp = archiving(s);
    const kept: string[] = [];
    const judged = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message, keep }, next) => {
      if (!message.content.startsWith('<闲')) return next();
      await judged.promise;
      keep();
    });
    const say = async (content: string) => {
      await s.say(content);
      if (content.startsWith('<闲')) kept.push(content);
    };
    return { ...s, say, archiveUp, kept, judged };
  }

  it('写完才落定，记一次；不交给 agent，后到的照常', async () => {
    const s = await judging();
    s.judged.resolve();
    const written = deferred();
    s.archiveUp(() => written.promise);
    s.agentUp();
    const said = s.say('<闲聊>');
    await tick();
    expect(s.kept).toEqual([]);
    written.resolve();
    await said;
    await s.say('<话>');
    expect([s.kept, s.calls]).toEqual([['<闲聊>'], ['记:<闲聊>', '她:<话>']]);
  });

  it('前面的一句她还在答：当场记，不等', async () => {
    const s = await judging();
    s.judged.resolve();
    s.archiveUp();
    s.agentUp('她', () => new Promise(() => {}));
    for (const content of ['<在答的>', '<闲聊>']) void s.say(content);
    await tick();
    expect(s.calls).toEqual(['她:<在答的>', '记:<闲聊>']);
  });

  it('存档在重载：等它回来再记，从这时起至多 30 秒', async () => {
    const s = await judging();
    await busyHost(s);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const said = [s.say('<闲一>')];
      await vi.advanceTimersByTimeAsync(40_000);
      s.judged.resolve();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(s.kept).toEqual([]);
      const down = s.archiveUp();
      await said[0];
      expect(s.calls).toEqual(['记:<闲一>']);
      down();
      said.push(s.say('<闲二>'));
      await tick();
      await vi.advanceTimersByTimeAsync(30_000);
      await said[1];
      expect([s.kept, s.calls]).toEqual([['<闲一>', '<闲二>'], ['记:<闲一>']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, (s: Awaited<ReturnType<typeof judging>>) => unknown]>([
    ['宿主都落定着、没有存档', () => {}],
    ['存档写不进', s => s.archiveUp(() => Promise.reject(new Error('盘满了')))],
    ['会话删过', s => [s.archiveUp(), s.generation(1)]],
  ])('%s：不记，照样落定、不抛，也不往下走', async (_name, before) => {
    const s = await judging();
    s.agentUp();
    const said = s.say('<闲聊>');
    await tick();
    before(s);
    s.judged.resolve();
    await said;
    expect([s.kept, s.calls]).toEqual([['<闲聊>'], []]);
  });

  it.each([
    ['清成了：不记', true, []],
    ['没清成：清完才记', false, ['记:<闲聊>']],
  ])('正在清消息历史，%s', async (_name, success, calls) => {
    const s = await judging();
    s.archiveUp();
    const said = s.say('<闲聊>');
    await tick();
    await clear(s, ROOM, {
      success,
      during: async () => {
        s.judged.resolve();
        await tick();
        expect(s.kept).toEqual([]);
      },
    });
    await said;
    expect([s.kept, s.calls]).toEqual([['<闲聊>'], calls]);
  });

  it('存档回来了、会话管理还在重载：等它也回来再记，与清空错得开；都落定了还没有它的当场记', async () => {
    const s = await judging();
    const settle = await busyHost(s);
    s.judged.resolve();
    s.sessionsDown();
    s.archiveUp();
    const said = [s.say('<闲一>')];
    await tick();
    expect(s.calls).toEqual([]);
    const down = s.host.provide.use(sessionManager, {
      ...sessionTableManager([storedRoom(ROOM)]),
      recordInbound: async () => true,
    } as never);
    await said[0];
    expect(s.calls).toEqual(['记:<闲一>']);
    down();
    said.push(s.say('<闲二>'));
    await tick();
    expect(s.calls).toEqual(['记:<闲一>']);
    settle();
    await said[1];
    expect(s.calls).toEqual(['记:<闲一>', '记:<闲二>']);
  });

  it('指令相位里挡下的（如被封禁的人说的），更早的一句还没定下位置：等它，历史里照到达的先后', async () => {
    const s = await judging();
    s.archiveUp();
    const recorded = deferred();
    s.host.provide.use(agent, {
      arrive: async ({ content }: IncomingMessage) => {
        await recorded.promise;
        s.calls.push(`到:${content}`);
      },
      handleMessage: async () => {},
    } as never);
    s.host.hooks.use.middleware('inbound:command', async ({ message, keep }, next) => {
      if (message.content !== '<封着的人说的>') return next();
      keep();
    });
    const said = ['<先说的>', '<封着的人说的>'].map(content => s.say(content));
    await tick();
    expect(s.calls).toEqual([]);
    recorded.resolve();
    await Promise.all(said);
    expect(s.calls).toEqual(['到:<先说的>', '记:<封着的人说的>']);
  });

  it.each([
    'inbound:command',
    'inbound:trigger',
  ] as const)('%s 里登记了又往下走的：不记，照常交给 agent', async phase => {
    const s = await setup();
    archiving(s)();
    s.agentUp();
    s.host.hooks.use.middleware(phase, async ({ keep }, next) => {
      keep();
      await next();
    });
    await s.say('<话>');
    // 当指令执行掉的不进历史
    s.registry.on('/停', () => {});
    await s.say('/停');
    // 之后的相位里挡下、没有登记的，也不算上一个相位登记过
    s.host.hooks.use.middleware('inbound:flow', async () => {});
    await s.say('<挡下的>');
    expect(s.calls).toEqual(['她:<话>']);
  });

  it('派发相位里挡下的同样记', async () => {
    const s = await setup();
    archiving(s)();
    s.agentUp();
    s.host.hooks.use.middleware('inbound:dispatch', async ({ keep }) => keep());
    await s.say('<话>');
    expect(s.calls).toEqual(['记:<话>']);
  });
});

describe('叫停（abort）', () => {
  /** 宿主里有插件在起；存档的上线与下线由用例管 */
  async function stopping() {
    const s = await setup();
    const settle = await busyHost(s);
    const archiveUp = archiving(s);
    const stop = (sessionId = ROOM) => s.host.gateway.use.abort(sessionId);
    return { ...s, settle, archiveUp, stop };
  }
  type World = Awaited<ReturnType<typeof stopping>>;
  /** 正文是 content 的是当场执行的指令，做到交回的函数调了为止；then 是 'next' 的接着往下走 */
  function commanding({ registry, calls }: World, content: string, then?: 'next') {
    const gate = deferred();
    registry.on(content, async () => {
      await gate.promise;
      calls.push(`执行:${content}`);
      return then;
    });
    return gate.resolve;
  }

  it.each<[string, (s: World) => (() => void) | undefined]>([
    ['人说的，等着 agent', s => void s.say('<话>')],
    ['注入，留着', s => void s.inject('<话>')],
    [
      '等着 agent，后面跟着没做完的指令',
      s => {
        const release = commanding(s, '/慢指令');
        void s.say('<话>');
        void s.say('/慢指令');
        return release;
      },
    ],
    [
      'agent 停下时交回来、等着再交的',
      s => {
        const down = s.agentUp('停下的她', async () => 'returned');
        s.host.hooks.use.middleware('inbound:dispatch', async (_data, next) => {
          queueMicrotask(down);
          await next();
        });
        void s.say('<话>');
        return () => void s.calls.shift();
      },
    ],
    [
      'agent 在，排在没做完的指令后面的',
      s => {
        const release = commanding(s, '/慢指令');
        s.agentUp();
        void s.say('/慢指令');
        void s.say('<话>');
        return release;
      },
    ],
  ])('%s：交回真；它回来也不交，不回「没有 agent 服务」，记进历史一次；之后到的照常', async (_name, start) => {
    const s = await stopping();
    s.archiveUp();
    const then = start(s);
    await tick();
    expect(s.stop()).toBe(true);
    void s.say('<之后的>');
    then?.();
    await tick();
    s.agentUp();
    await tick();
    s.settle();
    await tick();
    expect(s.calls.filter(call => !call.startsWith('执行'))).toEqual(['记:<话>', '她:<之后的>']);
    expect([s.replies, kept(s.app).inflight.size]).toEqual([[], 0]);
  });

  it('agent 还停着，放掉的当场落定，几条照到达的先后记；别的会话的不动', async () => {
    const s = await stopping();
    s.archiveUp();
    const OTHER = 'onebot:10000:group:20002';
    const said = [s.say('<甲>'), s.say('<乙>')];
    const note = s.inject('<通知>');
    void s.say('<别处的>', OTHER);
    await tick();
    expect(s.stop('zz-none')).toBe(false);
    s.stop();
    await Promise.all(said);
    await tick();
    expect([s.calls, note.settled]).toEqual([['记:<甲>', '记:<乙>', '记:<通知>'], true]);
    s.agentUp();
    await tick();
    expect(s.calls.slice(3)).toEqual(['她:<别处的>']);
  });

  it('指令照样执行，只有指令时交回假；它交回来接着走的那段话放掉', async () => {
    const s = await stopping();
    s.archiveUp();
    const release = commanding(s, '/go 你好', 'next');
    s.agentUp();
    const said = s.say('/go 你好');
    await tick();
    expect(s.stop()).toBe(false);
    release();
    await said;
    expect(s.calls).toEqual(['执行:/go 你好', '记:/go 你好']);
  });

  it('等 agent 回来再认的指令不受影响：照旧等到它回来', async () => {
    const s = await stopping();
    s.archiveUp();
    withAgent(s, content => content === '/停');
    void s.say('<话>');
    void s.say('/停');
    await tick();
    s.stop();
    await tick();
    expect(s.calls).toEqual(['记:<话>']);
    s.agentUp();
    await tick();
    expect(s.calls).toEqual(['记:<话>', '执行:/停']);
  });

  it('存档也不在：几句一起等它，从叫停起满 30 秒都不记了，不一句接一句各等 30 秒', async () => {
    const s = await stopping();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const said = Promise.all(['<甲>', '<乙>', '<丙>'].map(content => s.say(content)));
      await vi.advanceTimersByTimeAsync(10_000);
      s.stop();
      s.stop();
      let done = false;
      void said.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect([done, s.calls]).toEqual([true, []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('叫停时还在判要不要回，判下来不回的：挡下它的一方叫记的才记，这里不另记', async () => {
    const s = await stopping();
    s.archiveUp();
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', () => judging.promise);
    const said = s.say('<闲聊>');
    await tick();
    expect(s.stop()).toBe(true);
    judging.resolve();
    await said;
    expect(s.calls).toEqual([]);
  });

  it.each([
    ['清成了：不记', true, []],
    ['没清成：清完才记', false, ['记:<在判的>', '记:<话>', '记:<通知>']],
  ])('叫停时正在清消息历史，%s，几样都不交', async (_name, success, calls) => {
    const s = await stopping();
    s.archiveUp();
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content === '<在判的>') await judging.promise;
      await next();
    });
    void s.say('<在判的>');
    void s.say('<话>');
    s.inject('<通知>');
    await tick();
    await clear(s, ROOM, {
      success,
      during: async () => {
        s.stop();
        judging.resolve();
        await tick();
        expect(s.calls).toEqual([]);
      },
    });
    s.agentUp();
    await tick();
    expect([s.calls, kept(s.app).inflight.size]).toEqual([calls, 0]);
  });

  it('存档也停着：等它回来就记，不等 agent；之后到的排在后面', async () => {
    const s = await stopping();
    void s.say('<话>');
    s.inject('<通知>');
    await tick();
    s.stop();
    void s.say('<之后的>');
    await tick();
    expect(s.calls).toEqual([]);
    s.archiveUp();
    await tick();
    expect(s.calls).toEqual(['记:<话>', '记:<通知>']);
    s.agentUp();
    await tick();
    expect(s.calls.slice(2)).toEqual(['她:<之后的>']);
  });

  it('存档停着时又清成了消息历史：不记', async () => {
    const s = await stopping();
    void s.say('<话>');
    await tick();
    s.stop();
    await tick();
    await clear(s, ROOM);
    s.archiveUp();
    s.settle();
    await tick();
    expect([s.calls, kept(s.app).inflight.size]).toEqual([[], 0]);
  });

  it('都落定了还没有存档、写不进：不留着，不挡后到的', async () => {
    const s = await stopping();
    void s.say('<话>');
    await tick();
    s.stop();
    s.settle();
    await tick();
    expect([kept(s.app).inflight.size, kept(s.app).waiting.size]).toEqual([0, 0]);
    s.archiveUp(() => Promise.reject(new Error('盘满了')));
    s.inject('<通知>');
    await tick();
    s.stop();
    await tick();
    s.agentUp();
    await s.say('<之后的>');
    expect([s.calls, kept(s.app).inflight.size]).toEqual([['她:<之后的>'], 0]);
  });

  it('放掉之后会话删了：不记', async () => {
    const s = await stopping();
    void s.say('<话>');
    await tick();
    s.stop();
    s.generation(1);
    s.archiveUp();
    s.settle();
    await tick();
    expect(s.calls).toEqual([]);
  });

  it('等着时网关重载过：接着的那次激活照样叫得停', async () => {
    const s = await stopping();
    s.archiveUp();
    void s.say('<话>');
    s.inject('<通知>');
    await tick();
    await s.app.plugins.reload(gatewayPlugin.name);
    expect(s.stop()).toBe(true);
    s.agentUp();
    await tick();
    expect(s.calls).toEqual(['记:<话>', '记:<通知>']);
  });

  it('在 agent 手里的由它自己了结；叫停之后它交了回来的放掉，记在更早的一句后面、之后到的前面', async () => {
    const s = await stopping();
    s.archiveUp();
    const turns = new Map(['<答完的>', '<交回的>'].map(content => [content, deferred<'returned' | undefined>()]));
    s.agentUp('她', content => turns.get(content)?.promise ?? Promise.resolve(undefined));
    const said = ['<答完的>', '<交回的>'].map(content => s.say(content));
    await tick();
    s.stop();
    said.push(s.say('<之后的>'));
    turns.get('<交回的>')!.resolve('returned');
    await tick();
    expect(s.calls).toEqual(['她:<答完的>', '她:<交回的>']);
    turns.get('<答完的>')!.resolve(undefined);
    await Promise.all(said);
    expect(s.calls.slice(2)).toEqual(['记:<交回的>', '她:<之后的>']);
  });

  it('宿主都落定着、agent 一直在：更早的一句在它手里收完尾才记', async () => {
    const s = await stopping();
    s.settle();
    s.archiveUp();
    const [turn, judging] = [deferred<undefined>(), deferred()];
    s.agentUp('她', () => turn.promise);
    s.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.content === '<话>') await judging.promise;
      await next();
    });
    void s.say('<在跑的>');
    const said = s.say('<话>');
    await tick();
    s.stop();
    judging.resolve();
    await tick();
    expect(s.calls).toEqual(['她:<在跑的>']);
    turn.resolve(undefined);
    await said;
    expect(s.calls).toEqual(['她:<在跑的>', '记:<话>']);
  });

  it('更早的是还在跑的指令：不等它，当场记', async () => {
    const s = await stopping();
    s.archiveUp();
    const [running, judging] = [deferred(), deferred()];
    s.host.hooks.use.middleware('inbound:command', async (data, next) => {
      if (data.message.content !== '/慢指令') return next();
      await data.preceding();
      await running.promise;
    });
    s.host.hooks.use.middleware('inbound:trigger', async ({ keep }) => {
      await judging.promise;
      await keep();
      s.calls.push('判完');
    });
    const said = ['/慢指令', '<闲聊>'].map(content => s.say(content));
    await tick();
    s.stop();
    judging.resolve();
    await tick();
    expect(s.calls).toEqual(['记:<闲聊>', '判完']);
    running.resolve();
    await Promise.all(said);
  });

  it('进了 agent 的通道、叫停后还在收尾的：后到的照常交给它，不等', async () => {
    const s = await stopping();
    const turn = deferred();
    s.host.provide.use(agent, {
      arrive: async () => {},
      handleMessage: (message: IncomingMessage) => {
        message.handedOver = Date.now();
        s.calls.push(`她:${message.content}`);
        return message.content === '<在跑的>' ? turn.promise : Promise.resolve();
      },
    } as never);
    const said = [s.say('<在跑的>')];
    await tick();
    s.stop();
    said.push(s.say('<之后的>'));
    await tick();
    expect(s.calls).toEqual(['她:<在跑的>', '她:<之后的>']);
    turn.resolve();
    await Promise.all(said);
  });

  it('更早的一句在 agent 手里一直没收完尾：从叫停起等满 30 秒，照样记', async () => {
    const s = await stopping();
    s.archiveUp();
    const down = s.agentUp('她', () => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      void s.say('<在跑的>');
      await tick();
      down();
      const said = s.say('<话>');
      await tick();
      s.stop();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(s.calls).toEqual(['她:<在跑的>']);
      await vi.advanceTimersByTimeAsync(1);
      await said;
      expect(s.calls).toEqual(['她:<在跑的>', '记:<话>']);
    } finally {
      vi.useRealTimers();
    }
  });
});
