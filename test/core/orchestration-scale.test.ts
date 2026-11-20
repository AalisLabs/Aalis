import { describe, expect, it, vi } from 'vitest';
import { App, DefaultLogger, definePlugin, defineService, provide } from '../../packages/core/src/index.js';
import { quietLogger } from '../../packages/core/src/infrastructure/logger.js';
import { Activation } from '../../packages/core/src/orchestration/activation.js';
import { ActivationHost } from '../../packages/core/src/orchestration/activation-host.js';
import { closeActivations } from '../../packages/core/src/orchestration/close-plan.js';
import { heapPop } from '../../packages/core/src/orchestration/min-heap.js';
import type { PluginRecord } from '../../packages/core/src/orchestration/plugin-activation.js';
import { topoSortByDeps } from '../../packages/core/src/orchestration/plugin-topology.js';
import { ServiceContainer } from '../../packages/core/src/primitives/services.js';

// ════════════════════════════════════════════════════════════
// 插件变多、依赖链变长时，编排里量的几项次数不按平方涨。每条用例量一项，量的是次数，不量耗时：
// 结果不随机器负载变。没有用例量的不在这里下结论：依赖成环时每卡住一次仍把剩余阶段整体找一遍环。
// ════════════════════════════════════════════════════════════

// 小顶堆照原样执行，只多记调用次数
vi.mock('../../packages/core/src/orchestration/min-heap.js', { spy: true });

const log = quietLogger(new DefaultLogger('test', 'error'));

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

/** count 个互不依赖的登记 */
function leaves(count: number): PluginRecord[] {
  return Array.from(
    { length: count },
    (_, i) => ({ instanceId: `p${i}`, spec: { required: [] } }) as unknown as PluginRecord,
  );
}

/** 根激活名下挂 count 个互不依赖的插件激活 */
function hostWith(count: number): ActivationHost {
  const host = new ActivationHost(new ServiceContainer(), log);
  for (let i = 0; i < count; i++) host.create(`p${i}`);
  return host;
}

describe('互不依赖的插件变多时，编排里量的几项次数不按平方涨', () => {
  it('互不依赖的登记数翻两番，排激活次序的查表次数不到八倍', () => {
    const lookups = (count: number): number => mapLookups(() => void topoSortByDeps(leaves(count), log));
    expect(lookups(800) / lookups(200)).toBeLessThan(8);
  });

  it('排激活次序时，就绪的登记各经小顶堆取出一次', () => {
    vi.mocked(heapPop).mockClear();
    topoSortByDeps(leaves(300), log);
    expect(heapPop).toHaveBeenCalledTimes(300);
  });

  it('互不依赖的激活数翻两番，排关闭计划的查表次数不到八倍', async () => {
    // 排计划在 closeActivations 的同步段里：第一个 await 之前
    const lookups = async (count: number): Promise<number> => {
      const host = hostWith(count);
      let closing!: Promise<void>;
      const total = mapLookups(() => {
        closing = closeActivations([host.root], undefined, log);
      });
      await closing;
      return total;
    };
    expect((await lookups(400)) / (await lookups(100))).toBeLessThan(8);
  });

  it('排关闭计划时，每个激活的收尾与关闭两个阶段各经小顶堆取出一次', async () => {
    const host = hostWith(100);
    vi.mocked(heapPop).mockClear();
    const closing = closeActivations([host.root], undefined, log);
    const pops = vi.mocked(heapPop).mock.calls.length;
    await closing;
    expect(pops).toBe(2 * 101);
  });

  it('排关闭计划时每个激活的依赖至多算两遍：成员各一遍，找等着关的消费者时全体各一遍', async () => {
    const host = hostWith(60);
    const providers = vi.spyOn(Activation.prototype, 'providers');
    const closing = closeActivations([host.root], undefined, log);
    const calls = providers.mock.calls.length;
    providers.mockRestore();
    await closing;
    expect(calls).toBeLessThanOrEqual(2 * 61);
  });
});

