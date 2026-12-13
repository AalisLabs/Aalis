import { describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { closeActivations, createActivationFixture, spawnActivation } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 回调返回 then 会抛错的怪值：判定是不是 thenable 本身不能抛，按普通返回值处理；then 读得到、一调就抛的，抛错不落在内核的
// 调用栈上，当作撤回被拒记一条告警；then 头一次读到的不是函数的，按普通返回值处理，不管之后读到什么。follow 交给 attach 的句柄照常在换人、
// 清理落定之后作废，不再打到已撤下的旧实例。

const weird = () =>
  Object.defineProperty({}, 'then', {
    get() {
      throw new Error('then getter boom');
    },
  });

/** then 头一次读到的不是函数，之后读到的是一个永不落定的 then：有一处按后来读到的算，就一直等下去 */
const flipping = () => {
  let reads = 0;
  return Object.defineProperty({}, 'then', { get: () => (reads++ === 0 ? undefined : () => {}) });
};

function twoProviders(name: string, logger?: Logger) {
  const world = createActivationFixture({ logger });
  const svc = defineService<{ who(): string }>(name);
  const a = spawnActivation(world.host, 'a');
  const b = spawnActivation(world.host, 'b');
  world.host.bind(a, { provide }).provide.use(svc, { who: () => 'A' }, { priority: 2 });
  world.host.bind(b, { provide }).provide.use(svc, { who: () => 'B' }, { priority: 1 });
  const selection = world.host.bind(spawnActivation(world.host, 'c'), { svc }).svc;
  return { host: world.host, a, selection };
}

const call = (handle: { who(): string }): string => {
  try {
    return handle.who();
  } catch (err) {
    return (err as Error).name;
  }
};

describe('怪值返回下 follow 钉住的句柄照常作废', () => {
  it('attach 返回 then 会抛错的对象（接口约定「follow 交出的句柄」）', async () => {
    const { host, a, selection } = twoProviders('zz-weird-attach');
    let pinned: { who(): string } | undefined;
    selection.follow(handle => {
      pinned ??= handle;
      return weird() as never;
    });
    expect(pinned!.who()).toBe('A');
    await closeActivations(host, a);
    expect(call(pinned!)).toBe('ServiceUnavailableError');
  });

  it('清理返回 then 会抛错的对象（接口约定「follow 交出的句柄」）', async () => {
    const { host, a, selection } = twoProviders('zz-weird-cleanup');
    let pinned: { who(): string } | undefined;
    let cleaned = 0;
    selection.follow(handle => {
      pinned ??= handle;
      return () => {
        cleaned++;
        return weird() as never;
      };
    });
    await closeActivations(host, a);
    expect(cleaned).toBe(1);
    expect(call(pinned!)).toBe('ServiceUnavailableError');
  });

  it('清理返回的对象头一次读 then 不是函数、之后是函数：按普通返回值处理、不等它，提供者照常关完，句柄作废（接口约定「follow 交出的句柄」）', async () => {
    const { host, a, selection } = twoProviders('zz-weird-flipping');
    let pinned: { who(): string } | undefined;
    selection.follow(handle => {
      pinned ??= handle;
      return flipping;
    });
    await closeActivations(host, a);
    expect(call(pinned!)).toBe('ServiceUnavailableError');
  });

  it('清理返回的对象头一次读 then 是函数、之后不是：then 只读这一次，照这一次读到的等，落定之后句柄才作废（规则 3；接口约定「follow 交出的句柄」）', async () => {
    const { host, a, selection } = twoProviders('zz-weird-once');
    const gate = deferred();
    let reads = 0;
    let calls = 0;
    const once = Object.defineProperty({}, 'then', {
      get: () =>
        reads++ === 0
          ? (resolve: () => void) => {
              calls++;
              void gate.promise.then(resolve);
            }
          : undefined,
    });
    let pinned: { who(): string } | undefined;
    selection.follow(handle => {
      pinned ??= handle;
      return () => once;
    });
    let closed = false;
    const closing = closeActivations(host, a).then(() => {
      closed = true;
    });
    await macrotask();
    expect({ reads, calls, closed, pinned: call(pinned!) }).toEqual({ reads: 1, calls: 1, closed: false, pinned: 'A' });
    gate.resolve();
    await closing;
    expect(call(pinned!)).toBe('ServiceUnavailableError');
  });

  it('清理返回 then 一调就抛错的对象：当作撤回被拒，记一条告警，提供者照常关完（规则 4；接口约定「follow 交出的句柄」）', async () => {
    const warnings: unknown[][] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args) => void warnings.push(args),
      error: (...args) => void warnings.push(args),
      child: () => logger,
    };
    const { host, a, selection } = twoProviders('zz-weird-then-call', logger);
    const boom = new Error('then call boom');
    let pinned: { who(): string } | undefined;
    selection.follow(handle => {
      pinned ??= handle;
      return () =>
        ({
          // biome-ignore lint/suspicious/noThenProperty: 故意造的怪值，then 一调就抛
          then() {
            throw boom;
          },
        }) as never;
    });
    await closeActivations(host, a);
    expect(call(pinned!)).toBe('ServiceUnavailableError');
    const rejected = warnings.filter(args => args.includes(boom));
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0][0])).toContain('撤回拒绝');
  });

  it('清理返回原生 Promise、它自己另挂了一个一调就抛错的 then：抛错同样不落在内核的调用栈上，句柄照常作废（规则 4；接口约定「follow 交出的句柄」）', async () => {
    const { host, a, selection } = twoProviders('zz-weird-own-then');
    let pinned: { who(): string } | undefined;
    selection.follow(handle => {
      pinned ??= handle;
      return () =>
        Object.defineProperty(Promise.resolve(), 'then', {
          value() {
            throw new Error('own then boom');
          },
        }) as never;
    });
    await closeActivations(host, a);
    expect(call(pinned!)).toBe('ServiceUnavailableError');
  });

  it('登记表的退订交回 then 一调就抛错的对象：同样当作撤回被拒，记一条告警，登记方照常关完（规则 4）', async () => {
    const warnings: unknown[][] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args) => void warnings.push(args),
      error: (...args) => void warnings.push(args),
      child: () => logger,
    };
    const world = createActivationFixture({ logger });
    const boom = new Error('then call boom');
    // 提供者是一张登记表，登记交回的退订函数返回怪值：这个返回值不经跟随那条路，直接到撤回
    const table = defineService<{ put(): () => unknown }, { add(): void }>('zz-weird-then-registrar', port => {
      const ledger = port.registrar<string>({ key: item => item, register: provider => provider.put() });
      return { add: () => void ledger.add('x') };
    });
    world.caps.provide.use(table, {
      put: () => () => ({
        // biome-ignore lint/suspicious/noThenProperty: 故意造的怪值，then 一调就抛
        then() {
          throw boom;
        },
      }),
    });
    const user = spawnActivation(world.host, 'user');
    world.host.bind(user, { table }).table.use.add();
    await closeActivations(world.host, user);
    const rejected = warnings.filter(args => args.includes(boom));
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0][0])).toContain('撤回拒绝');
  });
});

