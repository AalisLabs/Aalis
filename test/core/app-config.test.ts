import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  config,
  definePlugin,
  defineService,
  lifecycle,
  type PluginManagerService,
  pluginsService,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 各实例已生效的配置记在 App 上，内核不经手：登记、换配置被内核受理的那个同步段里记下，实例离开注册表之后清掉。
// 入参怎么拷、什么样的拒收见 config.test.ts 与 config-copy-refusal.test.ts。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});
function makeApp(): App {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  return app;
}

/** 记下每次激活读到的配置 */
const reader = (name: string, seen: unknown[]) =>
  definePlugin({ name, uses: { config }, apply: ({ config }) => void seen.push(structuredClone(config.use)) });
/** 按实例 id 向 config 的提供者读已生效的那一份 */
const effective = (app: App, id: string) => app.bind({ services }).services.use.get(config)?.(id);

describe('登记与换配置：内核受理的那个同步段里记下', () => {
  it('登记：返回之前 getPlugin 已读得到，这一次激活读到的就是它', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    const landing = app.plugins.register(reader('p', seen), { v: 1 });
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 1 });
    expect(await landing).toBe(true);
    expect(seen).toEqual([{ v: 1 }]);
  });

  it('同一份定义以两个实例 id 登记：各记各的配置，激活读到的与条目上的都按实例 id 分', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    const definition = reader('multi', seen);
    await app.plugins.register(definition, { v: 1 });
    await app.plugins.register(definition, { v: 2 }, 'multi:b');
    expect(seen).toEqual([{ v: 1 }, { v: 2 }]);
    expect([app.plugins.getPlugin('multi')?.config, app.plugins.getPlugin('multi:b')?.config]).toEqual([
      { v: 1 },
      { v: 2 },
    ]);
  });

  it('换配置：返回之前 getPlugin 已是新的；在跑的这一次手里的那份不变，新的一次读到新的', async () => {
    const app = makeApp();
    const held: Array<Readonly<Record<string, unknown>>> = [];
    await app.plugins.register(
      definePlugin({ name: 'p', uses: { config }, apply: ({ config }) => void held.push(config.use) }),
      { v: 1 },
    );
    const reloading = app.plugins.reload('p', { config: { v: 2 } });
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 2 });
    expect(held).toEqual([{ v: 1 }]);
    expect(await reloading).toBe(true);
    expect(held).toEqual([{ v: 1 }, { v: 2 }]);
  });

  it('这次激活装配途中换它的配置（别的服务的装配函数里发起）：返回 true，起来的那一次读到的是新配置', async () => {
    const app = makeApp();
    let armed = false;
    let reloading: false | Promise<true> | undefined;
    // 宿主根提供的一个服务：装配函数是装配途中执行的外来代码，打开开关后的第一次调用里换 p 的配置
    const hooked = defineService<object, object>('ac:hooked', port => {
      if (armed) {
        armed = false;
        reloading = app.plugins.reload('p', { config: { v: 2 } });
      }
      return port.provider;
    });
    app.bind({ provide }).provide.use(hooked, {});
    const seen: unknown[] = [];
    await app.plugins.register(
      definePlugin({ name: 'p', uses: { hooked, config }, apply: ({ config }) => void seen.push(config.use) }),
      { v: 1 },
      undefined,
      { disabled: true },
    );
    armed = true;
    await app.plugins.enable('p');
    expect(await reloading).toBe(true);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    expect(seen).toEqual([{ v: 2 }]);
  });

  it('停用着登记的换配置：只换不起，启用时读到的是换上的那一份', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    await app.plugins.register(reader('p', seen), { v: 1 }, undefined, { disabled: true });
    expect(await app.plugins.reload('p', { config: { v: 2 } })).toBe(true);
    expect([app.plugins.getPlugin('p')?.state, seen]).toEqual(['disabled', []]);
    await app.plugins.enable('p');
    expect(seen).toEqual([{ v: 2 }]);
  });

  it('内核自己重启它（所靠的提供者重载）时，读到的仍是记着的那一份', async () => {
    const app = makeApp();
    const thing = defineService<{ n: number }>('t:app-config:thing');
    const seen: unknown[] = [];
    await app.plugins.register(
      definePlugin({ name: 'provider', uses: { provide }, apply: ({ provide }) => void provide.use(thing, { n: 1 }) }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'user',
        uses: { config, thing },
        apply: ({ config }) => void seen.push(structuredClone(config.use)),
      }),
      { v: 1 },
    );
    await app.plugins.reload('provider');
    await pluginsSettled(app);
    expect(seen).toEqual([{ v: 1 }, { v: 1 }]);
  });
});

