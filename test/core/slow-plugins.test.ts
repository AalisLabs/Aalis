import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, definePlugin, defineService, type Logger, lifecycle, provide } from '../../packages/core/src/index.js';
import { reportSlowPlugins } from '../../packages/core/src/slow-plugins.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 宿主点出初始化迟迟不返回的插件。内核不计时：一个 apply 不返回，条目一直停在 activating，没有别的迹象。
// 这里钉住：停在 activating 满 30 秒记一条 warn 点出它，每个条目这一次初始化只记一条；按时返回的不记、不留定时器；
// 计时不随系统时间的调整变；App 停完之后不留定时器。
// 运行中停在「正在关」的同一个办法：满 30 秒记一条，写明它在等谁，还是它自己的初始化、撤回或清理没返回；按时关完的不记。
// 初始化卡住时被拿下的，初始化那一条不记，从被定下要关重新算。停机期间不记：没关完的由停机等待的上限报。
// ════════════════════════════════════════════════════════════

function world() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (message: string) => void warnings.push(message),
    error() {},
    child: () => logger,
  };
  const app = new App({ logger });
  reportSlowPlugins(app);
  return { app, warnings };
}

/** 初始化等到 gate 落定才返回的插件 */
const waits = (name: string, gate: Promise<void>) => definePlugin({ name, apply: () => gate });
const said = (name: string) => `插件 "${name}" 的初始化过了 30 秒还没返回，仍在等`;

afterEach(() => void vi.useRealTimers());

