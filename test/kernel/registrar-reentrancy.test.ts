import { afterEach, describe, expect, it } from 'vitest';
import { defineService, type Kernel, optional, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { closeActivations, spawnActivation } from '../helpers/activation.js';
import { activationHost, createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { reportTo } from '../helpers/report-to.js';

/** 让手头排着的微任务都跑完：之后还没发生的，是在等别的事落定 */
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function world() {
  const warnings: unknown[][] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args) => void warnings.push(args),
    error: (...args) => void warnings.push(args),
    child: () => logger,
  };
  const app = createInspectableKernel({ report: reportTo(logger) });
  apps.push(app);
  return { app, warnings, publish: app.bind({ provide }).provide };
}

interface Item {
  key: string;
  value: string;
  during?: () => void;
  cleanup?: () => unknown;
  fail?: boolean;
}

function hub() {
  const live = new Map<symbol, string>();
  /** Every value offered through register, in call order: including the ones withdrawn right away. */
  const offered: string[] = [];
  return {
    offered,
    values: () => [...live.values()],
    register(item: Item): () => unknown {
      offered.push(item.value);
      // A throwing register has not acquired a resource; its reentrant registration still owns its own handle.
      if (item.fail) {
        item.during?.();
        throw new Error('registration failed');
      }
      const token = Symbol(item.key);
      live.set(token, item.value);
      item.during?.();
      return () => {
        live.delete(token);
        return item.cleanup?.();
      };
    },
  };
}

const registry = defineService<ReturnType<typeof hub>, { add(item: Item): () => void }>('registrar-reentry', port =>
  port.registrar<Item>({
    key: item => item.key,
    register: (provider, item) => provider.register(item),
  }),
);

