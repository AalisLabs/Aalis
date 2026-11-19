import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  App,
  type AppOptions,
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
//   停用 / 卸载 / 重启 / 停机撞上仍在初始化的插件，abort 后至多再等 disposeTimeoutMs，到期不再等，
//   旧实例停下之前同一 id 不启动新实例（lingering）。
// 计时用真实定时器、毫秒级宽限（标明的除外）；等待一律按条件轮询，不赌固定延时。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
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

/** 一个永不落定、测试结束时统一放行的闸门 */
function hang(): Promise<void> {
  const gate = deferred();
  releases.push(gate.resolve);
  return gate.promise;
}

/** 等 abort 才拒绝的 apply 主体：响应取消的长任务 */
function untilAborted(life: LifecycleCap): Promise<never> {
  return new Promise((_, reject) => life.signal.addEventListener('abort', () => reject(life.signal.reason)));
}

function world(options: Partial<AppOptions> = {}) {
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
  const app = new App({ logger, disposeTimeoutMs: 30, ...options });
  apps.push(app);
  const host = app.bind({ lifecycle, services });
  const at = (level: string) => lines.filter(line => line.level === level).map(line => line.text);
  const status = (id: string): PluginStatusEntry | undefined =>
    app.plugins.getStatus().find(entry => entry.instanceId === id);
  return { app, host, at, status };
}

