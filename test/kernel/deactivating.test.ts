import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  pluginsService,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// 一次激活从被定下要关到关完的这一段（状态 deactivating）：
//   - 被定下要关、还在等 required 它的插件关完时：它照常工作，服务照常被选中，取消信号未断；
//   - 开始关的那一刻：取消信号断开，它发布的服务当场不在，仍站得住的使用方打到剩下的那一家；之后才跑它的清理；
//   - 还在初始化就被定下要关的：取消信号在定下时断开（在它自己 apply 的同步段里被定下的也一样），已发布的条目在开始关时
//     撤回、不等 apply 落定，清理等 apply 落定之后才跑；
//   - 关完的那一刻放开登记：订阅方读到没有正在初始化、也没有正在关的插件时，该再起的都已起来过。
// ════════════════════════════════════════════════════════════

interface Svc {
  who(): string;
}
const S = defineService<Svc>('zz-deact:s');
const T = defineService<{ v: number }>('zz-deact:t');
const U = defineService<{ v: number }>('zz-deact:u');

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function makeApp(warns?: string[]): Kernel {
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (message: string) => void warns?.push(message),
    error() {},
    child: () => logger,
  };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  return app;
}
const stateOf = (app: Kernel, id: string) => app.plugins.getPlugin(id)?.state;
const statusOf = (app: Kernel, id: string) => app.plugins.getStatus().find(entry => entry.instanceId === id);

describe('被定下要关、等 required 它的插件关完的那一段（规则 2、8、13、17）', () => {
  it('提供者照常工作：服务仍被选中、信号未断，状态是 deactivating 并给出在等谁；使用方关完它才开始关', async () => {
    const app = makeApp();
    const host = app.bind({ services });
    const order: string[] = [];
    const cleaning = deferred();
    const release = deferred();
    let providerSignal!: AbortSignal;
    await app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          providerSignal = lifecycle.use.signal;
          provide.use(S, { who: () => 'provider' });
          lifecycle.use.onDispose(() => void order.push(`provider 清理 信号已断=${providerSignal.aborted}`));
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'user',
        uses: { s: S, lifecycle },
        apply({ s, lifecycle }) {
          lifecycle.use.onDispose(async () => {
            cleaning.resolve();
            await release.promise;
            order.push(`user 清理 调到=${s.use.who()} 提供者信号已断=${providerSignal.aborted}`);
          });
        },
      }),
    );

    const disabling = app.plugins.disable('provider');
    // 调用的同步段里两个都已被定下要关
    expect([stateOf(app, 'provider'), stateOf(app, 'user')]).toEqual(['deactivating', 'deactivating']);
    expect(statusOf(app, 'provider')?.waitingFor).toEqual(['user']);
    expect(statusOf(app, 'user')?.waitingFor).toEqual([]);
    await cleaning.promise;
    // 使用方在清理，提供者还没开始关
    expect(providerSignal.aborted).toBe(false);
    expect(host.services.use.get(S)?.who()).toBe('provider');
    expect(statusOf(app, 'provider')?.waitingFor).toEqual(['user']);
    release.resolve();
    await disabling;

    expect(order).toEqual(['user 清理 调到=provider 提供者信号已断=false', 'provider 清理 信号已断=true']);
    expect(host.services.use.get(S)).toBeUndefined();
    expect(stateOf(app, 'provider')).toBe('disabled');
    await pluginsSettled(app);
    // 使用方关完回到等待：它 required 的服务没有人提供了
    expect(stateOf(app, 'user')).toBe('pending');
    expect(statusOf(app, 'user')?.waitingFor).toBeUndefined();
  });
});

describe('开始关的那一刻它的服务就不在（规则 6、10、12）', () => {
  it.each([
    'disable',
    'reload',
    'unload',
  ] as const)('%s 选中的那一家、它的清理还没做完时登记的 required 方：打到剩下的那一家', async action => {
    const app = makeApp();
    const cleaning = deferred();
    const release = deferred();
    let rounds = 0;
    await app.plugins.register(
      definePlugin({
        name: 'chosen',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          const round = ++rounds;
          provide.use(S, { who: () => `chosen#${round}` }, { priority: 10 });
          lifecycle.use.onDispose(async () => {
            if (round > 1) return;
            cleaning.resolve();
            await release.promise;
          });
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'spare',
        uses: { provide },
        apply: ({ provide }) => void provide.use(S, { who: () => 'spare' }),
      }),
    );
    const acting = app.plugins[action]('chosen');
    await cleaning.promise;
    expect(stateOf(app, 'chosen')).toBe('deactivating');
    const seen: string[] = [];
    const registered = await app.plugins.register(
      definePlugin({ name: 'needs', uses: { s: S }, apply: ({ s }) => void seen.push(s.use.who()) }),
    );
    expect(registered).toBe(true);
    expect(seen).toEqual(['spare']);
    expect(stateOf(app, 'needs')).toBe('active');
    release.resolve();
    await acting;
    expect(stateOf(app, 'needs')).toBe('active');
  });
});

