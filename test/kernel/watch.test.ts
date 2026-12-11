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
import { Resources } from '../../packages/kernel/src/infrastructure/resources.js';
import { ActivationHost } from '../../packages/kernel/src/orchestration/activation-host.js';
import { PluginManager } from '../../packages/kernel/src/orchestration/plugin.js';
import { ServiceContainer } from '../../packages/kernel/src/primitives/services.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { reporterTo, reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// watch：「可能变了，请重读」的订阅。选择层的 caps.xxx.watch 看一个服务的提供者与选择，plugins.watch 看插件状态，
// 两处同一套规则：
//   - 登记时不调；每次变化在下一个微任务里调一次，期间的多次变化合并成一次；
//   - 已退订的、订阅方已被定下要关的不调；抛错与拒绝只记在订阅方名下；
//   - 被定下要关之后登记拒收，同一次激活只告警一条；订阅随这次激活撤回。
// ════════════════════════════════════════════════════════════

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const microtask = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

/**
 * 一个 Kernel 与它的 warn 记录。构造 Kernel 时宿主的根登记内置服务，排下了一次评估；调用方 await 本函数时让出执行，这次评估在这期间先做完，
 * 之后登记的订阅才不会收到这一次的通知
 */
async function world() {
  const warns: string[] = [];
  const scoped = (scope: string): Logger => ({
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warns.push(`[${scope}] ${args.map(String).join(' ')}`),
    error() {},
    child: name => scoped(`${scope}:${name}`),
  });
  const app = new Kernel({ report: reportTo(scoped('aalis')) });
  apps.push(app);
  return { app, warns };
}

const model = defineService<{ tag: string }>('watch-test:model');
const other = defineService<{ tag: string }>('watch-test:other');

/** 提供 model 的插件 */
const provider = (name: string) =>
  definePlugin({
    name,
    uses: { provide },
    apply({ provide }) {
      provide.use(model, { tag: name });
    },
  });

