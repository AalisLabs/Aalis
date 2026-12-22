import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  definePlugin,
  defineService,
  type Kernel,
  lifecycle,
  optional,
  provide,
  type Registrar,
  services,
} from '../../packages/kernel/src/index.js';
import { ServiceContainer } from '../../packages/kernel/src/primitives/services.js';
import { closeActivations, createActivationFixture, spawnActivation } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';
import { activationHost, createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { faultsIn, recordSignals } from '../helpers/signals.js';

const OWNER = Symbol('owner');

/** 让手头排着的微任务都跑完：之后还没发生的，是在等别的事落定 */
const tick = () => new Promise<void>(r => setImmediate(r));

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function world() {
  const { report, signals } = recordSignals();
  const app = createInspectableKernel({ report });
  apps.push(app);
  return { app, signals, host: app.bind({ provide }).provide };
}

/** 句柄按登记身份存，同名可以并存——用来发现按旧快照把同一条挂了两次，不被按名覆盖掩盖 */
function uniqueHub() {
  const live = new Map<number, { key: string; body: string }>();
  let seq = 0;
  return {
    register(key: string, body: string, onRegister?: () => void) {
      const id = ++seq;
      live.set(id, { key, body });
      onRegister?.();
      return () => void live.delete(id);
    },
    leftover() {
      return [...live.values()].map(r => `${r.key}=${r.body}`);
    },
  };
}

type UniqueHub = ReturnType<typeof uniqueHub>;
interface Slot {
  key: string;
  body: string;
  onRegister?: () => void;
}
const slots = defineService<UniqueHub, { add(slot: Slot): () => void }>('zz-bind-slots', port => {
  const book = port.registrar<Slot>({
    key: s => s.key,
    register: (hub, slot) => hub.register(slot.key, slot.body, slot.onRegister),
  });
  return { add: slot => book.add(slot) };
});

describe('registrar：重入替换后续键不留孤儿', () => {
  it('合成枢纽：归属表里已有后续键，首挂时 register 重入替换该键，每键一条且关闭后空（规则 1、3）', async () => {
    const { app, host } = world();
    const a = uniqueHub();
    let bound!: { add(slot: Slot): () => void };
    await app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { slots: optional(slots) },
        apply({ slots }) {
          bound = slots.use;
          slots.use.add({
            key: 'head',
            body: 'head-1',
            onRegister: () => bound.add({ key: 'z', body: 'z-reenter' }),
          });
          slots.use.add({ key: 'keep', body: 'keep-1' });
          slots.use.add({ key: 'z', body: 'z-ledger' });
        },
      }),
    );
    expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
    host.use(slots, a, { priority: 1, entryId: 'root/a' });
    await tick();
    const during = a.leftover();
    await app.stop();
    expect({ during: [...during].sort(), after: a.leftover() }).toEqual({
      during: ['head=head-1', 'keep=keep-1', 'z=z-reenter'],
      after: [],
    });
  });

  it('同键替换在当前提供者上立即重挂；换人只带最新条目（规则 1、11）', async () => {
    const { app, host } = world();
    const a = uniqueHub();
    const b = uniqueHub();
    host.use(slots, a, { priority: 1, entryId: 'root/a' });
    const activation = spawnActivation(activationHost(app), 'c');
    const bound = activationHost(app).bind(activation, { slots }).slots;
    bound.use.add({ key: 't', body: 'v1' });
    expect(a.leftover()).toEqual(['t=v1']);
    bound.use.add({ key: 't', body: 'v2' });
    expect(a.leftover(), '同键替换须立刻在当前提供者上只留新条目').toEqual(['t=v2']);
    host.use(slots, b, { priority: 2, entryId: 'root/b' });
    await tick();
    expect(a.leftover(), '旧提供者上的当前登记随换人撤回').toEqual([]);
    expect(b.leftover(), '新提供者只挂最新条目').toEqual(['t=v2']);
    await closeActivations(activationHost(app), activation);
    expect(a.leftover()).toEqual([]);
    expect(b.leftover()).toEqual([]);
  });
});

