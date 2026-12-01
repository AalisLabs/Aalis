import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  config,
  definePlugin,
  defineService,
  lifecycle,
  type PluginDefinition,
  pluginsService,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { HubRegistry, hub } from '../helpers/hub.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// 管理操作撞上 activating 窗口（apply 还没返回）时的行为用例。
//
// 拿下的一方一律「先在登记上写去向（目标、卸载），再把还在初始化的激活定下要关」——以管理动作写的去向为准，
// 激活落定时以「本次激活没有被定下要关」为继续条件（已被定下要关的，落定时不再写结局）。
// reload = 把主体连同去掉它之后站不住的一起定下要关，关完各自再评估；required 下游看容器现态，optional 不级联重启。
//
// 新旧实例不同时在跑，由两项检查分担：同一条登记靠「上一次激活关完之前不起新的」（关的期间显示 deactivating），
// 同 id 重装靠注册表查重（unload 在关完之后才离开注册表，窗口内 register 被查重挡下）。
//
// 时序不靠 sleep 赌：apply / onDispose 进门时解析 entered、卡在 gate 上，
// 「管理操作发起时对方必定还没返回」是结构保证。

const gatedSvc = defineService<{ alive: boolean }>('ada-gated-svc');
const pSvc = defineService<{ v: number }>('ada-p-svc');

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function makeWorld() {
  const trace: string[] = [];
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  // 测试枢纽由根提供：插件在 apply 里登记，拆卸后登记表里不得留下残留的条目
  app.bind({ provide }).provide.use(hub, new HubRegistry());
  const host = app.bind({ services, hub });
  return { app, host, trace };
}

/** apply 进门解析 entered、卡在 gate 上；期间注册服务/枢纽登记/onDispose。 */
function makeGatedPlugin(
  trace: string[],
  opts: { failAfterGate?: boolean } = {},
): { definition: PluginDefinition; entered: Promise<void>; release: () => void } {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(r => {
    enter = r;
  });
  const gate = new Promise<void>(r => {
    release = r;
  });
  const definition = definePlugin({
    name: 'gated',
    uses: { provide, hub, lifecycle, config },
    async apply({ provide, hub, lifecycle, config }) {
      trace.push(`apply:${JSON.stringify(config.use)}`);
      provide.use(gatedSvc, { alive: true });
      hub.use.add('mw', 'live');
      lifecycle.use.onDispose(() => {
        trace.push('disposed');
      }, 'gated:res');
      enter();
      await gate;
      if (opts.failAfterGate) throw new Error('apply 自爆');
    },
  });
  return { definition, entered, release };
}

describe('unload 撞上 activating 窗口', () => {
  it('还在初始化的 ctx 被完整拆卸：无服务残留、无残留的登记', async () => {
    const { app, host, trace } = makeWorld();
    const { definition, entered, release } = makeGatedPlugin(trace);
    const registering = app.plugin(definition);
    await entered;

    expect(app.plugins.getPlugin('gated')?.state).toBe('activating');
    expect(host.hub.use.list()).toEqual(['gated/mw=live']);
    const unloading = app.plugins.unload('gated');
    release();
    await Promise.all([registering, unloading]);
    await new Promise(r => setTimeout(r, 0)); // 冲刷异步 emit

    expect(app.plugins.getPlugin('gated')).toBeUndefined();
    expect(host.services.use.get(gatedSvc)).toBeUndefined();
    expect(trace).toContain('disposed');
    expect(host.hub.use.list()).toEqual([]);
  });

  it('apply 在窗口内抛错也不残留：已被拿下的不写 error', async () => {
    const { app, host, trace } = makeWorld();
    const { definition, entered, release } = makeGatedPlugin(trace, { failAfterGate: true });
    const registering = app.plugin(definition);
    await entered;

    const unloading = app.plugins.unload('gated');
    release();
    await Promise.all([registering, unloading]);

    expect(app.plugins.getPlugin('gated')).toBeUndefined();
    expect(host.services.use.get(gatedSvc)).toBeUndefined();
    expect(trace).toContain('disposed');
  });
});

describe('disable 撞上 activating 窗口', () => {
  it('去向锁定 disabled，不被激活落定时覆写回 active；服务已撤', async () => {
    const { app, host, trace } = makeWorld();
    const { definition, entered, release } = makeGatedPlugin(trace);
    const registering = app.plugin(definition);
    await entered;

    const disabling = app.plugins.disable('gated');
    release();
    const ok = await disabling;
    await registering;

    expect(ok).toBe(true);
    expect(app.plugins.getPlugin('gated')?.state).toBe('disabled');
    expect(host.services.use.get(gatedSvc)).toBeUndefined();
    expect(trace).toContain('disposed');
    // enable 依赖的不变量：disabled 态激活记录必已清（否则重新激活会一直被跳过）
    expect(await app.plugins.enable('gated')).toBe(true);
    expect(app.plugins.getPlugin('gated')?.state).toBe('active');
  });
});