describe('registrar ownership survives callbacks that reenter the same key', () => {
  it.each([
    true,
    false,
  ])('latest registration wins with provider already present = %s（规则 1、3、11）', async present => {
    const { app, publish } = world();
    const first = hub();
    const second = hub();
    if (present) publish.use(registry, first);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry: optional(registry) }).registry;
    const off = bound.use.add({
      key: 'same',
      value: 'outer',
      during: () => bound.use.add({ key: 'same', value: 'inner' }),
    });
    if (!present) {
      publish.use(registry, first);
      await tick();
    }
    expect(first.values()).toEqual(['inner']);
    off();
    expect(first.values(), 'obsolete outer handle cannot remove the replacement').toEqual(['inner']);
    publish.use(registry, second, { priority: 1 });
    await tick();
    expect(first.values()).toEqual([]);
    expect(second.values()).toEqual(['inner']);
    await closeActivations(host, activation);
    expect(second.values()).toEqual([]);
  });

  it('a failed outer registration does not delete a successful reentrant replacement（规则 1、3）', async () => {
    const { app, publish } = world();
    const provider = hub();
    publish.use(registry, provider);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry }).registry;
    expect(() =>
      bound.use.add({
        key: 'same',
        value: 'failed',
        fail: true,
        during: () => bound.use.add({ key: 'same', value: 'inner' }),
      }),
    ).toThrow('registration failed');
    expect(provider.values()).toEqual(['inner']);
    await closeActivations(host, activation);
    expect(provider.values()).toEqual([]);
  });

  it('a registration that fails after its register switched providers leaves nothing on the new provider（规则 1、3）', async () => {
    const { app, publish } = world();
    const second = hub();
    let offFirst = () => {};
    // The selected provider takes itself offline while registering, then reports the failure.
    const first: ReturnType<typeof hub> = {
      offered: [],
      values: () => [],
      register() {
        offFirst();
        throw new Error('registration failed');
      },
    };
    offFirst = publish.use(registry, first, { priority: 1 });
    publish.use(registry, second);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry }).registry;
    expect(() => bound.use.add({ key: 'same', value: 'failed' })).toThrow('registration failed');
    expect(
      second.values(),
      'the caller got no handle, so the re-registration on the new provider is withdrawn',
    ).toEqual([]);
    await closeActivations(host, activation);
    expect(second.values()).toEqual([]);
  });

  it('replacement from the old cleanup wins; its in-flight cleanup is awaited（规则 1、3）', async () => {
    const { app, publish } = world();
    const provider = hub();
    publish.use(registry, provider);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry }).registry;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    bound.use.add({
      key: 'same',
      value: 'old',
      cleanup() {
        bound.use.add({ key: 'same', value: 'inner' });
        return pending;
      },
    });
    bound.use.add({ key: 'same', value: 'outer' });
    expect(provider.values()).toEqual(['inner']);
    expect(provider.offered, 'the superseded outer entry is never offered').toEqual(['old', 'inner']);
    let closed = false;
    const closing = closeActivations(host, activation).then(() => {
      closed = true;
    });
    await tick();
    expect(closed).toBe(false);
    finish();
    await closing;
    expect(provider.values()).toEqual([]);
  });

  it('a stale registration cleanup may throw without removing the live replacement（规则 1、3、4）', async () => {
    const { app, publish, warnings } = world();
    const provider = hub();
    publish.use(registry, provider);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry }).registry;
    bound.use.add({
      key: 'same',
      value: 'outer',
      during: () => bound.use.add({ key: 'same', value: 'inner' }),
      cleanup: () => {
        throw new Error('withdraw failed');
      },
    });
    expect(provider.values()).toEqual(['inner']);
    expect(warnings.flat().map(String).join(' ')).toContain('withdraw failed');
    await closeActivations(host, activation);
    expect(provider.values()).toEqual([]);
  });

  it('asynchronous withdrawal of a superseded registration is awaited and rejection is isolated（规则 1、3、4）', async () => {
    const { app, publish, warnings } = world();
    const provider = hub();
    publish.use(registry, provider);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry }).registry;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, rejectPromise) => {
      reject = rejectPromise;
    });
    bound.use.add({
      key: 'same',
      value: 'outer',
      during: () => bound.use.add({ key: 'same', value: 'inner' }),
      cleanup: () => pending,
    });
    expect(provider.values()).toEqual(['inner']);
    let closed = false;
    const closing = closeActivations(host, activation).then(() => {
      closed = true;
    });
    await tick();
    expect(closed).toBe(false);
    reject(new Error('async withdraw failed'));
    await closing;
    expect(provider.values()).toEqual([]);
    expect(warnings.flat().map(String).join(' ')).toContain('async withdraw failed');
  });

  it('closing inside register withdraws the returned handle and waits for asynchronous cleanup（规则 3）', async () => {
    const { app, publish } = world();
    const provider = hub();
    publish.use(registry, provider);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry }).registry;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    let closing!: Promise<void>;
    bound.use.add({
      key: 'same',
      value: 'late',
      during() {
        closing = closeActivations(host, activation);
      },
      cleanup: () => pending,
    });
    expect(provider.values()).toEqual([]);
    let closed = false;
    const observed = closing.then(() => {
      closed = true;
    });
    await tick();
    expect(closed).toBe(false);
    finish();
    await observed;
  });

  it('re-registration on a new provider skips an entry a reentrant add already registered there（规则 1、3）', async () => {
    const { app, publish } = world();
    const provider = hub();
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry: optional(registry) }).registry;
    // No provider yet: both entries wait. Registering "first" replaces "second" from inside register.
    bound.use.add({
      key: 'first',
      value: 'first',
      during: () => bound.use.add({ key: 'second', value: 'replacement' }),
    });
    bound.use.add({ key: 'second', value: 'original' });
    publish.use(registry, provider);
    await tick();
    expect(provider.offered, 'the replacement is offered once').toEqual(['first', 'replacement']);
    expect(provider.values()).toEqual(['first', 'replacement']);
    await closeActivations(host, activation);
    expect(provider.values()).toEqual([]);
  });

  it('re-registration on a new provider stops once a register callback closed the consumer（规则 3）', async () => {
    const { app, publish } = world();
    const provider = hub();
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry: optional(registry) }).registry;
    let closing!: Promise<void>;
    bound.use.add({
      key: 'first',
      value: 'first',
      during() {
        closing = closeActivations(host, activation);
      },
    });
    bound.use.add({ key: 'second', value: 'second' });
    publish.use(registry, provider);
    await tick();
    await closing;
    expect(provider.offered, 'the entry after the one that closed the consumer is never offered').toEqual(['first']);
    expect(provider.values()).toEqual([]);
  });

  it('a provider that takes itself offline inside register keeps nothing; the next provider gets the entry（规则 3、11）', async () => {
    const { app, publish } = world();
    const first = hub();
    const second = hub();
    const offFirst = publish.use(registry, first);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry: optional(registry) }).registry;
    bound.use.add({ key: 'k', value: 'v', during: () => void offFirst() });
    expect(first.values(), 'the handle from the provider that left is withdrawn on the spot').toEqual([]);
    publish.use(registry, second);
    await tick();
    expect(second.values()).toEqual(['v']);
    await closeActivations(host, activation);
    expect(second.values()).toEqual([]);
  });

  it('switching away and back inside register keeps the handle the reentrant re-registration took（规则 1、3）', async () => {
    const { app, publish } = world();
    const first = hub();
    const second = hub();
    publish.use(registry, first);
    const host = activationHost(app);
    const activation = spawnActivation(host, 'consumer');
    const bound = host.bind(activation, { registry: optional(registry) }).registry;
    let away = false;
    bound.use.add({
      key: 'k',
      value: 'v',
      during() {
        if (away) return;
        away = true;
        // A higher-priority provider comes and goes while the first register call is still running.
        publish.use(registry, second, { priority: 1 })();
      },
    });
    expect(first.offered).toEqual(['v', 'v']);
    expect(first.values(), 'the outer call finds the entry already registered and withdraws its own handle').toEqual([
      'v',
    ]);
    expect(second.values()).toEqual([]);
    await closeActivations(host, activation);
    expect(first.values()).toEqual([]);
  });
});

describe('registrar 的登记落在选中的在场条目上', () => {
  it('服务的实现是 NaN：登记照样落上去，退订时撤掉（规则 11）', async () => {
    const { app, publish } = world();
    const live: string[] = [];
    const numbers = defineService<number, { add(item: string): () => void }>('registrar-nan', port =>
      port.registrar<string>({
        key: item => item,
        register(provider, item) {
          live.push(`${provider}:${item}`);
          return () => void live.pop();
        },
      }),
    );
    publish.use(numbers, Number.NaN);
    const off = app.bind({ numbers }).numbers.use.add('x');
    expect(live).toEqual(['NaN:x']);
    off();
    expect(live).toEqual([]);
  });
});
