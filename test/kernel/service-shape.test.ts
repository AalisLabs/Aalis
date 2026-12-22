import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  pluginsService,
  provide,
  type Registrar,
  type ServiceSelection,
  type Services,
  services,
} from '../../packages/kernel/src/index.js';
import { activationOf, createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { faultsIn, recordSignals } from '../helpers/signals.js';

// ════════════════════════════════════════════════════════════
// caps.xxx 两层：选择层（list / use / present / follow / watch）由内核定、只读；业务层是活句柄，每次访问按
// 「本插件偏好 > 全局偏好 > 优先级 > 位次」重新解析。偏好只经管理面 services.prefer 写，按插件的给 { for }。
// ════════════════════════════════════════════════════════════

interface Kv {
  tag: string;
  get(): string;
}
const kv = defineService<Kv>('zz-shape-kv');
const impl = (tag: string): Kv => ({ tag, get: () => tag });

/** 登记型契约：提供者是一张登记表，业务层只有登记方法 */
interface Hub {
  items: string[];
  add(item: string): () => void;
}
const hub = (): Hub => {
  const items: string[] = [];
  return {
    items,
    add: item => {
      items.push(item);
      return () => void items.splice(items.indexOf(item), 1);
    },
  };
};
const registry = defineService<Hub, { register(item: string): () => void }>('zz-shape-registry', port => {
  const ledger = port.registrar<string>({ key: item => item, register: (h, item) => h.add(item) });
  return { register: item => ledger.add(item) };
});

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function world() {
  const { report, signals } = recordSignals();
  const app = new Kernel({ report });
  apps.push(app);
  const host = app.bind({ provide, services });
  const give = (tag: string, priority = 0) => host.provide.use(kv, impl(tag), { priority, entryId: tag });
  return { app, host, give, signals };
}

/** 一个只声明 kv 的插件，交出它的选择层 */
async function consumer(app: Kernel, name = 'consumer') {
  let selection!: ServiceSelection<Kv>;
  await app.plugins.register(
    definePlugin({
      name,
      uses: { kv: optional(kv) },
      apply: caps => {
        selection = caps.kv;
      },
    }),
  );
  return selection;
}

describe('两层形状（接口约定「声明与装配」、接口约定「基础服务」）', () => {
  it('内置项、宿主服务、默认契约与自定义绑定的 caps.xxx 都是同一个选择层，成员集合固定', () => {
    const custom = defineService<object, { register(): void }>('zz-shape-custom', () => ({ register() {} }));
    const caps = world().app.bind({
      lifecycle,
      provide,
      services,
      pluginsService,
      kv,
      custom,
    });
    for (const [key, selection] of Object.entries(caps))
      expect(Object.keys(selection).sort(), key).toEqual(['follow', 'list', 'present', 'use', 'watch']);
  });
});

describe('业务句柄是活的', () => {
  it('存下来的 use 句柄换人后打到新的那一家，取到的方法在调用时才解析；required 的提供者换人不重启消费者（规则 8、9、10）', async () => {
    const { app, host, give } = world();
    give('a');
    let kvs!: ServiceSelection<Kv>;
    let applied = 0;
    await app.plugins.register(
      definePlugin({
        name: 'reader',
        uses: { kv },
        apply: caps => {
          applied++;
          kvs = caps.kv;
        },
      }),
    );
    const stored = kvs.use;
    const method = stored.get;
    give('b', 1);
    expect(stored.tag).toBe('b');
    expect(method()).toBe('b');
    host.services.use.prefer(kv, 'a');
    expect(stored.tag).toBe('a');
    await pluginsSettled(app);
    expect([app.plugins.getPlugin('reader')?.state, applied], '提供者换人不重启消费者').toEqual(['active', 1]);
  });

  it('选不到时访问 use 的成员同步抛 ServiceUnavailableError，点名是哪个服务、谁声明的；present 为假（规则 10）', async () => {
    const { app } = world();
    const kvs = await consumer(app);
    expect(kvs.present).toBe(false);
    expect(() => kvs.use.get).toThrow(expect.objectContaining({ name: 'ServiceUnavailableError' }));
    expect(() => kvs.use.get).toThrow(
      expect.objectContaining({
        code: 'service-unavailable',
        service: kv.name,
        consumer: 'consumer',
        provider: undefined,
      }),
    );
  });

  it('then、symbol 键与 toJSON 不转发：await 句柄得到句柄本身，序列化不触发解析，symbol 键读到 undefined（接口约定「句柄转发什么」）', async () => {
    const { app } = world();
    const kvs = await consumer(app);
    expect(await kvs.use).toBe(kvs.use);
    expect(JSON.stringify({ handle: kvs.use })).toBe('{}');
    for (const key of [Symbol.toPrimitive, Symbol.iterator, Symbol('any')])
      expect((kvs.use as unknown as Record<symbol, unknown>)[key]).toBeUndefined();
  });

  it('方法以真实实例作 this 调用：用 # 私有字段的提供者照常工作；提供者是函数时句柄可直接调用（接口约定「句柄转发什么」）', async () => {
    class Private {
      readonly #secret = 'p';
      reveal(): string {
        return this.#secret;
      }
    }
    const priv = defineService<Private>('zz-shape-private');
    const fn = defineService<(x: number) => number>('zz-shape-fn');
    const app = world().app;
    app.bind({ provide }).provide.use(priv, new Private());
    app.bind({ provide }).provide.use(fn, x => x + 1);
    const caps = app.bind({ priv, fn });
    expect(caps.priv.use.reveal()).toBe('p');
    expect(caps.fn.use(1)).toBe(2);
  });

  it('bind 里以 port.provider 为原型的对象上赋值，值落在那个对象自己身上：与函数自带成员同名的 name、length、caller、arguments 也能覆盖，没覆盖的成员照常转发，提供者不被改（接口约定「句柄转发什么」）', () => {
    const real = { name: 'real', length: 9, caller: 'c', arguments: 'a', ping: () => 'pong' };
    const keys = ['name', 'length', 'caller', 'arguments'] as const;
    const named = defineService<typeof real, { ping(): string }>('zz-shape-own-names', port =>
      Object.assign(Object.create(port.provider), Object.fromEntries(keys.map(key => [key, `mine-${key}`]))),
    );
    const app = world().app;
    app.bind({ provide }).provide.use(named, real);
    const bound = app.bind({ named }).named.use;
    for (const key of keys) {
      expect(Object.getOwnPropertyDescriptor(bound, key)).toEqual({
        value: `mine-${key}`,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    expect(bound.ping()).toBe('pong');
    expect(real).toMatchObject({ name: 'real', length: 9, caller: 'c', arguments: 'a' });
  });
});

describe('选择层', () => {
  it('list() 选中的那一条在前、标记与 use 转发到的那一家一致，没撤回的同一条登记再列出时是同一个句柄（规则 9、10）', async () => {
    const { app, give } = world();
    give('a');
    give('b', 1);
    const kvs = await consumer(app);
    const entries = kvs.list();
    expect(entries.map(p => [p.id, p.selected])).toEqual([
      ['b', true],
      ['a', false],
    ]);
    expect(Object.keys(entries[0]).sort()).toEqual(['id', 'label', 'priority', 'selected', 'use']);
    expect(entries.find(p => p.selected)?.use.tag).toBe(kvs.use.tag);
    expect(kvs.list()[1].use).toBe(entries[1].use);
  });

  it('list() 条目的 use 钉在那一条登记：同一个 id 换了新实例，钉住的句柄抛错而不打到新实例，重新 list() 取到新的（规则 10）', async () => {
    const { app, host } = world();
    const off = host.provide.use(kv, impl('old'), { entryId: 'a' });
    const kvs = await consumer(app);
    const pinned = kvs.list().find(p => p.selected)!.use;
    expect(pinned.get()).toBe('old');
    off();
    // use 不钉住哪一家：它的错误不点名刚撤回的那一家
    expect(() => kvs.use.get).toThrow(expect.objectContaining({ code: 'service-unavailable', provider: undefined }));
    host.provide.use(kv, impl('new'), { entryId: 'a' });
    expect(() => pinned.get()).toThrow(
      expect.objectContaining({
        name: 'ServiceUnavailableError',
        code: 'service-unavailable',
        service: kv.name,
        consumer: 'consumer',
        provider: 'a',
      }),
    );
    expect(kvs.list()[0].use.get()).toBe('new');
  });

  it('已撤回的条目在下一次 list() 时作废（还在场的不动）：它的 bind 经资源口建的归属表随即退订，不留到本激活关闭', async () => {
    const app = createInspectableKernel({ report() {} });
    apps.push(app);
    const host = app.bind({ provide });
    let bound = 0;
    const followed = defineService<Kv, Kv>('zz-shape-followed', port => {
      bound++;
      port.registrar<string>({ key: item => item, register: () => () => {} });
      return port.provider;
    });
    const off = host.provide.use(followed, impl('a'));
    let selection!: ServiceSelection<Kv>;
    await app.plugins.register(
      definePlugin({
        name: 'lister',
        uses: { followed: optional(followed) },
        apply({ followed }) {
          selection = followed;
        },
      }),
    );
    // 每个目标的归属表在撤回链上记一条订阅
    const subscriptions = () =>
      activationOf(app, 'lister')
        ?.resources.withdrawals.labels()
        .filter(label => label === 'watch:zz-shape-followed').length;
    // 第 1 次 bind 是 use 的，第 2 次是这一条 list() 条目的；条目还在场，再读 list() 取到的仍是那一个句柄，不另装配
    expect(selection.list()[0].use.get()).toBe('a');
    expect(selection.list()[0].use.get()).toBe('a');
    expect([bound, subscriptions()]).toEqual([2, 2]);
    off();
    expect(subscriptions()).toBe(2);
    expect(selection.list()).toEqual([]);
    expect(subscriptions()).toBe(1);
  });

  it('list() 清退已撤回条目的回调里改了偏好、又发布了一家：交回的次序与选中的是清退之后的（规则 9、10）', async () => {
    const app = createInspectableKernel({ report() {} });
    apps.push(app);
    const host = app.bind({ provide, services });
    // 登记在一家上的项被撤回时：把偏好设给 b，再发布优先级更高的 c
    const bus = defineService<string, Registrar<string>>('zz-shape-relist', port =>
      port.registrar<string>({
        key: item => item,
        register: () => () => {
          host.services.use.prefer('zz-shape-relist', 'b');
          host.provide.use(bus, 'c', { entryId: 'c', priority: 10 });
        },
      }),
    );
    const off = host.provide.use(bus, 'a', { entryId: 'a' });
    host.provide.use(bus, 'b', { entryId: 'b' });
    const selection = app.bind({ bus }).bus;
    // 跟随的清理里读 list()：a 撤回时这条清理排在钉在 a 上的句柄之前跑，清退由这一次 list() 做，a 上那一项的撤回在它里面跑
    const listed: [string, boolean][][] = [];
    selection.follow(() => () => void listed.push(selection.list().map(row => [row.id, row.selected])));
    selection.list()[0].use.add('x');
    off();
    expect(listed).toEqual([
      [
        ['b', true],
        ['c', false],
      ],
    ]);
    expect(host.services.use.inspect('zz-shape-relist').map(row => row.contextId)).toEqual(['b', 'c']);
  });

  it('本插件偏好优先于全局偏好，只作用于那一个插件（规则 9；接口约定「口径」、接口约定「偏好」）', async () => {
    const { app, host, give } = world();
    give('a');
    give('b');
    give('c');
    const mine = await consumer(app, 'mine');
    const other = await consumer(app, 'other');
    host.services.use.prefer(kv, 'b');
    host.services.use.prefer(kv, 'c', { for: 'mine' });
    expect(host.services.use.preferred(kv, { for: 'mine' })).toBe('c');
    expect([mine.use.tag, other.use.tag]).toEqual(['c', 'b']);
    // 排在本插件偏好之后的是全局偏好的那一家：去掉前面的，选中的就是下一条
    expect(mine.list().map(entry => entry.use.tag)).toEqual(['c', 'b', 'a']);
    host.services.use.unprefer(kv, { for: 'mine' });
    expect(mine.use.tag).toBe('b');
  });

  it('管理面的 inspect 给 { for } 按那个插件的解析顺序排列，标出选中的那一条（规则 9；接口约定「动态查询」、接口约定「口径」）', async () => {
    const { app, host, give } = world();
    give('a');
    give('b', 1);
    give('c');
    await consumer(app, 'mine');
    host.services.use.prefer(kv, 'c', { for: 'mine' });
    host.services.use.prefer(kv, 'a');
    const rows = (scope?: { for: string }) =>
      host.services.use.inspect(kv, scope).map(info => [info.contextId, info.selected]);
    expect(rows({ for: 'mine' })).toEqual([
      ['c', true],
      ['a', false],
      ['b', false],
    ]);
    expect(rows({ for: 'other' })).toEqual([
      ['a', true],
      ['b', false],
      ['c', false],
    ]);
    expect(rows()).toEqual(rows({ for: 'other' }));
    expect(Object.keys(host.services.use.inspect(kv)[0]).sort()).toEqual([
      'contextId',
      'exclusive',
      'label',
      'priority',
      'seat',
      'selected',
    ]);
  });

  it('插件经 services 查：get、all 与不给 for 的 inspect 按全局口径，不看它自己的本插件偏好（接口约定「口径」）', async () => {
    const { app, host, give } = world();
    give('a');
    give('b', 1);
    let caps!: { kv: ServiceSelection<Kv>; services: ServiceSelection<Services> };
    await app.plugins.register(
      definePlugin({
        name: 'mine',
        uses: { kv: optional(kv), services },
        apply: bound => {
          caps = bound;
        },
      }),
    );
    host.services.use.prefer(kv, 'a', { for: 'mine' });
    const query = caps.services.use;
    expect(caps.kv.use.tag).toBe('a');
    expect(query.get(kv)?.tag).toBe('b');
    expect(query.all(kv).map(view => view.contextId)).toEqual(['b', 'a']);
    expect(query.inspect(kv).map(info => info.contextId)).toEqual(['b', 'a']);
  });

  it('偏好指向的那家不在场时按下一级挑，回来后自动切回（规则 9）', async () => {
    const { app, host, give } = world();
    give('a');
    const off = give('b');
    const kvs = await consumer(app);
    host.services.use.prefer(kv, 'b', { for: 'consumer' });
    off();
    expect(kvs.use.tag).toBe('a');
    give('b');
    expect(kvs.use.tag).toBe('b');
  });

  it('本插件偏好变化时 follow 先跑旧清理再以新的那一家重挂（规则 11）', async () => {
    const { app, host, give } = world();
    give('a');
    give('b');
    const kvs = await consumer(app);
    const log: string[] = [];
    kvs.follow(handle => {
      const { tag } = handle;
      log.push(`attach ${tag}`);
      return () => void log.push(`cleanup ${tag}`);
    });
    host.services.use.prefer(kv, 'b', { for: 'consumer' });
    await pluginsSettled(app);
    await expect.poll(() => log).toEqual(['attach a', 'cleanup a', 'attach b']);
  });

  it('use 上的登记在本插件的选择换人时整体重挂（规则 11）', async () => {
    const { app, host } = world();
    const [a, b] = [hub(), hub()];
    host.provide.use(registry, a, { entryId: 'a' });
    host.provide.use(registry, b, { entryId: 'b' });
    await app.plugins.register(
      definePlugin({
        name: 'registrant',
        uses: { registry },
        apply: ({ registry }) => void registry.use.register('x'),
      }),
    );
    expect([a.items, b.items]).toEqual([['x'], []]);
    host.services.use.prefer(registry, 'b', { for: 'registrant' });
    await expect.poll(() => [a.items, b.items]).toEqual([[], ['x']]);
  });
});

describe('follow 的句柄钉在挂上的那一条登记', () => {
  interface Marked {
    marks: string[];
    mark(m: string): void;
  }
  const marked = defineService<Marked>('zz-shape-marked');
  const make = (): Marked => {
    const marks: string[] = [];
    return { marks, mark: m => void marks.push(m) };
  };

  it('同一个 id 换了新实例：旧挂载的异步清理仍打到旧实例，新实例另挂一次，不报故障（规则 11；接口约定「follow 交出的句柄」）', async () => {
    const { app, host, signals } = world();
    const [v1, v2] = [make(), make()];
    const off = host.provide.use(marked, v1, { entryId: 'same' });
    let selection!: ServiceSelection<Marked>;
    await app.plugins.register(
      definePlugin({
        name: 'follower',
        uses: { marked: optional(marked) },
        apply: caps => {
          selection = caps.marked;
        },
      }),
    );
    selection.follow(handle => {
      handle.mark('attach');
      return async () => {
        await Promise.resolve();
        handle.mark('cleanup');
      };
    });
    off();
    host.provide.use(marked, v2, { entryId: 'same' });
    await expect.poll(() => v2.marks).toEqual(['attach']);
    expect(v1.marks).toEqual(['attach', 'cleanup']);
    expect(faultsIn(signals)).toEqual([]);
  });

  it('提供者撤回时清理仍调得到它（setGuard 这样的 setter），不报故障；清理落定之后句柄才失效（接口约定「follow 交出的句柄」）', async () => {
    interface Guarded {
      guard?: string;
      setGuard(guard?: string): void;
    }
    const guarded = defineService<Guarded>('zz-shape-guarded');
    const hub: Guarded = {
      setGuard(guard) {
        this.guard = guard;
      },
    };
    const { app, signals } = world();
    await app.plugins.register(
      definePlugin({
        name: 'hub',
        uses: { provide },
        apply: ({ provide }) => void provide.use(guarded, hub),
      }),
    );
    let held!: Guarded;
    await app.plugins.register(
      definePlugin({
        name: 'guard',
        uses: { guarded: optional(guarded) },
        apply: ({ guarded }) =>
          void guarded.follow(handle => {
            held = handle;
            handle.setGuard('on');
            return () => handle.setGuard(undefined);
          }),
      }),
    );
    expect(hub.guard).toBe('on');
    await app.plugins.unload('hub');
    expect(hub.guard).toBeUndefined();
    expect(faultsIn(signals)).toEqual([]);
    expect(() => held.guard).toThrow(
      expect.objectContaining({
        code: 'service-unavailable',
        service: guarded.name,
        consumer: 'guard',
        provider: 'hub',
      }),
    );
  });

  it('清理同步抛错：报一条撤回抛错，句柄照常失效（规则 4；接口约定「follow 交出的句柄」）', async () => {
    const { app, host, signals } = world();
    const off = host.provide.use(marked, make());
    let selection!: ServiceSelection<Marked>;
    await app.plugins.register(
      definePlugin({
        name: 'follower',
        uses: { marked: optional(marked) },
        apply: caps => {
          selection = caps.marked;
        },
      }),
    );
    let held!: Marked;
    selection.follow(handle => {
      held = handle;
      return () => {
        throw new Error('cleanup boom');
      };
    });
    off();
    await pluginsSettled(app);
    expect(faultsIn(signals)).toEqual([
      { code: 'withdraw-threw', instance: 'follower', service: marked.name, error: new Error('cleanup boom') },
    ]);
    expect(() => held.marks).toThrow(
      expect.objectContaining({
        code: 'service-unavailable',
        service: marked.name,
        consumer: 'follower',
        provider: 'root',
      }),
    );
  });

  it('钉住的句柄作废时撤掉它的 bind 登记的切断项：提供者换人多次，旧实例都可回收', async () => {
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    const { app, host } = world();
    let selection!: ServiceSelection<{ register(item: string): () => void }>;
    await app.plugins.register(
      definePlugin({
        name: 'registrant',
        uses: { registry: optional(registry) },
        apply: caps => {
          selection = caps.registry;
        },
      }),
    );
    let attached = 0;
    selection.follow(handle => {
      attached++;
      handle.register('x');
    });
    const refs: WeakRef<Hub>[] = [];
    // 每轮的局部量放在单独的函数里：留在测试函数的帧上会被当成仍可达
    const round = async (): Promise<void> => {
      const instance = hub();
      refs.push(new WeakRef(instance));
      const off = host.provide.use(registry, instance, { entryId: 'same' });
      await pluginsSettled(app);
      off();
      await pluginsSettled(app);
    };
    for (let i = 0; i < 5; i++) await round();
    await new Promise(resolve => setTimeout(resolve, 0));
    gc();
    expect(attached).toBe(5);
    expect(refs.filter(ref => ref.deref() !== undefined)).toHaveLength(0);
  });
});

describe('自定义绑定', () => {
  it('经 follow 句柄做的登记打到挂上的那一家，随这次挂载一起撤回（规则 11；接口约定「follow 交出的句柄」）', async () => {
    const { app, host } = world();
    const [a, b] = [hub(), hub()];
    host.provide.use(registry, a, { entryId: 'a' });
    host.provide.use(registry, b, { entryId: 'b' });
    await app.plugins.register(
      definePlugin({
        name: 'registrant',
        uses: { registry },
        apply: ({ registry }) => void registry.follow(handle => void handle.register('x')),
      }),
    );
    expect([a.items, b.items]).toEqual([['x'], []]);
    host.services.use.prefer(registry, 'b', { for: 'registrant' });
    await expect.poll(() => [a.items, b.items]).toEqual([[], ['x']]);
  });

  it('资源口的 present 与选择层同口径：绑定判在不在不必接错误', () => {
    const probe = defineService<object, { present(): boolean }>('zz-shape-probe', port => ({
      present: () => port.present,
    }));
    const { app, host } = world();
    const caps = app.bind({ probe: optional(probe) });
    expect(caps.probe.use.present()).toBe(false);
    const off = host.provide.use(probe, {});
    const pinned = caps.probe.list()[0].use;
    expect([caps.probe.use.present(), pinned.present()]).toEqual([true, true]);
    off();
    expect([caps.probe.use.present(), pinned.present()]).toEqual([false, false]);
  });

  it('在活句柄之上包装或添加成员：没覆盖的成员照常转发，选谁仍由内核定（规则 10；接口约定「句柄转发什么」）', async () => {
    interface Chat {
      tag: string;
      chat(req: { text: string; caller?: string }): string;
    }
    const llm = defineService<Chat, Chat>('zz-shape-llm', port =>
      Object.assign(Object.create(port.provider) as Chat, {
        chat: (req: { text: string }) => port.provider.chat({ ...req, caller: port.id }),
      }),
    );
    const { app, host } = world();
    const model = (tag: string): Chat => ({ tag, chat: req => `${tag}:${req.text}@${req.caller}` });
    host.provide.use(llm, model('a'), { entryId: 'a' });
    let caps!: { llm: ServiceSelection<Chat> };
    await app.plugins.register(
      definePlugin({
        name: 'caller',
        uses: { llm },
        apply: c => {
          caps = c;
        },
      }),
    );
    expect([caps.llm.use.tag, caps.llm.use.chat({ text: 'hi' })]).toEqual(['a', 'a:hi@caller']);
    host.provide.use(llm, model('b'), { priority: 1, entryId: 'b' });
    expect([caps.llm.use.tag, caps.llm.use.chat({ text: 'hi' })]).toEqual(['b', 'b:hi@caller']);
    const a = caps.llm.list().find(p => p.id === 'a');
    expect(a?.use.chat({ text: 'x' })).toBe('a:x@caller');
  });
});

describe('缺席与初始化重试', () => {
  it('钉住的句柄失效不按 required 依赖不可用处理、不自动重试：插件转 error，说明点名那一条（规则 7）', async () => {
    const { app, give } = world();
    const offA = give('a', 1);
    give('b');
    await app.plugins.register(
      definePlugin({
        name: 'pinned',
        uses: { kv },
        apply: ({ kv }) => {
          const pinned = kv.list()[0].use;
          // required 的 kv 还有 b，这次激活站得住；钉在 a 上的句柄随 a 撤回失效
          offA();
          void pinned.get();
        },
      }),
    );
    // 登记在失败、开始回滚时返回：失败当场记下，关完之后是 error，不回到等待
    expect(app.plugins.getPlugin('pinned')?.failure).toMatchObject({
      code: 'service-unavailable',
      service: kv.name,
      consumer: 'pinned',
      provider: 'a',
    });
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('pinned')?.state).toBe('error');
  });

  it('follow 交出的句柄作废之后同样不按 required 依赖不可用处理、不自动重试：插件转 error（规则 7；接口约定「follow 交出的句柄」）', async () => {
    const { app, give } = world();
    give('a');
    let applied = 0;
    await app.plugins.register(
      definePlugin({
        name: 'followed',
        uses: { kv },
        apply: ({ kv }) => {
          if (applied++ > 0) return;
          let handle!: Kv;
          // 退订当场清理这次挂载，交出的句柄随之作废；required 的 kv 还在，这次激活站得住
          kv.follow(h => {
            handle = h;
          })();
          void handle.get();
        },
      }),
    );
    expect(app.plugins.getPlugin('followed')?.failure).toMatchObject({
      code: 'service-unavailable',
      service: kv.name,
      consumer: 'followed',
      provider: 'a',
    });
    await pluginsSettled(app);
    expect([app.plugins.getPlugin('followed')?.state, applied]).toEqual(['error', 1]);
  });
});