describe('选择层的 watch', () => {
  it('提供者上线、下线、偏好切换都通知；登记时不调，回调里读到变化后的名单（规则 11）', async () => {
    const { app } = await world();
    const seen: string[][] = [];
    await app.plugins.register(
      definePlugin({
        name: 'watcher',
        uses: { model: optional(model) },
        apply: ({ model }) => void model.watch(() => void seen.push(model.list().map(entry => entry.id))),
      }),
    );
    await tick();
    expect(seen, '登记时不调').toEqual([]);

    await app.plugins.register(provider('p1'));
    await tick();
    expect(seen).toEqual([['p1']]);

    await app.plugins.register(provider('p2'));
    await tick();
    expect(seen.at(-1)).toEqual(['p1', 'p2']);

    const before = seen.length;
    app.bind({ services }).services.use.prefer(model, 'p2');
    await tick();
    expect(seen.length).toBe(before + 1);
    expect(seen.at(-1)).toEqual(['p2', 'p1']);

    await app.plugins.unload('p2');
    await tick();
    expect(seen.at(-1)).toEqual(['p1']);
  });

  it('不在变更方的调用栈上调，同一个同步段里的多次变化合并成一次（规则 11）', async () => {
    const { app } = await world();
    let calls = 0;
    const host = app.bind({ provide, model: optional(model) });
    host.model.watch(() => void calls++);
    const off1 = host.provide.use(model, { tag: 'a' }, { entryId: 'a' });
    const off2 = host.provide.use(model, { tag: 'b' }, { entryId: 'b' });
    off1();
    expect(calls, '变更方的调用栈上不调').toBe(0);
    await microtask();
    expect(calls).toBe(1);
    off2();
    await microtask();
    expect(calls).toBe(2);
  });

  it('只通知这个服务的变化（规则 11）', async () => {
    const { app } = await world();
    let calls = 0;
    const host = app.bind({ provide, model: optional(model) });
    host.model.watch(() => void calls++);
    host.provide.use(other, { tag: 'x' });
    await microtask();
    expect(calls).toBe(0);
  });

  it('退订之后不调，排上之后才退订的也不调（规则 11）', async () => {
    const { app } = await world();
    const log: string[] = [];
    const host = app.bind({ provide, model: optional(model) });
    const offEarly = host.model.watch(() => void log.push('早退订'));
    const offQueued = host.model.watch(() => void log.push('排上后退订'));
    host.model.watch(() => void log.push('留着'));
    offEarly();
    host.provide.use(model, { tag: 'a' });
    offQueued();
    await microtask();
    expect(log).toEqual(['留着']);
    offQueued();
  });

  it('同一个函数登记两次各算一条（规则 11）', async () => {
    const { app } = await world();
    let calls = 0;
    const fn = () => void calls++;
    const host = app.bind({ provide, model: optional(model) });
    host.model.watch(fn);
    host.model.watch(fn)();
    host.provide.use(model, { tag: 'a' });
    await microtask();
    expect(calls).toBe(1);
  });

  it('订阅方被定下要关之后不调：开始关之前的变化、关完之后的变化都不通知（规则 11）', async () => {
    const { app } = await world();
    let calls = 0;
    const held = defineService<object>('watch-test:held');
    await app.plugins.register(
      definePlugin({
        name: 'watcher',
        uses: { provide, model: optional(model) },
        apply(caps) {
          caps.model.watch(() => void calls++);
          caps.provide.use(held, {});
        },
      }),
    );
    // required watcher 所发布服务的插件卡在清理里：watcher 被定下要关之后一直等它关完，这段时间还没开始关
    const entered = deferred();
    const gate = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'user',
        uses: { held, lifecycle },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(() => {
            entered.resolve();
            return gate.promise;
          }),
      }),
    );
    // 宿主的订阅登记在 watcher 之后：它的回调被调时，同一次变更给 watcher 排下的那一次已经轮过
    const host = app.bind({ provide, model: optional(model) });
    let heard = deferred();
    host.model.watch(() => heard.resolve());
    const change = async (tag: string) => {
      heard = deferred();
      host.provide.use(model, { tag }, { entryId: tag });
      await heard.promise;
    };
    await change('before');
    expect(calls, '定下之前照常通知').toBe(1);

    const disabling = app.plugins.disable('watcher');
    await entered.promise;
    expect(app.plugins.getPlugin('watcher')?.state).toBe('deactivating');
    await change('decided');
    gate.resolve();
    await disabling;
    await change('after-close');
    expect(calls).toBe(1);
  });

  it('回调抛错或拒绝：只记在订阅方名下，别的订阅者照常收到（规则 4）', async () => {
    const { app, warns } = await world();
    let good = 0;
    await Promise.all([
      app.plugins.register(
        definePlugin({
          name: 'bad',
          uses: { model: optional(model) },
          apply({ model }) {
            model.watch(() => {
              throw new Error('同步抛');
            });
            model.watch(async () => {
              throw new Error('异步拒');
            });
          },
        }),
      ),
      app.plugins.register(
        definePlugin({
          name: 'good',
          uses: { model: optional(model) },
          apply: ({ model }) => void model.watch(() => void good++),
        }),
      ),
    ]);
    app.bind({ provide }).provide.use(model, { tag: 'a' });
    await tick();
    expect(good).toBe(1);
    expect(warns).toEqual([
      '[aalis:bad] Resources "bad": watch-test:model 的 watch 回调抛错，已忽略: Error: 同步抛',
      '[aalis:bad] Resources "bad": watch-test:model 的 watch 回调抛错，已忽略: Error: 异步拒',
    ]);
  });

  it('激活被定下要关之后登记：拒收，同一次激活只告警一条（规则 2）', async () => {
    const { app, warns } = await world();
    let calls = 0;
    let selection!: { watch(fn: () => void): () => void };
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { model: optional(model) },
        apply: ({ model }) => {
          selection = model;
        },
      }),
    );
    await app.plugins.disable('p');
    // 拒收时交回的退订是空操作
    selection.watch(() => void calls++)();
    selection.watch(() => void calls++);
    // 宿主的订阅登记在后：它的回调被调时，排在它前面的那些已经轮过
    const host = app.bind({ provide, model: optional(model) });
    const heard = deferred();
    host.model.watch(() => heard.resolve());
    host.provide.use(model, { tag: 'a' });
    await heard.promise;
    expect(calls).toBe(0);
    // 同一次激活被拒的登记只记头一条
    expect(warns).toEqual(['[aalis:p] 激活 "p" 正在关，不再收新的登记（头一条被拒的是 watch-test:model 的 watch）']);
  });
});