describe('apply 交回的 thenable 接成内核自己的 Promise', () => {
  it('交回原生 Promise、它自己另挂了一个 then：初始化什么时候落定按这个 then 算，落定之前不清理（规则 3、12）', async () => {
    const tick = () => new Promise<void>(resolve => setImmediate(resolve));
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const order: string[] = [];
    let settle = () => {};
    void app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => void order.push('清理'));
          const returned = Promise.resolve();
          // 另挂的 then 只把落定的回调交出来：调它才算落定
          Object.defineProperty(returned, 'then', {
            value: (onFulfilled: () => void) => {
              settle = onFulfilled;
            },
          });
          return returned;
        },
      }),
    );
    await tick();
    expect(app.plugins.getStatus()[0].state).toBe('activating');
    const stopping = app.plugins.disable('p');
    await tick();
    expect(order).toEqual([]);
    settle();
    await stopping;
    expect(order).toEqual(['清理']);
    await app.stop();
  });
});

describe('onDispose 交回的值，then 只读一次', () => {
  it('交回 Promise 的子类、它的 then 第二次读就抛错：照头一次读到的等，落定之后才轮到下一项（规则 3、12）', async () => {
    const warnings: string[] = [];
    const app = new Kernel({
      report(level, _scope, message) {
        if (level === 'warn') warnings.push(message);
      },
    });
    class Job extends Promise<void> {}
    const gate = deferred();
    const job = new Job(resolve => void gate.promise.then(resolve));
    let reads = 0;
    Object.defineProperty(job, 'then', {
      get() {
        if (++reads > 1) throw new Error('then 被读了第二次');
        return Promise.prototype.then;
      },
    });
    const order: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => void order.push('下一项'));
          lifecycle.use.onDispose(() => job);
        },
      }),
    );
    const closing = app.plugins.disable('p');
    await macrotask();
    order.push('放行');
    gate.resolve();
    await closing;
    expect({ reads, order, warnings }).toEqual({ reads: 1, order: ['放行', '下一项'], warnings: [] });
    await app.stop();
  });

  it('交回的不是 thenable（没有返回值、then 不是函数的对象）：不等、不告警，下一项接着跑，中间不让出微任务', async () => {
    const warnings: string[] = [];
    const app = new Kernel({
      report(level, _scope, message) {
        if (level === 'warn') warnings.push(message);
      },
    });
    const order: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => void order.push('第三项'));
          lifecycle.use.onDispose(() => {
            order.push('第二项');
            // biome-ignore lint/suspicious/noThenProperty: 故意造的怪值，then 不是函数
            return { then: 1 } as never;
          });
          lifecycle.use.onDispose(() => {
            order.push('第一项');
            queueMicrotask(() => order.push('微任务'));
          });
        },
      }),
    );
    await app.plugins.disable('p');
    expect({ order, warnings }).toEqual({ order: ['第一项', '第二项', '第三项', '微任务'], warnings: [] });
    await app.stop();
  });
});
