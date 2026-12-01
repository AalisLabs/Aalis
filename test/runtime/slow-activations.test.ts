import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, definePlugin, defineService, type Logger, lifecycle } from '../../packages/core/src/index.js';
import { reportSlowActivations } from '../../packages/runtime/src/slow-activations.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 宿主点出初始化迟迟不返回的插件。内核不计时：一个 apply 不返回，条目一直停在 activating，没有别的迹象。
// 这里钉住：停在 activating 满 30 秒记一条 warn 点出它，每个条目这一次初始化只记一条；按时返回的不记、不留定时器；
// 被定下要关的不算（停机时还没关完的由停机等待的上限报）；计时不随系统时间的调整变；App 停完之后不留定时器。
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
  reportSlowActivations(app);
  return { app, warnings };
}

/** 初始化等到 gate 落定才返回的插件 */
const waits = (name: string, gate: Promise<void>) => definePlugin({ name, apply: () => gate });
const said = (name: string) => `插件 "${name}" 的初始化过了 30 秒还没返回，仍在等`;

afterEach(() => void vi.useRealTimers());

describe('reportSlowActivations', () => {
  it('初始化满 30 秒还没返回：记一条点出它，之后不再排定时器', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const registering = app.plugin(waits('slow', gate.promise));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings).toEqual([said('slow')]);
    expect(vi.getTimerCount()).toBe(0);
    // 它还没返回时别的插件引出的状态通知不让它重新计时
    await app.plugin(definePlugin({ name: 'quick', apply() {} }));
    expect(vi.getTimerCount()).toBe(0);
    gate.resolve();
    await registering;
    await app.stop();
  });

  it('按时返回的不记，不留定时器', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const registering = app.plugin(waits('brief', gate.promise));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    gate.resolve();
    await registering;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(warnings).toEqual([]);
    await app.stop();
  });

  it('几个插件各从自己开始初始化算起，各记一条', async () => {
    const { app, warnings } = world();
    const gates = { a: deferred(), b: deferred(), c: deferred() };
    const first = [app.plugin(waits('a', gates.a.promise)), app.plugin(waits('b', gates.b.promise))];
    await vi.advanceTimersByTimeAsync(10_000);
    const later = app.plugin(waits('c', gates.c.promise));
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
    const registering = app.plugin(waits('slow', gate.promise));
    void app.plugin(
      definePlugin({ name: 'waiter', uses: { never: defineService<object>('slow-test:never') }, apply() {} }),
    );
    await app.plugin(definePlugin({ name: 'off', apply() {} }));
    await app.plugins.disable('off');
    await app.plugin(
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
    const registering = app.plugin(restarted);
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
    const registering = [app.plugin(multi, {}, 'multi:a'), app.plugin(multi, {}, 'multi:b')];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnings).toEqual([said('multi:a'), said('multi:b')]);
    gate.resolve();
    await Promise.all(registering);
    await app.stop();
  });

  it('报过的那一次返回之后，同一个条目再起一次又满 30 秒：再报', async () => {
    const { app, warnings } = world();
    let gate = deferred();
    const registering = app.plugin(definePlugin({ name: 'again', apply: () => gate.promise }));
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
    const registering = app.plugin(waits('slow', gate.promise));
    await vi.advanceTimersByTimeAsync(1_000);
    vi.setSystemTime(Date.now() + jump);
    // 调整之后来一次状态通知
    await app.plugin(definePlugin({ name: 'quick', apply() {} }));
    await vi.advanceTimersByTimeAsync(28_999);
    expect(warnings).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(warnings).toEqual([said('slow')]);
    gate.resolve();
    await registering;
    await app.stop();
  });

  it('被定下要关的不算：初始化途中停机，到 30 秒不记', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const registering = app.plugin(waits('slow', gate.promise));
    await vi.advanceTimersByTimeAsync(10_000);
    const stopping = app.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warnings).toEqual([]);
    gate.resolve();
    await Promise.all([registering, stopping]);
  });

  it('App 停完之后不留定时器', async () => {
    const { app } = world();
    const gate = deferred();
    const registering = app.plugin(waits('slow', gate.promise));
    await vi.advanceTimersByTimeAsync(10_000);
    const stopping = app.stop();
    gate.resolve();
    await Promise.all([registering, stopping]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
