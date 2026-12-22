import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  type LifecycleCap,
  lifecycle,
  type PluginStatusEntry,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { faultsIn, recordSignals } from '../helpers/signals.js';

// ════════════════════════════════════════════════════════════
// 激活没有时限，但可以被拿下：
// - apply 不返回的激活一直在初始化，只挡住必需它的插件，它的登记一直等到它被拿下；内核不设时限。
// - lifecycle.signal：还在初始化的激活在被定下要关的那一刻 abort，已激活的在开始关的那一刻 abort；
//   停用 / 卸载 / 重启 / 停机撞上仍在初始化的插件，abort 后等它的 apply 落定，
//   旧实例关完之前同一 id 不启动新实例。
// 「还没发生」的检查在某个回调已被调用之后、再让出一轮宏任务时做；真实定时器只用来给等待设上限，或在插件里模拟要花时间的工作。
// ════════════════════════════════════════════════════════════

const apps: Kernel[] = [];
const releases: Array<() => void> = [];
/** 放行全部待放行的 Promise */
function releaseAll(): void {
  for (const release of releases.splice(0)) release();
}
afterEach(async () => {
  releaseAll();
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 在 ms 内落定则交回结果，否则抛错 */
async function within<T>(promise: false | Promise<T>, ms: number, what: string): Promise<false | T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${ms}ms 内未落定: ${what}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 一个放行之前不落定的 Promise：用例里按需 releaseAll，测试结束时统一放行 */
function hang(): Promise<void> {
  const gate = deferred();
  releases.push(gate.resolve);
  return gate.promise;
}

/** 等 abort 才拒绝的 apply 主体：响应取消的长任务 */
function untilAborted(life: LifecycleCap): Promise<never> {
  return new Promise((_, reject) => life.signal.addEventListener('abort', () => reject(life.signal.reason)));
}

function world() {
  const { report, signals } = recordSignals();
  const app = new Kernel({ report });
  apps.push(app);
  const host = app.bind({ lifecycle, services });
  const status = (id: string): PluginStatusEntry | undefined =>
    app.plugins.getStatus().find(entry => entry.instanceId === id);
  return { app, host, signals, status };
}

describe('激活没有时限（规则 3、6、15、17）', () => {
  it('apply 不返回、也不响应取消：别的插件照常激活，它的登记一直等；停用它时登记返回，停用本身等到 apply 落定才返回', async () => {
    vi.useFakeTimers();
    try {
      const w = world();
      const gate = deferred();
      releases.push(gate.resolve);
      const applied: string[] = [];
      const settled: string[] = [];
      const stuck = w.app.plugins.register(definePlugin({ name: 'stuck', apply: () => gate.promise }));
      void accepted(stuck).then(() => void settled.push('register stuck'));
      const other = w.app.plugins.register(definePlugin({ name: 'other', apply: () => void applied.push('other') }));
      void accepted(other).then(() => void settled.push('register other'));

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect({
        settled,
        applied,
        stuck: w.status('stuck')?.state,
        other: w.status('other')?.state,
        faults: faultsIn(w.signals),
      }).toEqual({ settled: ['register other'], applied: ['other'], stuck: 'activating', other: 'active', faults: [] });

      const disabled = w.app.plugins.disable('stuck');
      void accepted(disabled).then(() => void settled.push('disable'));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      // 开始关之后要等自己的 apply 落定才清理：一直是 deactivating，等的是自己（waitingFor 为空）
      expect({
        settled,
        applied,
        stuck: w.status('stuck')?.state,
        waitingFor: w.status('stuck')?.waitingFor,
        other: w.status('other')?.state,
        faults: faultsIn(w.signals),
      }).toEqual({
        settled: ['register other', 'register stuck'],
        applied: ['other'],
        stuck: 'deactivating',
        waitingFor: [],
        other: 'active',
        faults: [],
      });
      expect([await stuck, await other]).toEqual([true, true]);

      gate.resolve();
      expect(await disabled).toBe(true);
      expect(w.status('stuck')?.state).toBe('disabled');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('lifecycle.signal 的时机', () => {
  it('开始关的那一刻才 abort：消费者先关时提供者的 signal 未断，各自 onDispose 里自己的已断；reason 是 AbortError（规则 2、13）', async () => {
    const w = world();
    const svc = defineService<object>('zz-signal-svc');
    const seen: string[] = [];
    let providerLife!: LifecycleCap;
    await w.app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          providerLife = lifecycle.use;
          provide.use(svc, {});
          lifecycle.use.onDispose(() => void seen.push(`provider: 自己=${lifecycle.use.signal.aborted}`));
        },
      }),
    );
    await w.app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { svc, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(
            () =>
              void seen.push(`consumer: 自己=${lifecycle.use.signal.aborted} 提供者=${providerLife.signal.aborted}`),
          );
        },
      }),
    );
    const stopping = w.app.stop();
    // stop() 的同步段里两个都已被定下要关；提供者等消费者关完才开始关，此刻还没开始
    expect(providerLife.signal.aborted, '已激活的插件不在被定下要关时断').toBe(false);
    await stopping;
    expect(seen).toEqual(['consumer: 自己=true 提供者=false', 'provider: 自己=true']);
    const reason = providerLife.signal.reason as DOMException;
    expect(reason).toBeInstanceOf(DOMException);
    expect(reason.name).toBe('AbortError');
    expect(reason).toMatchObject({ message: 'activation-closing', instance: 'provider' });
  });

  it.each([
    ['断开之前就读过', true],
    ['断开之后才头一次读', false],
  ])('初始化途中被停用，信号%s：原因都是停用的那一刻造的，调用栈里有停用它的那一处；每次读到的是同一个信号（规则 2）', async (_label, early) => {
    const w = world();
    const gate = deferred();
    let life!: LifecycleCap;
    let before: AbortSignal | undefined;
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          life = lifecycle.use;
          if (early) before = life.signal;
          return gate.promise;
        },
      }),
    );
    await macrotask();
    const takeDown = () => w.app.plugins.disable('p');
    const disabling = takeDown();
    const { signal } = life;
    if (early) expect(signal).toBe(before);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toMatchObject({ name: 'AbortError', message: 'activation-closing', instance: 'p' });
    expect(signal.reason.stack).toContain('takeDown');
    expect(life.signal).toBe(signal);
    gate.resolve();
    await Promise.all([registering, disabling]);
  });

  it.each([
    'unload',
    'disable',
    'reload',
    'stop',
  ] as const)('还在初始化的激活在 %s 把它定下要关时当场 abort：调用一返回 apply 就看得到（规则 2、15、16）', async action => {
    const w = world();
    const entered = deferred();
    let life!: LifecycleCap;
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'inflight',
        uses: { lifecycle },
        async apply({ lifecycle }) {
          if (life) return; // reload 发起的第二轮直接完成
          life = lifecycle.use;
          entered.resolve();
          await untilAborted(lifecycle.use);
        },
      }),
    );
    await entered.promise;
    expect(life.signal.aborted).toBe(false);
    const managing = action === 'stop' ? w.app.stop() : w.app.plugins[action]('inflight');
    expect(life.signal.aborted).toBe(true);
    await within(Promise.all([registering, managing]), 2000, action);
  });

  it('apply 同步返回之后、内核记下它成功之前被定下要关：仍算还在初始化，信号在定下的那一刻断开（规则 2）', async () => {
    const w = world();
    const seen: unknown[] = [];
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'returned',
        uses: { lifecycle },
        apply({ lifecycle }) {
          // 排在内核接着往下走之前：轮到它时 apply 已经返回，内核还没记下成功
          queueMicrotask(() => {
            seen.push(w.status('returned')?.state);
            void w.app.plugins.disable('returned');
            seen.push(lifecycle.use.signal.aborted);
          });
        },
      }),
    );
    await within(registering, 2000, 'register');
    expect(seen).toEqual(['activating', true]);
  });

  it('激活关闭之后，内核不在它的取消信号上留监听', async () => {
    const w = world();
    let signal!: AbortSignal;
    await w.app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        async apply({ lifecycle }) {
          signal = lifecycle.use.signal;
          await null;
        },
      }),
    );
    await w.app.plugins.disable('p');
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it('停机先把全部激活定下要关再 abort：还在初始化的那个激活的监听器里替已激活的插件登记服务，被拒（规则 2、16）', async () => {
    const w = world();
    const late = defineService<object>('zz-signal-late');
    let provideAsActive!: (descriptor: typeof late, instance: object) => () => void;
    await w.app.plugins.register(
      definePlugin({
        name: 'active',
        uses: { provide },
        apply(caps) {
          provideAsActive = caps.provide.use;
        },
      }),
    );
    const entered = deferred();
    let accepted: boolean | undefined;
    void w.app.plugins.register(
      definePlugin({
        name: 'inflight',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.signal.addEventListener('abort', () => {
            provideAsActive(late, {});
            accepted = w.host.services.use.get(late) !== undefined;
          });
          entered.resolve();
          return hang();
        },
      }),
    );
    await entered.promise;
    const stopping = w.app.stop();
    expect(accepted, '监听器执行时已激活的那个也已被定下要关').toBe(false);
    expect(w.signals).toContainEqual({
      code: 'registration-refused',
      instance: 'active',
      kind: 'provide',
      service: 'zz-signal-late',
    });
    // 停机等这次 apply 落定
    releaseAll();
    await within(stopping, 2000, 'stop');
  });
});