describe('plugins.watch', () => {
  it('注册、停用、启用、重启、卸载、激活失败之后都通知，最后一次读到动作落定后的状态；登记时不调（规则 18）', async () => {
    const { app } = await world();
    const seen: string[] = [];
    app.plugins.watch(
      () =>
        void seen.push(
          app.plugins
            .getStatus()
            .map(p => `${p.instanceId}=${p.state}`)
            .join(','),
        ),
    );
    /** 上次取过之后通知过几次不定（每次评估做完一次），至少一次；交回最后一次读到的 */
    const latest = () => {
      const got = seen.splice(0);
      expect(got.length).toBeGreaterThan(0);
      return got.at(-1);
    };
    await tick();
    expect(seen, '登记时不调').toEqual([]);

    await app.plugins.register(definePlugin({ name: 'a', apply() {} }));
    await tick();
    expect(latest()).toBe('a=active');

    await app.plugins.disable('a');
    await tick();
    expect(latest()).toBe('a=disabled');

    await app.plugins.enable('a');
    await tick();
    expect(latest()).toBe('a=active');

    await app.plugins.reload('a');
    await tick();
    expect(latest()).toBe('a=active');

    await app.plugins.register(
      definePlugin({
        name: 'broken',
        apply() {
          throw new Error('apply 失败');
        },
      }),
    );
    await tick();
    expect(latest()).toBe('a=active,broken=error');

    await app.plugins.unload('a');
    await tick();
    expect(latest()).toBe('broken=error');

    // 没在跑的条目卸载时没有激活要关，照样通知
    await app.plugins.unload('broken');
    await tick();
    expect(latest()).toBe('');
  });

  it('只登记禁用条目：名单多了一行照样通知；被拒的登记不通知（规则 15、18）', async () => {
    const { app } = await world();
    const seen: string[] = [];
    app.plugins.watch(
      () =>
        void seen.push(
          app.plugins
            .getStatus()
            .map(p => `${p.instanceId}=${p.state}`)
            .join(','),
        ),
    );
    expect(await app.plugins.register(definePlugin({ name: 'off', apply() {} }), undefined, { disabled: true })).toBe(
      true,
    );
    await tick();
    expect(seen).toEqual(['off=disabled']);
    // 登记被拒（重名）：名单没变，不通知
    expect(app.plugins.register(definePlugin({ name: 'off', apply() {} }), undefined, { disabled: true })).toBe(false);
    await tick();
    expect(seen).toEqual(['off=disabled']);
  });

  it('插件经 uses 声明的 plugins 服务登记：自己起来的那次评估里订阅已在，之后的变化照常通知，订阅方开始关闭后不调（规则 18）', async () => {
    const { app } = await world();
    const log: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'observer',
        uses: { plugins: pluginsService },
        apply: ({ plugins }) =>
          void plugins.use.watch(
            () =>
              void log.push(
                plugins.use
                  .getStatus()
                  .map(p => `${p.instanceId}=${p.state}`)
                  .join(','),
              ),
          ),
      }),
    );
    await tick();
    expect(log.length).toBeGreaterThan(0);
    expect(log.splice(0).at(-1)).toBe('observer=active');

    await app.plugins.register(definePlugin({ name: 'x', apply() {} }));
    await tick();
    expect(log.length).toBeGreaterThan(0);
    expect(log.splice(0).at(-1)).toBe('observer=active,x=active');

    await app.plugins.disable('observer');
    await app.plugins.unload('x');
    await tick();
    expect(log).toEqual([]);
  });

  it('停机开始之后不通知（规则 18）', async () => {
    const { app } = await world();
    let calls = 0;
    await app.plugins.register(definePlugin({ name: 'a', apply() {} }));
    app.plugins.watch(() => void calls++);
    await app.stop();
    await tick();
    expect(calls).toBe(0);
  });

  it('停机时还有插件在初始化：它落定时也不通知（规则 18）', async () => {
    const { app } = await world();
    const seen: string[] = [];
    let stopping = false;
    app.plugins.watch(() => void seen.push(stopping ? '停机之后' : '停机之前'));
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    void app.plugins.register(definePlugin({ name: 'slow', apply: () => gate }));
    await tick();
    stopping = true;
    const stopped = app.stop();
    release();
    await stopped;
    await tick();
    expect(seen).not.toContain('停机之后');
  });

  it('退订之后不调（规则 18）', async () => {
    const { app } = await world();
    let calls = 0;
    const off = app.plugins.watch(() => void calls++);
    off();
    await app.plugins.register(definePlugin({ name: 'a', apply() {} }));
    await tick();
    expect(calls).toBe(0);
    off();
  });

  it('回调抛错：宿主经 app.plugins 登记的记在根名下，插件登记的记在插件名下（规则 4）', async () => {
    const { app, warns } = await world();
    app.plugins.watch(() => {
      throw new Error('宿主的回调');
    });
    await app.plugins.register(
      definePlugin({
        name: 'observer',
        uses: { plugins: pluginsService },
        apply: ({ plugins }) =>
          void plugins.use.watch(() => {
            throw new Error('插件的回调');
          }),
      }),
    );
    await tick();
    // 每次评估做完各通知一次，同一条告警可能记几遍
    expect([...new Set(warns)]).toEqual([
      '[aalis] Resources "root": plugins 的 watch 回调抛错，已忽略: Error: 宿主的回调',
      '[aalis:observer] Resources "observer": plugins 的 watch 回调抛错，已忽略: Error: 插件的回调',
    ]);
  });

  it('激活被定下要关之后登记：拒收，同一次激活只告警一条（规则 2）', async () => {
    const { app, warns } = await world();
    let calls = 0;
    let handle!: { watch(fn: () => void): () => void };
    await app.plugins.register(
      definePlugin({
        name: 'observer',
        uses: { plugins: pluginsService },
        apply: ({ plugins }) => {
          handle = plugins.use;
        },
      }),
    );
    await app.plugins.disable('observer');
    handle.watch(() => void calls++);
    handle.watch(() => void calls++);
    // 宿主的订阅登记在后：它的回调被调时，排在它前面的那些已经轮过
    const heard = deferred();
    app.plugins.watch(() => heard.resolve());
    await app.plugins.register(definePlugin({ name: 'x', apply() {} }));
    await heard.promise;
    expect(calls).toBe(0);
    // 同一次激活被拒的登记只记头一条
    expect(warns).toEqual([
      '[aalis:observer] 激活 "observer" 正在关，不再收新的登记（头一条被拒的是 plugins 的 watch）',
    ]);
  });
});