describe('还在初始化就被定下要关', () => {
  it('信号在定下时断开；已发布的条目在开始关时撤回、不等 apply 落定；清理等 apply 落定之后才跑（规则 2、3、12、15、17）', async () => {
    const app = makeApp();
    const host = app.bind({ services });
    const published = deferred();
    const release = deferred();
    const order: string[] = [];
    let signal!: AbortSignal;
    const registering = app.plugins.register(
      definePlugin({
        name: 'slow',
        uses: { provide, lifecycle },
        async apply({ provide, lifecycle }) {
          signal = lifecycle.use.signal;
          lifecycle.use.onDispose(() => void order.push('清理'));
          provide.use(S, { who: () => 'slow' });
          published.resolve();
          await release.promise;
          order.push('apply 返回');
        },
      }),
    );
    await published.promise;
    expect(stateOf(app, 'slow')).toBe('activating');
    expect(host.services.use.get(S)?.who()).toBe('slow');

    const disabling = app.plugins.disable('slow');
    expect(signal.aborted).toBe(true);
    expect(stateOf(app, 'slow')).toBe('deactivating');
    // 等它的登记在它被定下时返回，不陪着等 apply
    await registering;
    await macrotask();
    expect(host.services.use.get(S)).toBeUndefined();
    expect(order).toEqual([]);
    expect(statusOf(app, 'slow')?.waitingFor).toEqual([]);

    release.resolve();
    await disabling;
    expect(order).toEqual(['apply 返回', '清理']);
    expect(stateOf(app, 'slow')).toBe('disabled');
  });

  it('在自己 apply 的同步段里被定下要关：信号当场断开（规则 2）', async () => {
    const app = makeApp();
    const seen: boolean[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'self',
        uses: { lifecycle, plugins: pluginsService },
        apply({ lifecycle, plugins }) {
          seen.push(lifecycle.use.signal.aborted);
          void plugins.use.disable('self');
          seen.push(lifecycle.use.signal.aborted);
        },
      }),
    );
    await pluginsSettled(app);
    expect(seen).toEqual([false, true]);
    expect(stateOf(app, 'self')).toBe('disabled');
  });
});

describe('关完的那一刻放开登记', () => {
  /** hops：从 x 被拿下、T 回来那一刻起，隔几个微任务做一次与 x 无关的服务变更（让一次评估做完、通知订阅方） */
  async function run(hops: number): Promise<string[]> {
    const app = makeApp();
    const host = app.bind({ provide });
    const offT = host.provide.use(T, { v: 1 });
    let present = true;
    let begun = 0;
    await app.plugins.register(definePlugin({ name: 'x', uses: { t: T }, apply: () => void begun++ }));
    const misjudged: string[] = [];
    app.plugins.watch(() => {
      const status = app.plugins.getStatus();
      if (status.some(entry => entry.state === 'activating' || entry.state === 'deactivating')) return;
      // 读到「都静下来了」：T 在场时 x 的条件成立，它应当已经再起过
      if (present && status.find(entry => entry.instanceId === 'x')?.state === 'pending')
        misjudged.push(`hops=${hops}`);
    });
    offT();
    present = false;
    await pluginsSettled(app);
    expect(stateOf(app, 'x')).toBe('pending');
    host.provide.use(T, { v: 1 });
    present = true;
    let offU: (() => void) | undefined;
    void (async () => {
      for (let i = 0; i < hops; i++) await null;
      offU?.();
      offU = host.provide.use(U, { v: 2 });
    })();
    await pluginsSettled(app);
    expect(stateOf(app, 'x')).toBe('active');
    expect(begun).toBe(2);
    return misjudged;
  }

  it('订阅方读到没有正在初始化、也没有正在关的插件时，条件成立的登记都已起来过（规则 18）', async () => {
    const hits: string[] = [];
    for (let hops = 0; hops < 40; hops++) hits.push(...(await run(hops)));
    expect(hits).toEqual([]);
  });

  it('被拿下的插件关的期间显示 deactivating，订阅方不会在它关完之前读到「都静下来了」（规则 6、17、18）', async () => {
    const app = makeApp();
    const host = app.bind({ provide });
    const cleaning = deferred();
    const release = deferred();
    const offT = host.provide.use(T, { v: 1 });
    await app.plugins.register(
      definePlugin({
        name: 'x',
        uses: { t: T, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(async () => {
            cleaning.resolve();
            await release.promise;
          });
        },
      }),
    );
    const quietReads: string[] = [];
    app.plugins.watch(() => {
      const status = app.plugins.getStatus();
      if (!status.some(entry => entry.state === 'activating' || entry.state === 'deactivating'))
        quietReads.push(status.map(entry => `${entry.instanceId}=${entry.state}`).join(','));
    });
    offT();
    await cleaning.promise;
    // 依赖回来了，x 还在关：它显示 deactivating，不是 pending
    host.provide.use(T, { v: 1 });
    await macrotask();
    expect(stateOf(app, 'x')).toBe('deactivating');
    expect(quietReads).toEqual([]);
    release.resolve();
    await pluginsSettled(app);
    expect(stateOf(app, 'x')).toBe('active');
    expect(quietReads.at(-1)).toBe('x=active');
  });
});

