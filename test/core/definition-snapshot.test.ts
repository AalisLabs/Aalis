import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  optional,
  type PluginDefinition,
  provide,
} from '../../packages/core/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// 定义在登记时取定：core 用到的字段（name、displayName、reusable、apply、uses）当场读一次，之后各处读这一份。
// 登记后再改定义对象不生效；读选项、读字段、拷配置、派生子日志器这些会执行外部代码的步骤都在查重之前，查重与写入之间不再执行外部代码。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function makeApp(): App {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  return app;
}

describe('定义登记时取定', () => {
  it('每个字段只读一次：登记、激活、查状态之后 getter 各只执行过一次（接口约定「管理面」）', async () => {
    const app = makeApp();
    const reads: Record<string, number> = {};
    const counted = <T>(key: string, value: T) => ({
      get() {
        reads[key] = (reads[key] ?? 0) + 1;
        return value;
      },
      enumerable: true,
    });
    const definition = Object.defineProperties({} as PluginDefinition, {
      name: counted('name', 'counted'),
      displayName: counted('displayName', '计数'),
      reusable: counted('reusable', false),
      uses: counted('uses', { lifecycle }),
      apply: counted('apply', () => {}),
    });
    await app.plugins.register(definition);
    app.plugins.getStatus();
    await app.plugins.reload('counted');
    app.plugins.getStatus();
    expect(app.plugins.getPlugin('counted')?.state).toBe('active');
    expect(reads).toEqual({ name: 1, displayName: 1, reusable: 1, uses: 1, apply: 1 });
  });

  it('定义校验不过（uses 里有不是描述符的项）：各字段同样只读一次（规则 15；接口约定「描述符」、接口约定「管理面」）', async () => {
    const app = makeApp();
    let reads = 0;
    const definition = Object.defineProperty({ apply() {}, uses: { bad: 1 } }, 'name', {
      get() {
        reads++;
        return 'bad-def';
      },
      enumerable: true,
    }) as unknown as PluginDefinition;
    expect(app.plugins.register(definition)).toBe(false);
    expect(reads).toBe(1);
  });

  it('登记后就地往 uses 里加一项、把其中一项换成指向别的服务的包装：激活仍按登记时那份（接口约定「管理面」）', async () => {
    const app = makeApp();
    const a = defineService<{ who(): string }>('snapshot-a');
    const b = defineService<{ who(): string }>('snapshot-b');
    app.bind({ provide }).provide.use(a, { who: () => 'a' });
    app.bind({ provide }).provide.use(b, { who: () => 'b' });
    const seen: unknown[] = [];
    const uses: Record<string, unknown> = { dep: optional(a) };
    const definition = {
      name: 'inplace',
      uses,
      apply: (caps: { dep: { use: { who(): string } } }) => {
        seen.push(Object.keys(caps), caps.dep.use.who());
      },
    } as unknown as PluginDefinition;
    await app.plugins.register(definition, {}, undefined, { disabled: true });
    uses.extra = b;
    uses.dep = optional(b);
    await app.plugins.enable('inplace');
    expect(seen).toEqual([['dep'], 'a']);
  });

  it('登记后把定义的 uses 换掉：提供者下线时日志仍点名登记时依赖的那个服务（接口约定「管理面」）', async () => {
    const infos: string[] = [];
    const logger: Logger = {
      debug() {},
      info: (...a) => void infos.push(a.map(String).join(' ')),
      warn() {},
      error() {},
      child: () => logger,
    };
    const app = new App({ logger });
    apps.push(app);
    const real = defineService<{ v: number }>('snapshot-real');
    const withdraw = app.bind({ provide }).provide.use(real, { v: 1 });
    const consumer = definePlugin({ name: 'needs-real', uses: { real }, apply() {} });
    await app.plugin(consumer);
    (consumer as { uses?: object }).uses = { ghost: defineService('snapshot-ghost') };
    withdraw();
    await pluginsSettled(app);
    expect(infos.find(line => line.includes('插件回到等待: needs-real'))).toContain('依赖 "snapshot-real" 不可用');
  });

  it('apply 以登记的定义对象作 this 调用', async () => {
    const app = makeApp();
    let seen: unknown;
    const definition = {
      name: 'this-check',
      apply(this: unknown) {
        seen = this;
      },
    } as PluginDefinition;
    await app.plugin(definition);
    expect(seen).toBe(definition);
  });

  it('reusable 的 getter 抛错：登记返回 false、不抛，不进注册表（规则 15）', async () => {
    const app = makeApp();
    const weird = {
      name: 'weird',
      apply() {},
      get reusable(): boolean {
        throw new Error('reusable boom');
      },
    } as PluginDefinition;
    expect(app.plugin(weird, undefined, 'weird:1')).toBe(false);
    expect(app.plugins.getStatus()).toEqual([]);
  });

  // 手写的定义对象（不经 definePlugin，那里另读一次）：登记时只读一次
  it('uses 的项是 getter：登记只读一次，激活条件与查状态交出的依赖用的是绑定那一次读到的值（接口约定「管理面」）', async () => {
    const app = makeApp();
    const a = defineService<object>('t:snapshot-a');
    const b = defineService<object>('t:snapshot-b');
    let reads = 0;
    const uses = {
      get dep() {
        reads++;
        return reads === 1 ? a : optional(b);
      },
    };
    await app.plugins.register({ name: 'getter-uses', uses, apply() {} } as PluginDefinition);
    expect(reads).toBe(1);
    expect(app.plugins.getStatus()[0]).toMatchObject({
      state: 'pending',
      uses: [{ key: 'dep', service: 't:snapshot-a', kind: 'required' }],
    });
  });

  it('登记选项 disabled 只认 true：1 这类真值不算，照常激活', async () => {
    const app = makeApp();
    const result = await app.plugin(definePlugin({ name: 'truthy', apply() {} }), undefined, undefined, {
      disabled: 1 as unknown as boolean,
    });
    expect(result).toBe(true);
    expect(app.plugins.getStatus().map(s => `${s.instanceId}:${s.state}`)).toEqual(['truthy:active']);
  });

  it('多实例登记也只读一次 reusable：第二次读才抛的 getter 不影响登记（接口约定「管理面」）', async () => {
    const app = makeApp();
    let reads = 0;
    const definition = {
      name: 'multi',
      apply() {},
      get reusable(): boolean {
        if (++reads > 1) throw new Error('reusable read twice');
        return true;
      },
    } as PluginDefinition;
    expect(await app.plugin(definition, undefined, 'multi:1')).toBe(true);
    expect(app.plugins.getPlugin('multi:1')?.state).toBe('active');
  });

  it('改查状态交出的 uses 碰不到注册表：再查照旧，重启照常激活（接口约定「管理面」）', async () => {
    const app = makeApp();
    const svc = defineService<{ v: number }>('snapshot-provided');
    await app.plugin(
      definePlugin({
        name: 'stat',
        uses: { provide },
        apply: ({ provide }) => void provide.use(svc, { v: 1 }),
      }),
    );
    const before = structuredClone(app.plugins.getStatus());
    const [handed] = app.plugins.getStatus();
    (handed.uses[0] as { kind: string }).kind = 'optional';
    expect(app.plugins.getStatus()).toEqual(before);
    await app.plugins.reload('stat');
    expect(app.plugins.getPlugin('stat')?.state).toBe('active');
  });

  it('配置的 getter 在拷贝时重入登记同一 id：只登记、只启动一份（规则 6、15）', async () => {
    const app = makeApp();
    const svc = defineService<{ gen: number }>('snapshot-dup');
    let gen = 0;
    const definition = definePlugin({
      name: 'dup',
      uses: { provide },
      apply({ provide }) {
        provide.use(svc, { gen: ++gen });
      },
    });
    let inner: Promise<boolean> | undefined;
    const config = {
      get mode() {
        inner ??= accepted(app.plugin(definition, { mode: 'inner' }));
        return 'outer';
      },
    };
    const outer = await app.plugin(definition, config);
    expect([outer, await inner]).toEqual([false, true]);
    expect(gen).toBe(1);
    expect(app.plugins.getPlugin('dup')?.config).toEqual({ mode: 'inner' });
  });

  it('登记选项的 getter 在读取时重入登记同一 id：只登记、只启动一份（规则 6、15）', async () => {
    const app = makeApp();
    const svc = defineService<{ gen: number }>('snapshot-dup-options');
    let gen = 0;
    const definition = definePlugin({
      name: 'dup-options',
      uses: { provide },
      apply({ provide }) {
        provide.use(svc, { gen: ++gen });
      },
    });
    let inner: Promise<boolean> | undefined;
    const options = {
      get disabled() {
        inner ??= accepted(app.plugin(definition, { mode: 'inner' }));
        return false;
      },
    };
    const outer = await app.plugin(definition, { mode: 'outer' }, undefined, options);
    expect([outer, await inner]).toEqual([false, true]);
    expect(gen).toBe(1);
    expect(app.plugins.getPlugin('dup-options')?.config).toEqual({ mode: 'inner' });
  });

  it('登记选项的 getter 抛错：登记返回 false、不抛，不进注册表（规则 15）', async () => {
    const app = makeApp();
    const options = {
      get disabled(): never {
        throw new Error('选项读取失败');
      },
    };
    expect(app.plugin(definePlugin({ name: 'odd-options', apply() {} }), {}, undefined, options)).toBe(false);
    expect(app.plugins.getStatus()).toEqual([]);
  });

  it('宿主日志器的 child 在派生子日志器时重入登记同一 id：只登记、只启动一份（规则 6、15）', async () => {
    const svc = defineService<{ gen: number }>('snapshot-dup-child');
    let gen = 0;
    const definition = definePlugin({
      name: 'dup-child',
      uses: { provide },
      apply({ provide }) {
        provide.use(svc, { gen: ++gen });
      },
    });
    // 只在第一次派生时重入：里面那次登记自己也会派生一次
    let fired = false;
    let inner: Promise<boolean> | undefined;
    const noop = (): void => {};
    const logger: Logger = {
      debug: noop,
      info: noop,
      warn: noop,
      error: noop,
      child(scope) {
        if (scope === 'dup-child' && !fired) {
          fired = true;
          inner = accepted(app.plugin(definition, { mode: 'inner' }));
        }
        return logger;
      },
    };
    const app = new App({ logger });
    apps.push(app);
    const outer = await app.plugin(definition, { mode: 'outer' });
    expect([outer, await inner]).toEqual([false, true]);
    expect(gen).toBe(1);
    expect(app.plugins.getPlugin('dup-child')?.config).toEqual({ mode: 'inner' });
  });

  it('宿主日志器的 child 在派生子日志器时停机：这次登记被挡下，不入注册表（规则 15、16）', async () => {
    let stopping: Promise<void> | undefined;
    const noop = (): void => {};
    const logger: Logger = {
      debug: noop,
      info: noop,
      warn: noop,
      error: noop,
      child(scope) {
        if (scope === 'late') stopping ??= app.stop();
        return logger;
      },
    };
    const app = new App({ logger });
    apps.push(app);
    expect(app.plugin(definePlugin({ name: 'late', apply() {} }))).toBe(false);
    await stopping;
    expect(app.plugins.getStatus()).toEqual([]);
  });
});
