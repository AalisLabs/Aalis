import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  definePlugin,
  type PluginDirectory,
  type PluginSourceService,
  pluginDefinitionOf,
  pluginSource,
  provide,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

describe('pluginSource 的 addDirectory：插件接的目录归它那一次激活', () => {
  const apps: App[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop();
  });

  /** 宿主的插件来源：记下收到的调用，每次 `remove()` 交回 `removal()`；与激活时跑 `apply` 的插件 */
  function boot(
    apply: (source: PluginSourceService) => void | Promise<void>,
    removal: () => Promise<void> = () => Promise.resolve(),
  ) {
    const calls: string[] = [];
    const attached = new Set<string>();
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const syncing = deferred();
    const taken = new Error('已经接着');
    const source: Partial<PluginSourceService> = {
      addDirectory(dir) {
        if (attached.has(dir)) throw taken;
        attached.add(dir);
        calls.push(`add ${dir}`);
        return {
          sync() {
            calls.push(`sync ${dir}`);
            return syncing.promise;
          },
          remove() {
            if (attached.delete(dir)) calls.push(`remove ${dir}`);
            return removal();
          },
        };
      },
    };
    app.bind({ provide }).provide.use(pluginSource, source as PluginSourceService, { exclusive: true });
    const registered = app.plugins.register(
      definePlugin({
        name: 'zz-dir',
        uses: { source: pluginSource },
        apply: ({ source }) => apply(source.use),
      }),
    );
    return { app, calls, registered, syncing, taken };
  }
  const shared = () => true;
  /** `promise` 此刻落定了没有 */
  const settled = async (promise: Promise<unknown> | undefined): Promise<boolean> => {
    let done = false;
    void promise?.then(() => {
      done = true;
    });
    await macrotask();
    return done;
  };

  // 目录里的插件可以提供接目录的插件必需的服务：它要等后者关完才关得了，关闭等它撤完的话两边互等
  it('插件关闭时自动撤掉，关闭不等它撤完；再起时可以再接同一个目录', async () => {
    const { app, calls, registered } = boot(
      source => void source.addDirectory?.('/d', { shared }),
      () => new Promise(() => {}),
    );
    await registered;
    expect(await settled(app.plugins.reload('zz-dir') || undefined)).toBe(true);
    expect(calls).toEqual(['add /d', 'remove /d', 'add /d']);
  });

  it('自己撤掉的等宿主撤完，每次调都转给宿主；sync 等宿主对完', async () => {
    const removal = deferred();
    let stopping = false;
    let directory: PluginDirectory | undefined;
    const { calls, registered, syncing } = boot(
      source => {
        directory = source.addDirectory?.('/d', { shared });
      },
      () => (stopping ? Promise.resolve() : removal.promise),
    );
    await registered;
    const synced = directory?.sync();
    expect(await settled(synced)).toBe(false);
    syncing.resolve();
    await synced;
    const removing = directory?.remove();
    expect(await settled(removing)).toBe(false);
    expect(calls).toEqual(['add /d', 'sync /d', 'remove /d']);
    // 宿主停机开始之后再调的不等先前那一次：不能拿先前的结果顶替
    stopping = true;
    expect(await settled(directory?.remove())).toBe(true);
    removal.resolve();
    await removing;
  });

  it('一次激活接的几个目录各管各的：自己撤掉一个，关闭时撤掉其余的', async () => {
    const directories: (PluginDirectory | undefined)[] = [];
    const { app, calls, registered } = boot(source => {
      for (const dir of ['/a', '/b', '/c']) directories.push(source.addDirectory?.(dir, { shared }));
    });
    await registered;
    calls.length = 0;
    await directories[1]?.remove();
    expect(calls).toEqual(['remove /b']);
    await app.plugins.unload('zz-dir');
    expect(calls.sort()).toEqual(['remove /a', 'remove /b', 'remove /c']);
  });

  it('换了提供者时还接着的转到新的那一家，之后撤掉等的也是它；自己撤掉的不再接上', async () => {
    const calls: string[] = [];
    const removal = deferred();
    let directory: PluginDirectory | undefined;
    const source = (name: string): Partial<PluginSourceService> => ({
      addDirectory(dir) {
        calls.push(`${name} ${dir}`);
        return {
          sync: async () => void calls.push(`${name} sync ${dir}`),
          remove: () => (dir === '/a' && name === '乙' ? removal.promise : Promise.resolve()),
        };
      },
    });
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const root = app.bind({ provide }).provide.use;
    const off = root(pluginSource, source('甲') as PluginSourceService);
    root(pluginSource, source('乙') as PluginSourceService);
    await app.plugins.register(
      definePlugin({
        name: 'zz-dir',
        uses: { source: pluginSource },
        apply({ source }) {
          directory = source.use.addDirectory?.('/a', { shared });
          void source.use.addDirectory?.('/b', { shared }).remove();
        },
      }),
    );
    off();
    await directory?.sync();
    expect(calls).toEqual(['甲 /a', '甲 /b', '乙 /a', '乙 sync /a']);
    const removing = directory?.remove();
    expect(await settled(removing)).toBe(false);
    removal.resolve();
    await removing;
  });

  it('接的途中提供者就换了人：句柄跟着换上来的那一家', async () => {
    const calls: string[] = [];
    const attached = (name: string): PluginDirectory => ({
      sync: async () => void calls.push(`${name} sync`),
      remove: async () => void calls.push(`${name} remove`),
    });
    const source = (addDirectory: () => PluginDirectory) => ({ addDirectory }) as unknown as PluginSourceService;
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const root = app.bind({ provide }).provide.use;
    const off = root(
      pluginSource,
      source(() => {
        off();
        return attached('甲');
      }),
    );
    root(
      pluginSource,
      source(() => attached('乙')),
    );
    const directory = app.bind({ source: pluginSource }).source.use.addDirectory?.('/d', { shared });
    await directory?.sync();
    expect(calls).toEqual(['甲 remove', '乙 sync']);
  });

  it('接目录时宿主抛的错原样抛给插件', async () => {
    let failure: unknown;
    const { registered, taken } = boot(source => {
      source.addDirectory?.('/d', { shared });
      try {
        source.addDirectory?.('/d', { shared });
      } catch (err) {
        failure = err;
      }
    });
    await registered;
    expect(failure).toBe(taken);
  });

  it('激活已被定下要关才接的：不接上，交回的句柄什么都不做', async () => {
    const entered = deferred();
    const gate = deferred();
    const { app, calls, registered } = boot(async source => {
      entered.resolve();
      await gate.promise;
      const directory = source.addDirectory?.('/d', { shared });
      await directory?.sync();
      await directory?.remove();
    });
    await entered.promise;
    const disabled = app.plugins.disable('zz-dir');
    gate.resolve();
    await disabled;
    await registered;
    expect(calls).toEqual([]);
  });
});

describe('pluginDefinitionOf：模块的 default 是不是插件定义', () => {
  const apply = (): void => {};

  it('带非空 name 与 apply 的对象原样交回', () => {
    const definition = { name: 'p', apply };
    expect(pluginDefinitionOf({ default: definition })).toBe(definition);
  });

  it.each<[string, unknown]>([
    ['没有 default', {}],
    ['模块不是对象', null],
    ['default 是 null', { default: null }],
    ['default 是函数（函数自带 name 与 apply）', { default: function p() {} }],
    ['name 不是字符串', { default: { name: 1, apply } }],
    ['apply 不是函数', { default: { name: 'p', apply: 1 } }],
  ])('%s：交回 null', (_label, mod) => {
    expect(pluginDefinitionOf(mod)).toBeNull();
  });

  it('name 只读一次：每次读出不同值的访问器按读到的那一次判', () => {
    const names = ['', 'p'];
    const definition = {
      get name() {
        return names.shift();
      },
      apply,
    };
    expect(pluginDefinitionOf({ default: definition })).toBeNull();
    expect(names).toEqual(['p']);
  });
});