describe('互相等的几个（规则 13、17）', () => {
  it('互相等的一组同一刻开始关：其中一个的信号监听里再定下 required 它们的插件，两个都不再等它', async () => {
    const app = makeApp();
    await app.plugins.register(
      definePlugin({
        name: 'base',
        uses: { provide },
        apply: ({ provide }) => void provide.use(S, { who: () => 'base' }),
      }),
    );
    /** 头一个开始关的那一刻读到的两个的「在等谁」 */
    const seen: unknown[] = [];
    for (const name of ['left', 'right'])
      await app.plugins.register(
        definePlugin({
          name,
          uses: { provide, lifecycle, s: S },
          apply({ provide, lifecycle }) {
            provide.use(S, { who: () => name });
            lifecycle.use.signal.addEventListener('abort', () => {
              if (seen.length > 0) return;
              void app.plugins.disable('late');
              seen.push(statusOf(app, 'left')?.waitingFor, statusOf(app, 'right')?.waitingFor);
            });
          },
        }),
      );
    // base 也发布 S：left、right 被拿下之后 late 仍站得住，要另行定下
    await app.plugins.register(definePlugin({ name: 'late', uses: { s: S }, apply() {} }));

    await Promise.all([app.plugins.disable('left'), app.plugins.disable('right')]);
    await pluginsSettled(app);
    expect(seen).toEqual([[], []]);
    expect(['left', 'right', 'late'].map(id => stateOf(app, id))).toEqual(['disabled', 'disabled', 'disabled']);
  });
});