// 判定连带退场（哪些活插件随提供者离开而站不住）的代价随声明与登记的条数线性涨，与登记次序、声明次序无关。
// 量的是一次动作里编排向服务容器逐条看登记的次数
describe('插件与提供者变多时，判定连带退场逐条看登记的次数不按平方涨', () => {
  type Service = ReturnType<typeof defineService<object>>;
  const services = (name: string, count: number): Service[] =>
    Array.from({ length: count }, (_, i) => defineService<object>(`scale:${name}${i}`));
  /** 这里的动作都不会让插件重新激活：第二次激活就抛错，判错的实现让插件在退场与重新激活之间来回时落成断言失败 */
  const plugin = (name: string, provides: Service[], needs: Service[], priority = 0) => {
    let applied = false;
    return definePlugin({
      name,
      provides,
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
    '依赖链倒着登记，每个服务声明的首个提供者停用着': count => {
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
    'count 个包装型提供并必需同一个服务（先登记的位次靠后），底座是宿主根登记的、优先级比它们低': (count, app) => {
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
  } satisfies Record<string, (count: number, app: App) => ReturnType<typeof plugin>[]>;

  /**
   * 跑 action，数期间编排逐条看登记的次数：asked 是 survives 逐条问的，listed 是 ownersOf 逐条交出的，scanned 是 namesOf
   * 扫过的服务名（这些动作里编排不调它；改成逐个插件用它扫全部服务名的写法会在这里显出来）
   */
  async function reads(action: () => Promise<void>): Promise<{ asked: number; listed: number; scanned: number }> {
    const seen = { asked: 0, listed: 0, scanned: 0 };
    const { survives, ownersOf, namesOf } = ServiceContainer.prototype;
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
      vi.spyOn(ServiceContainer.prototype, 'namesOf').mockImplementation(function (this: ServiceContainer, owner) {
        seen.scanned += this.getServiceNames().length;
        return namesOf.call(this, owner);
      }),
    ];
    await action();
    for (const spy of spies) spy.mockRestore();
    return seen;
  }

  /** 搭出这个形状外加一个不相干的插件 x，返回停用 x 这一个动作里逐条看登记的次数 */
  async function looks(shape: keyof typeof shapes, count: number): Promise<number> {
    const app = new App({ logLevel: 'error' });
    const definitions = [...shapes[shape](count, app), definePlugin({ name: 'x', apply() {} })];
    await app.pluginAll(definitions.map(definition => ({ definition, disabled: definition.name.startsWith('spare') })));
    await app.plugins.idle();
    const states = (): string[] => app.plugins.getStatus().map(status => status.state);
    const before = states();
    expect(before.filter(state => state !== 'active' && state !== 'disabled')).toEqual([]);
    const seen = await reads(async () => {
      await app.plugins.disable('x');
      await app.plugins.idle();
    });
    expect(states()).toEqual([...before.slice(0, -1), 'disabled']);
    await app.stop();
    return seen.asked + seen.listed + seen.scanned;
  }

  it.each(Object.keys(shapes) as Array<keyof typeof shapes>)('%s：规模翻两番，次数不到八倍', async shape => {
    expect((await looks(shape, 200)) / (await looks(shape, 50))).toBeLessThan(8);
  });

  // 真有插件随依赖丢失退场的那条路。关停计划按约定给每个使用方对全部提供者建边，ownersOf 交出的条数因此随两者的乘积涨，
  // 不在这里量；这里量判定与点名各自向容器问的次数
  it('底座撤回登记，count 家提供者与 count 个依赖方随它退场：规模翻两番，逐条问登记的次数不到八倍', async () => {
    const asked = async (count: number): Promise<number> => {
      const app = new App({ logLevel: 'error' });
      const [floor, shared] = services('loss', 2);
      let off!: () => void;
      const base = definePlugin({
        name: 'base',
        provides: [floor],
        uses: { provide },
        apply({ provide }) {
          off = provide.use(floor, {});
        },
      });
      const providers = Array.from({ length: count }, (_, i) => plugin(`p${i}`, [shared], [floor]));
      const dependents = Array.from({ length: count }, (_, i) => plugin(`c${i}`, [], [shared]));
      await app.pluginAll([base, ...providers, ...dependents].map(definition => ({ definition })));
      await app.plugins.idle();
      const seen = await reads(async () => {
        off();
        await app.plugins.idle();
      });
      expect(app.plugins.getStatus().filter(status => status.state === 'pending')).toHaveLength(2 * count);
      await app.stop();
      return seen.asked;
    };
    expect((await asked(200)) / (await asked(50))).toBeLessThan(8);
  });
});