describe('disable 终态窗口内 provider 重载不得复活消费者', () => {
  it('disable 还没完成时 provider 被 reload：消费者终态锁 disabled，不被评估复活', async () => {
    const { app, host, trace } = makeWorld();
    const provider = definePlugin({
      name: 'prov',
      uses: { provide, config },
      apply({ provide, config }) {
        provide.use(pSvc, { v: typeof config.use.v === 'number' ? config.use.v : 1 });
      },
    });
    let releaseDispose!: () => void;
    let disposeEntered!: () => void;
    const disposeGate = new Promise<void>(r => {
      releaseDispose = r;
    });
    const disposeEnteredP = new Promise<void>(r => {
      disposeEntered = r;
    });
    const consumer = definePlugin({
      name: 'cons',
      uses: { lifecycle, pSvc },
      apply({ lifecycle }) {
        trace.push('cons:apply');
        lifecycle.use.onDispose(async () => {
          disposeEntered();
          await disposeGate;
        }, 'cons:gated');
      },
    });
    await app.plugin(provider, { v: 1 });
    await app.plugin(consumer);
    expect(app.plugins.getPlugin('cons')?.state).toBe('active');

    const disabling = app.plugins.disable('cons');
    await disposeEnteredP;
    const reloading = app.plugins.reload('prov', { config: { v: 2 } });
    releaseDispose();
    await Promise.all([disabling, reloading]);
    await pluginsSettled(app);

    expect(app.plugins.getPlugin('cons')?.state).toBe('disabled');
    expect(trace.filter(t => t === 'cons:apply')).toHaveLength(1);
    expect(host.services.use.get(gatedSvc)).toBeUndefined();
  });
});

describe('provider 重载时 activating 的 required 下游一并收敛', () => {
  it('provider 重载时还在初始化的下游同样被拆并以新 provider 重激活', async () => {
    const { app, host, trace } = makeWorld();
    const provider = definePlugin({
      name: 'prov',
      uses: { provide, config },
      apply({ provide, config }) {
        provide.use(pSvc, { v: typeof config.use.v === 'number' ? config.use.v : 1 });
      },
    });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    const enteredP = new Promise<void>(r => {
      entered = r;
    });
    let seq = 0;
    const consumer = definePlugin({
      name: 'cons',
      uses: { pSvc },
      async apply() {
        const n = ++seq;
        trace.push(`cons:apply#${n}`);
        if (n === 1) {
          entered();
          await gate;
        }
      },
    });
    await app.plugin(provider, { v: 1 });
    const registering = app.plugin(consumer);
    await enteredP;

    const reloading = app.plugins.reload('prov', { config: { v: 2 } });
    release();
    await Promise.all([registering, reloading]);
    await pluginsSettled(app);

    expect(trace.filter(t => t.startsWith('cons:apply'))).toEqual(['cons:apply#1', 'cons:apply#2']);
    expect(app.plugins.getPlugin('cons')?.state).toBe('active');
    expect(host.services.use.get(pSvc)?.v).toBe(2);
  });
});

describe('error 终态的不变量：激活记录已清', () => {
  it('apply 抛错进 error 后激活记录为空（enable 复活路径依赖此不变量）', async () => {
    const { app } = makeWorld();
    let attempts = 0;
    await app.plugin(
      definePlugin({
        name: 'boom',
        apply() {
          attempts++;
          throw new Error('立即爆炸');
        },
      }),
    );
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('boom')?.state).toBe('error');
    // 复活路径畅通的鉴别性断言：enable 后第二次激活确实发生（apply 计数 +1）。
    // 若激活记录未清，激活会因「旧 ctx 未清」这项检查被永久跳过，attempts 停在 1。
    const ok = await app.plugins.enable('boom');
    expect(ok).toBe(true);
    expect(attempts).toBe(2);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('boom')?.state).toBe('error');
  });
});