describe('follow：只认函数当清理，别的返回值当作没有清理', () => {
  it('跟随回调返回 Promise（违反同步返回的要求）：内核不接它、不报故障，换人与关闭照常', async () => {
    const { app, host, signals } = world();
    const d = defineService<{ tag: string }>('zz-bind-thenable-attach');
    host.use(d, { tag: 'a' }, { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(app), 'c');
    const ref = activationHost(app).bind(activation, { ref: d }).ref;
    const returned = new Promise<void>(() => {});
    const then = vi.spyOn(returned, 'then');
    // FollowCleanup 不含 Promise；运行期绕过类型时，返回值不是函数就当没有清理
    // @ts-expect-error 期望 TS 拒绝返回 Promise
    ref.follow(() => returned);
    host.use(d, { tag: 'b' }, { entryId: 'root/b', priority: 2 });
    await closeActivations(activationHost(app), activation);
    expect(then).not.toHaveBeenCalled();
    expect(faultsIn(signals)).toEqual([]);
  });

  it('返回数字不得当 cleanup，换人与关闭不抛（规则 11）', async () => {
    const { app, host, signals } = world();
    const d = defineService<{ tag: string }>('zz-bind-number-cleanup');
    host.use(d, { tag: 'a' }, { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(app), 'c');
    const ref = activationHost(app).bind(activation, { ref: d }).ref;
    // @ts-expect-error 非函数返回值不得当 cleanup
    ref.follow(() => 1);
    host.use(d, { tag: 'b' }, { entryId: 'root/b', priority: 2 });
    await tick();
    await closeActivations(activationHost(app), activation);
    expect(faultsIn(signals)).toEqual([]);
  });

  it('返回对象不得当 cleanup，关闭不抛（规则 11）', async () => {
    const { app, host, signals } = world();
    const d = defineService<{ tag: string }>('zz-bind-object-cleanup');
    host.use(d, { tag: 'a' }, { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(app), 'c');
    const ref = activationHost(app).bind(activation, { ref: d }).ref;
    // @ts-expect-error 对象不得当 cleanup
    ref.follow(() => ({ close() {} }));
    await closeActivations(activationHost(app), activation);
    expect(faultsIn(signals)).toEqual([]);
  });
});

describe('描述符与 optional 包装：造出即冻结，插件定义只收本份内核造的', () => {
  it('改名、换 bind、挂字段都抛 TypeError（接口约定「描述符」）', () => {
    const d = defineService<{ n: number }>('zz-bind-frozen');
    const o = optional(d);
    expect(() => {
      (d as { name: string }).name = 'zz-bind-renamed';
    }).toThrow(TypeError);
    expect(() => {
      (d as { bind: unknown }).bind = () => ({});
    }).toThrow(TypeError);
    expect(() => Object.assign(d, { optional: true })).toThrow(TypeError);
    expect(() => {
      (o as { optional: unknown }).optional = defineService('zz-bind-other');
    }).toThrow(TypeError);
    expect(() => Object.assign(o, { extra: 1 })).toThrow(TypeError);
    expect(d.name).toBe('zz-bind-frozen');
    expect(o.optional).toBe(d);
  });

  const d = defineService<{ n: number }>('zz-bind-hand');
  it.each([
    ['手写的 { name, bind }', () => ({ name: 'zz-bind-hand', bind: (port: { provider: unknown }) => port.provider })],
    ['缺 name 的手写对象', () => ({ bind: (port: { provider: unknown }) => port.provider })],
    ['描述符的展开副本', () => ({ ...d })],
    ['展开副本上挂自有 optional 字段', () => ({ ...d, optional: d })],
    ['optional 包装的展开副本', () => ({ ...optional(d) })],
    ['optional() 里包着手写对象', () => optional({ ...d })],
    ['optional() 套 optional()', () => optional(optional(d) as never)],
    ['以描述符为原型派生的对象', () => Object.create(d)],
    ['null', () => null],
  ])('手写的对象放进 uses：定义时拒绝（%s）（接口约定「描述符」）', (_label, make) => {
    expect(() => definePlugin({ name: 'c', uses: { s: make() as never }, apply() {} })).toThrow(
      expect.objectContaining({ code: 'plugin-uses-invalid-descriptor', plugin: 'c', key: 's' }),
    );
  });

  it('没经 definePlugin 的定义带手写描述符：登记时拒绝并往外报一条（规则 15；接口约定「描述符」）', async () => {
    const { app, signals } = world();
    const handwritten = { name: 'c', uses: { s: { ...d } }, apply() {} };
    expect(app.plugins.register(handwritten as never)).toBe(false);
    expect(app.plugins.getStatus()).toEqual([]);
    await tick(); // 管理器的信号推迟一个微任务交给宿主
    expect(signals.filter(signal => signal.code === 'plugin-register-invalid')).toEqual([
      {
        code: 'plugin-register-invalid',
        instance: '',
        error: expect.objectContaining({ code: 'plugin-uses-invalid-descriptor', plugin: 'c', key: 's' }),
      },
    ]);
  });

  it('真正的 optional() 缺席时仍激活（规则 5、6）', async () => {
    const { app } = world();
    const d = defineService<{ n: number }>('zz-bind-real-opt');
    let ran = false;
    await app.plugins.register(
      definePlugin({
        name: 'c',
        uses: { s: optional(d) },
        apply() {
          ran = true;
        },
      }),
    );
    expect(ran).toBe(true);
    expect(app.plugins.getPlugin('c')?.state).toBe('active');
  });
});

describe('provide：空实现与非有限 priority 拒绝', () => {
  it('第一个参数不是描述符（没有服务名）：拒绝，不登记到空名字下（接口约定「描述符」）', () => {
    const { app } = world();
    const publish = app.bind({ provide }).provide.use as (descriptor: unknown, implementation: unknown) => unknown;
    for (const wrong of [{}, { name: '' }, { name: '  ' }, { name: 7 }, { bind() {} }]) {
      expect(() => publish(wrong, { n: 1 })).toThrow(expect.objectContaining({ code: 'provide-invalid-descriptor' }));
    }
    // 手写对象只要带着服务名，照常按名字登记
    publish({ name: 'zz-bind-by-name' }, { n: 1 });
    expect(app.bind({ services }).services.use.get('zz-bind-by-name')).toEqual({ n: 1 });
  });

  it('provide(null) 抛，提供者 error、消费者不得 active（规则 6、7）', async () => {
    const ping = defineService<{ ping(): string }>('zz-bind-null');
    const { app, host } = world();
    expect(() => host.use(ping, null as never)).toThrow(
      expect.objectContaining({ code: 'provide-empty-implementation', service: ping.name }),
    );

    await app.plugins.register(
      definePlugin({
        name: 'null-prov',
        uses: { provide },
        apply({ provide }) {
          provide.use(ping, null as never);
        },
      }),
    );
    let required: unknown = 'unset';
    await app.plugins.register(
      definePlugin({
        name: 'null-cons',
        uses: { ping },
        apply({ ping }) {
          required = ping.use.ping();
        },
      }),
    );
    expect(app.plugins.getPlugin('null-prov')?.state).toBe('error');
    expect(app.plugins.getPlugin('null-prov')?.failure).toMatchObject({
      code: 'provide-empty-implementation',
      service: ping.name,
    });
    expect(required).toBe('unset');
    expect(app.plugins.getPlugin('null-cons')?.state).not.toBe('active');
  });

  it('provide(undefined) 抛，不得提供者 active 而消费者永久 pending（规则 6、7）', async () => {
    const ping = defineService<{ ping(): string }>('zz-bind-undef');
    const { app, host } = world();
    expect(() => host.use(ping, undefined as never)).toThrow(
      expect.objectContaining({ code: 'provide-empty-implementation', service: ping.name }),
    );

    await app.plugins.register(
      definePlugin({
        name: 'undef-prov',
        uses: { provide },
        apply({ provide }) {
          provide.use(ping, undefined as never);
        },
      }),
    );
    await app.plugins.register(definePlugin({ name: 'undef-cons', uses: { ping }, apply() {} }));
    expect(app.plugins.getPlugin('undef-prov')?.state).toBe('error');
    expect(app.plugins.getPlugin('undef-prov')?.failure).toMatchObject({
      code: 'provide-empty-implementation',
      service: ping.name,
    });
    expect(app.plugins.getPlugin('undef-cons')?.state).toBe('pending');
  });

  it('priority 非有限数字抛；随后有限 10 仍可登记', () => {
    const { app, host } = world();
    const kv = defineService<{ get(): number }>('zz-bind-prio');
    expect(() => host.use(kv, { get: () => 2 }, { priority: 'high' as never, entryId: 'root/b' })).toThrow(
      expect.objectContaining({ code: 'provide-invalid-priority', service: kv.name, priority: 'high' }),
    );
    expect(() => host.use(kv, { get: () => 2 }, { priority: Number.NaN, entryId: 'root/n' })).toThrow(
      expect.objectContaining({ code: 'provide-invalid-priority', service: kv.name, priority: Number.NaN }),
    );
    expect(() => host.use(kv, { get: () => 2 }, { priority: Number.POSITIVE_INFINITY, entryId: 'root/i' })).toThrow(
      expect.objectContaining({
        code: 'provide-invalid-priority',
        service: kv.name,
        priority: Number.POSITIVE_INFINITY,
      }),
    );
    host.use(kv, { get: () => 1 }, { priority: 10, entryId: 'root/a' });
    expect((app.bind({ services }).services.use.get('zz-bind-prio') as { get(): number } | undefined)?.get()).toBe(1);
  });

  it('ServiceContainer.register 同样拒空实现与非有限 priority', () => {
    const c = new ServiceContainer();
    expect(() => c.register('x', null, 'id', OWNER, {})).toThrow(
      expect.objectContaining({ code: 'provide-empty-implementation', service: 'x' }),
    );
    expect(() => c.register('x', undefined, 'id', OWNER, {})).toThrow(
      expect.objectContaining({ code: 'provide-empty-implementation', service: 'x' }),
    );
    expect(() => c.register('x', { v: 1 }, 'id', OWNER, { priority: Number.NaN })).toThrow(
      expect.objectContaining({ code: 'provide-invalid-priority', service: 'x', priority: Number.NaN }),
    );
  });
});

describe('defineService：造时校验 name', () => {
  it('name 是空串或空白：拒绝', () => {
    expect(() => defineService('')).toThrow(expect.objectContaining({ code: 'service-name-empty' }));
    expect(() => defineService('   ')).toThrow(expect.objectContaining({ code: 'service-name-empty' }));
  });
});

describe('bind 抛错：建到一半的目标当场作废，它经资源口登记的一并撤掉（规则 3）', () => {
  interface Table {
    items: Set<string>;
  }
  /** bind 里经归属表登记一条（bind#0、bind#1……），failing() 为真时登记之后抛错 */
  function tableService(name: string, failing: () => boolean) {
    let count = 0;
    return defineService<Table, { touch(): void }>(name, port => {
      const table = port.registrar<string>({
        key: item => item,
        register: (provider, item) => {
          provider.items.add(item);
          return () => void provider.items.delete(item);
        },
      });
      table.add(`bind#${count++}`);
      if (failing()) throw new Error('bind boom');
      return { touch() {} };
    });
  }

  it('follow 挂上时 bind 在登记之后抛错：这一条不留在那一家上', async () => {
    const { app, host, signals } = world();
    let fail = false;
    const table = tableService('zz-bind-throws-follow', () => fail);
    const provider: Table = { items: new Set() };
    host.use(table, provider);
    const bound = app.bind({ table }).table;
    expect([...provider.items]).toEqual(['bind#0']);
    fail = true;
    bound.follow(() => undefined);
    expect(signals).toContainEqual({
      code: 'follow-failed',
      instance: '',
      service: table.name,
      error: new Error('bind boom'),
    });
    expect([...provider.items]).toEqual(['bind#0']);
  });

  it('follow 的挂载回调抛错：为这次挂载钉住的目标当场作废，它装配时登记的那一条不留在那一家上（规则 3、4）', () => {
    const { app, host, signals } = world();
    const table = tableService('zz-attach-throws-follow', () => false);
    const provider: Table = { items: new Set() };
    host.use(table, provider);
    const bound = app.bind({ table }).table;
    bound.follow(() => {
      throw new Error('attach boom');
    });
    expect(signals).toContainEqual({
      code: 'follow-failed',
      instance: '',
      service: table.name,
      error: new Error('attach boom'),
    });
    expect([...provider.items]).toEqual(['bind#0']);
  });

  it('装配时 bind 在登记之后抛错：错误抛给装配的一方，这一条不留', () => {
    const { app, host } = world();
    const table = tableService('zz-bind-throws-assembly', () => true);
    const provider: Table = { items: new Set() };
    host.use(table, provider);
    expect(() => app.bind({ table })).toThrow('bind boom');
    expect([...provider.items]).toEqual([]);
  });

  it('list() 条目的 use 取用时 bind 在登记之后抛错：每次取用都不留', async () => {
    const { app, host } = world();
    let fail = false;
    const table = tableService('zz-bind-throws-list', () => fail);
    const provider: Table = { items: new Set() };
    host.use(table, provider);
    const bound = app.bind({ table }).table;
    const [entry] = bound.list();
    fail = true;
    for (let i = 0; i < 3; i++) expect(() => entry.use).toThrow('bind boom');
    expect([...provider.items]).toEqual(['bind#0']);
  });
});

describe('uses 里同一服务既 required 又 optional：关闭先后按 required 算（规则 13）', () => {
  it('同一份 uses 里 required 与 optional 不论谁在前，提供者都等它关完；只 optional 的不等', async () => {
    const { app } = world();
    const svc = defineService<{ v: number }>('t:dual-use');
    const gate = deferred<void>();
    const consumer = (name: string, uses: Record<string, unknown>) =>
      definePlugin({
        name,
        uses: { lifecycle, ...uses },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => gate.promise),
      });
    await app.plugins.register(
      definePlugin({ name: 'provider', uses: { provide }, apply: ({ provide }) => void provide.use(svc, { v: 1 }) }),
    );
    await app.plugins.register(consumer('both', { a: svc, b: optional(svc) }));
    await app.plugins.register(consumer('both-optional-first', { b: optional(svc), a: svc }));
    await app.plugins.register(consumer('only-optional', { b: optional(svc) }));

    // 停机把四个一起拿下：提供者等必需它的两个关完，只 optional 的那个不在它等的里面
    const stopped = app.stop();
    await tick();
    const provider = app.plugins.getStatus().find(status => status.instanceId === 'provider');
    expect([...(provider?.waitingFor ?? [])].sort()).toEqual(['both', 'both-optional-first']);
    gate.resolve();
    await stopped;
  });
});

describe('提供者开始关时等挂在它服务上的跟随者交接落定（规则 3、12、17）', () => {
  // 归属表创建即跟随：提供者自己撤下服务时，跟随者的撤回当场发起；提供者随后开始关，要等这次撤回落定才清理
  it('提供者先自己撤下服务、跟随者的撤回还没落定：开始关之后 waitingFor 点名跟随者，撤回落定后才关完', async () => {
    const { host } = createActivationFixture();
    let release!: () => void;
    const pending = new Promise<void>(resolve => {
      release = resolve;
    });
    const hub = defineService<{ add(x: string): () => Promise<void> }, { add(x: string): void }>('t:dual-hub', port => {
      const registry = port.registrar({ key: (x: string) => x, register: (p, x: string) => p.add(x) });
      return { add: (x: string) => void registry.add(x) };
    });
    const provider = spawnActivation(host, 'provider');
    const off = host.bind(provider, { provide }).provide.use(hub, { add: () => () => pending });
    const consumer = spawnActivation(host, 'consumer');
    host.bind(consumer, { h: hub }).h.use.add('k');
    off();
    const started = deferred();
    provider.resources.onCut(() => started.resolve());
    let closed = false;
    const closing = closeActivations(host, provider).then(() => {
      closed = true;
    });
    await started.promise;
    expect(provider.waitingFor).toEqual(['consumer']);
    await tick();
    expect(closed).toBe(false);
    release();
    await closing;
    await closeActivations(host, consumer, host.root);
  });

  it('手动退订的撤回已经落定：提供者开始关时没有在途的可等，不点名这位使用方', async () => {
    const { host } = createActivationFixture();
    const hub = defineService<{ add(x: string): () => unknown }, Registrar<string>>('t:settled-hub', port =>
      port.registrar({ key: (x: string) => x, register: (p, x: string) => p.add(x) }),
    );
    const provider = spawnActivation(host, 'provider');
    host
      .bind(provider, { provide })
      .provide.use(hub, { add: x => (x === 'slow' ? () => Promise.resolve() : () => {}) });
    const consumer = spawnActivation(host, 'consumer');
    const table = host.bind(consumer, { h: hub }).h.use;
    table.add('kept');
    await table.add('slow')();
    const started = deferred();
    provider.resources.onCut(() => started.resolve());
    const closing = closeActivations(host, provider);
    await started.promise;
    expect(provider.waitingFor).toEqual([]);
    await closing;
    await closeActivations(host, consumer, host.root);
  });
});
