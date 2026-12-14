import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  type PluginDefinition,
  provide,
  type ServiceSelection,
  services,
} from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// required 服务只认站得住的提供者：依赖方自己的登记、只靠依赖方撑着的那一家都不算。
// 底层提供者走了之后，包装它的插件、互相必需的一对，连同它们的下游一起回到 pending；底层提供者回来后全部重新激活。
// 两种包装型的差别在依赖方选中谁：排在底层提供者前面时选中的是包装型，排在后面时它只是依赖方的后备。判据不看选中谁，两种同样被拿下。
// 每个插件的 apply 都计次，超过三次就抛错：判错的实现会让插件在被拿下与重新激活之间来回，计次让它落成断言失败。

const apps: Kernel[] = [];
const applied = new Map<string, number>();
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  applied.clear();
});

/** 记一次激活；同一个插件激活超过三次就抛错 */
function enter(name: string): void {
  applied.set(name, (applied.get(name) ?? 0) + 1);
  if (applied.get(name)! > 3) throw new Error(`${name} 被反复激活`);
}

interface Callable {
  call(): string;
}
const S = defineService<Callable>('t:standing:s');
const T = defineService<Callable>('t:standing:t');
const U = defineService<Callable>('t:standing:u');

interface World {
  app: Kernel;
  /** 底层提供者自己撤回它登记的 S */
  withdraw(): void;
  /** 底层提供者重新登记 S */
  restore(): void;
  /** 下游经句柄调一次 S；没有提供者时返回 'NONE' */
  call(): string;
}

async function world(shape: (app: Kernel) => PluginDefinition[]): Promise<World> {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  let off!: () => void;
  let register!: () => void;
  let handle!: ServiceSelection<Callable>;
  await app.plugins.register(
    definePlugin({
      name: 'base',
      uses: { provide },
      apply({ provide }) {
        enter('base');
        register = () => {
          off = provide.use(S, { call: () => 'base' }, { priority: 5 });
        };
        register();
      },
    }),
  );
  for (const definition of shape(app)) await app.plugins.register(definition);
  await app.plugins.register(
    definePlugin({
      name: 'consumer',
      uses: { s: S },
      apply({ s }) {
        enter('consumer');
        handle = s;
      },
    }),
  );
  return {
    app,
    withdraw: () => off(),
    restore: () => register(),
    call: () => (handle.present ? handle.use.call() : 'NONE'),
  };
}

const wrapper = (priority: number) =>
  definePlugin({
    name: 'wrapper',
    uses: { provide, s: S },
    apply({ provide, s }) {
      enter('wrapper');
      provide.use(S, { call: () => `wrapped(${s.use.call()})` }, { priority });
    },
  });

/** 只登记服务、没有别的行为的插件：offers 各登记一条，needs 逐个 required */
const plain = (name: string, offers: Array<typeof S>, needs: Array<typeof S>, priority = 0) =>
  definePlugin({
    name,
    uses: { provide, ...Object.fromEntries(needs.map((need, i) => [`need${i}`, need])) },
    apply({ provide }) {
      enter(name);
      for (const service of offers) provide.use(service, { call: () => name }, { priority });
    },
  });

/** 建一个 Kernel，一次登记这些插件，各等自己这一次激活落定 */
async function started(definitions: PluginDefinition[]): Promise<Kernel> {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  await Promise.all(definitions.map(definition => app.plugins.register(definition)));
  return app;
}

const shapes: Record<string, { build: (app: Kernel) => PluginDefinition[]; before: string; dependents: string[] }> = {
  '包装型插件排在底层提供者前面、本插件偏好指向底层提供者': {
    build: app => {
      app.bind({ services }).services.use.prefer(S, 'base', { for: 'wrapper' });
      return [wrapper(10)];
    },
    before: 'wrapped(base)',
    dependents: ['wrapper', 'consumer'],
  },
  包装型插件排在底层提供者后面: {
    build: () => [wrapper(0)],
    before: 'base',
    dependents: ['wrapper', 'consumer'],
  },
  '两个插件互相必需，靠底层提供者起步': {
    build: () => [
      definePlugin({
        name: 'y',
        uses: { provide, s: S },
        apply({ provide, s }) {
          enter('y');
          provide.use(T, { call: () => `y(${s.use.call()})` });
        },
      }),
      definePlugin({
        name: 'x',
        uses: { provide, t: T },
        apply({ provide, t }) {
          enter('x');
          provide.use(S, { call: () => `x(${t.use.call()})` });
        },
      }),
    ],
    before: 'base',
    dependents: ['y', 'x', 'consumer'],
  },
};

const states = (app: Kernel, ids: string[]) => ids.map(id => `${id}:${app.plugins.getPlugin(id)?.state}`);