describe('旧实例关完之前不启动新实例（规则 6、15、17）', () => {
  it('清理没落定：连着两次 reload 都等同一次关闭，关完后只重新激活一次', async () => {
    const w = world();
    const slowStop = deferred();
    releases.push(slowStop.resolve);
    const cleaning = deferred();
    let applies = 0;
    await w.app.plugins.register(
      definePlugin({
        name: 'slowstop',
        uses: { lifecycle },
        apply({ lifecycle }) {
          if (++applies === 1)
            lifecycle.use.onDispose(() => {
              cleaning.resolve();
              return slowStop.promise;
            });
        },
      }),
    );
    let reloaded = false;
    const reloading = Promise.all([w.app.plugins.reload('slowstop'), w.app.plugins.reload('slowstop')]);
    void reloading.then(() => {
      reloaded = true;
    });
    await cleaning.promise;
    await macrotask();
    expect({ reloaded, applies, state: w.status('slowstop')?.state, faults: faultsIn(w.signals) }).toEqual({
      reloaded: false,
      applies: 1,
      state: 'deactivating',
      faults: [],
    });
    slowStop.resolve();
    expect(await within(reloading, 2000, 'reload')).toEqual([true, true]);
    await pluginsSettled(w.app);
    expect({ applies, state: w.status('slowstop')?.state }).toEqual({ applies: 2, state: 'active' });
  });

  it.each([
    'reload',
    'unload',
  ] as const)('初始化失败、还在关：%s 等它关完，旧实例关完之前不启动同 id 新实例', async action => {
    const w = world();
    const cleaning = deferred();
    const release = deferred();
    let applies = 0;
    let live = 0;
    let overlapped = false;
    const def = definePlugin({
      name: 'slowfail',
      uses: { lifecycle },
      async apply({ lifecycle }) {
        if (live > 0) overlapped = true;
        live++;
        if (++applies > 1) return;
        lifecycle.use.onDispose(() => void live--);
        // 后登记的先跑：清理停在还没放行的 Promise 上，live 还没减
        lifecycle.use.onDispose(() => {
          cleaning.resolve();
          return release.promise;
        });
        throw new Error('激活失败');
      },
    });
    const registering = w.app.plugins.register(def);
    await cleaning.promise;
    const acting = w.app.plugins[action]('slowfail');
    let acted = false;
    void accepted(acting).then(() => {
      acted = true;
    });
    // 让出一轮宏任务：动作不等它关完的话此刻已经返回，不等旧实例关完就起新实例的话新实例已经在跑
    await macrotask();
    expect(acted, '还没关完，动作不返回').toBe(false);
    expect(w.status('slowfail')?.state).toBe('deactivating');
    release.resolve();
    expect(await acting).toBe(true);
    await registering;
    if (action === 'unload') expect(await w.app.plugins.register(def)).toBe(true);
    await pluginsSettled(w.app);
    expect(w.status('slowfail')?.state, '旧实例关完后重新激活').toBe('active');
    expect(applies).toBe(2);
    expect(overlapped, '新实例启动时旧实例的清理还没执行完毕').toBe(false);
  });
});