describe('内核没受理的不记、不换', () => {
  it('实例 id 已被占用的登记：原来那个实例的配置不变', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    await app.plugins.register(reader('p', seen), { v: 1 });
    expect(app.plugins.register(reader('p', seen), { v: 2 })).toBe(false);
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 1 });
    await app.plugins.reload('p');
    expect(seen).toEqual([{ v: 1 }, { v: 1 }]);
  });

  it('配置的 getter 在拷贝时重入登记同一 id：里面那次登记上，外面这次被拒，记着的是里面那次的配置', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    let inner: Promise<boolean> | undefined;
    const outerConfig = {
      get mode() {
        inner ??= accepted(app.plugins.register(reader('dup', seen), { mode: 'inner' }));
        return 'outer';
      },
    };
    const outer = await app.plugins.register(reader('dup', seen), outerConfig);
    expect([outer, await inner]).toEqual([false, true]);
    expect(seen).toEqual([{ mode: 'inner' }]);
    expect(app.plugins.getPlugin('dup')?.config).toEqual({ mode: 'inner' });
  });

  it('新配置不是纯对象的重载：新定义也不换', async () => {
    const app = makeApp();
    const ran: string[] = [];
    await app.plugins.register(definePlugin({ name: 'p', apply: () => void ran.push('旧') }), { v: 1 });
    const next = definePlugin({ name: 'p', apply: () => void ran.push('新') });
    expect(app.plugins.reload('p', { definition: next, config: new Map() as never })).toBe(false);
    await app.plugins.reload('p');
    expect(ran).toEqual(['旧', '旧']);
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 1 });
  });

  it('不在注册表的 id 换配置：被拒，也不留下它的配置', () => {
    const app = makeApp();
    expect(app.plugins.reload('ghost', { config: { v: 9 } })).toBe(false);
    expect(effective(app, 'ghost')).toEqual({});
  });

  it('新定义校验不过的重载：新配置也不换', async () => {
    const app = makeApp();
    await app.plugins.register(reader('p', []), { v: 1 });
    const broken = { name: 'p', apply: 'not a function' } as never;
    expect(app.plugins.reload('p', { config: { v: 2 }, definition: broken })).toBe(false);
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 1 });
  });

  it('新定义的字段取值时重入、给同一个实例换了配置，外面这次随后被拒：留下的是里面受理的那一份', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    await app.plugins.register(reader('p', seen), { v: 1 });
    let inner: false | Promise<true> | undefined;
    const broken = {
      name: 'p',
      get apply() {
        inner = app.plugins.reload('p', { config: { v: 3 } });
        throw new Error('新定义读不了');
      },
    } as never;
    expect(app.plugins.reload('p', { definition: broken, config: { v: 2 } })).toBe(false);
    expect(await inner).toBe(true);
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 3 });
    expect(seen).toEqual([{ v: 1 }, { v: 3 }]);
  });

  it('停机之后的登记与换配置：被拒，记着的不变', async () => {
    const app = makeApp();
    await app.plugins.register(reader('p', []), { v: 1 });
    const read = app.bind({ services }).services.use.get(config);
    await app.stop();
    expect(app.plugins.reload('p', { config: { v: 2 } })).toBe(false);
    expect(app.plugins.register(reader('q', []), { v: 3 })).toBe(false);
    expect([read?.('p'), read?.('q')]).toEqual([{ v: 1 }, {}]);
  });
});

