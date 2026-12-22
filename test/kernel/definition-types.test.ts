import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  optional,
  type PluginDefinition,
  provide,
  type ServiceSelection,
} from '../../packages/kernel/src/index.js';

// ════════════════════════════════════════════════════════════
// 类型推导：uses 声明 → apply 参数。负向用例用 @ts-expect-error 标出——该行若不再报错，
// tsc（test/architecture/test-types.test.ts）会把多余的 expect-error 当错误报出来。
// 没有默认注入：没写进 uses 的能力（含 lifecycle / services）在类型上就不存在。
// ════════════════════════════════════════════════════════════

interface KvService {
  get(key: string): number | undefined;
}
const kv = defineService<KvService>('zz-kv');

/** 登记型契约：业务层由绑定给出，登记方法不带归属参数 */
interface Registry {
  register(item: string, owner: string): () => void;
}
interface BoundRegistry {
  register(item: string): () => void;
}
const registry = defineService<Registry, BoundRegistry>('zz-registry', port => {
  const ledger = port.registrar<string>({ key: item => item, register: (hub, item) => hub.register(item, port.id) });
  return { register: item => ledger.add(item) };
});

/** 契约的成员恰好与选择层同名：它们只在业务层 */
interface Hybrid {
  readonly current: string | undefined;
  list(): string[];
  use: number;
}
const hybrid = defineService<Hybrid>('zz-hybrid');

describe('uses → apply 的类型推导', () => {
  const apps: Kernel[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop().catch(() => {});
  });

  it('声明了就拿得到；没声明的看不见；required 与 optional 同一选择层；业务层按描述符推导（规则 6；接口约定「基础服务」、接口约定「描述符」）', async () => {
    const plugin = definePlugin({
      name: 'typed',
      uses: { kv, maybe: optional(kv), registry, provide, hybrid: optional(hybrid) },
      apply(caps) {
        const n: number | undefined = caps.kv.use.get('a');
        void n;
        caps.registry.use.register('x');
        // @ts-expect-error 业务层的登记方法不接受归属参数：拿不到原始枢纽
        caps.registry.use.register('x', 'someone-else');

        // optional 与 required 是同一个选择层；use 与 list() 条目的 use 都是业务层类型
        const selection: ServiceSelection<KvService> = caps.maybe;
        const handles: KvService[] = [selection.use, ...selection.list().map(p => p.use)];
        const bound: BoundRegistry[] = [caps.registry.use, caps.registry.list()[0].use];
        const present: boolean = selection.present;
        void [handles, bound, present];
        // 不需要清理的 attach 不必显式 return
        selection.follow(handle => {
          handle.get('a');
        });
        selection.follow(handle => () => handle.get('a'));
        // @ts-expect-error attach 必须同步：async 回调的清理无处可取，类型上就拒掉
        selection.follow(async handle => {
          handle.get('a');
        });

        // 选择层成员由内核定、契约覆盖不了：同名成员只在业务层
        const names: string[] = caps.hybrid.use.list();
        const count: number = caps.hybrid.use.use;
        void [names, count, caps.hybrid.use.current];
        // @ts-expect-error 选择层的 list 列的是提供者，不是契约的 list
        const wrong: string[] = caps.hybrid.list();
        void wrong;
        // 选择层没有旧写法，也没有写偏好的操作
        // @ts-expect-error 没有 current
        void caps.kv.current;
        // @ts-expect-error 没有 require
        caps.kv.require();
        // @ts-expect-error 没有 all
        caps.kv.all();
        // @ts-expect-error 偏好只经管理面设
        caps.kv.prefer('x');
        // @ts-expect-error 偏好只经管理面设
        caps.kv.unprefer();

        // 未声明的能力不可见——包括内置的
        // @ts-expect-error services 未写进 uses
        caps.services;
        // @ts-expect-error lifecycle 未写进 uses
        caps.lifecycle;

        // 提供者实现必须符合描述符的提供者类型
        caps.provide.use(kv, { get: () => 1 });
        // @ts-expect-error 错误的提供者形状
        caps.provide.use(kv, { fetch: () => 1 });
      },
    });
    const app = new Kernel({ report() {} });
    apps.push(app);
    await app.plugins.register(plugin);
    const status = app.plugins.getStatus().find(p => p.instanceId === 'typed');
    const kinds = (kind: 'required' | 'optional') => status?.uses.filter(u => u.kind === kind).map(u => u.service);
    // 登记时已写入依赖表；全部服务（含 provide）都计入同一套激活条件。
    // 本用例不提供 zz-kv / zz-registry，插件保持 pending——测的是状态里的依赖声明，不是 apply 是否跑过。
    expect(kinds('required'), '所有服务都计入激活条件').toEqual(['zz-kv', 'zz-registry', 'provide']);
    expect(kinds('optional')).toEqual(['zz-kv', 'zz-hybrid']);
    expect(status?.state).toBe('pending');

    // uses 的值必须是描述符：编译期拒；绕过类型的 JS 调用方在定义期得到明确报错
    expect(() =>
      definePlugin({
        name: 'bad',
        // @ts-expect-error 字符串不是描述符
        uses: { kv: 'zz-kv' },
        apply() {},
      }),
    ).toThrow(expect.objectContaining({ code: 'plugin-uses-invalid-descriptor', plugin: 'bad', key: 'kv' }));
  });

  it('不声明任何能力的插件照样合法（归属与关闭由框架管理，不取决于声明了什么）（规则 6）', async () => {
    const bare = definePlugin({ name: 'bare', apply() {} });
    const app = new Kernel({ report() {} });
    apps.push(app);
    await app.plugins.register(bare);
    expect(app.plugins.getPlugin('bare')?.state).toBe('active');
    expect(app.plugins.getStatus().find(p => p.instanceId === 'bare')?.uses).toEqual([]);
  });
});

