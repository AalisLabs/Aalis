import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { commands as commandsService } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, lifecycle, provide } from '../../packages/core/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeCommands } from '../fixtures/inbound-commands.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 宿主里有插件在关或在起时，到的话先等它们都落定（至多 5 秒，agent 不在时 30 秒），再走各个相位：封禁、触发、指令的登记方与 agent 都可能在其中。
// 落定了 agent 仍不在的，人说的回一句，宿主注入的（带 source）只记进历史。不交给 agent、要留在历史里的（keep）由网关记。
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

async function setup() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, gateway });
  const table = sessionTableManager([storedRoom(ROOM)]);
  let deleted = false;
  host.provide.use(sessionManager, {
    ...table,
    recordInbound: async () => true,
    getSession: (id: string) => (deleted ? undefined : table.getSession(id)),
  } as never);
  await app.plugins.register(gatewayPlugin);
  const registry = fakeCommands();
  host.provide.use(commandsService, registry.service);
  /** agent 收到的、执行过的指令与记进历史的，按先后 */
  const calls: string[] = [];
  /** 让 agent 上线，返回它的下线。take 是它怎么了结一条，不给时当场落定 */
  const agentUp = (take: () => Promise<void> = async () => {}) =>
    host.provide.use(agent, {
      arrive: async () => {},
      idle: async () => {},
      handleMessage: ({ content }: IncomingMessage) => {
        calls.push(`她:${content}`);
        return take();
      },
    } as never);
  /** 存档上线，返回它的下线 */
  const archiveUp = (write: () => Promise<unknown> = async () => {}) =>
    host.provide.use(messageArchive, {
      async archiveIncoming({ content }: IncomingMessage) {
        await write();
        calls.push(`记:${content}`);
      },
    } as never);
  const replies: string[] = [];
  host.events.use.on('outbound:message', msg => void replies.push(msg.content));
  const say = (content: string, more: Partial<IncomingMessage> = {}) =>
    host.gateway.use.ingressMessage({ sessionId: ROOM, platform: 'onebot', userId: '30001', content, ...more });
  /** 另有一个插件停在初始化里，返回放行它的函数 */
  const busy = async () => {
    const gate = deferred();
    held.push(gate.resolve);
    void app.plugins.register(definePlugin({ name: 'zz-busy', apply: () => gate.promise }));
    await tick();
    return gate.resolve;
  };
  const deleteSession = () => {
    deleted = true;
  };
  return { app, host, registry, calls, replies, agentUp, archiveUp, say, busy, deleteSession };
}
const NO_AGENT = [expect.stringContaining('agent 服务这会儿不在')];