describe('很长的依赖链与跟随链', () => {
  it('三千级 required 链停机：从末端起逐级关完，每一级清理时上一级的服务还在（规则 13）', async () => {
    const DEPTH = 3000;
    const app = makeApp();
    const links = Array.from({ length: DEPTH }, (_, i) => defineService<{ level: number }>(`zz-deact:chain${i}`));
    const closed: number[] = [];
    let broken = 0;
    for (let i = 0; i < DEPTH; i++)
      void app.plugins.register(
        definePlugin({
          name: `link${i}`,
          uses: i === 0 ? { provide, lifecycle } : { provide, lifecycle, up: links[i - 1] },
          apply(caps) {
            caps.provide.use(links[i], { level: i });
            caps.lifecycle.use.onDispose(() => {
              const up = (caps as { up?: { use: { level: number } } }).up;
              if (up && up.use.level !== i - 1) broken++;
              closed.push(i);
            });
          },
        }),
      );
    await pluginsSettled(app);
    expect(app.plugins.getStatus().every(entry => entry.state === 'active')).toBe(true);
    await app.stop();
    expect(broken).toBe(0);
    expect(closed).toEqual(Array.from({ length: DEPTH }, (_, i) => DEPTH - 1 - i));
  });

  it('一千级跟随链：每一级在挂载时发布下一级的服务、清理时撤回；头上发布之后全部挂上，撤回之后全部清理（规则 11；接口约定「退订」）', async () => {
    const DEPTH = 1000;
    const warns: string[] = [];
    const app = makeApp(warns);
    const host = app.bind({ provide, services });
    const links = Array.from({ length: DEPTH + 1 }, (_, i) => defineService<{ level: number }>(`zz-deact:follow${i}`));
    let attached = 0;
    let cleaned = 0;
    for (let i = 0; i < DEPTH; i++)
      await app.plugins.register(
        definePlugin({
          name: `follower${i}`,
          uses: { provide, up: optional(links[i]) },
          apply({ provide, up }) {
            up.follow(() => {
              attached++;
              const off = provide.use(links[i + 1], { level: i + 1 });
              return () => {
                cleaned++;
                off();
              };
            });
          },
        }),
      );
    expect(attached).toBe(0);
    const off = host.provide.use(links[0], { level: 0 });
    expect(attached).toBe(DEPTH);
    expect(host.services.use.get(links[DEPTH])?.level).toBe(DEPTH);
    off();
    expect(cleaned).toBe(DEPTH);
    expect(host.services.use.get(links[DEPTH])).toBeUndefined();
    expect(warns).toEqual([]);
  });

  it('同一个跟随者挂在它的两个服务上：提供者没在关时不给在等谁，开始关之后只列它一次（规则 12、17）', async () => {
    const app = makeApp();
    const entered = deferred();
    const release = deferred();
    let cleaning = 0;
    await app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide },
        apply({ provide }) {
          provide.use(T, { v: 1 });
          provide.use(U, { v: 2 });
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'follower',
        uses: { t: optional(T), u: optional(U) },
        apply({ t, u }) {
          const hold = () => async () => {
            if (++cleaning === 2) entered.resolve();
            await release.promise;
          };
          t.follow(hold);
          u.follow(hold);
        },
      }),
    );
    expect(statusOf(app, 'provider')?.waitingFor).toBeUndefined();
    const unloading = app.plugins.unload('provider');
    await entered.promise;
    expect(statusOf(app, 'provider')).toMatchObject({ state: 'deactivating', waitingFor: ['follower'] });
    release.resolve();
    await unloading;
  });

  it('跟随自己发布的服务、这次跟随的清理还没落定：在等谁里不列它自己（规则 17）', async () => {
    const app = makeApp();
    const entered = deferred();
    const release = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'own',
        uses: { provide, t: optional(T) },
        apply({ provide, t }) {
          provide.use(T, { v: 1 });
          t.follow(() => async () => {
            entered.resolve();
            await release.promise;
          });
        },
      }),
    );
    const unloading = app.plugins.unload('own');
    await entered.promise;
    expect(statusOf(app, 'own')).toMatchObject({ state: 'deactivating', waitingFor: [] });
    release.resolve();
    await unloading;
  });

  it('停机时根的取消信号不在停机开始时断：等全部插件关完、根开始关的那一刻才断（规则 2、14）', async () => {
    const app = makeApp();
    const host = app.bind({ lifecycle });
    const cleaning = deferred();
    const release = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'slow',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(async () => {
            cleaning.resolve();
            await release.promise;
          }),
      }),
    );
    const stopping = app.stop();
    await cleaning.promise;
    expect(host.lifecycle.use.signal.aborted).toBe(false);
    release.resolve();
    await stopping;
    expect(host.lifecycle.use.signal.aborted).toBe(true);
  });
});

describe('正在关的插件在等的别的激活变了：订阅方得到通知（规则 17、18）', () => {
  it('挂在它服务上的两个跟随者先后摘完：每摘完一个通知一次，重读到的在等谁少一个', async () => {
    const app = makeApp();
    const holds = { a: deferred(), b: deferred() };
    const cleaning = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(T, { v: 1 });
          lifecycle.use.onDispose(() => cleaning.promise);
        },
      }),
    );
    for (const name of ['a', 'b'] as const)
      await app.plugins.register(
        definePlugin({
          name,
          uses: { t: optional(T) },
          apply({ t }) {
            t.follow(() => () => holds[name].promise);
          },
        }),
      );
    const seen: unknown[] = [];
    app.plugins.watch(() => void seen.push(statusOf(app, 'provider')?.waitingFor));
    const disabling = app.plugins.disable('provider');
    await macrotask();
    expect(statusOf(app, 'provider')).toMatchObject({ state: 'deactivating', waitingFor: ['a', 'b'] });
    seen.length = 0;
    holds.a.resolve();
    await macrotask();
    expect(seen).toEqual([['b']]);
    holds.b.resolve();
    await macrotask();
    // 两个都摘完了，它卡在自己的清理里：在等谁是空的
    expect(seen).toEqual([['b'], []]);
    cleaning.resolve();
    await disabling;
  });

  it('提供者没在关时，挂在它服务上的跟随退订了：不通知，没有哪条登记的状态会变', async () => {
    const app = makeApp();
    await app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide },
        apply({ provide }) {
          provide.use(T, { v: 1 });
        },
      }),
    );
    let unfollow = () => {};
    await app.plugins.register(
      definePlugin({
        name: 'user',
        uses: { t: optional(T) },
        apply({ t }) {
          unfollow = t.follow(() => () => {});
        },
      }),
    );
    await macrotask();
    let calls = 0;
    app.plugins.watch(() => void calls++);
    unfollow();
    await macrotask();
    expect(calls).toBe(0);
  });
});
