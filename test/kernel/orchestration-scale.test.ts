import { describe, expect, it, vi } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  optional,
  provide,
  type Registrar,
  services,
} from '../../packages/kernel/src/index.js';
import { ActivationHost } from '../../packages/kernel/src/orchestration/activation-host.js';
import { ServiceContainer } from '../../packages/kernel/src/primitives/services.js';
import { Resources } from '../../packages/kernel/src/resources/resources.js';
import { spawnActivation } from '../helpers/activation.js';
import { activationHost, createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 插件变多、依赖链变长时，编排里量的几项次数不按平方涨。每条用例量一项，量的是次数，不量耗时：
// 结果不随机器负载变。没有用例量的不在这里下结论：每次定下要关，都从新定下的那几个沿「等谁」把够得着、还没开始关的
// 激活看一遍，找互相等的。
// ════════════════════════════════════════════════════════════

const log = silentLogger();

/** fn 同步执行期间的 Map 查表次数 */
function mapLookups(fn: () => void): number {
  const get = Map.prototype.get;
  let count = 0;
  Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
    count++;
    return get.call(this, key);
  };
  try {
    fn();
  } finally {
    Map.prototype.get = get;
  }
  return count;
}

/** action 与它引出的评估期间，逐个走过的集合元素数 */
async function setSteps(action: () => unknown): Promise<number> {
  const iterate = Set.prototype[Symbol.iterator];
  let seen = 0;
  Set.prototype[Symbol.iterator] = function (this: Set<unknown>) {
    const all = iterate.call(this);
    const next = all.next.bind(all);
    all.next = () => {
      seen++;
      return next();
    };
    return all;
  };
  try {
    await action();
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    Set.prototype[Symbol.iterator] = iterate;
  }
  return seen;
}

describe('互不依赖的插件变多时，定下要关的查表次数不按平方涨', () => {
  it('互不依赖的激活数翻两番，连同根一起定下要关的查表次数不到八倍', async () => {
    // 记谁等谁在 decide 的同步段里
    const lookups = async (count: number): Promise<number> => {
      const host = new ActivationHost(new ServiceContainer(), reportTo(log));
      for (let i = 0; i < count; i++) spawnActivation(host, `p${i}`);
      const total = mapLookups(() => host.order.decide([...host.owners.values()], reportTo(log)));
      await host.root.closed;
      return total;
    };
    expect((await lookups(400)) / (await lookups(100))).toBeLessThan(8);
  });
});

describe('依赖链变长时，启动里判「该不该起」的次数不按平方涨', () => {
  /**
   * count 级依赖链倒着登记（使用方先于提供者），每一级的初始化隔一个微任务才发布（每次发布各引出一次评估），全部起来为止
   * 问了容器几次：判该不该起与判谁站不住问的是同一句「去掉要走的还有没有人提供」
   */
  async function asked(count: number): Promise<number> {
    const app = new Kernel({ report: reportTo(log) });
    const links = Array.from({ length: count }, (_, i) => defineService<object>(`scale:link${i}`));
    const chain = links.map((link, i) =>
      definePlugin({
        name: `link${i}`,
        uses: i === 0 ? { provide } : { provide, prev: links[i - 1] },
        apply: async ({ provide }) => {
          await Promise.resolve();
          provide.use(link, {});
        },
      }),
    );
    const survives = vi.spyOn(ServiceContainer.prototype, 'survives');
    await Promise.all(chain.reverse().map(definition => app.plugins.register(definition)));
    await pluginsSettled(app);
    const times = survives.mock.calls.length;
    survives.mockRestore();
    expect(app.plugins.getStatus().every(entry => entry.state === 'active')).toBe(true);
    await app.stop();
    return times;
  }

  it('倒着登记的依赖链：每发布一个服务只重判缺它的登记，没有自行撤回就不重判谁站不住；链长翻两番，问的次数不到八倍', async () => {
    expect((await asked(400)) / (await asked(100))).toBeLessThan(8);
  });
});