describe('定义对象的 uses / apply', () => {
  const asDef = (value: unknown) => value as PluginDefinition;
  const apps: Kernel[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.stop().catch(() => {});
  });

  it('uses 为数字、布尔或数组在定义期拒绝', () => {
    expect(() => definePlugin(asDef({ name: 'u-num', uses: 5, apply() {} }))).toThrow(
      expect.objectContaining({ code: 'plugin-uses-not-plain', plugin: 'u-num' }),
    );
    expect(() => definePlugin(asDef({ name: 'u-bool', uses: true, apply() {} }))).toThrow(
      expect.objectContaining({ code: 'plugin-uses-not-plain', plugin: 'u-bool' }),
    );
    expect(() => definePlugin(asDef({ name: 'u-arr', uses: [], apply() {} }))).toThrow(
      expect.objectContaining({ code: 'plugin-uses-not-plain', plugin: 'u-arr' }),
    );
  });

  it('uses 为 null 或类实例同样拒绝；原型为 null 的对象照收', () => {
    expect(() => definePlugin(asDef({ name: 'u-null', uses: null, apply() {} }))).toThrow(
      expect.objectContaining({ code: 'plugin-uses-not-plain', plugin: 'u-null' }),
    );
    expect(() => definePlugin(asDef({ name: 'u-class', uses: new (class {})(), apply() {} }))).toThrow(
      expect.objectContaining({ code: 'plugin-uses-not-plain', plugin: 'u-class' }),
    );
    const bare = Object.assign(Object.create(null), { provide });
    expect(() => definePlugin(asDef({ name: 'u-bare', uses: bare, apply() {} }))).not.toThrow();
  });

  it('apply 非函数：definePlugin 抛；手写 register 返回 false 且不登记（规则 15）', async () => {
    expect(() => definePlugin(asDef({ name: 'no-apply' }))).toThrow(
      expect.objectContaining({ code: 'plugin-apply-not-function', plugin: 'no-apply' }),
    );
    const app = new Kernel({ report() {} });
    apps.push(app);
    expect(app.plugins.register(asDef({ name: 'no-apply' }))).toBe(false);
    expect(app.plugins.getPlugin('no-apply')).toBeUndefined();
  });
});