describe('宿主里有插件在关或在起', () => {
  it('在起：都落定了才往下走，按到达的先后交给 agent', async () => {
    const s = await setup();
    const settle = await s.busy();
    const said = ['<甲>', '<乙>'].map(content => s.say(content));
    s.agentUp();
    await tick();
    expect(s.calls).toEqual([]);
    settle();
    await Promise.all(said);
    expect([s.calls, s.replies]).toEqual([['她:<甲>', '她:<乙>'], []]);
  });

  it('在关的也算没落定', async () => {
    const s = await setup();
    s.agentUp();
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
    expect(s.calls).toEqual([]);
    closing.resolve();
    await said;
    expect(s.calls).toEqual(['她:<在吗>']);
  });

  it('提供 agent 的插件重载，不论关到、起到哪一拍来的话：等它回来由它答，不回一句', async () => {
    for (let beat = 0; beat < 30; beat++) {
      const s = await setup();
      const provider = definePlugin({
        name: 'zz-agent',
        uses: { provide },
        async apply(caps) {
          await tick();
          caps.provide.use(agent, {
            arrive: async () => {},
            handleMessage: async ({ content }: IncomingMessage) => void s.calls.push(content),
          } as never);
        },
      });
      await s.app.plugins.register(provider);
      void s.app.plugins.reload('zz-agent');
      for (let i = 0; i < beat; i++) await Promise.resolve();
      await s.say('<在吗>');
      expect([s.calls, s.replies], `第 ${beat} 拍`).toEqual([['<在吗>'], []]);
    }
  });

  it('不理被封禁的人的那个插件重载，不论关到、起到哪一拍来的话：照样挡下', async () => {
    for (let beat = 0; beat < 30; beat++) {
      const s = await setup();
      s.agentUp();
      await s.app.plugins.register(
        definePlugin({
          name: 'zz-gate',
          uses: { hooks, lifecycle },
          async apply(caps) {
            caps.lifecycle.use.onDispose(async () => void (await tick()));
            await tick();
            caps.hooks.use.middleware('inbound:command', async () => {});
          },
        }),
      );
      void s.app.plugins.reload('zz-gate');
      for (let i = 0; i < beat; i++) await Promise.resolve();
      await s.say('<封着的人说的>');
      expect(s.calls, `第 ${beat} 拍`).toEqual([]);
    }
  });

  it('一直没落定，agent 在：从这一段开始起满 5 秒照常往下走，后到的不另等；都落定过再有插件在起的，重新算', async () => {
    const s = await setup();
    s.agentUp();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const settle = await s.busy();
      void s.say('<甲>');
      await vi.advanceTimersByTimeAsync(3_000);
      void s.say('<乙>');
      await vi.advanceTimersByTimeAsync(1_999);
      expect(s.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await tick();
      expect(s.calls).toEqual(['她:<甲>', '她:<乙>']);
      await s.say('<丙>');
      expect(s.calls).toHaveLength(3);
      settle();
      await tick();
      await s.app.plugins.unload('zz-busy');
      await s.busy();
      const said = s.say('<丁>');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(s.calls).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      await said;
      expect(s.calls).toHaveLength(4);
      expect(vi.getTimerCount(), '不留定时器').toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('一直没落定，agent 不在：等满 30 秒才回一句', async () => {
    const s = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      await s.busy();
      const said = s.say('<在吗>');
      await vi.advanceTimersByTimeAsync(29_999);
      expect(s.replies).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await said;
      expect(s.replies).toEqual(NO_AGENT);
    } finally {
      vi.useRealTimers();
    }
  });

  it('等着时会话删了：不交，也不回一句', async () => {
    const s = await setup();
    const settle = await s.busy();
    const said = s.say('<在吗>');
    await tick();
    s.deleteSession();
    settle();
    await said;
    expect([s.calls, s.replies]).toEqual([[], []]);
  });

  it.each(['重载', '停用'])('等着时网关%s：不再处理，记进历史、当场落定，指令不记；之后说的照常', async how => {
    const s = await setup();
    s.agentUp();
    s.archiveUp();
    s.registry.on('/停', () => {});
    const settle = await s.busy();
    const said = Promise.all([s.say('<先说的>'), s.say('/停')]);
    await tick();
    await (how === '重载' ? s.app.plugins.reload(gatewayPlugin.name) : s.app.plugins.disable(gatewayPlugin.name));
    await said;
    settle();
    if (how === '停用') await s.app.plugins.enable(gatewayPlugin.name);
    await s.say('<之后说的>');
    expect([s.calls, s.replies]).toEqual([['记:<先说的>', '她:<之后说的>'], []]);
  });

  it('判定的途中网关重载：不越过流控直接交给 agent，只记进历史', async () => {
    const s = await setup();
    s.agentUp();
    s.archiveUp();
    const judging = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async (_data, next) => {
      await judging.promise;
      await next();
    });
    const said = s.say('<甲>');
    await tick();
    await s.app.plugins.reload(gatewayPlugin.name);
    judging.resolve();
    await said;
    await tick();
    expect([s.calls, s.replies]).toEqual([['记:<甲>'], []]);
  });
});

describe('都落定了 agent 仍不在', () => {
  it('人说的回一句，之后回来了也不再交', async () => {
    const s = await setup();
    s.archiveUp();
    await s.say('<在吗>');
    s.agentUp();
    await tick();
    expect([s.calls, s.replies]).toEqual([[], NO_AGENT]);
  });

  it('宿主注入的只记进历史，不往会话里发', async () => {
    const s = await setup();
    s.archiveUp();
    await s.say('<提醒>', { source: 'scheduler' });
    expect([s.calls, s.replies]).toEqual([['记:<提醒>'], []]);
  });

  it('没有谁登记的指令：当普通的话', async () => {
    const s = await setup();
    await s.say('/停');
    expect(s.replies).toEqual(NO_AGENT);
  });
});

it('拦截的一方挡下的：不当指令执行', async () => {
  const s = await setup();
  s.registry.on('/停', () => void s.calls.push('执行:/停'));
  s.host.hooks.use.middleware('inbound:command', async () => {});
  await s.say('/停');
  expect(s.calls).toEqual([]);
});

describe('她不回、照样留在历史里的一句（keep）', () => {
  /** 判定相位：<闲…> 的不回，留在历史里；settled 是其中落定了的各条 */
  async function judging() {
    const s = await setup();
    const settled: string[] = [];
    const judged = deferred();
    s.host.hooks.use.middleware('inbound:trigger', async ({ message, keep }, next) => {
      if (!message.content.startsWith('<闲')) return next();
      await judged.promise;
      keep();
    });
    const say = async (content: string) => {
      await s.say(content);
      if (content.startsWith('<闲')) settled.push(content);
    };
    return { ...s, say, settled, judged };
  }

  it('写完才落定，记一次；不交给 agent，后到的照常', async () => {
    const s = await judging();
    s.judged.resolve();
    const written = deferred();
    s.archiveUp(() => written.promise);
    s.agentUp();
    const said = s.say('<闲聊>');
    await tick();
    expect(s.settled).toEqual([]);
    written.resolve();
    await said;
    await s.say('<话>');
    expect([s.settled, s.calls]).toEqual([['<闲聊>'], ['记:<闲聊>', '她:<话>']]);
  });

  it('那时存档在重载：等它回来再记', async () => {
    const s = await judging();
    s.agentUp();
    const said = s.say('<闲聊>');
    await tick();
    const settle = await s.busy();
    s.judged.resolve();
    await tick();
    s.archiveUp();
    settle();
    await said;
    expect(s.calls).toEqual(['记:<闲聊>']);
  });

  it('前面的一句她还在答：当场记，不等', async () => {
    const s = await judging();
    s.judged.resolve();
    s.archiveUp();
    s.agentUp(() => new Promise(() => {}));
    for (const content of ['<在答的>', '<闲聊>']) void s.say(content);
    await tick();
    expect(s.calls).toEqual(['她:<在答的>', '记:<闲聊>']);
  });

  it.each<[string, (s: Awaited<ReturnType<typeof judging>>) => unknown]>([
    ['没有存档', () => {}],
    ['存档写不进', s => s.archiveUp(() => Promise.reject(new Error('盘满了')))],
    ['会话删过', s => [s.archiveUp(), s.deleteSession()]],
  ])('%s：不记，照样落定、不抛，也不往下走', async (_name, before) => {
    const s = await judging();
    s.agentUp();
    const said = s.say('<闲聊>');
    await tick();
    before(s);
    s.judged.resolve();
    await said;
    expect([s.settled, s.calls]).toEqual([['<闲聊>'], []]);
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
    s.archiveUp();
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
    s.archiveUp();
    s.agentUp();
    s.host.hooks.use.middleware('inbound:dispatch', async ({ keep }) => keep());
    await s.say('<话>');
    expect(s.calls).toEqual(['记:<话>']);
  });
});