describe('等着的登记变多时，判「该不该起」的次数不按平方涨', () => {
  /** action 期间编排问了容器几次「去掉要走的还有没有人提供」 */
  async function asked(action: () => false | Promise<unknown>): Promise<number> {
    const survives = vi.spyOn(ServiceContainer.prototype, 'survives');
    await action();
    await new Promise(resolve => setImmediate(resolve));
    const times = survives.mock.calls.length;
    survives.mockRestore();
    return times;
  }
  const count = (app: Kernel, state: string): number =>
    app.plugins.getStatus().filter(entry => entry.state === state).length;

  it('很多登记等着一个一直没来的服务，它们也必需的另一个服务一家家来：只有头一家来时重判；规模翻两番，问的次数不到八倍', async () => {
    const arrivals = async (size: number): Promise<number> => {
      const app = new Kernel({ report: reportTo(log) });
      const arriving = defineService<object>('scale:arriving');
      const absent = defineService<object>('scale:absent');
      await Promise.all(
        Array.from({ length: size }, (_, i) =>
          app.plugins.register(definePlugin({ name: `c${i}`, uses: { arriving, absent }, apply() {} })),
        ),
      );
      const times = await asked(async () => {
        for (let i = 0; i < size; i++)
          await app.plugins.register(
            definePlugin({ name: `p${i}`, uses: { provide }, apply: ({ provide }) => void provide.use(arriving, {}) }),
          );
      });
      expect([count(app, 'active'), count(app, 'pending')]).toEqual([size, size]);
      await app.stop();
      return times;
    };
    expect((await arrivals(200)) / (await arrivals(50))).toBeLessThan(8);
  });

  it('同一个服务的很多家提供者与很多使用方随底层提供者一起被拿下，提供者逐个撤掉条目：等着的使用方不逐次重判；规模翻两番，问的次数不到八倍', async () => {
    const departures = async (size: number): Promise<number> => {
      const app = new Kernel({ report: reportTo(log) });
      const floor = defineService<object>('scale:fall-floor');
      const shared = defineService<object>('scale:fall-shared');
      const base = definePlugin({
        name: 'base',
        uses: { provide },
        apply: ({ provide }) => void provide.use(floor, {}),
      });
      const providers = Array.from({ length: size }, (_, i) =>
        definePlugin({ name: `p${i}`, uses: { provide, floor }, apply: ({ provide }) => void provide.use(shared, {}) }),
      );
      const users = Array.from({ length: size }, (_, i) =>
        definePlugin({ name: `c${i}`, uses: { shared }, apply() {} }),
      );
      await Promise.all([base, ...providers, ...users].map(definition => app.plugins.register(definition)));
      expect(count(app, 'active')).toBe(2 * size + 1);
      const times = await asked(() => app.plugins.disable('base'));
      expect(count(app, 'pending')).toBe(2 * size);
      // 都关完了：底层提供者回来，各自再起
      await app.plugins.enable('base');
      await pluginsSettled(app);
      expect(count(app, 'active')).toBe(2 * size + 1);
      await app.stop();
      return times;
    };
    expect((await departures(200)) / (await departures(50))).toBeLessThan(8);
  });

  it('卸载了的登记不留在缺服务的记录里：那个服务之后来了，不把它们交回待判', async () => {
    const app = new Kernel({ report: reportTo(log) });
    const late = defineService<object>('scale:late');
    for (let i = 0; i < 50; i++) {
      await app.plugins.register(definePlugin({ name: `gone${i}`, uses: { late }, apply() {} }));
      await app.plugins.unload(`gone${i}`);
    }
    const recorded = vi.spyOn(Set.prototype, 'add');
    app.bind({ provide }).provide.use(late, {});
    await new Promise(resolve => setImmediate(resolve));
    expect(recorded.mock.calls.length).toBeLessThan(10);
    recorded.mockRestore();
    await app.stop();
  });

  it('卸载了的登记不留在 required 的记录里：那个服务之后有条目被撤回，判谁站不住时不再看它们', async () => {
    const app = new Kernel({ report: reportTo(log) });
    const kept = defineService<object>('scale:kept-names');
    const host = app.bind({ provide });
    host.provide.use(kept, {});
    const off = host.provide.use(kept, {}, { entryId: 'second' });
    for (let i = 0; i < 50; i++) {
      await app.plugins.register(definePlugin({ name: `gone${i}`, uses: { kept }, apply() {} }));
      await app.plugins.unload(`gone${i}`);
    }
    // 撤回引出的那次判定：留着的话多走 50 个
    expect(await setSteps(off)).toBeLessThan(30);
    await app.stop();
  });

  it('发布过某个服务、已自行撤回的插件被停用：它此刻不提供这个服务，判谁站不住时不看必需这个服务的插件', async () => {
    const app = new Kernel({ report: reportTo(log) });
    const shared = defineService<object>('scale:withdrawn-then-disabled');
    app.bind({ provide }).provide.use(shared, {});
    let off!: () => void;
    await app.plugins.register(
      definePlugin({
        name: 'w',
        uses: { provide },
        apply({ provide }) {
          off = provide.use(shared, {});
        },
      }),
    );
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        app.plugins.register(definePlugin({ name: `needs${i}`, uses: { shared }, apply() {} })),
      ),
    );
    off();
    await new Promise(resolve => setImmediate(resolve));
    // 把撤回过的服务还算在它名下的话，多走必需它的那 50 个
    expect(await setSteps(() => app.plugins.disable('w'))).toBeLessThan(30);
    expect(app.plugins.getStatus().filter(entry => entry.state === 'active')).toHaveLength(50);
    await app.stop();
  });
});