describe('reportSlowPlugins：初始化', () => {
  it('初始化满 30 秒还没返回：记一条点出它，之后不再排定时器', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const registering = app.plugins.register(waits('slow', gate.promise));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings).toEqual([said('slow')]);
    expect(vi.getTimerCount()).toBe(0);
    // 它还没返回时别的插件引出的状态通知不让它重新计时
    await app.plugins.register(definePlugin({ name: 'quick', apply() {} }));
    expect(vi.getTimerCount()).toBe(0);
    gate.resolve();
    await registering;
    await app.stop();
  });

  it('按时返回的不记，不留定时器', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const registering = app.plugins.register(waits('brief', gate.promise));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    gate.resolve();
    await registering;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(warnings).toEqual([]);
    await app.stop();
  });

  it('到点时已经不在初始化、状态通知还没到的不记：到点再读一次状态', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    void app.plugins.register(waits('leaving', gate.promise));
    await vi.advanceTimersByTimeAsync(29_999);
    const unloading = app.plugins.unload('leaving');
    // 状态当场换、通知随后到：定时器在通知之前到点
    vi.advanceTimersByTime(1);
    expect(warnings).toEqual([]);
    gate.resolve();
    await unloading;
    await app.stop();
  });

  it('几个插件各从自己开始初始化算起，各记一条', async () => {
    const { app, warnings } = world();
    const gates = { a: deferred(), b: deferred(), c: deferred() };
    const first = [
      app.plugins.register(waits('a', gates.a.promise)),
      app.plugins.register(waits('b', gates.b.promise)),
    ];
    await vi.advanceTimersByTimeAsync(10_000);
    const later = app.plugins.register(waits('c', gates.c.promise));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(warnings).toEqual([said('a'), said('b')]);
    // b 在 c 满 30 秒之前返回了：不影响 c 的计时
    gates.b.resolve();
    await first[1];
    await vi.advanceTimersByTimeAsync(9_999);
    expect(warnings).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings.slice(2)).toEqual([said('c')]);
    gates.a.resolve();
    gates.c.resolve();
    await Promise.all([first[0], later]);
    await app.stop();
  });

  it('只点正在初始化的：等着服务的、停用着的、初始化失败的都不点', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const registering = app.plugins.register(waits('slow', gate.promise));
    void app.plugins.register(
      definePlugin({ name: 'waiter', uses: { never: defineService<object>('slow-test:never') }, apply() {} }),
    );
    await app.plugins.register(definePlugin({ name: 'off', apply() {} }));
    await app.plugins.disable('off');
    await app.plugins.register(
      definePlugin({
        name: 'broken',
        apply() {
          throw new Error('boom');
        },
      }),
    );
    // 初始化失败的回滚要让出一轮才关完
    await macrotask();
    expect(app.plugins.getStatus().map(entry => entry.state)).toEqual(['activating', 'pending', 'disabled', 'error']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnings).toEqual([said('slow')]);
    gate.resolve();
    await registering;
    await app.stop();
  });

  it('初始化途中被重载：新的一次从头算起', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    // 每一次初始化等到这一次被取消或 gate 落定才返回
    const restarted = definePlugin({
      name: 'restarted',
      uses: { lifecycle },
      apply: ({ lifecycle }) =>
        new Promise<void>(resolve => {
          lifecycle.use.signal.addEventListener('abort', () => resolve());
          void gate.promise.then(resolve);
        }),
    });
    const registering = app.plugins.register(restarted);
    await vi.advanceTimersByTimeAsync(20_000);
    const reloading = app.plugins.reload('restarted');
    // 头一次的 30 秒到了，新的一次才 10 秒
    await vi.advanceTimersByTimeAsync(29_999);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings).toEqual([said('restarted')]);
    gate.resolve();
    await Promise.all([registering, reloading]);
    await app.stop();
  });

  it('同一个插件的两个实例各算各的，点的是实例的 id', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const multi = definePlugin({ name: 'multi', reusable: true, apply: () => gate.promise });
    const registering = [app.plugins.register(multi, {}, 'multi:a'), app.plugins.register(multi, {}, 'multi:b')];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnings).toEqual([said('multi:a'), said('multi:b')]);
    gate.resolve();
    await Promise.all(registering);
    await app.stop();
  });

  it('报过的那一次返回之后，同一个条目再起一次又满 30 秒：再报', async () => {
    const { app, warnings } = world();
    let gate = deferred();
    const registering = app.plugins.register(definePlugin({ name: 'again', apply: () => gate.promise }));
    await vi.advanceTimersByTimeAsync(30_000);
    gate.resolve();
    await registering;
    gate = deferred();
    const reloading = app.plugins.reload('again');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnings).toEqual([said('again'), said('again')]);
    gate.resolve();
    await reloading;
    await app.stop();
  });

  it.each([
    ['往后调一小时', 3_600_000],
    ['往回调四十天', -40 * 86_400_000],
  ])('系统时间%s：照样在初始化满 30 秒时记，不早不晚', async (_name, jump) => {
    const { app, warnings } = world();
    const gate = deferred();
    const registering = app.plugins.register(waits('slow', gate.promise));
    await vi.advanceTimersByTimeAsync(1_000);
    vi.setSystemTime(Date.now() + jump);
    // 调整之后来一次状态通知
    await app.plugins.register(definePlugin({ name: 'quick', apply() {} }));
    await vi.advanceTimersByTimeAsync(28_999);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings).toEqual([said('slow')]);
    gate.resolve();
    await registering;
    await app.stop();
  });

  it('App 停完之后不留定时器', async () => {
    const { app } = world();
    const gate = deferred();
    const registering = app.plugins.register(waits('slow', gate.promise));
    await vi.advanceTimersByTimeAsync(10_000);
    const stopping = app.stop();
    gate.resolve();
    await Promise.all([registering, stopping]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** 清理等到 gate 落定才返回的插件 */
const lingers = (name: string, gate: Promise<void>) =>
  definePlugin({
    name,
    uses: { lifecycle },
    apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => gate),
  });
const closingSaid = (name: string, why: string) => `插件 "${name}" 的关闭过了 30 秒还没做完：${why}`;
const OWN = '自己的初始化、撤回或清理没返回';

describe('reportSlowPlugins：运行中的关闭', () => {
  it('卸载一个清理不返回的插件：正在关满 30 秒记一条点出它，之后不再记', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    await app.plugins.register(lingers('stuck', gate.promise));
    const unloading = app.plugins.unload('stuck');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings).toEqual([closingSaid('stuck', OWN)]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warnings).toHaveLength(1);
    gate.resolve();
    await unloading;
    await app.stop();
  });

  it('按时关完的不记，不留定时器', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    await app.plugins.register(lingers('brief', gate.promise));
    const unloading = app.plugins.unload('brief');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    gate.resolve();
    await unloading;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(warnings).toEqual([]);
    await app.stop();
  });

  it('在等别的插件关完的，写明到点时它还在等谁：这之前已经关完的不在里面', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const early = deferred();
    const svc = defineService<object>('slow-test:svc');
    await app.plugins.register(
      definePlugin({ name: 'provider', uses: { provide }, apply: ({ provide }) => void provide.use(svc, {}) }),
    );
    for (const [name, cleaned] of [
      ['user', gate],
      ['brief', early],
      ['other', gate],
    ] as const) {
      await app.plugins.register(
        definePlugin({
          name,
          uses: { svc, lifecycle },
          apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => cleaned.promise),
        }),
      );
    }
    const disabling = app.plugins.disable('provider');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(app.plugins.getStatus().find(entry => entry.instanceId === 'provider')?.waitingFor).toEqual([
      'user',
      'brief',
      'other',
    ]);
    early.resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(warnings).toEqual([
      closingSaid('provider', '在等 user、other'),
      closingSaid('user', OWN),
      closingSaid('other', OWN),
    ]);
    gate.resolve();
    await disabling;
    await app.stop();
  });

  it('初始化卡住时被卸载：初始化那一条不记，从被定下要关算起满 30 秒记关闭的那一条', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    void app.plugins.register(waits('hung', gate.promise));
    await vi.advanceTimersByTimeAsync(20_000);
    const unloading = app.plugins.unload('hung');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings).toEqual([closingSaid('hung', OWN)]);
    gate.resolve();
    await unloading;
    await app.stop();
  });

  it('停机期间不记：停机时还在初始化的、停机时才开始关的、停机前就卡在正在关的都不记', async () => {
    const { app, warnings } = world();
    const gates = { init: deferred(), early: deferred(), late: deferred() };
    const registering = app.plugins.register(waits('init', gates.init.promise));
    await app.plugins.register(lingers('early', gates.early.promise));
    await app.plugins.register(lingers('late', gates.late.promise));
    const unloading = app.plugins.unload('early');
    await vi.advanceTimersByTimeAsync(10_000);
    const stopping = app.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warnings).toEqual([]);
    gates.init.resolve();
    gates.early.resolve();
    gates.late.resolve();
    await Promise.all([registering, unloading, stopping]);
  });
});