// 卸掉的实例不当场清：App 在写表让它变大的地方收，写完条数超过上次清完时的两倍就对一遍注册表、删掉不在册的
describe('实例离开注册表之后清掉', () => {
  it('卸载做完之后它的配置留到表下一次清：写进新的实例 id、条数超过上次清完时的两倍那一刻清掉', async () => {
    const app = makeApp();
    // 写进 r 时 3 条、超过上一次的门槛 2，清过一遍（都在册），门槛成了 6
    for (const id of ['p', 'q', 'r', 's']) await app.plugins.register(reader(id, []), { id });
    await app.plugins.unload('p');
    for (const id of ['t', 'u']) await app.plugins.register(reader(id, []), { id });
    expect(effective(app, 'p')).toEqual({ id: 'p' });
    await app.plugins.register(reader('v', []), { id: 'v' });
    expect(effective(app, 'p')).toEqual({});
  });

  it('门槛按清完之后剩下的条数算：清掉一批之后，再写进不多的新 id 就会再清', async () => {
    const app = makeApp();
    const add = (id: string) => app.plugins.register(reader(id, []), { id });
    // 写进 r 时清过一遍，门槛 6；六条里卸掉五条，写进 v 时 7 条、过门槛，清完剩 u、v 两条，门槛成了 4
    for (const id of ['p', 'q', 'r', 's', 't', 'u']) await add(id);
    for (const id of ['p', 'q', 'r', 's', 't']) await app.plugins.unload(id);
    await add('v');
    await app.plugins.unload('u');
    for (const id of ['w', 'x']) await add(id);
    expect(effective(app, 'u')).toEqual({ id: 'u' });
    await add('y');
    expect(effective(app, 'u')).toEqual({});
  });

  it('成批换一批新的实例 id、反复几轮：先前几轮卸掉的都清掉了，不随轮数越积越多', async () => {
    const app = makeApp();
    const definition = reader('multi', []);
    const rounds = Array.from({ length: 5 }, (_, round) =>
      Array.from({ length: 20 }, (_, index) => `multi:${round}-${index}`),
    );
    // 一起发出的登记与卸载只带来几次状态通知，与这一批有多少个无关
    for (const ids of rounds) {
      await Promise.all(ids.map(id => app.plugins.register(definition, { id }, id)));
      await Promise.all(ids.map(id => app.plugins.unload(id)));
    }
    const kept = rounds.slice(0, -1).flatMap(ids => ids.filter(id => Object.keys(effective(app, id) ?? {}).length > 0));
    expect(kept).toEqual([]);
  });

  it('卸载一做完就用同一个 id 重新登记：之后清表时它在册，新配置留着', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    await app.plugins.register(reader('p', seen), { v: 1 });
    await accepted(app.plugins.unload('p')).then(() => accepted(app.plugins.register(reader('p', seen), { v: 2 })));
    for (const id of ['q', 'r']) await app.plugins.register(reader(id, []), { id });
    expect(app.plugins.getPlugin('p')?.config).toEqual({ v: 2 });
    expect(seen).toEqual([{ v: 1 }, { v: 2 }]);
  });

  it('被拒的换配置不动表：给不在册的实例 id 换配置返回 false，条数过了门槛也不清，卸掉的那一份照旧留着', async () => {
    const app = makeApp();
    // 写进 p 时清过一遍，门槛 2；p、q 两条正好到门槛
    for (const id of ['p', 'q']) await app.plugins.register(reader(id, []), { id });
    await app.plugins.unload('p');
    expect(app.plugins.reload('absent', { config: { v: 1 } })).toBe(false);
    expect([effective(app, 'p'), effective(app, 'absent')]).toEqual([{ id: 'p' }, {}]);
  });

  it('卸载之后、清表之前经交给插件的管理面用同一个 id 再登记：新实例读到上一个实例的配置，之后清表时它在册、这一份留着', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    let manage: PluginManagerService | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'admin',
        uses: { plugins: pluginsService },
        apply: ({ plugins }) => {
          manage = plugins.use;
        },
      }),
    );
    await app.plugins.register(reader('p', seen), { v: 1 });
    await app.plugins.unload('p');
    await manage!.register(reader('p', seen), 'p');
    // 写进 q 时 3 条、超过门槛 2，清一遍：p 在册，不清
    await app.plugins.register(reader('q', []), { id: 'q' });
    expect([seen, effective(app, 'p')]).toEqual([[{ v: 1 }, { v: 1 }], { v: 1 }]);
  });

  it('被拒的换配置不在表里占一条：之后写进新的实例 id 时不提前清表', async () => {
    const app = makeApp();
    await app.plugins.register(reader('a', []), { v: 1 });
    await app.plugins.unload('a');
    expect(app.plugins.reload('ghost', { config: { v: 9 } })).toBe(false);
    // 表里只有 a 那一份：再写进 b 是 2 条，没超过上次清完时的两倍，不清，a 的还读得到
    await app.plugins.register(reader('b', []), { v: 2 });
    expect(effective(app, 'a')).toEqual({ v: 1 });
  });

  it('别的实例的配置不受影响', async () => {
    const app = makeApp();
    await app.plugins.register(reader('p', []), { v: 1 });
    await app.plugins.register(reader('q', []), { v: 2 });
    await app.plugins.unload('p');
    await app.plugins.register(reader('r', []), { v: 3 });
    expect([effective(app, 'p'), effective(app, 'q'), app.plugins.getPlugin('q')?.config]).toEqual([
      {},
      { v: 2 },
      { v: 2 },
    ]);
  });

  it('换配置写进表里没有的 id（经交给插件的管理面登记的）同样让表变大、同样会清', async () => {
    const app = makeApp();
    let manage: PluginManagerService | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'admin',
        uses: { plugins: pluginsService },
        apply: ({ plugins }) => {
          manage = plugins.use;
        },
      }),
    );
    await manage!.register(reader('x', []), 'x');
    await app.plugins.register(reader('p', []), { v: 1 });
    await app.plugins.unload('p');
    expect(effective(app, 'p')).toEqual({ v: 1 });
    await app.plugins.reload('x', { config: { v: 2 } });
    expect(effective(app, 'p')).toEqual({});
  });
});