describe('插件变多时，评估把注册表整个看一遍的遍数不随插件数涨', () => {
  /**
   * action 与它引出的评估期间，编排把 count 条登记的注册表看了几遍（只数不小于 count 条的表，注册表在其中）。
   * 取迭代器的四个入口都数：values、keys、entries 与默认迭代器（for...of、展开）
   */
  async function passes(count: number, action: () => unknown): Promise<number> {
    type Entrance = (this: Map<unknown, unknown>) => Iterator<unknown>;
    const proto = Map.prototype as unknown as Record<PropertyKey, Entrance>;
    const entrances = ['values', 'keys', 'entries', Symbol.iterator].map(key => [key, proto[key]] as const);
    let seen = 0;
    for (const [key, original] of entrances) {
      proto[key] = function () {
        const all = original.call(this);
        if (this.size < count) return all;
        const next = all.next.bind(all);
        all.next = () => {
          seen++;
          return next();
        };
        return all;
      };
    }
    try {
      await action();
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      for (const [key, original] of entrances) proto[key] = original;
    }
    return seen / count;
  }
  const states = (app: Kernel) => [...new Set(app.plugins.getStatus().map(entry => entry.state))];

  it('卸载依赖链的链头，整条链逐个关、逐个撤掉条目：正在关的激活撤条目，不重判谁站不住', async () => {
    const count = 400;
    const app = new Kernel({ report: reportTo(log) });
    const links = Array.from({ length: count }, (_, i) => defineService<object>(`scale:fall${i}`));
    await Promise.all(
      links.map((link, i) =>
        app.plugins.register(
          definePlugin({
            name: `fall${i}`,
            uses: i === 0 ? { provide } : { provide, prev: links[i - 1] },
            apply: ({ provide }) => void provide.use(link, {}),
          }),
        ),
      ),
    );
    expect(states(app)).toEqual(['active']);
    expect(await passes(count, () => app.plugins.unload('fall0'))).toBeLessThan(8);
    expect(states(app)).toEqual(['pending']);
    await app.stop();
  });

  it('同一个服务的很多家提供者随底层提供者被拿下，使用方靠宿主根那一家仍站得住：同样不重判，使用方也不记进待判', async () => {
    const count = 400;
    const app = new Kernel({ report: reportTo(log) });
    const floor = defineService<object>('scale:floor');
    const kept = defineService<object>('scale:kept');
    app.bind({ provide }).provide.use(kept, {});
    const base = definePlugin({ name: 'base', uses: { provide }, apply: ({ provide }) => void provide.use(floor, {}) });
    const providers = Array.from({ length: count }, (_, i) =>
      definePlugin({ name: `p${i}`, uses: { provide, floor }, apply: ({ provide }) => void provide.use(kept, {}) }),
    );
    const users = Array.from({ length: count }, (_, i) => definePlugin({ name: `c${i}`, uses: { kept }, apply() {} }));
    await Promise.all([base, ...providers, ...users].map(definition => app.plugins.register(definition)));
    expect(states(app)).toEqual(['active']);
    const recorded = vi.spyOn(Set.prototype, 'add');
    expect(await passes(count, () => app.plugins.disable('base'))).toBeLessThan(8);
    // 在跑的使用方不随每次撤掉条目记进待判：编排往集合里记的次数随插件数线性涨
    expect(recorded.mock.calls.length / count).toBeLessThan(16);
    recorded.mockRestore();
    expect(app.plugins.getStatus().filter(entry => entry.state === 'active')).toHaveLength(count);
    await app.stop();
  });

  it('很多插件各发布自己的条目，停机：开始关时一并撤回条目，同样不重判', async () => {
    const count = 400;
    const app = new Kernel({ report: reportTo(log) });
    const floor = defineService<object>('scale:leave-floor');
    const own = defineService<object>('scale:leave-own');
    const base = definePlugin({ name: 'base', uses: { provide }, apply: ({ provide }) => void provide.use(floor, {}) });
    const leavers = Array.from({ length: count }, (_, i) =>
      definePlugin({ name: `d${i}`, uses: { provide, floor }, apply: ({ provide }) => void provide.use(own, {}) }),
    );
    await Promise.all([base, ...leavers].map(definition => app.plugins.register(definition)));
    expect(states(app)).toEqual(['active']);
    expect(await passes(count, () => app.stop())).toBeLessThan(8);
  });

  it('很多互不相干的插件在跑时停用其中一个：没人必需它登记的服务，判谁站不住时注册表一遍都不看', async () => {
    const count = 400;
    const app = new Kernel({ report: reportTo(log) });
    await Promise.all(
      Array.from({ length: count }, (_, i) => app.plugins.register(definePlugin({ name: `lone${i}`, apply() {} }))),
    );
    expect(states(app)).toEqual(['active']);
    expect(await passes(count, () => app.plugins.disable('lone7'))).toBe(0);
    expect(app.plugins.getStatus().filter(entry => entry.state === 'active')).toHaveLength(count - 1);
    await app.stop();
  });

  it('很多提供者随底层提供者被拿下，各有一个没在关的插件跟着撤回自己发布的、没人必需的条目：每次撤回不把注册表整个看一遍', async () => {
    const count = 400;
    const app = new Kernel({ report: reportTo(log) });
    const floor = defineService<object>('scale:wrap-floor');
    const inner = Array.from({ length: count }, (_, i) => defineService<object>(`scale:wrap-inner${i}`));
    const outer = Array.from({ length: count }, (_, i) => defineService<object>(`scale:wrap-outer${i}`));
    const base = definePlugin({ name: 'base', uses: { provide }, apply: ({ provide }) => void provide.use(floor, {}) });
    const providers = inner.map((service, i) =>
      definePlugin({ name: `p${i}`, uses: { provide, floor }, apply: ({ provide }) => void provide.use(service, {}) }),
    );
    // 跟随 inner、在跟随回调里发布 outer：inner 的提供者关到撤条目时，回调返回的撤回被调，它没在关
    const wrappers = inner.map((service, i) =>
      definePlugin({
        name: `w${i}`,
        uses: { provide, inner: optional(service) },
        apply: ({ provide, inner }) => void inner.follow(() => provide.use(outer[i], {})),
      }),
    );
    await Promise.all([base, ...providers, ...wrappers].map(definition => app.plugins.register(definition)));
    expect(states(app)).toEqual(['active']);
    expect(await passes(count, () => app.plugins.disable('base'))).toBeLessThan(8);
    expect(app.plugins.getStatus().filter(entry => entry.state === 'pending')).toHaveLength(count);
    expect(app.plugins.getStatus().filter(entry => entry.state === 'active')).toHaveLength(count);
    await app.stop();
  });

  it('已有很多在跑的使用方时再来一家提供者：没有自行撤回，不重判谁站不住', async () => {
    const count = 400;
    const app = new Kernel({ report: reportTo(log) });
    const shared = defineService<object>('scale:shared');
    const host = app.bind({ provide });
    host.provide.use(shared, {});
    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        app.plugins.register(definePlugin({ name: `user${i}`, uses: { shared }, apply() {} })),
      ),
    );
    expect(states(app)).toEqual(['active']);
    expect(await passes(count, () => host.provide.use(shared, {}, { entryId: 'second' }))).toBeLessThan(8);
    expect(states(app)).toEqual(['active']);
    await app.stop();
  });
});