describe('判谁随之被拿下时只认站得住的提供者', () => {
  for (const [name, { build, before, dependents }] of Object.entries(shapes)) {
    it(`${name}：停用底层提供者，依赖方都回到 pending；启用后全部重新激活（规则 5、8）`, async () => {
      const w = await world(build);
      expect(w.call()).toBe(before);
      await w.app.plugins.disable('base');
      await pluginsSettled(w.app);
      expect(states(w.app, dependents)).toEqual(dependents.map(id => `${id}:pending`));
      expect(w.call()).toBe('NONE');
      await w.app.plugins.enable('base');
      await pluginsSettled(w.app);
      expect(states(w.app, dependents)).toEqual(dependents.map(id => `${id}:active`));
      expect(w.call()).toBe(before);
    });

    it(`${name}：底层提供者自己撤回登记，依赖方都回到 pending；重新登记后全部重新激活（规则 5、8）`, async () => {
      const w = await world(build);
      w.withdraw();
      await pluginsSettled(w.app);
      expect(states(w.app, dependents)).toEqual(dependents.map(id => `${id}:pending`));
      expect(w.call()).toBe('NONE');
      w.restore();
      await pluginsSettled(w.app);
      expect(states(w.app, dependents)).toEqual(dependents.map(id => `${id}:active`));
      expect(w.call()).toBe(before);
    });
  }

  for (const [which, leaves, stays] of [
    ['选中的', 'first', 'second'],
    ['没选中的', 'second', 'first'],
  ]) {
    it(`必需的服务有两家提供，依赖方最先登记：${which}那一家因它自己的依赖被拿下，另一家站得住，依赖方不重启（规则 5、8）`, async () => {
      const app = await started([
        plain('consumer', [], [S]),
        plain('foot', [T], []),
        plain('first', [S], leaves === 'first' ? [T] : [], 10),
        plain('second', [S], leaves === 'second' ? [T] : []),
      ]);
      expect(app.bind({ services }).services.use.get(S)?.call()).toBe('first');
      await app.plugins.disable('foot');
      await pluginsSettled(app);
      expect(states(app, ['consumer', leaves, stays])).toEqual([
        'consumer:active',
        `${leaves}:pending`,
        `${stays}:active`,
      ]);
      expect(applied.get('consumer')).toBe(1);
    });
  }

  it('另一家提供者还在初始化、已经登记了服务：算站得住，原来那一家停用后依赖方不重启（规则 5、8）', async () => {
    const app = await started([plain('q', [S], []), plain('c', [], [S])]);
    const registered = deferred();
    const release = deferred();
    const adding = app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { provide },
        async apply({ provide }) {
          enter('p');
          provide.use(S, { call: () => 'p' });
          registered.resolve();
          await release.promise;
        },
      }),
    );
    try {
      await registered.promise;
      await app.plugins.disable('q');
      expect(states(app, ['q', 'p', 'c'])).toEqual(['q:disabled', 'p:activating', 'c:active']);
    } finally {
      release.resolve();
    }
    await adding;
    await pluginsSettled(app);
    expect(states(app, ['p', 'c'])).toEqual(['p:active', 'c:active']);
    expect(applied.get('c')).toBe(1);
  });

  it('停用一个不相干的插件：两级依赖链上的插件都站得住，不重启（规则 8）', async () => {
    const app = await started([plain('p0', [T], []), plain('p1', [S], [T]), plain('c', [], [S]), plain('x', [], [])]);
    await app.plugins.disable('x');
    await pluginsSettled(app);
    expect(states(app, ['p0', 'p1', 'c'])).toEqual(['p0:active', 'p1:active', 'c:active']);
    expect([...applied.values()]).toEqual([1, 1, 1, 1]);
  });

  it('同一个服务写在两个键上，另一个 required 服务没了：回到 pending（规则 5、8）', async () => {
    const app = await started([plain('ps', [S], []), plain('pt', [T], []), plain('d', [], [S, S, T])]);
    await app.plugins.disable('pt');
    await pluginsSettled(app);
    expect(states(app, ['ps', 'd'])).toEqual(['ps:active', 'd:pending']);
  });

  it('依赖丢失时日志点名的是没有站得住的提供者的那个服务，不是声明里排在前面的', async () => {
    const infos: string[] = [];
    const logger: Logger = {
      debug() {},
      info: (...args) => void infos.push(args.map(String).join(' ')),
      warn() {},
      error() {},
      child: () => logger,
    };
    const app = new Kernel({ report: reportTo(logger) });
    apps.push(app);
    const root = app.bind({ provide }).provide;
    root.use(S, { call: () => 'root' });
    const withdraw = root.use(T, { call: () => 'root' });
    await app.plugins.register(plain('d', [], [S, T]));
    withdraw();
    await pluginsSettled(app);
    expect(infos.filter(line => line.includes('回到等待: d'))).toEqual([`依赖 "${T.name}" 不可用，插件回到等待: d`]);
  });

  it('同一个服务在这一批里有两家站得住的提供者：等它的插件只少缺一个，另缺一个没人提供的照样被拿下', async () => {
    const infos: string[] = [];
    const logger: Logger = {
      debug() {},
      info: (...args) => void infos.push(args.map(String).join(' ')),
      warn() {},
      error() {},
      child: () => logger,
    };
    const app = new Kernel({ report: reportTo(logger) });
    apps.push(app);
    // 宿主根撤回 S 的后备那一条与 T：S 还有一家，T 没人提供了。s1、s2 必需 S（受牵连、站得住），各登记一条 U；w 必需 U 与 T
    const root = app.bind({ provide }).provide;
    root.use(S, { call: () => 'root' });
    const dropSpare = root.use(S, { call: () => 'spare' }, { entryId: 'spare' });
    const dropT = root.use(T, { call: () => 'root' });
    for (const definition of [plain('s1', [U], [S]), plain('s2', [U], [S]), plain('w', [], [U, T])])
      await app.plugins.register(definition);
    dropSpare();
    dropT();
    await pluginsSettled(app);
    const states = Object.fromEntries(app.plugins.getStatus().map(entry => [entry.instanceId, entry.state]));
    expect(states).toEqual({ s1: 'active', s2: 'active', w: 'pending' });
    expect(infos.filter(line => line.includes('回到等待: w'))).toEqual([`依赖 "${T.name}" 不可用，插件回到等待: w`]);
  });
});
