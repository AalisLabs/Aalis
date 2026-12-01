import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  config,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  optional,
  type PluginDefinition,
  pluginsService,
  provide,
  type ServiceSelection,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// activating 窗口里的管理动作（unload / disable / reload 撞上还没返回的 apply）
// 由 admin-during-activation.test.ts 守；本文件测调度的常规路径。

interface ScratchState {
  applied: string[];
  disposed: string[];
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function makeApp(): { app: App; state: ScratchState } {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  return { app, state: { applied: [], disposed: [] } };
}

function makePlugin(
  name: string,
  state: ScratchState,
  overrides: Partial<Pick<PluginDefinition, 'reusable'>> = {},
): PluginDefinition {
  return definePlugin({
    name,
    uses: { lifecycle },
    apply({ lifecycle }) {
      state.applied.push(name);
      lifecycle.use.onDispose(() => {
        state.disposed.push(name);
      });
    },
    ...overrides,
  });
}

const mysvc = defineService<{ ok: boolean; tag?: string }>('pm-mysvc');
const serviceA = defineService<{ ping(): string }>('pm-serviceA');
const shutdownSvc = defineService<Record<string, never>>('pm-shutdown-svc');

describe('App plugin lifecycle', () => {
  it('register → activate → unload 走完生命周期', async () => {
    const { app, state } = makeApp();
    await app.plugin(makePlugin('p1', state));
    expect(state.applied).toEqual(['p1']);
    expect(app.plugins.getPlugin('p1')?.state).toBe('active');

    await app.plugins.unload('p1');
    expect(state.disposed).toEqual(['p1']);
  });

  it('依赖不满足时变为 pending；提供者激活后自动 active', async () => {
    const { app, state } = makeApp();
    const dependent = definePlugin({
      name: 'consumer',
      uses: { lifecycle, mysvc },
      apply({ lifecycle }) {
        state.applied.push('consumer');
        lifecycle.use.onDispose(() => {
          state.disposed.push('consumer');
        });
      },
    });
    const provider = definePlugin({
      name: 'provider',
      uses: { provide },
      apply({ provide }) {
        provide.use(mysvc, { ok: true });
        state.applied.push('provider');
      },
    });

    await app.plugin(dependent);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('pending');
    expect(state.applied).not.toContain('consumer');

    await app.plugin(provider);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
    expect(state.applied).toContain('consumer');
  });

  it('禁用 active 插件 → dispose 副作用 + state 转为 disabled', async () => {
    const { app, state } = makeApp();
    await app.plugin(makePlugin('p', state));
    expect(app.plugins.getPlugin('p')?.state).toBe('active');

    await app.plugins.disable('p');
    expect(app.plugins.getPlugin('p')?.state).toBe('disabled');
    expect(state.disposed).toContain('p');

    await app.plugins.enable('p');
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
  });

  it('apply 抛错 → state=error，错误信息记录到 entry.error', async () => {
    const { app } = makeApp();
    await app.plugin(
      definePlugin({
        name: 'boom',
        apply: () => {
          throw new Error('boom-detail');
        },
      }),
    );
    await pluginsSettled(app);
    const entry = app.plugins.getPlugin('boom');
    expect(entry?.state).toBe('error');
    expect(entry?.error).toContain('boom-detail');
  });

  it('reusable 插件支持多实例注册，不同 instanceId 独立 dispose', async () => {
    const { app, state } = makeApp();
    const reusable = definePlugin({
      name: 'multi',
      reusable: true,
      uses: { lifecycle },
      apply({ lifecycle }) {
        state.applied.push(lifecycle.use.id);
        lifecycle.use.onDispose(() => {
          state.disposed.push(lifecycle.use.id);
        });
      },
    });
    await app.plugin(reusable);
    await app.plugins.register(reusable, {}, 'multi:one');
    await app.plugins.register(reusable, {}, 'multi:two');
    expect(state.applied).toContain('multi');
    expect(state.applied).toContain('multi:one');
    expect(state.applied).toContain('multi:two');
    expect(app.plugins.getPlugin('multi')?.state).toBe('active');
    expect(app.plugins.getPlugin('multi:one')?.state).toBe('active');
    expect(app.plugins.getPlugin('multi:two')?.state).toBe('active');

    await app.plugins.unload('multi:one');
    expect(state.disposed).toContain('multi:one');
    expect(app.plugins.getPlugin('multi:one')).toBeUndefined();
    expect(app.plugins.getPlugin('multi')).toBeDefined();
  });

  it('非 reusable 插件不允许多实例', async () => {
    const { app, state } = makeApp();
    const solo = makePlugin('solo', state);
    await app.plugin(solo);
    expect(app.plugins.getPlugin('solo')?.state).toBe('active');
    await app.plugins.register(solo, {}, 'solo:extra');
    expect(app.plugins.getPlugin('solo:extra')).toBeUndefined();
  });

  it('reusable 的多实例 id 须为「本插件名:后缀」：别的形状被拒，占不到别的插件的 id', async () => {
    const { app, state } = makeApp();
    const multi = makePlugin('multi', state, { reusable: true });
    expect(await app.plugins.register(multi, {}, 'victim')).toBe(false);
    expect(await app.plugins.register(multi, {}, 'other:x')).toBe(false);
    expect(await app.plugins.register(multi, {}, 'multi:')).toBe(false);
    expect(await app.plugins.register(makePlugin('victim', state), {})).toBe(true);
    expect(await app.plugins.register(multi, {}, 'multi:x')).toBe(true);
    expect(app.plugins.getStatus().map(s => [s.instanceId, s.name])).toEqual([
      ['victim', 'victim'],
      ['multi:x', 'multi'],
    ]);
  });

  it('optional 依赖不级联 reload：下游每次查询拿到当前提供者', async () => {
    const { app } = makeApp();
    const eventsLog: string[] = [];
    let svc!: ServiceSelection<{ ok: boolean; tag?: string }>;

    await app.plugin(
      definePlugin({
        name: 'svc-provider',
        uses: { provide, config },
        apply({ provide, config }) {
          const tag = typeof config.use.tag === 'string' ? config.use.tag : 'v1';
          provide.use(mysvc, { ok: true, tag });
          eventsLog.push(`provider:apply:${tag}`);
        },
      }),
      { tag: 'v1' },
    );
    await app.plugin(
      definePlugin({
        name: 'svc-consumer',
        uses: { lifecycle, mysvc: optional(mysvc) },
        apply({ lifecycle, mysvc }) {
          svc = mysvc;
          eventsLog.push('consumer:apply');
          lifecycle.use.onDispose(() => {
            eventsLog.push('consumer:dispose');
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('svc-consumer')?.state).toBe('active');
    expect(svc.use.tag).toBe('v1');

    await app.plugins.reload('svc-provider', { config: { tag: 'v2' } });
    await pluginsSettled(app);

    expect(eventsLog).not.toContain('consumer:dispose');
    expect(svc.use.tag).toBe('v2');
  });

  it('停机时消费者先关、提供者后关', async () => {
    const { app } = makeApp();
    const order: string[] = [];
    await app.plugin(
      definePlugin({
        name: 'svc-A',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(serviceA, { ping: () => 'pong' });
          lifecycle.use.onDispose(() => {
            order.push('svc-A.dispose');
          });
        },
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'cons-B',
        uses: { lifecycle, serviceA },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            order.push('cons-B.dispose');
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('cons-B')?.state).toBe('active');

    await app.stop();
    expect(order).toEqual(['cons-B.dispose', 'svc-A.dispose']);
    expect(await app.plugins.reload('svc-A'), '停机后拒绝重建').toBe(false);
  });

  it('停机：拆卸引起的服务变更不另拆消费者', async () => {
    const { app } = makeApp();
    const log: string[] = [];
    await app.plugin(
      definePlugin({
        name: 'p-svc',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(shutdownSvc, {});
          lifecycle.use.onDispose(() => {
            log.push('p-svc.dispose');
          });
        },
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'c-svc',
        uses: { lifecycle, s: optional(shutdownSvc) },
        apply({ lifecycle }) {
          log.push('c-svc.apply');
          lifecycle.use.onDispose(() => {
            log.push('c-svc.dispose');
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('c-svc')?.state).toBe('active');

    await app.stop();
    // optional 消费者不因提供者撤回服务被另外拿下一次，只随停机清理一次；optional 依赖不排关闭先后
    expect(log.filter(e => e === 'c-svc.dispose')).toHaveLength(1);
    expect(log.filter(e => e === 'p-svc.dispose')).toHaveLength(1);
  });
});

describe('激活归因与级联', () => {
  it('旁观插件的 plugins.watch 回调抛错，不把刚激活成功的插件打成 error', async () => {
    const { app, state } = makeApp();
    await app.plugin(
      definePlugin({
        name: 'observer',
        uses: { plugins: pluginsService },
        apply({ plugins }) {
          plugins.use.watch(() => {
            throw new Error('旁观者爆炸');
          });
        },
      }),
    );
    await app.plugin(makePlugin('victim', state));
    await pluginsSettled(app);

    const victim = app.plugins.getPlugin('victim');
    expect(victim?.state).toBe('active');
    expect(victim?.error).toBeUndefined();
  });

  it('unload 提供者后，依赖它的下游级联转 pending', async () => {
    const { app, state } = makeApp();
    await app.plugin(
      definePlugin({
        name: 'provider',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(mysvc, { ok: true });
          state.applied.push('provider');
          lifecycle.use.onDispose(() => {
            state.disposed.push('provider');
          });
        },
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'consumer',
        uses: { lifecycle, mysvc },
        apply({ lifecycle }) {
          state.applied.push('consumer');
          lifecycle.use.onDispose(() => {
            state.disposed.push('consumer');
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('consumer')?.state).toBe('active');

    await app.plugins.unload('provider');
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('pending');
    expect(state.disposed).toContain('consumer');
  });
});

// 配置热重载编排（watch → diff → reload）属宿主层，测试在 test/runtime/config-sync.test.ts。

describe('异步 dispose 编排（reload/unload 等待落盘）', () => {
  const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

  it('reload：异步 onDispose flush 完成先于重激活', async () => {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    const timeline: string[] = [];
    let flushed = false;
    await app.plugin(
      definePlugin({
        name: 'flusher',
        uses: { lifecycle },
        apply({ lifecycle }) {
          timeline.push(`apply(flushed=${flushed})`);
          lifecycle.use.onDispose(async () => {
            await sleep(15);
            flushed = true;
            timeline.push('flush-done');
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('flusher')?.state).toBe('active');
    await app.plugins.reload('flusher');
    expect(timeline).toEqual(['apply(flushed=false)', 'flush-done', 'apply(flushed=true)']);
  });

  it('unload：等待异步清理完成后才宣告卸载', async () => {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    let persisted = false;
    await app.plugin(
      definePlugin({
        name: 'persister',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(async () => {
            await sleep(10);
            persisted = true;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('persister')?.state).toBe('active');
    await app.plugins.unload('persister');
    expect(persisted).toBe(true);
  });

  it('stop：根激活的异步清理在 stop() 返回前完成', async () => {
    const app = new App({ logLevel: 'error' });
    apps.push(app);
    let rootCleaned = false;
    app.bind({ lifecycle }).lifecycle.use.onDispose(async () => {
      await sleep(10);
      rootCleaned = true;
    });
    await app.stop();
    expect(rootCleaned).toBe(true);
  });
});

describe('管理动作的 info 日志记在目标写下的那一刻', () => {
  it('停用还在关的时候又启用：日志的先后就是目标改动的先后；卸载的那一行不等它关完', async () => {
    const lines: string[] = [];
    const logger: Logger = {
      debug() {},
      info: (message: string) => void lines.push(message),
      warn() {},
      error() {},
      child: () => logger,
    };
    const app = new App({ logger });
    apps.push(app);
    const hold = deferred();
    await app.plugin(
      definePlugin({
        name: 'x',
        uses: { lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => hold.promise),
      }),
    );
    const admin = () => lines.filter(line => /插件已(启用|禁用|卸载)/.test(line));

    const disabling = app.plugins.disable('x');
    const enabling = app.plugins.enable('x');
    const unloading = app.plugins.unload('x');
    await new Promise<void>(resolve => setImmediate(resolve));
    // 清理还卡着：三行都已记下，先后与目标改动的先后相同
    expect([admin(), app.plugins.getPlugin('x')?.state]).toEqual([
      ['插件已禁用: x', '插件已启用: x', '插件已卸载: x'],
      'deactivating',
    ]);
    hold.resolve();
    expect(await Promise.all([disabling, enabling, unloading])).toEqual([true, true, true]);
    expect(app.plugins.getPlugin('x')).toBeUndefined();
  });
});

describe('初始化途中被定下要关', () => {
  it('apply 之后照常返回：不记「插件已激活」，去向归定下它的那个动作', async () => {
    const lines: string[] = [];
    const logger: Logger = {
      debug() {},
      info: (message: string) => void lines.push(message),
      warn() {},
      error() {},
      child: () => logger,
    };
    const app = new App({ logger });
    apps.push(app);
    const entered = deferred();
    const gate = deferred();
    const registering = app.plugin(
      definePlugin({
        name: 'x',
        apply() {
          entered.resolve();
          return gate.promise;
        },
      }),
    );
    await entered.promise;
    const disabling = app.plugins.disable('x');
    gate.resolve();
    await Promise.all([registering, disabling]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect([lines, app.plugins.getPlugin('x')?.state]).toEqual([['插件已注册: x', '插件已禁用: x'], 'disabled']);
  });
});