describe('config 服务与交给插件的管理面', () => {
  it('config 由宿主根独占提供；按实例 id 交出一份拷贝，没登记的 id 是空对象', async () => {
    const app = makeApp();
    await app.plugins.register(reader('p', []), { nested: { k: 1 } });
    const host = app.bind({ provide, services });
    expect(host.services.use.inspect(config)).toEqual([
      expect.objectContaining({ contextId: 'root', exclusive: true }),
    ]);
    expect(() => host.provide.use(config, () => ({}))).toThrow('独占');
    const read = host.services.use.get(config)!;
    expect(read('p')).toEqual({ nested: { k: 1 } });
    expect(read('p')).not.toBe(read('p'));
    expect(read('p').nested).not.toBe(read('p').nested);
    expect(read('nobody')).toEqual({});
  });

  it('交给插件的管理面是内核那一份：登记不收配置、条目不带配置；这样登记、在 App 里没有配置记录的 id 读到空配置', async () => {
    const app = makeApp();
    const seen: unknown[] = [];
    let manage: PluginManagerService | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'admin',
        uses: { plugins: pluginsService },
        apply: ({ plugins }) => {
          manage = plugins.use;
        },
      }),
    );
    expect(await manage!.register(reader('q', seen), 'q2')).toBe(true);
    expect(seen).toEqual([{}]);
    expect(Object.keys(manage!.getPlugin('q2') ?? {}).sort()).toEqual(['definition', 'failure', 'instanceId', 'state']);
    expect(app.plugins.getPlugin('q2')?.config).toEqual({});
  });
});

describe('插件定义上给人看的名字', () => {
  it('displayName 由 core 声明：收字符串与文字对象，别的类型在编译期拒掉；内核原样带着，从登记上的定义读到', async () => {
    const app = makeApp();
    await accepted(app.plugins.register(definePlugin({ name: 'shown', displayName: 'Shown', apply() {} })));
    expect(app.plugins.getPlugin('shown')?.definition.displayName).toBe('Shown');
    const label = { i18n: 'test', key: 'shown', source: '文字对象' };
    await accepted(app.plugins.register(definePlugin({ name: 'shown-text', displayName: label, apply() {} })));
    expect(app.plugins.getPlugin('shown-text')?.definition.displayName).toBe(label);
    // @ts-expect-error 只收字符串与文字对象
    definePlugin({ name: 'shown-number', displayName: 1, apply() {} });
  });
});

describe('重载途中的回调', () => {
  it('取消信号的监听里读这个实例：定义与配置都已是新的，按实例 id 向 config 的提供者读到的也是', async () => {
    const app = makeApp();
    const started = deferred();
    let seen: unknown;
    const first = app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          new Promise<void>(resolve => {
            lifecycle.use.signal.addEventListener('abort', () => {
              const entry = app.plugins.getPlugin('p');
              seen = [entry?.state, entry?.definition.displayName, entry?.config, effective(app, 'p')];
              resolve();
            });
            started.resolve();
          }),
      }),
      { v: 1 },
    );
    await started.promise;
    const next = definePlugin({ name: 'p', displayName: '2', apply() {} });
    const reloaded = app.plugins.reload('p', { definition: next, config: { v: 2 } });
    expect(await Promise.all([first, reloaded])).toEqual([true, true]);
    expect(seen).toEqual(['deactivating', '2', { v: 2 }, { v: 2 }]);
  });

  it('取消信号的监听里再重载同一个实例：生效的是后受理的那一次的配置，先发起的那一次返回时不盖掉它', async () => {
    const app = makeApp();
    const started = deferred();
    const seen: unknown[] = [];
    const version = (v: number) =>
      definePlugin({
        name: 'p',
        displayName: String(v),
        uses: { config },
        apply: ({ config }) => void seen.push(config.use.v),
      });
    let inner: false | Promise<true> | undefined;
    const first = app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          new Promise<void>(resolve => {
            lifecycle.use.signal.addEventListener('abort', () => {
              inner = app.plugins.reload('p', { definition: version(3), config: { v: 3 } });
              resolve();
            });
            started.resolve();
          }),
      }),
      { v: 1 },
    );
    await started.promise;
    const outer = app.plugins.reload('p', { definition: version(2), config: { v: 2 } });
    expect(await Promise.all([first, outer, inner])).toEqual([true, true, true]);
    const entry = app.plugins.getPlugin('p');
    expect([entry?.definition.displayName, entry?.config, seen]).toEqual(['3', { v: 3 }, [3]]);
  });
});
