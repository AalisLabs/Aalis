import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { App, definePlugin, lifecycle, provide } from '../../packages/core/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import hooksPlugin from '../../packages/plugin-hooks/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 敲指令时，指令服务、指令的登记方或网关正随重载停着：等它们回来照样执行一次，不当成一句话交给 agent。普通的话不等，不排队的指令不等
// 前面在等人确认的。
// 网关、指令服务是真的，agent 与会话管理是替身
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
/** 群里的另一个人：他说的不算答别人被问的那一句 */
const OTHER = { userId: '30002' };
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
  host.provide.use(sessionManager, {
    ...sessionTableManager([storedRoom(ROOM)]),
    recordInbound: async () => true,
  } as never);
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin, {});
  // 指令服务每次重载换一份登记表：跟着它放行
  await app.plugins.register(
    definePlugin({
      name: 'zz-guard',
      uses: { commands },
      apply: caps => {
        (caps.commands.use as unknown as CommandRegistry).setExecutionGuard(async () => ({ ok: true }));
      },
    }),
  );
  /** 执行过的指令与交给 agent 的话，按先后 */
  const calls: string[] = [];
  /** 登记 /go 的插件，初始化停到 until 交回的落定；回 then 的话接着走 */
  const registrar = (until: () => unknown = () => {}, then?: string) =>
    definePlugin({
      name: 'zz-registrar',
      uses: { commands },
      async apply(caps) {
        await until();
        caps.commands.use
          .command('go [text:text]', 'go', { policy: { level: 0, confirm: false }, immediate: then !== undefined })
          .action(async (_argv, text) => {
            calls.push(`执行:${text}`);
            return then === undefined ? undefined : { continueWith: then };
          });
      },
    });
  /** 登记 /ask（queued 为真的排队）：执行时当面问一句，把答的记下 */
  const asker = (queued = false) =>
    definePlugin({
      name: 'zz-asker',
      uses: { commands },
      apply: caps => {
        caps.commands.use
          .command('ask', 'ask', { policy: { level: 0, confirm: false }, immediate: !queued })
          .action(async ({ session }) => {
            calls.push('问');
            calls.push(`答:${await session.confirm?.('<要吗>')}`);
            return undefined;
          });
      },
    });
  /** agent 那里这个会话什么时候空下来 */
  const turn: { until?: Promise<unknown> } = {};
  host.provide.use(agent, {
    arrive: async () => {},
    idle: () => turn.until,
    handleMessage: async ({ content }: IncomingMessage) => void calls.push(`她:${content}`),
  } as never);
  const send = (content: string, more: Partial<IncomingMessage> = { userId: '30001' }) =>
    host.gateway.use.ingressMessage({ sessionId: ROOM, platform: 'onebot', content, ...more });
  /** 宿主里另有一个插件停在初始化里，返回放行它的函数 */
  const busy = async () => {
    const gate = deferred();
    held.push(gate.resolve);
    void app.plugins.register(definePlugin({ name: 'zz-busy', apply: () => gate.promise }));
    await tick();
    return gate.resolve;
  };
  /** 靠网关的一个插件关得慢（像断开连接、写盘那样）：网关等它关完才关。返回放行它的函数 */
  const slowClosing = async () => {
    const gate = deferred();
    held.push(gate.resolve);
    await app.plugins.register(
      definePlugin({
        name: 'zz-slow-closing',
        uses: { gateway, lifecycle },
        apply: caps => void caps.lifecycle.use.onDispose(() => gate.promise),
      }),
    );
    return gate.resolve;
  };
  return { app, host, calls, registrar, asker, turn, send, busy, slowClosing };
}