describe('跟随与 watch 的订阅变多时，一次服务变更调到的订阅数不随订阅的总数涨', () => {
  /** count 个互不相干的插件各发布一个自己的服务、并以 how 订阅它（optional）；停机期间逐个走过的集合元素数 */
  async function steps(count: number, how: 'follow' | 'watch'): Promise<number> {
    const app = new Kernel({ report: reportTo(log) });
    await Promise.all(
      Array.from({ length: count }, (_, i) => {
        const mine = defineService<object>(`scale:${how}${count}:${i}`);
        return app.plugins.register(
          definePlugin({
            name: `f${i}`,
            uses: { provide, mine: optional(mine) },
            apply({ provide, mine: own }) {
              if (how === 'follow') own.follow(() => () => {});
              else own.watch(() => {});
              provide.use(mine, {});
            },
          }),
        );
      }),
    );
    expect(app.plugins.getStatus().filter(entry => entry.state === 'active')).toHaveLength(count);
    return setSteps(() => app.stop());
  }

  it.each([
    'follow',
    'watch',
  ] as const)('各自以 %s 订阅：停机时互不相干的插件同时开始关，各自的撤回都在任何一家退订之前；规模翻两番，走过的元素数不到八倍', async how => {
    expect((await steps(400, how)) / (await steps(100, how))).toBeLessThan(8);
  });
});

