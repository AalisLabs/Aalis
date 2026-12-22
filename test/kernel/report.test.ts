import { describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  type KernelSignal,
  lifecycle,
  optional,
  provide,
  type Registrar,
} from '../../packages/kernel/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';
import { recordSignals } from '../helpers/signals.js';

// 内核不认识日志器，也不写句子：它吞掉的错误与经过都从宿主给的一个出口出去，每条是一个对象，code 说是什么事，
// instance 说的是哪个实例，其余是这个代号的数据。

describe('KernelOptions.report：内核往外报的唯一出口', () => {
  const plain = (name: string) => definePlugin({ name, apply() {} });

  it('instance 是这条说的是谁：内核自己起停的是空串，说某个实例的是它的实例 id，没有别的名字', async () => {
    const { report, signals } = recordSignals();
    const boom = new Error('boom');
    const kernel = new Kernel({ report });
    await kernel.plugins.register(
      definePlugin({
        name: 'p1',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(() => {
            throw boom;
          }, 'tidy'),
      }),
    );
    await kernel.stop();

    expect(signals).toContainEqual({ code: 'kernel-stopping', instance: '' });
    expect(signals).toContainEqual({ code: 'kernel-stopped', instance: '' });
    // 管理器说它的经过、内核吞掉的它的清理抛错都在这个实例名下
    expect(signals.filter(({ instance }) => instance === 'p1')).toEqual([
      { code: 'plugin-registered', instance: 'p1', disabled: false },
      { code: 'plugin-activated', instance: 'p1' },
      { code: 'cleanup-failed', instance: 'p1', label: 'tidy', index: 0, error: boom },
    ]);
    expect(new Set(signals.map(({ instance }) => instance))).toEqual(new Set(['', 'p1']));
  });

  it('插件管理器说哪个实例就记在哪个实例 id 名下：登记、启停、卸载、被拒、回到等待、激活失败', async () => {
    const { report, signals } = recordSignals();
    const boom = new Error('boom');
    const T = defineService<object>('t');
    const kernel = new Kernel({ report });
    const withdraw = kernel.bind({ provide }).provide.use(T, {});
    const { plugins } = kernel;

    await plugins.register(plain('a'));
    expect(plugins.register(plain('a'))).toBe(false);
    await plugins.register(plain('b'), 'b:off', { disabled: true });
    await plugins.enable('b:off');
    await plugins.disable('b:off');
    expect(plugins.reload('b:off', { definition: { name: 'b', apply: 1 } as never })).toBe(false);
    await plugins.unload('b:off');
    expect(plugins.enable('nobody')).toBe(false);
    await plugins.register(definePlugin({ name: 'needs', uses: { t: T }, apply() {} }));
    withdraw();
    await plugins.register(
      definePlugin({
        name: 'broken',
        apply() {
          throw boom;
        },
      }),
      'broken:x',
    );

    const about = (id: string) =>
      signals.filter(({ instance }) => instance === id).map(({ instance: _, ...signal }) => signal);
    expect(about('a')).toEqual([
      { code: 'plugin-registered', disabled: false },
      { code: 'plugin-activated' },
      { code: 'instance-occupied' },
    ]);
    expect(about('b:off')).toEqual([
      { code: 'plugin-registered', disabled: true },
      { code: 'plugin-enabled' },
      { code: 'plugin-activated' },
      { code: 'plugin-disabled' },
      { code: 'plugin-reload-invalid', error: expect.objectContaining({ code: 'plugin-apply-not-function' }) },
      { code: 'plugin-unloaded' },
    ]);
    expect(about('nobody')).toEqual([{ code: 'action-refused', action: 'enable', reason: 'absent' }]);
    expect(about('needs')).toEqual([
      { code: 'plugin-registered', disabled: false },
      { code: 'plugin-activated' },
      { code: 'dependency-lost', service: 't' },
    ]);
    expect(about('broken:x')).toEqual([
      { code: 'plugin-registered', disabled: false },
      { code: 'activation-failed', error: boom },
    ]);
    expect(new Set(signals.map(({ instance }) => instance))).toEqual(
      new Set(['', 'a', 'b:off', 'nobody', 'needs', 'broken:x']),
    );
    await kernel.stop();
  });

  it('带着错误的每一种信号：error 就是抛出来的那一个，不是拷贝', async () => {
    const { report, signals } = recordSignals();
    const boom = new Error('boom');
    const refuse = () => {
      throw boom;
    };
    const table = defineService<{ add(item: string): () => unknown }, Registrar<string>>('table', port =>
      port.registrar<string>({ key: item => item, register: (provider, item) => provider.add(item) }),
    );
    const kernel = new Kernel({ report });
    const { plugins } = kernel;
    await plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle, table: optional(table) },
        apply({ lifecycle, table }) {
          lifecycle.use.onDispose(refuse);
          for (const item of ['threw', 'rejected', 'refused']) table.use.add(item);
          table.follow(refuse);
          table.watch(refuse);
        },
      }),
    );
    const invalid = {
      name: 'p',
      get apply() {
        return refuse();
      },
    };
    expect(plugins.register(invalid, 'q')).toBe(false);
    expect(plugins.reload('p', { definition: invalid })).toBe(false);
    // 提供者后到：登记、跟随与 watch 的回调都由内核替插件调，抛的错由它吞掉
    const withdrawals: Record<string, () => unknown> = { threw: refuse, rejected: () => Promise.reject(boom) };
    kernel.bind({ provide }).provide.use(table, { add: item => withdrawals[item] ?? refuse() });
    await Promise.resolve();
    await plugins.unload('p');
    await plugins.register(definePlugin({ name: 'failing', apply: refuse }));
    const entered = deferred();
    const gate = deferred();
    const apply = () => {
      entered.resolve();
      return gate.promise;
    };
    const registering = plugins.register(definePlugin({ name: 'closing', apply }));
    await entered.promise;
    void plugins.unload('closing');
    gate.reject(boom);
    await registering;
    await kernel.stop();

    const carrying = signals.filter(signal => 'error' in signal);
    expect(new Set(carrying.map(({ code }) => code))).toEqual(
      new Set([
        'plugin-register-invalid',
        'plugin-reload-invalid',
        'activation-failed',
        'activation-aborted',
        'registration-failed',
        'follow-failed',
        'watch-failed',
        'cleanup-failed',
        'withdraw-threw',
        'withdraw-rejected',
      ]),
    );
    for (const { code, error } of carrying) expect(error, code).toBe(boom);
  });

  it('定义或登记选项无效被拒的登记：给了实例 id 的记在它名下，没给的记在空串名下', async () => {
    const { report, signals } = recordSignals();
    const kernel = new Kernel({ report });
    const invalid = { name: 'bad', apply: 1 } as never;
    expect(kernel.plugins.register(invalid)).toBe(false);
    expect(kernel.plugins.register(invalid, 'bad:second')).toBe(false);
    const boom = new Error('boom');
    const options = {
      get disabled(): boolean {
        throw boom;
      },
    };
    expect(kernel.plugins.register(plain('good'), 'good:second', options)).toBe(false);
    await kernel.stop();
    const error = expect.objectContaining({ code: 'plugin-apply-not-function', plugin: 'bad' });
    expect(signals.filter(({ code }) => code === 'plugin-register-invalid')).toEqual([
      { code: 'plugin-register-invalid', instance: '', error },
      { code: 'plugin-register-invalid', instance: 'bad:second', error },
      { code: 'plugin-register-invalid', instance: 'good:second', error: boom },
    ]);
  });

  it('required 依赖互相等的一组不是某一个实例的事：记在空串名下', async () => {
    const { report, signals } = recordSignals();
    const ping = defineService<object>('ping');
    const pong = defineService<object>('pong');
    const kernel = new Kernel({ report });
    await kernel.plugins.register(
      definePlugin({ name: 'seed', uses: { provide }, apply: ({ provide }) => void provide.use(ping, {}) }),
    );
    await kernel.plugins.register(
      definePlugin({ name: 'a', uses: { ping, provide }, apply: ({ provide }) => void provide.use(pong, {}) }),
    );
    // b 要 a 的 pong，自己也提供 a 所依赖的 ping：a 与 b 两边都是 required
    await kernel.plugins.register(
      definePlugin({ name: 'b', uses: { pong, provide }, apply: ({ provide }) => void provide.use(ping, {}) }),
    );
    await kernel.stop();
    expect(signals.filter(({ code }) => code === 'required-cycle')).toEqual([
      { code: 'required-cycle', instance: '', instances: ['a', 'b'] },
    ]);
  });

  it('出口在构造时取定：之后改同一个选项对象、拿它再造一个内核，先造的那个照旧交给原来的出口', async () => {
    const [first, second] = [recordSignals(), recordSignals()];
    const options = { report: first.report };
    const kernel = new Kernel(options);
    options.report = second.report;
    new Kernel(options);
    // 清掉它自己建起来时报的
    second.signals.length = 0;
    await kernel.plugins.register(plain('p'));
    await kernel.stop();
    expect(second.signals).toEqual([]);
    expect(first.signals.at(-1)).toEqual({ code: 'kernel-stopped', instance: '' });
  });

  it('以另一个实例 id 登记的，记在那个实例 id 名下', async () => {
    const { report, signals } = recordSignals();
    const S = defineService<object>('s');
    const kernel = new Kernel({ report });
    await kernel.plugins.register(
      definePlugin({ name: 'p1', uses: { provide }, apply: ({ provide }) => void provide.use(S, {}) }),
      'p1:second',
    );
    expect(signals).toContainEqual({ code: 'service-registered', instance: 'p1:second', service: 's' });
    await kernel.stop();
  });

  it('宿主挂在根激活上的跟随、登记失败：记在空串名下，不叫 root', async () => {
    const { report, signals } = recordSignals();
    const boom = new Error('boom');
    const refuse = () => {
      throw boom;
    };
    const table = defineService<{ add(): () => void }, Registrar<string>>('table', port =>
      port.registrar<string>({ key: item => item, register: provider => provider.add() }),
    );
    const kernel = new Kernel({ report });
    const root = kernel.bind({ provide, table: optional(table) });
    root.table.use.add('x');
    root.table.follow(refuse);
    root.provide.use(table, { add: refuse });
    await kernel.stop();
    expect(signals.filter(({ code }) => code.endsWith('-failed'))).toEqual([
      { code: 'registration-failed', instance: '', service: 'table', key: 'x', error: boom },
      { code: 'follow-failed', instance: '', service: 'table', error: boom },
    ]);
  });

  it('登记的同步段里不调出口：插件管理器发出的推迟一个微任务，一次激活里内核当场报的不推迟，同一个实例名下两种都有', async () => {
    const { report, signals } = recordSignals();
    const S = defineService<object>('s');
    const kernel = new Kernel({ report });
    let atProvide: KernelSignal[] = [];
    const before = signals.length;
    const landing = kernel.plugins.register(
      definePlugin({
        name: 'p1',
        uses: { provide },
        apply: ({ provide }) => {
          const sofar = signals.length;
          provide.use(S, {});
          atProvide = signals.slice(sofar);
        },
      }),
    );
    expect(signals.slice(before)).toEqual([]);
    // 恰好晚一个微任务：登记返回后紧跟着排的微任务执行时，「插件已注册」已经交出
    let atNextMicrotask: KernelSignal[] = [];
    queueMicrotask(() => {
      atNextMicrotask = signals.slice(before);
    });
    expect(await landing).toBe(true);
    expect(atNextMicrotask).toContainEqual({ code: 'plugin-registered', instance: 'p1', disabled: false });
    expect(atProvide).toEqual([{ code: 'service-registered', instance: 'p1', service: 's' }]);
    await kernel.stop();
  });

  it('初始化途中被定下要关、之后 apply 拒绝：在这个实例名下报激活中止，带着拒绝的原值，不报成激活失败', async () => {
    const { report, signals } = recordSignals();
    const boom = new Error('boom');
    const kernel = new Kernel({ report });
    const entered = deferred();
    const gate = deferred();
    const registering = kernel.plugins.register(
      definePlugin({
        name: 'p1',
        apply() {
          entered.resolve();
          return gate.promise;
        },
      }),
      'p1:second',
    );
    await entered.promise;
    const disabling = kernel.plugins.disable('p1:second');
    gate.reject(boom);
    await Promise.all([registering, disabling]);
    await kernel.stop();
    expect(signals).toContainEqual({ code: 'activation-aborted', instance: 'p1:second', error: boom });
    expect(signals.filter(({ code }) => code === 'activation-failed')).toEqual([]);
  });

  it('初始化途中被定下要关、之后 apply 照常返回，或 apply 里必需的服务不可用：各在这个实例名下报一条，都不算激活失败', async () => {
    const { report, signals } = recordSignals();
    const S = defineService<{ call(): void }>('s');
    const kernel = new Kernel({ report });
    const off = kernel.bind({ provide }).provide.use(S, { call() {} });
    const entered = deferred();
    const gate = deferred();
    const registering = kernel.plugins.register(
      definePlugin({
        name: 'slow',
        apply() {
          entered.resolve();
          return gate.promise;
        },
      }),
      'slow:x',
    );
    await entered.promise;
    const disabling = kernel.plugins.disable('slow:x');
    gate.resolve();
    await Promise.all([registering, disabling]);
    await kernel.plugins.register(
      definePlugin({
        name: 'retry',
        uses: { s: S },
        apply({ s }) {
          off();
          s.use.call();
        },
      }),
      'retry:x',
    );
    await kernel.stop();
    expect(signals.filter(({ code }) => code.startsWith('activation-'))).toEqual([
      { code: 'activation-superseded', instance: 'slow:x' },
      { code: 'activation-waiting', instance: 'retry:x', service: 's' },
    ]);
  });

  it('出口交回什么内核都不看、不等：交回不落定的 Promise，停机与撤回照常做完', async () => {
    const { signals, report } = recordSignals();
    const S = defineService<object>('s');
    const kernel = new Kernel({
      report: signal => {
        report(signal);
        return new Promise(() => {});
      },
    });
    await kernel.plugins.register(
      definePlugin({ name: 'p1', uses: { provide }, apply: ({ provide }) => void provide.use(S, {}) }),
    );
    await kernel.plugins.register(
      definePlugin({
        name: 'p2',
        uses: { s: S },
        apply: ({ s }) => void s.follow(() => () => Promise.reject(new Error('撤不掉'))),
      }),
    );
    await within(kernel.stop(), 1000);
    expect(signals.map(({ code }) => code)).toEqual(expect.arrayContaining(['withdraw-rejected', 'kernel-stopped']));
  });
});
