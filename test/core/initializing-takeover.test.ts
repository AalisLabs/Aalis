import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  App,
  config,
  definePlugin,
  defineService,
  type LifecycleCap,
  type Logger,
  lifecycle,
  type PluginStatusEntry,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 激活没有时限，但可以被接手：
// - apply 不返回的激活一直占着重算，排在它后面的插件不激活；core 不设时限。
// - lifecycle.signal：在飞初始化在关闭计划冻完后立即 abort，其余在各自收尾段入口 abort；
//   停用 / 卸载 / 重启 / 停机撞上仍在初始化的插件，abort 后等它的 apply 落定，
//   旧实例关完之前同一 id 不启动新实例。
// 计时用真实定时器（标明的除外）；等待一律按条件轮询，不赌固定延时。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const releases: Array<() => void> = [];
/** 放行全部闸门 */
function releaseAll(): void {
  for (const release of releases.splice(0)) release();
}
afterEach(async () => {
  releaseAll();
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 条件成立前轮询；超时抛错（变异后的实现在这里变红，不拖到用例超时） */
async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等待超时: ${what}`);
    await sleep(5);
  }
}

/** 在 ms 内落定则交回结果，否则抛错 */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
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

/** 一个放行之前不落定的闸门：用例里按需 releaseAll，测试结束时统一放行 */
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
  const lines: Array<{ level: string; text: string }> = [];
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      void lines.push({ level, text: args.map(String).join(' ') });
  const logger: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => logger,
  };
  const app = new App({ logger });
  apps.push(app);
  const host = app.bind({ lifecycle, services });
  const at = (level: string) => lines.filter(line => line.level === level).map(line => line.text);
  const status = (id: string): PluginStatusEntry | undefined =>
    app.plugins.getStatus().find(entry => entry.instanceId === id);
  return { app, host, at, status };
}

describe('激活没有时限', () => {
  it('apply 不返回、也不响应取消：排在后面的插件不激活；停用它之后后面的照常激活，停用本身等到 apply 落定才返回', async () => {
    vi.useFakeTimers();
    try {
      const w = world();
      const gate = deferred();
      releases.push(gate.resolve);
      const applied: string[] = [];
      const settled: string[] = [];
      const registered = w.app.pluginAll([
        { definition: definePlugin({ name: 'stuck', apply: () => gate.promise }) },
        { definition: definePlugin({ name: 'other', apply: () => void applied.push('other') }) },
      ]);
      void registered.then(() => void settled.push('register'));

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect({
        settled,
        applied,
        stuck: w.status('stuck')?.state,
        other: w.status('other')?.state,
        warns: w.at('warn'),
      }).toEqual({ settled: [], applied: [], stuck: 'activating', other: 'pending', warns: [] });

      const disabled = w.app.plugins.disable('stuck');
      void disabled.then(() => void settled.push('disable'));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect({
        settled,
        applied,
        stuck: w.status('stuck')?.state,
        other: w.status('other')?.state,
        warns: w.at('warn'),
      }).toEqual({ settled: ['register'], applied: ['other'], stuck: 'disabled', other: 'active', warns: [] });
      expect(await registered).toEqual([true, true]);

      gate.resolve();
      expect(await disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('lifecycle.signal 的时机', () => {
  it('收尾段入口才 abort：消费者先关时提供者的 signal 未断，各自 onDrain 里自己的已断；reason 是 AbortError', async () => {
    const w = world();
    const svc = defineService<object>('zz-signal-svc');
    const seen: string[] = [];
    let providerLife!: LifecycleCap;
    let consumerLife!: LifecycleCap;
    await w.app.plugin(
      definePlugin({
        name: 'provider',
        uses: { provide, lifecycle },
        provides: [svc],
        apply({ provide, lifecycle }) {
          providerLife = lifecycle.use;
          provide.use(svc, {});
          lifecycle.use.onDrain(() => void seen.push(`provider: 自己=${lifecycle.use.signal.aborted}`));
        },
      }),
    );
    await w.app.plugin(
      definePlugin({
        name: 'consumer',
        uses: { svc, lifecycle },
        apply({ lifecycle }) {
          consumerLife = lifecycle.use;
          lifecycle.use.onDrain(
            () =>
              void seen.push(`consumer: 自己=${lifecycle.use.signal.aborted} 提供者=${providerLife.signal.aborted}`),
          );
        },
      }),
    );
    await w.app.plugins.idle();
    const stopping = w.app.stop();
    expect(consumerLife.signal.aborted, '已激活的插件不在冻结时断').toBe(false);
    await stopping;
    expect(seen).toEqual(['consumer: 自己=true 提供者=false', 'provider: 自己=true']);
    const reason = providerLife.signal.reason as DOMException;
    expect(reason).toBeInstanceOf(DOMException);
    expect(reason.name).toBe('AbortError');
    expect(reason.message).toContain('provider');
    // @ts-expect-error closed 已删除，改用 signal.aborted
    expect(providerLife.closed).toBeUndefined();
  });

  it.each([
    'unload',
    'disable',
    'bounce',
    'stop',
  ] as const)('在飞初始化在 %s 冻结计划后立即 abort：调用一返回 apply 就看得到', async action => {
    const w = world();
    const entered = deferred();
    let life!: LifecycleCap;
    const registering = w.app.plugin(
      definePlugin({
        name: 'inflight',
        uses: { lifecycle },
        async apply({ lifecycle }) {
          if (life) return; // bounce 发起的第二轮直接完成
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

  it('激活关闭之后，内核不在它的取消信号上留监听', async () => {
    const w = world();
    let signal!: AbortSignal;
    await w.app.plugin(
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

  it('停机先冻结全部激活再 abort：在飞初始化的监听器里替已激活的插件登记服务，被拒', async () => {
    const w = world();
    const late = defineService<object>('zz-signal-late');
    let provideAsActive!: (descriptor: typeof late, instance: object) => () => void;
    await w.app.plugin(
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
    void w.app.plugin(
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
    expect(accepted, '监听器执行时已激活的那个也已冻结').toBe(false);
    expect(w.at('warn')).toContain('激活 "active" 已关闭，忽略 provide("zz-signal-late")');
    // 停机等这次 apply 落定
    releaseAll();
    await within(stopping, 2000, 'stop');
  });
});

describe('旧实例关完之前不启动新实例', () => {
  it('清理没落定：连着两次 bounce 都等同一次拆卸，落定后只重新激活一次', async () => {
    const w = world();
    const slowStop = deferred();
    releases.push(slowStop.resolve);
    let applies = 0;
    await w.app.plugin(
      definePlugin({
        name: 'slowstop',
        uses: { lifecycle },
        apply({ lifecycle }) {
          if (++applies === 1) lifecycle.use.onDispose(() => slowStop.promise);
        },
      }),
    );
    await w.app.plugins.idle();
    let bounced = false;
    const bouncing = Promise.all([w.app.plugins.bounce('slowstop'), w.app.plugins.bounce('slowstop')]);
    void bouncing.then(() => {
      bounced = true;
    });
    await sleep(50);
    expect({ bounced, applies, state: w.status('slowstop')?.state, warns: w.at('warn') }).toEqual({
      bounced: false,
      applies: 1,
      state: 'pending',
      warns: [],
    });
    slowStop.resolve();
    expect(await within(bouncing, 2000, 'bounce')).toEqual([true, true]);
    await w.app.plugins.idle();
    expect({ applies, state: w.status('slowstop')?.state }).toEqual({ applies: 2, state: 'active' });
  });

  it.each([
    'bounce',
    'unload',
  ] as const)('别的计划正关着它：%s 等那边关完，旧实例关完之前不启动同 id 新实例', async action => {
    const w = world();
    const draining = deferred();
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
        lifecycle.use.onDrain(() => {
          draining.resolve();
          return release.promise;
        });
        lifecycle.use.onDispose(() => void live--);
        throw new Error('激活失败');
      },
    });
    const registering = w.app.plugin(def);
    // 激活失败的回滚正关着它，收尾卡在闸上
    await draining.promise;
    const acting = w.app.plugins[action]('slowfail');
    let acted = false;
    void acting.then(() => {
      acted = true;
    });
    // 让出一轮宏任务：动作不等那边关完的话此刻已经返回，不等旧实例关完就起新实例的话新实例已经在跑
    await sleep(0);
    expect(acted, '那边还没关完，动作不返回').toBe(false);
    release.resolve();
    expect(await acting).toBe(true);
    await registering;
    if (action === 'unload') expect(await w.app.plugin(def)).toBe(true);
    await until(() => w.status('slowfail')?.state === 'active', '旧实例关完后重新激活');
    expect(applies).toBe(2);
    expect(overlapped, '新实例启动时旧实例的清理还没执行完毕').toBe(false);
  });
});

describe('停用 / 卸载 / 重启 / 停机撞上仍在初始化的插件', () => {
  it.each(['disable', 'unload', 'bounce'] as const)('在飞激活响应 signal：%s 很快落定，不记 error', async action => {
    const w = world();
    const entered = deferred();
    let applies = 0;
    const registering = w.app.plugin(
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
    await w.app.plugins.idle();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(w.at('error')).toEqual([]);
    if (action === 'disable') expect(w.status('responsive')?.state).toBe('disabled');
    if (action === 'unload') expect(w.status('responsive')).toBeUndefined();
    if (action === 'bounce') {
      expect(w.status('responsive')?.state).toBe('active');
      expect(applies).toBe(2);
    }
  });

  it('在飞激活不响应 signal：bounce 一直等到 apply 落定，期间条目是目标态、不启动新实例', async () => {
    const w = world();
    const zombie = deferred();
    releases.push(zombie.resolve);
    const entered = deferred();
    let applies = 0;
    const registering = w.app.plugin(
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
    let bounced = false;
    const bouncing = w.app.plugins.bounce('deaf').then(result => {
      bounced = true;
      return result;
    });
    await within(registering, 2000, 'register');
    await sleep(50);
    expect({ bounced, applies, state: w.status('deaf')?.state, warns: w.at('warn'), errors: w.at('error') }).toEqual({
      bounced: false,
      applies: 1,
      state: 'pending',
      warns: [],
      errors: [],
    });
    zombie.resolve();
    expect(await within(bouncing, 2000, 'bounce')).toBe(true);
    await within(w.app.plugins.idle(), 2000, 'idle');
    expect({ applies, state: w.status('deaf')?.state }).toEqual({ applies: 2, state: 'active' });
  });

  it('在飞激活被停机接手：flight 不陪着等 apply，stop 等到 apply 落定才返回', async () => {
    const w = world();
    const entered = deferred();
    const stopping: string[] = [];
    w.host.lifecycle.use.onDrain(() => void stopping.push('根收尾'));
    const registering = w.app.plugin(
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
    await sleep(50);
    expect({ stopped, warns: w.at('warn') }).toEqual({ stopped: false, warns: [] });
    releaseAll();
    await within(stop, 1000, 'stop');
    expect(stopping).toEqual(['根收尾']);
  });

  it('apply 同步段里触发停机：登记初始化时即 abort，flight 不再等这次 apply', async () => {
    const w = world();
    const entered = deferred();
    let stopping!: Promise<void>;
    let life!: LifecycleCap;
    const registering = w.app.plugin(
      definePlugin({
        name: 'self-stop',
        uses: { lifecycle },
        apply({ lifecycle }) {
          life = lifecycle.use;
          stopping = w.app.stop();
          entered.resolve();
          return hang();
        },
      }),
    );
    await entered.promise;
    await within(registering, 1000, 'register');
    expect(life.signal.aborted).toBe(true);
    // 停机等这次 apply 落定
    releaseAll();
    await within(stopping, 1000, 'stop');
  });

  it('提供者重启：仍在初始化的 required 下游并入同一批，先于提供者收场，再按新实例重新激活', async () => {
    const w = world();
    const svc = defineService<{ v: number }>('zz-inflight-provider');
    const order: string[] = [];
    const seen: number[] = [];
    await w.app.plugin(
      definePlugin({
        name: 'prov',
        uses: { provide, config, lifecycle },
        provides: [svc],
        apply({ provide, config, lifecycle }) {
          const v = Number(config.use.v ?? 1);
          provide.use(svc, { v });
          lifecycle.use.onDispose(() => void order.push(`prov#${v} 清理`));
        },
      }),
      { v: 1 },
    );
    const entered = deferred();
    const registering = w.app.plugin(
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
    await w.app.plugins.updateConfig('prov', { v: 2 });
    await registering;
    await w.app.plugins.idle();
    expect(order, '下游还在用旧实例初始化，提供者不能先走').toEqual(['cons 初始化收场', 'prov#1 清理']);
    expect(seen).toEqual([1, 2]);
    expect(w.status('cons')?.state).toBe('active');
  });

  it.each([
    ['disable', 'pending'],
    ['bounce', 'active'],
  ] as const)('先登记后初始化的在飞提供者被 %s 接手：同批依赖方等它关完再判定，最终 %s', async (action, final) => {
    const w = world();
    const svc = defineService<{ ready: () => boolean }>('zz-letgo-provider');
    const entered = deferred();
    let applies = 0;
    const seen: boolean[] = [];
    const registering = w.app.pluginAll([
      {
        definition: definePlugin({
          name: 'prov',
          uses: { provide, lifecycle },
          provides: [svc],
          async apply({ provide, lifecycle }) {
            let ready = false;
            provide.use(svc, { ready: () => ready });
            if (++applies === 1) {
              entered.resolve();
              // 响应 abort，但收尾要一段时间：flight 已不再等它，服务仍在容器里
              await new Promise(resolve =>
                lifecycle.use.signal.addEventListener('abort', () => setTimeout(resolve, 50)),
              );
            }
            ready = true;
          },
        }),
      },
      {
        definition: definePlugin({
          name: 'cons',
          uses: { svc },
          apply({ svc }) {
            const ready = svc.use.ready();
            seen.push(ready);
            if (!ready) throw new Error('提供者尚未初始化');
          },
        }),
      },
    ]);
    await entered.promise;
    expect(await w.app.plugins[action]('prov')).toBe(true);
    await registering;
    await w.app.plugins.idle();
    expect(seen, '依赖方不得激活到正在关闭、尚未初始化完的实例上').toEqual(final === 'active' ? [true] : []);
    expect(w.status('cons')?.state).toBe(final);
  });

  it.each([
    ['disable', 'pending'],
    ['bounce', 'active'],
  ] as const)('已激活的提供者被 %s、在 onDrain 里收尾时 flight 走到 pending 依赖方：等它关完再判定，最终 %s', async (action, final) => {
    const w = world();
    const svc = defineService<{ alive: () => boolean }>('zz-draining-provider');
    const slowEntered = deferred();
    const slowGate = deferred();
    const draining = deferred();
    const seen: boolean[] = [];
    const registering = w.app.pluginAll([
      {
        definition: definePlugin({
          name: 'prov',
          uses: { provide, lifecycle },
          provides: [svc],
          apply({ provide, lifecycle }) {
            let alive = true;
            provide.use(svc, { alive: () => alive });
            lifecycle.use.onDrain(async () => {
              alive = false;
              draining.resolve();
              await sleep(80);
            });
          },
        }),
      },
      // 无关的慢插件占着 flight：prov 进关闭计划时，排在后面的 cons 还没轮到
      {
        definition: definePlugin({
          name: 'slow',
          async apply() {
            slowEntered.resolve();
            await slowGate.promise;
          },
        }),
      },
      {
        definition: definePlugin({
          name: 'cons',
          uses: { svc },
          apply({ svc }) {
            const alive = svc.use.alive();
            seen.push(alive);
            if (!alive) throw new Error('提供者正在关闭');
          },
        }),
      },
    ]);
    await slowEntered.promise;
    expect(w.status('prov')?.state).toBe('active');
    expect(w.status('cons')?.state).toBe('pending');
    const acting = w.app.plugins[action]('prov');
    // prov 已不在初始化，正在 onDrain 里收尾，服务仍在容器里；这时放开 flight
    await draining.promise;
    slowGate.resolve();
    expect(await acting).toBe(true);
    await registering;
    await w.app.plugins.idle();
    expect(seen, '依赖方不得激活到已进关闭计划的实例上').toEqual(final === 'active' ? [true] : []);
    expect(w.status('cons')?.state).toBe(final);
  });
});