describe('登记表里的项与同名的条目变多时，整表换到另一家的工作不按平方涨', () => {
  /** 根发布 count 条同名的条目、在一张登记表里登记 count 项，再把偏好切到排在最后的那一条：整表换过去期间读条目身份的次数 */
  async function reads(count: number): Promise<number> {
    const app = createInspectableKernel({ report: reportTo(log) });
    let landed = 0;
    const hub = defineService<number, Registrar<string>>(`scale:rehang${count}`, port =>
      port.registrar<string>({
        key: item => item,
        register(provider) {
          if (provider === count - 1) landed++;
          return () => {};
        },
      }),
    );
    const host = app.bind({ provide, services, hub });
    for (let i = 0; i < count; i++) host.provide.use(hub, i, { entryId: String(i) });
    for (let i = 0; i < count; i++) host.hub.use.add(String(i));
    let seen = 0;
    for (const entry of activationHost(app).runtime.services.ranked(hub.name)) {
      const id = entry.contextId;
      Object.defineProperty(entry, 'contextId', {
        get() {
          seen++;
          return id;
        },
      });
    }
    host.services.use.prefer(hub, String(count - 1));
    const during = seen;
    expect(landed).toBe(count);
    await app.stop();
    return during;
  }

  it('偏好切到排在最后的那一条：逐项登记到新的那一家时不为每一项把名下的条目重排一遍；规模翻两番，读条目身份的次数不到八倍', async () => {
    expect((await reads(400)) / (await reads(100))).toBeLessThan(8);
  });
});