describe('敲指令时登记它的插件不在', () => {
  it('它正在起：等它登记了照常执行一次，不等别的还在起的插件，agent 一直在也一样', async () => {
    const s = await setup();
    await s.busy();
    const up = deferred();
    void s.app.plugins.register(s.registrar(() => up.promise));
    await tick();
    const said = s.send('/go 一');
    await tick();
    expect(s.calls).toEqual([]);
    up.resolve();
    await said;
    expect(s.calls).toEqual(['执行:一']);
  });

  it.each([
    ['它', 'zz-registrar'],
    ['指令插件', commandsPlugin.name],
    ['网关', gatewayPlugin.name],
  ])('正重载%s，不论过了几拍敲', async (_name, plugin) => {
    let tried = 0;
    for (let beats = 0; beats < 25; beats++) {
      const s = await setup();
      await s.app.plugins.register(s.registrar());
      const reloading = s.app.plugins.reload(plugin);
      for (let i = 0; i < beats; i++) await Promise.resolve();
      // 网关自己停着的那几拍没有谁收
      if (!s.host.gateway.present) {
        await reloading;
        continue;
      }
      tried++;
      await Promise.all([reloading, s.send('/go 一')]);
      expect(s.calls, `第 ${beats} 拍`).toEqual(['执行:一']);
    }
    expect(tried).toBeGreaterThan(5);
  });

  it.each([
    ['登记它的插件', 'zz-registrar'],
    ['指令插件', commandsPlugin.name],
    ['网关', gatewayPlugin.name],
  ])('排着等前面的一轮时重载了%s：轮到时照样执行一次，后到的话跟在它后面', async (_name, plugin) => {
    const s = await setup();
    await s.app.plugins.register(s.registrar());
    const turn = deferred();
    s.turn.until = turn.promise;
    const said = [s.send('/go 一'), s.send('<话>')];
    await tick();
    await s.app.plugins.reload(plugin);
    await tick();
    expect(s.calls).toEqual([]);
    turn.resolve();
    await Promise.all(said);
    expect(s.calls).toEqual(['执行:一', '她:<话>']);
  });

  it.each([
    ['网关', gatewayPlugin.name],
    ['网关靠的钩子插件', hooksPlugin.name],
    ['指令插件', commandsPlugin.name],
    ['登记它的插件', 'zz-registrar'],
  ])('排着的轮到时，%s正重载到一半：照样执行一次', async (_name, plugin) => {
    const s = await setup();
    await s.app.plugins.register(s.registrar());
    const closed = await s.slowClosing();
    const turn = deferred();
    s.turn.until = turn.promise;
    const said = s.send('/go 一');
    await tick();
    const reloading = s.app.plugins.reload(plugin);
    await tick();
    turn.resolve();
    await tick();
    await tick();
    closed();
    await reloading;
    await said;
    expect(s.calls).toEqual(['执行:一']);
  });

  it('到的时候等过登记它的插件、又排了很久的，轮到时那个插件又在重载：从这时起再等，不当成话', async () => {
    const s = await setup();
    await s.busy();
    let up = deferred();
    held.push(() => up.resolve());
    void s.app.plugins.register(s.registrar(() => up.promise));
    const turn = deferred();
    s.turn.until = turn.promise;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const said = s.send('/go 一');
      await tick();
      up.resolve();
      await tick();
      await vi.advanceTimersByTimeAsync(60_000);
      up = deferred();
      void s.app.plugins.reload('zz-registrar');
      await tick();
      turn.resolve();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(s.calls).toEqual([]);
      up.resolve();
      await said;
      expect(s.calls).toEqual(['执行:一']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('排在它前面的一条正等人确认：它是不排队的，登记它的插件回来了当场执行，不等前面的确认完', async () => {
    const s = await setup();
    await s.app.plugins.register(s.asker());
    const asking = s.send('/ask');
    await tick();
    const up = deferred();
    void s.app.plugins.register(s.registrar(() => up.promise, '<接着的话>'));
    await tick();
    const said = s.send('/go 一', OTHER);
    await tick();
    up.resolve();
    await tick();
    expect(s.calls).toEqual(['问', '执行:一']);
    await s.send('y');
    await Promise.all([asking, said]);
    expect(s.calls).toEqual(['问', '执行:一', '答:true', '她:<接着的话>']);
  });

  it.each([
    ['不排队的指令', false],
    ['排队的指令', true],
  ])('%s与「同意」都是重载时说的：问出来之前说的不算答它，当普通的话', async (_name, queued) => {
    const s = await setup();
    await s.app.plugins.register(s.asker(queued));
    const reloading = s.app.plugins.reload(commandsPlugin.name);
    const said = [s.send('/ask'), s.send('同意')];
    await new Promise(resolve => setTimeout(resolve, 5));
    await reloading;
    await tick();
    expect(s.calls).toEqual(['问']);
    await s.send('y');
    await Promise.all(said);
    expect(s.calls).toEqual(['问', '答:true', '她:同意']);
  });

  it('它停用了、宿主都落定着：当普通的话，不等', async () => {
    const s = await setup();
    await s.app.plugins.register(s.registrar());
    await s.app.plugins.disable('zz-registrar');
    await s.send('/go 一');
    expect(s.calls).toEqual(['她:/go 一']);
  });
});

describe('都在的时候敲不排队的指令', () => {
  it.each([
    ['一轮在跑、后面还有一条排队的在等', false],
    ['前面一条排队的正等人确认', true],
  ])('%s：当场执行', async (_name, asking) => {
    const s = await setup();
    await s.app.plugins.register(s.asker(true));
    await s.app.plugins.register(s.registrar(undefined, '<接着的话>'));
    const turn = deferred();
    if (!asking) s.turn.until = turn.promise;
    const said = [s.send('/ask')];
    await tick();
    said.push(s.send('/go 一', OTHER));
    await tick();
    expect(s.calls).toEqual(asking ? ['问', '执行:一'] : ['执行:一']);
    turn.resolve();
    await tick();
    await s.send('y');
    await Promise.all(said);
  });
});

describe('普通的话：宿主里有插件在起也当场交给 agent', () => {
  it.each<[string, Partial<IncomingMessage>]>([
    ['没有指令前缀的', { userId: '30001', content: '<话>' }],
    ['没有文字的', { userId: '30001', content: '' }],
    ['宿主注入的，像指令也一样', { source: 'scheduler', content: '/go 一' }],
  ])('%s', async (_name, more) => {
    const s = await setup();
    await s.app.plugins.register(s.registrar());
    await s.busy();
    await s.send(more.content!, more);
    expect(s.calls).toEqual([`她:${more.content}`]);
  });

  it('指令执行完接着走的那段话：不再执行一遍', async () => {
    const s = await setup();
    await s.app.plugins.register(s.registrar(undefined, '<接着的话>'));
    await s.busy();
    await s.send('/go 一');
    expect(s.calls).toEqual(['执行:一', '她:<接着的话>']);
  });
});