describe('disable 撞 activating 且 apply 抛错：catch 段不再写状态', () => {
  it('终态锁 disabled 而非 error（catch 让位被删则此处写入 error）', async () => {
    const { app, host, trace } = makeWorld();
    const { definition, entered, release } = makeGatedPlugin(trace, { failAfterGate: true });
    const registering = app.plugin(definition);
    await entered;

    const disabling = app.plugins.disable('gated');
    release();
    const ok = await disabling;
    await registering;

    expect(ok).toBe(true);
    expect(app.plugins.getPlugin('gated')?.state).toBe('disabled');
    expect(host.services.use.get(gatedSvc)).toBeUndefined();
  });
});

describe('连带关闭期间 disable：去向不被关完时覆写', () => {
  it('提供者卸载、连带拆卸消费者途中停用消费者：终态 disabled，提供者回来也不重新激活', async () => {
    const { app, trace } = makeWorld();
    let releaseDispose!: () => void;
    let disposeEntered!: () => void;
    const disposeGate = new Promise<void>(r => {
      releaseDispose = r;
    });
    const disposeEnteredP = new Promise<void>(r => {
      disposeEntered = r;
    });

    const provider = definePlugin({
      name: 'prov',
      uses: { provide },
      apply({ provide }) {
        provide.use(pSvc, { v: 1 });
      },
    });
    const consumer = definePlugin({
      name: 'cons',
      uses: { lifecycle, pSvc },
      apply({ lifecycle }) {
        trace.push('cons:apply');
        lifecycle.use.onDispose(async () => {
          disposeEntered();
          await disposeGate;
        }, 'cons:gated');
      },
    });
    await app.plugin(provider);
    await app.plugin(consumer);
    expect(app.plugins.getPlugin('cons')?.state).toBe('active');

    const unloading = app.plugins.unload('prov');
    await disposeEnteredP;
    const disabling = app.plugins.disable('cons');
    releaseDispose();
    await Promise.all([unloading, disabling]);

    expect(app.plugins.getPlugin('cons')?.state).toBe('disabled');
    await app.plugin(provider);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('cons')?.state).toBe('disabled');
    expect(trace.filter(t => t === 'cons:apply')).toHaveLength(1);
  });
});

describe('unload 拆卸未完成时同 id 重装', () => {
  it('窗口内 register 被注册表查重挡下；拆完重装干净（服务在场，无被扫空的假 active）', async () => {
    const { app, host, trace } = makeWorld();
    let releaseDispose!: () => void;
    let disposeEntered!: () => void;
    const disposeGate = new Promise<void>(r => {
      releaseDispose = r;
    });
    const disposeEnteredP = new Promise<void>(r => {
      disposeEntered = r;
    });

    const make = (): PluginDefinition =>
      definePlugin({
        name: 'gated',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          trace.push('apply');
          provide.use(gatedSvc, { alive: true });
          lifecycle.use.onDispose(async () => {
            disposeEntered();
            await disposeGate;
          }, 'gated:res');
        },
      });
    await app.plugin(make());
    expect(app.plugins.getPlugin('gated')?.state).toBe('active');
    const unloading = app.plugins.unload('gated');
    await disposeEnteredP;

    expect(await app.plugin(make())).toBe(false);
    expect(app.plugins.getPlugin('gated')?.state).toBe('deactivating');
    expect(trace.filter(t => t === 'apply')).toHaveLength(1);

    releaseDispose();
    await unloading;
    expect(app.plugins.getPlugin('gated')).toBeUndefined();

    await app.plugin(make());
    expect(app.plugins.getPlugin('gated')?.state).toBe('active');
    expect(host.services.use.get(gatedSvc)).toEqual({ alive: true });
    expect(trace.filter(t => t === 'apply')).toHaveLength(2);
  });
});