describe('沿 required 互相等的一组变大时，开始关的工作不按平方涨', () => {
  /** count 个插件沿 required 成环（各自必需下一个发布的服务，靠宿主根发布的同名服务起来）；停机期间调了几次激活的关闭 */
  async function closes(count: number): Promise<number> {
    const app = new Kernel({ report: reportTo(log) });
    const ring = Array.from({ length: count }, (_, i) => defineService<object>(`scale:ring${count}:${i}`));
    const root = app.bind({ provide }).provide;
    for (const service of ring) root.use(service, {});
    await Promise.all(
      ring.map((mine, i) =>
        app.plugins.register(
          definePlugin({
            name: `r${i}`,
            uses: { provide, next: ring[(i + 1) % count] },
            apply: ({ provide }) => void provide.use(mine, {}),
          }),
        ),
      ),
    );
    expect(app.plugins.getStatus().filter(entry => entry.state === 'active')).toHaveLength(count);
    const closing = vi.spyOn(Resources.prototype, 'close');
    await app.stop();
    const total = closing.mock.calls.length;
    closing.mockRestore();
    return total;
  }

  it('停机时整个环合成一组、一起开始关：规模翻两番，调关闭的次数不到八倍', async () => {
    expect((await closes(400)) / (await closes(100))).toBeLessThan(8);
  });
});

describe('服务名变多时，摘除一次激活的条目不把全部服务名看一遍', () => {
  /** action 期间逐个走过的表项数，除以 count。只数不小于 count 一半的表：容器按服务名存条目的那张在其中，途中服务名逐个减少 */
  async function walks(count: number, action: () => unknown): Promise<number> {
    const iterate = Map.prototype[Symbol.iterator];
    let seen = 0;
    Map.prototype[Symbol.iterator] = function (this: Map<unknown, unknown>) {
      const all = iterate.call(this);
      if (this.size * 2 < count) return all;
      const next = all.next.bind(all);
      all.next = () => {
        seen++;
        return next();
      };
      return all;
    };
    try {
      await action();
    } finally {
      Map.prototype[Symbol.iterator] = iterate;
    }
    return seen / count;
  }
  const chain = async (count: number): Promise<Kernel> => {
    const app = new Kernel({ report: reportTo(log) });
    const links = Array.from({ length: count }, (_, i) => defineService<object>(`scale:own${i}`));
    await Promise.all(
      links.map((link, i) =>
        app.plugins.register(
          definePlugin({
            name: `own${i}`,
            uses: i === 0 ? { provide } : { provide, prev: links[i - 1] },
            apply: ({ provide }) => void provide.use(link, {}),
          }),
        ),
      ),
    );
    return app;
  };

  it('每个插件各发布一个自己的服务，停机：每次激活关闭只看它登记过的服务名', async () => {
    const count = 400;
    const app = await chain(count);
    expect(await walks(count, () => app.stop())).toBeLessThan(8);
  });

  it('卸载这样一条依赖链的链头：同样', async () => {
    const count = 400;
    const app = await chain(count);
    expect(await walks(count, () => app.plugins.unload('own0'))).toBeLessThan(8);
    await app.stop();
  });
});