describe('订阅的摘除', () => {
  const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
  /** 记下挂上与摘下的变更来源 */
  function source() {
    const hooked = new Set<() => void>();
    const hook = (poke: () => void) => {
      hooked.add(poke);
      return () => hooked.delete(poke);
    };
    return { hooked, hook };
  }

  it('退订把订阅从来源上摘掉，重复退订无害', () => {
    const resources = new Resources('r', reporterTo(quiet), { afterCut: () => undefined, afterCleanup: () => {} });
    const { hooked, hook } = source();
    const off = resources.watch('x', hook, () => {});
    expect(hooked.size).toBe(1);
    off();
    expect(hooked.size).toBe(0);
    off();
    expect(hooked.size).toBe(0);
  });

  it('没退订的订阅在关闭的撤回段摘掉', async () => {
    const resources = new Resources('r', reporterTo(quiet), { afterCut: () => undefined, afterCleanup: () => {} });
    const { hooked, hook } = source();
    resources.watch('x', hook, () => {});
    await resources.close();
    expect(hooked.size).toBe(0);
  });

  it('plugins.watch 交出的来源：摘掉之后评估做完不再通知它', async () => {
    const manager = new PluginManager(new ActivationHost(new ServiceContainer(), reportTo(quiet)), reportTo(quiet));
    let pokes = 0;
    let unhook = (): unknown => undefined;
    // 订阅方的替身：只接下来源，自己挂一个计数的通知
    const subscriber = {
      resources: {
        watch: (_what: string, hook: (poke: () => void) => () => unknown) => {
          unhook = hook(() => void pokes++);
          return () => undefined;
        },
      },
    };
    manager.watch(() => undefined, subscriber as never);
    await manager.register(definePlugin({ name: 'watch-unhook-a', apply() {} }));
    const before = pokes;
    expect(before).toBeGreaterThan(0);
    unhook();
    await manager.register(definePlugin({ name: 'watch-unhook-b', apply() {} }));
    expect(pokes).toBe(before);
  });
});
