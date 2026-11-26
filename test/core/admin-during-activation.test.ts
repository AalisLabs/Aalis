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
// 拆卸方一律「先写目标态、再对还在初始化的 ctx disposeAsync」——管理动作的写入在后、以它为准，
// 激活收尾以「本次激活没有开始关闭」为继续条件（已被拿下的，收尾时不再写状态）。
// bounce = retireBatch(pending) + 评估；required 下游看容器现态，optional 不级联重启。
//
// 新旧实例不同时在跑，由两项检查分担：同一 entry 靠「激活记录未清不重新激活」
// （bounce 路径，白盒读 PluginRecord.activation），同 id 重装靠注册表查重
// （unload 在拆卸完成后才 delete，窗口内 register 被 plugins.has 挡下）。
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
  it('终态锁定 disabled，不被激活收尾覆写回 active；服务已拆', async () => {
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
  it('disable 还没完成时 provider 被 bounce：消费者终态锁 disabled，不被评估复活', async () => {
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
    const bouncing = app.plugins.updateConfig('prov', { v: 2 });
    releaseDispose();
    await Promise.all([disabling, bouncing]);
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

    const bouncing = app.plugins.updateConfig('prov', { v: 2 });
    release();
    await Promise.all([registering, bouncing]);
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

describe('级联拆卸窗口内 disable：终态不被拆卸收尾覆写', () => {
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

    await app.plugin(make());
    expect(app.plugins.getPlugin('gated')?.state).toBe('disposed');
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

  it('两次卸载之间同一个 id 被重新登记：先卸载的那一次收尾时不把新登记扫出注册表', async () => {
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
    // restarter 的重启与 gated 的卸载一起关完：它再起来的那次评估夹在两次卸载各自的收尾之间，apply 里重新登记 gated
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
    const bouncing = app.plugins.bounce('restarter');
    const unloading = [app.plugins.unload('gated'), app.plugins.unload('gated')];
    hold.resolve();
    await Promise.all([bouncing, ...unloading]);
    expect(await registered).toBe(true);
    expect(rounds).toBe(2);
    expect(app.plugins.getPlugin('gated')?.state).toBe('active');
  });
});

describe('updateConfig 撞上 activating 窗口', () => {
  it('旧实例先排空、新实例再以新配置激活（严格串行，不同期）', async () => {
    const { app, host, trace } = makeWorld();
    const { definition, entered, release } = makeGatedPlugin(trace);
    const registering = app.plugin(definition, { n: 1 });
    await entered;

    const updating = app.plugins.updateConfig('gated', { n: 2 });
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

describe('管理动作排定关闭计划后，仍在初始化的激活当即 abort', () => {
  it('停用提供者：初始化中的依赖方先被 abort，另一个依赖方的收尾才开始', async () => {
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
    await app.plugin(
      definePlugin({
        name: 'active-dep',
        uses: { s: svc, lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDrain(() => void order.push('drain:active-dep')),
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
    await app.plugins.disable('prov');
    await pluginsSettled(app);
    expect(order).toEqual(['abort:starting-dep', 'drain:active-dep']);
  });
});