// 判定谁随之被拿下（哪些活插件随提供者离开而站不住）的代价随声明与登记的条数线性涨，与登记次序、声明次序无关。
// 量的是一次动作里编排向服务容器逐条看登记的次数
describe('插件与提供者变多时，判定谁随之被拿下时逐条看登记的次数不按平方涨', () => {
  type Service = ReturnType<typeof defineService<object>>;
  const services = (name: string, count: number): Service[] =>
    Array.from({ length: count }, (_, i) => defineService<object>(`scale:${name}${i}`));
  /** 这里的动作都不会让插件重新激活：第二次激活就抛错，判错的实现让插件在被拿下与重新激活之间来回时落成断言失败 */
  const plugin = (name: string, provides: Service[], needs: Service[], priority = 0) => {
    let applied = false;
    return definePlugin({
      name,
      uses: { provide, ...Object.fromEntries(needs.map((service, i) => [`need${i}`, service])) },
      apply({ provide }) {
        if (applied) throw new Error(`${name} 被重新激活`);
        applied = true;
        for (const service of provides) provide.use(service, {}, { priority });
      },
    });
  };

  /** 同一个服务的几家提供者按实例 id 排位次：这样起名，登记得越早的位次越靠后 */
  const late = (count: number, i: number): string => `p${String(count - 1 - i).padStart(4, '0')}`;

  /** 各形状按登记次序交出要登记的插件（spare 开头的以停用态登记）；规模都是 count */
  const shapes = {
    一条依赖链: count => {
      const links = services('link', count);
      return links.map((link, i) => plugin(`p${i}`, [link], i === 0 ? [] : [links[i - 1]]));
    },
    '依赖链倒着登记，每个服务最先登记的那家提供者停用着': count => {
      const links = services('link', count);
      const spares = links.map((link, i) => plugin(`spare${i}`, [link], []));
      return [...spares, ...links.map((link, i) => plugin(`p${i}`, [link], i === 0 ? [] : [links[i - 1]])).reverse()];
    },
    '同一个服务有 count 家提供者、count 个依赖方，依赖方先登记': count => {
      const [shared] = services('shared', 1);
      return [
        ...Array.from({ length: count }, (_, i) => plugin(`c${i}`, [], [shared])),
        ...Array.from({ length: count }, (_, i) => plugin(`p${i}`, [shared], [])),
      ];
    },
    '依赖链倒着登记，每一节另外都提供同一个服务（链头的位次最靠后），必需它的插件最先登记': count => {
      const links = services('link', count);
      const [shared] = services('shared', 1);
      const chain = links.map((link, i) => plugin(late(count, i), [link, shared], i === 0 ? [] : [links[i - 1]]));
      return [plugin('c', [], [shared]), ...chain.reverse()];
    },
    'count 个包装型提供并必需同一个服务（先登记的位次靠后），底层提供者由宿主根登记、优先级更低': (count, app) => {
      const [shared] = services('shared', 1);
      app.bind({ provide }).provide.use(shared, {});
      return Array.from({ length: count }, (_, i) => plugin(late(count, i), [shared], [shared], 1));
    },
    '一个插件必需 count 个服务，各有两家提供者，提供者连成一条倒着登记的链': count => {
      const wanted = services('wanted', count);
      const steps = services('step', 2 * count);
      const chain = steps.map((step, j) => plugin(`p${j}`, [step, wanted[j >> 1]], j === 0 ? [] : [steps[j - 1]]));
      return [plugin('c', [], wanted), ...chain.reverse()];
    },
  } satisfies Record<string, (count: number, app: Kernel) => ReturnType<typeof plugin>[]>;

  /** 跑 action，数期间编排逐条看登记的次数：asked 是 survives 逐条问的，listed 是 ownersOf 逐条交出的 */
  async function reads(action: () => Promise<void>): Promise<{ asked: number; listed: number }> {
    const seen = { asked: 0, listed: 0 };
    const { survives, ownersOf } = ServiceContainer.prototype;
    const spies = [
      vi.spyOn(ServiceContainer.prototype, 'survives').mockImplementation(function (
        this: ServiceContainer,
        name,
        leaving,
      ) {
        return survives.call(this, name, owner => {
          seen.asked++;
          return leaving(owner);
        });
      }),
      vi.spyOn(ServiceContainer.prototype, 'ownersOf').mockImplementation(function (this: ServiceContainer, name) {
        const owners = ownersOf.call(this, name);
        seen.listed += owners.length;
        return owners;
      }),
    ];
    await action();
    for (const spy of spies) spy.mockRestore();
    return seen;
  }

  /**
   * 搭出这个形状，每个插件另外都必需 ground：宿主根与插件 x 各提供一家。返回停用 x 这一个动作里逐条看登记的次数：
   * x 的条目要走，必需 ground 的插件都得重新证明站得住。related 给 false 时 x 什么都不发布
   */
  async function looks(shape: keyof typeof shapes, count: number, related = true): Promise<number> {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const [ground] = services('ground', 1);
    app.bind({ provide }).provide.use(ground, {});
    const definitions = [
      ...shapes[shape](count, app).map(definition => ({ ...definition, uses: { ...definition.uses, ground } })),
      definePlugin({
        name: 'x',
        uses: { provide },
        apply: ({ provide }) => void (related && provide.use(ground, {})),
      }),
    ];
    await Promise.all(
      definitions.map(definition =>
        app.plugins.register(definition, undefined, { disabled: definition.name.startsWith('spare') }),
      ),
    );
    const states = (): string[] => app.plugins.getStatus().map(status => status.state);
    const before = states();
    expect(before.filter(state => state !== 'active' && state !== 'disabled')).toEqual([]);
    const seen = await reads(async () => {
      await app.plugins.disable('x');
      await pluginsSettled(app);
    });
    expect(states()).toEqual([...before.slice(0, -1), 'disabled']);
    await app.stop();
    return seen.asked + seen.listed;
  }

  it.each(Object.keys(shapes) as Array<keyof typeof shapes>)('%s：规模翻两番，次数不到八倍（规则 8）', async shape => {
    expect((await looks(shape, 200)) / (await looks(shape, 50))).toBeLessThan(8);
  });

  it.each(
    Object.keys(shapes) as Array<keyof typeof shapes>,
  )('%s：停用一个没人必需的插件，看的条数不随规模变', async shape => {
    expect(await looks(shape, 200, false)).toBe(await looks(shape, 50, false));
  });

  // 真有插件因依赖丢失被拿下的那条路。关闭先后按服务名算，同名的每一家提供者都要等每个 required 它的使用方，记谁等谁时
  // ownersOf 交出的条数因此随两者的乘积涨，不在这里量；这里量判定与点名各自向容器问的次数
  it('底层提供者撤回登记，count 家提供者与 count 个依赖方随它被拿下：规模翻两番，逐条问登记的次数不到八倍', async () => {
    const asked = async (count: number): Promise<number> => {
      const app = new Kernel({ report: reportTo(silentLogger()) });
      const [floor, shared] = services('loss', 2);
      let off!: () => void;
      const base = definePlugin({
        name: 'base',
        uses: { provide },
        apply({ provide }) {
          off = provide.use(floor, {});
        },
      });
      const providers = Array.from({ length: count }, (_, i) => plugin(`p${i}`, [shared], [floor]));
      const dependents = Array.from({ length: count }, (_, i) => plugin(`c${i}`, [], [shared]));
      await Promise.all([base, ...providers, ...dependents].map(definition => app.plugins.register(definition)));
      // 判定与点名都在撤回引出的那一次评估里做完，量到它为止
      const seen = await reads(async () => {
        off();
        await Promise.resolve();
      });
      await pluginsSettled(app);
      expect(app.plugins.getStatus().filter(status => status.state === 'pending')).toHaveLength(2 * count);
      await app.stop();
      return seen.asked;
    };
    expect((await asked(200)) / (await asked(50))).toBeLessThan(8);
  });
});