describe('停用 / 卸载 / 重启 / 停机撞上仍在初始化的插件', () => {
  it.each([
    'disable',
    'unload',
    'reload',
  ] as const)('apply 响应 signal：%s 很快落定，不报故障（规则 2、7、15）', async action => {
    const w = world();
    const entered = deferred();
    let applies = 0;
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'responsive',
        uses: { lifecycle },
        async apply({ lifecycle }) {
          if (++applies > 1) return;
          entered.resolve();
          await untilAborted(lifecycle.use);
        },
      }),
    );
    await entered.promise;
    const started = Date.now();
    expect(await w.app.plugins[action]('responsive')).toBe(true);
    await registering;
    expect(Date.now() - started).toBeLessThan(1000);
    expect(faultsIn(w.signals)).toEqual([]);
    if (action === 'disable') expect(w.status('responsive')?.state).toBe('disabled');
    if (action === 'unload') expect(w.status('responsive')).toBeUndefined();
    if (action === 'reload') {
      expect(w.status('responsive')?.state).toBe('active');
      expect(applies).toBe(2);
    }
  });

  it('apply 不响应 signal：reload 一直等到 apply 落定，期间显示 deactivating、等的是自己，不启动新实例（规则 3、6、15、17）', async () => {
    const w = world();
    const zombie = deferred();
    releases.push(zombie.resolve);
    const entered = deferred();
    let applies = 0;
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'deaf',
        apply() {
          if (++applies > 1) return undefined;
          entered.resolve();
          return zombie.promise;
        },
      }),
    );
    await entered.promise;
    let reloaded = false;
    const reloading = accepted(w.app.plugins.reload('deaf')).then(result => {
      reloaded = true;
      return result;
    });
    await within(registering, 2000, 'register');
    await macrotask();
    expect({
      reloaded,
      applies,
      state: w.status('deaf')?.state,
      waitingFor: w.status('deaf')?.waitingFor,
      faults: faultsIn(w.signals),
    }).toEqual({
      reloaded: false,
      applies: 1,
      state: 'deactivating',
      waitingFor: [],
      faults: [],
    });
    zombie.resolve();
    expect(await within(reloading, 2000, 'reload')).toBe(true);
    expect({ applies, state: w.status('deaf')?.state }).toEqual({ applies: 2, state: 'active' });
  });

  it('还在初始化的激活被停机拿下：登记不陪着等 apply，stop 等到 apply 落定才返回（规则 3、14、15、16）', async () => {
    const w = world();
    const entered = deferred();
    const stopping: string[] = [];
    w.host.lifecycle.use.onDispose(() => void stopping.push('根清理'));
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'deaf',
        apply() {
          entered.resolve();
          return hang();
        },
      }),
    );
    await entered.promise;
    let stopped = false;
    const stop = w.app.stop().then(() => {
      stopped = true;
    });
    await within(registering, 1000, 'register');
    await macrotask();
    expect({ stopped, stopping, faults: faultsIn(w.signals) }).toEqual({ stopped: false, stopping: [], faults: [] });
    releaseAll();
    await within(stop, 1000, 'stop');
    expect(stopping).toEqual(['根清理']);
  });

  it('apply 同步段里触发停机：取消信号在 stop() 返回时已断开，登记不再等这次 apply（规则 2、15、16）', async () => {
    const w = world();
    const entered = deferred();
    let stopping!: Promise<void>;
    let life!: LifecycleCap;
    let abortedAtOnce: boolean | undefined;
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'self-stop',
        uses: { lifecycle },
        apply({ lifecycle }) {
          life = lifecycle.use;
          stopping = w.app.stop();
          abortedAtOnce = lifecycle.use.signal.aborted;
          entered.resolve();
          return hang();
        },
      }),
    );
    await entered.promise;
    expect(abortedAtOnce).toBe(true);
    await within(registering, 1000, 'register');
    expect(life.signal.aborted).toBe(true);
    // 停机等这次 apply 落定
    releaseAll();
    await within(stopping, 1000, 'stop');
  });

  it('提供者重启：仍在初始化的 required 下游并入同一批，先于提供者收场，再按新实例重新激活（规则 3、8、13）', async () => {
    const w = world();
    const svc = defineService<{ v: number }>('zz-inflight-provider');
    const order: string[] = [];
    const seen: number[] = [];
    let runs = 0;
    await w.app.plugins.register(
      definePlugin({
        name: 'prov',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          const v = ++runs;
          provide.use(svc, { v });
          lifecycle.use.onDispose(() => void order.push(`prov#${v} 清理`));
        },
      }),
    );
    const entered = deferred();
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'cons',
        uses: { svc, lifecycle },
        async apply({ svc, lifecycle }) {
          seen.push(svc.use.v);
          if (seen.length > 1) return;
          entered.resolve();
          try {
            await untilAborted(lifecycle.use);
          } finally {
            await sleep(20);
            order.push('cons 初始化收场');
          }
        },
      }),
    );
    await entered.promise;
    await w.app.plugins.reload('prov');
    await registering;
    await pluginsSettled(w.app);
    expect(order, '下游还在用旧实例初始化，提供者不能先走').toEqual(['cons 初始化收场', 'prov#1 清理']);
    expect(seen).toEqual([1, 2]);
    expect(w.status('cons')?.state).toBe('active');
  });

  it.each([
    ['disable', 'pending'],
    ['reload', 'active'],
  ] as const)('还在初始化的提供者被 %s 拿下、还没关完时登记的依赖方：不建在它上面，等它关完再判定，最终 %s（规则 5、6）', async (action, final) => {
    const w = world();
    const svc = defineService<{ ready: () => boolean }>('zz-letgo-provider');
    const entered = deferred();
    let applies = 0;
    const seen: boolean[] = [];
    const registering = w.app.plugins.register(
      definePlugin({
        name: 'prov',
        uses: { provide, lifecycle },
        async apply({ provide, lifecycle }) {
          let ready = false;
          provide.use(svc, { ready: () => ready });
          if (++applies === 1) {
            entered.resolve();
            // 响应 abort，但 apply 要一段时间才落定：已被定下要关、还没关完
            await new Promise(resolve => lifecycle.use.signal.addEventListener('abort', () => setTimeout(resolve, 50)));
          }
          ready = true;
        },
      }),
    );
    await entered.promise;
    const acting = w.app.plugins[action]('prov');
    const consuming = w.app.plugins.register(
      definePlugin({
        name: 'cons',
        uses: { svc },
        apply({ svc }) {
          const ready = svc.use.ready();
          seen.push(ready);
          if (!ready) throw new Error('提供者尚未初始化');
        },
      }),
    );
    expect(await acting).toBe(true);
    await registering;
    await consuming;
    await pluginsSettled(w.app);
    expect(seen, '依赖方不得激活到正在关闭、尚未初始化完的实例上').toEqual(final === 'active' ? [true] : []);
    expect(w.status('cons')?.state).toBe(final);
  });

  it.each([
    ['disable', 'pending'],
    ['reload', 'active'],
  ] as const)('已激活的提供者被 %s、等 required 它的插件关完时登记的依赖方：不建在它上面，等它关完再判定，最终 %s（规则 5、6、13、15、17）', async (action, final) => {
    const w = world();
    const svc = defineService<{ generation: number }>('zz-closing-provider');
    const holding = deferred();
    const hold = deferred();
    releases.push(hold.resolve);
    let generations = 0;
    let holders = 0;
    const seen: number[] = [];
    await w.app.plugins.register(
      definePlugin({
        name: 'prov',
        uses: { provide },
        apply({ provide }) {
          provide.use(svc, { generation: ++generations });
        },
      }),
    );
    // required prov 的插件：清理卡住时，prov 已被定下要关、还没开始关
    await w.app.plugins.register(
      definePlugin({
        name: 'holder',
        uses: { svc, lifecycle },
        apply({ lifecycle }) {
          if (++holders > 1) return;
          lifecycle.use.onDispose(() => {
            holding.resolve();
            return hold.promise;
          });
        },
      }),
    );
    const acting = w.app.plugins[action]('prov');
    await holding.promise;
    // prov 照常工作，服务仍在容器里、照常被选中
    expect(w.status('prov')).toMatchObject({ state: 'deactivating', waitingFor: ['holder'] });
    expect(w.host.services.use.get(svc)?.generation).toBe(1);
    const consuming = w.app.plugins.register(
      definePlugin({
        name: 'cons',
        uses: { svc },
        apply({ svc }) {
          seen.push(svc.use.generation);
        },
      }),
    );
    expect(await consuming).toBe(true);
    expect(w.status('cons')?.state).toBe('pending');
    hold.resolve();
    expect(await acting).toBe(true);
    await pluginsSettled(w.app);
    expect(seen, '依赖方不得激活到已被定下要关的实例上').toEqual(final === 'active' ? [2] : []);
    expect(w.status('cons')?.state).toBe(final);
  });
});