describe('激活没有时限', () => {
  it('apply 不返回：等多久都不放行，排在后面的插件不激活；停用它之后后面的照常激活', async () => {
    vi.useFakeTimers();
    try {
      const w = world();
      const applied: string[] = [];
      let settled = false;
      const registered = w.app.pluginAll([
        { definition: definePlugin({ name: 'stuck', apply: () => hang() }) },
        { definition: definePlugin({ name: 'other', apply: () => void applied.push('other') }) },
      ]);
      void registered.then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect({
        settled,
        applied,
        stuck: w.status('stuck')?.state,
        other: w.status('other')?.state,
        warns: w.at('warn'),
      }).toEqual({ settled: false, applied: [], stuck: 'activating', other: 'pending', warns: [] });

      const disabled = w.app.plugins.disable('stuck');
      await vi.advanceTimersByTimeAsync(1000);
      expect(await disabled).toBe(true);
      expect(await registered).toEqual([true, true]);
      expect({ applied, other: w.status('other')?.state }).toEqual({ applied: ['other'], other: 'active' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('宽限的上限', () => {
  it('超过定时器最大延迟（含 Infinity）按最大延迟计，不会被运行时当成 1ms', async () => {
    const w = world({ disposeTimeoutMs: Number.POSITIVE_INFINITY });
    await w.app.plugin(
      definePlugin({
        name: 'huge',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => sleep(30));
        },
      }),
    );
    await w.app.plugins.unload('huge');
    expect(w.at('warn')).toEqual([]);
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
    await within(stopping, 2000, 'stop');
  });
});

describe('旧实例停下之前不启动新实例', () => {
  it('清理超过宽限：bounce 与卸载后同 id 重新登记都等旧实例停下，期间状态带 lingering', async () => {
    const w = world();
    const slowStop = deferred();
    releases.push(slowStop.resolve);
    let applies = 0;
    const def = definePlugin({
      name: 'slowstop',
      uses: { lifecycle },
      apply({ lifecycle }) {
        if (++applies === 1) lifecycle.use.onDispose(() => slowStop.promise);
      },
    });
    await w.app.plugin(def);
    await w.app.plugins.idle();
    // 第二次 bounce 等着第一次的计划关完同一个激活：两边都看到它还没停下，只记一次
    expect(await Promise.all([w.app.plugins.bounce('slowstop'), w.app.plugins.bounce('slowstop')])).toEqual([
      true,
      true,
    ]);
    await w.app.plugins.idle();
    expect(applies, '旧实例的清理还没落定').toBe(1);
    expect(w.status('slowstop')).toMatchObject({ state: 'pending', lingering: true });
    expect(w.at('warn').filter(text => text.includes('超过宽限仍未停止'))).toHaveLength(1);
    expect(await w.app.plugins.unload('slowstop')).toBe(true);
    expect(await w.app.plugin(def)).toBe(true);
    await w.app.plugins.idle();
    expect(applies, '卸载后同 id 重新登记也等').toBe(1);
    expect(w.status('slowstop')?.lingering).toBe(true);
    slowStop.resolve();
    await until(() => w.status('slowstop')?.state === 'active', '旧实例停下后激活');
    expect(applies).toBe(2);
    expect(w.status('slowstop')?.lingering).toBeUndefined();
  });

  it.each([
    'bounce',
    'unload',
  ] as const)('别的计划正关着它，总时长超过宽限：%s 等那边关完，旧实例关完之前不启动同 id 新实例', async action => {
    const w = world();
    const draining = deferred();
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
        lifecycle.use.onDrain(async () => {
          draining.resolve();
          await sleep(25);
        });
        lifecycle.use.onDispose(async () => {
          await sleep(25);
          live--;
        });
        throw new Error('激活失败');
      },
    });
    const registering = w.app.plugin(def);
    // 激活失败的回滚正关着它：每项都在宽限之内，关完却要 50ms
    await draining.promise;
    expect(await w.app.plugins[action]('slowfail')).toBe(true);
    await registering;
    if (action === 'unload') expect(await w.app.plugin(def)).toBe(true);
    await until(() => w.status('slowfail')?.state === 'active', '旧实例关完后重新激活');
    expect(applies).toBe(2);
    expect(overlapped, '新实例启动时旧实例的清理还没执行完毕').toBe(false);
  });
});

describe('停用 / 卸载 / 重启 / 停机撞上仍在初始化的插件', () => {
  it.each(['disable', 'unload', 'bounce'] as const)('在飞激活响应 signal：%s 很快落定，不记 error', async action => {
    const w = world({ disposeTimeoutMs: 5000 });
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

  it('在飞激活不响应 signal：bounce 在宽限后返回，条目照写目标态并带 lingering，apply 落定前不启动新实例', async () => {
    const w = world({ disposeTimeoutMs: 40 });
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
    expect(await within(w.app.plugins.bounce('deaf'), 2000, 'bounce')).toBe(true);
    await within(registering, 2000, 'register');
    await within(w.app.plugins.idle(), 2000, 'idle');
    expect(w.at('error')).toEqual([]);
    expect(w.at('warn')).toContain('插件 "deaf" 的旧实例超过宽限仍未停止，它停下之前同一 id 不再激活');
    expect(w.status('deaf')).toMatchObject({ state: 'pending', lingering: true });
    expect(applies).toBe(1);
    zombie.resolve();
    await until(() => w.status('deaf')?.state === 'active', 'apply 落定后重新激活');
    expect(applies).toBe(2);
    expect(w.status('deaf')?.lingering).toBeUndefined();
  });

  it('在飞激活被停机接手：flight 不陪着等 apply，stop 在宽限量级内返回并点名没停下的', async () => {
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
    await within(w.app.stop(), 1000, 'stop');
    expect(stopping).toEqual(['根收尾']);
    expect(w.at('warn').filter(text => text.includes('超过宽限仍未停止'))).toEqual([
      '插件 "deaf" 的旧实例超过宽限仍未停止，它停下之前同一 id 不再激活',
    ]);
    await within(registering, 1000, 'register');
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
    await within(Promise.all([registering, stopping]), 1000, 'stop');
    expect(life.signal.aborted).toBe(true);
  });

  it('提供者重启：仍在初始化的 required 下游并入同一批，先于提供者收场，再按新实例重新激活', async () => {
    const w = world({ disposeTimeoutMs: 1000 });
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
    const w = world({ disposeTimeoutMs: 1000 });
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
    const w = world({ disposeTimeoutMs: 1000 });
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