describe('并发双 unload', () => {
  it('第二个 unload join 首个的拆卸：清理只跑一次，两个都返回后同一个 id 可以重新登记', async () => {
    const { app, host, trace } = makeWorld();
    let releaseDispose!: () => void;
    let disposeEntered!: () => void;
    const disposeGate = new Promise<void>(r => {
      releaseDispose = r;
    });
    const disposeEnteredP = new Promise<void>(r => {
      disposeEntered = r;
    });
    const make = (): PluginDefinition =>
      definePlugin({
        name: 'gated',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          trace.push('apply');
          provide.use(gatedSvc, { alive: true });
          lifecycle.use.onDispose(async () => {
            trace.push('dispose');
            disposeEntered();
            await disposeGate;
          }, 'gated:res');
        },
      });
    await app.plugin(make());

    const u1 = app.plugins.unload('gated');
    await disposeEnteredP;
    const u2 = app.plugins.unload('gated');
    releaseDispose();
    await Promise.all([u1, u2]);
    await new Promise(r => setTimeout(r, 0));

    expect(trace.filter(t => t === 'dispose')).toHaveLength(1);
    expect(app.plugins.getPlugin('gated')).toBeUndefined();

    await app.plugin(make());
    expect(app.plugins.getPlugin('gated')?.state).toBe('active');
    expect(host.services.use.get(gatedSvc)).toEqual({ alive: true });
  });

  it('卸载与同一个 id 的重新登记交错：卸载不把新登记扫出注册表', async () => {
    const { app } = makeWorld();
    const hold = deferred();
    let rounds = 0;
    const make = () =>
      definePlugin({
        name: 'gated',
        uses: { lifecycle },
        apply({ lifecycle }) {
          if (++rounds === 1) lifecycle.use.onDispose(() => hold.promise);
        },
      });
    await app.plugin(make());
    // restarter 的重启与 gated 的卸载一起关完：restarter 再起来时 apply 里重新登记 gated，与两次卸载的返回交错
    let restarts = 0;
    let registered: Promise<boolean> | undefined;
    await app.plugin(
      definePlugin({
        name: 'restarter',
        uses: { lifecycle, plugins: pluginsService },
        apply({ lifecycle, plugins }) {
          if (++restarts === 1) lifecycle.use.onDispose(() => hold.promise);
          else registered = plugins.use.register(make());
        },
      }),
    );
    const reloading = app.plugins.reload('restarter');
    const unloading = [app.plugins.unload('gated'), app.plugins.unload('gated')];
    hold.resolve();
    await Promise.all([reloading, ...unloading]);
    expect(await registered).toBe(true);
    expect(rounds).toBe(2);
    expect(app.plugins.getPlugin('gated')?.state).toBe('active');
  });
});

describe('reload 换配置撞上 activating 窗口', () => {
  it('旧实例先排空、新实例再以新配置激活（严格串行，不同期）', async () => {
    const { app, host, trace } = makeWorld();
    const { definition, entered, release } = makeGatedPlugin(trace);
    const registering = app.plugin(definition, { n: 1 });
    await entered;

    const updating = app.plugins.reload('gated', { config: { n: 2 } });
    release();
    expect(await updating).toBe(true);
    await registering;

    expect(app.plugins.getPlugin('gated')?.state).toBe('active');
    expect(app.plugins.getPlugin('gated')?.config).toEqual({ n: 2 });
    expect(host.services.use.get(gatedSvc)).toEqual({ alive: true });

    const disposedAt = trace.indexOf('disposed');
    const reapplyAt = trace.indexOf('apply:{"n":2}');
    expect(disposedAt).toBeGreaterThanOrEqual(0);
    expect(reapplyAt).toBeGreaterThanOrEqual(0);
    expect(disposedAt).toBeLessThan(reapplyAt);
    expect(trace.filter(t => t.startsWith('apply:')).sort()).toEqual(['apply:{"n":1}', 'apply:{"n":2}']);
  });
});

describe('管理动作把仍在初始化的激活定下要关时，当场断开它的取消信号', () => {
  it('停用提供者：初始化中的依赖方在定下的同步段里被 abort；已激活的依赖方此刻信号未断，开始关之后才清理', async () => {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    const svc = defineService<{ v: number }>('zz-abort-order');
    const order: string[] = [];
    await app.plugin(
      definePlugin({
        name: 'prov',
        uses: { provide },
        apply: ({ provide }) => void provide.use(svc, { v: 1 }),
      }),
    );
    let activeSignal!: AbortSignal;
    await app.plugin(
      definePlugin({
        name: 'active-dep',
        uses: { s: svc, lifecycle },
        apply({ lifecycle }) {
          activeSignal = lifecycle.use.signal;
          lifecycle.use.onDispose(() => void order.push('dispose:active-dep'));
        },
      }),
    );
    const entered = deferred();
    void app.plugin(
      definePlugin({
        name: 'starting-dep',
        uses: { s: svc, lifecycle },
        async apply({ lifecycle }) {
          const { signal } = lifecycle.use;
          entered.resolve();
          await new Promise(resolve =>
            signal.addEventListener('abort', () => resolve(order.push('abort:starting-dep'))),
          );
        },
      }),
    );
    await entered.promise;
    const disabling = app.plugins.disable('prov');
    expect(order).toEqual(['abort:starting-dep']);
    expect(activeSignal.aborted).toBe(false);
    expect(app.plugins.getPlugin('active-dep')?.state).toBe('deactivating');
    await disabling;
    await pluginsSettled(app);
    expect(order).toEqual(['abort:starting-dep', 'dispose:active-dep']);
    expect(activeSignal.aborted).toBe(true);
  });
});
