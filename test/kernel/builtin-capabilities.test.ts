declare module '@aalis/kernel' {
  interface PluginMeta {
    /** 测试用元数据字段：经 declaration merging 挂到插件定义上 */
    __tMeta?: { tag: string };
  }
}

import { afterEach, describe, expect, it } from 'vitest';
import {
  config,
  definePlugin,
  defineService,
  Kernel,
  type Logger,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 内置能力（config / services / provide）、插件元数据随定义携带、插件自己的配置视图。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function makeApp() {
  const app = new Kernel({ logger: silentLogger() });
  apps.push(app);
  return app;
}

describe('内置能力', () => {
  it('config 是插件自己的配置视图：登记时交来的那一份（接口约定「基础服务」）', async () => {
    const app = makeApp();
    let own: unknown;
    await app.plugins.register(
      definePlugin({
        name: 'reader',
        uses: { config },
        apply({ config }) {
          own = config.use;
        },
      }),
      { greeting: 'hi' },
    );
    expect(own).toEqual({ greeting: 'hi' });
  });

  it('services：描述符与名字是同一把键——查询、枚举、偏好都认两种写法（规则 9；接口约定「动态查询」、接口约定「偏好」）', async () => {
    const kv = defineService<{ tag: string }>('__t:kv');
    const app = makeApp();
    for (const tag of ['a', 'b']) {
      await app.plugins.register(
        definePlugin({
          name: `kv-${tag}`,
          uses: { provide },
          apply: ({ provide }) => void provide.use(kv, { tag }),
        }),
      );
    }
    const host = app.bind({ services });

    expect(host.services.use.get(kv)?.tag).toBe('a');
    expect((host.services.use.get('__t:kv') as { tag: string }).tag).toBe('a');
    expect(host.services.use.all('__t:kv').map(view => view.contextId)).toEqual(['kv-a', 'kv-b']);
    expect(host.services.use.get('__t:nobody')).toBeUndefined();

    // 按名设的偏好，按描述符读得到，反之亦然
    host.services.use.prefer('__t:kv', 'kv-b');
    expect(host.services.use.preferred(kv)).toBe('kv-b');
    expect(host.services.use.get(kv)?.tag).toBe('b');
    host.services.use.unprefer(kv);
    expect(host.services.use.preferred('__t:kv')).toBeUndefined();
  });

  // 何时通知见 preference-unchanged.test.ts
  it('unprefer 与 prefer 同形：不返回值', () => {
    const host = makeApp().bind({ services });
    expect(host.services.use.unprefer('__t:none')).toBeUndefined();
    expect(host.services.use.prefer('__t:none', 'x')).toBeUndefined();
  });

  it('provide 的 entryId：条目取给定的逻辑身份（如托管的前端包名，内核不检查格式），清理仍归登记它的激活（规则 1、3；接口约定「发布的选项」）', async () => {
    const face = defineService<{ dir: string }>('__t:face');
    const app = new Kernel({ logger: silentLogger() });
    apps.push(app);
    await app.plugins.register(
      definePlugin({
        name: 'host-of-faces',
        uses: { provide },
        apply({ provide }) {
          provide.use(face, { dir: '/a' }, { label: 'A', entryId: '@scope/face-a' });
          provide.use(face, { dir: '/b' }, { entryId: 'not-prefixed' });
        },
      }),
    );
    const host = app.bind({ services });
    expect(host.services.use.all(face).map(view => view.contextId)).toEqual(['@scope/face-a', 'not-prefixed']);

    await app.plugins.unload('host-of-faces');
    expect(host.services.use.all(face)).toEqual([]);
  });

  it('元数据随定义携带，宿主从插件条目上读得到（接口约定「管理面」）', async () => {
    const app = makeApp();
    await app.plugins.register(
      definePlugin({ name: 'meta', displayName: '带元数据', __tMeta: { tag: 'x' }, apply() {} }),
    );
    expect(app.plugins.getPlugin('meta')?.state).toBe('active');
    const definition = app.plugins.getPlugin('meta')?.definition;
    expect(definition?.displayName).toBe('带元数据');
    expect(definition?.__tMeta).toEqual({ tag: 'x' });
  });

  it('services 各方共用一份：根与各插件拿到的是同一个对象（接口约定「基础服务」）', async () => {
    const app = makeApp();
    const root = app.bind({ services });
    const seen: unknown[] = [];
    for (const name of ['left', 'right'])
      await app.plugins.register(
        definePlugin({ name, uses: { services }, apply: ({ services }) => void seen.push(services.use) }),
      );
    expect(seen[0]).toBe(root.services.use);
    expect(seen[1]).toBe(root.services.use);
  });

  it('资源口的 seat 是这次激活的登记位次：根是空串，插件是它的实例 id（接口约定「资源口」）', async () => {
    const app = makeApp();
    const seats: string[] = [];
    const probe = defineService<object, object>('__t:seat', port => {
      seats.push(port.seat);
      return {};
    });
    app.bind({ provide }).provide.use(probe, {});
    void app.bind({ probe }).probe.use;
    await app.plugins.register(
      definePlugin({ name: 'seated', uses: { probe }, apply: ({ probe }) => void probe.use }),
      {},
      'seated:two',
    );
    expect(seats).toEqual(['', 'seated:two']);
  });
});

describe('同名服务的描述符', () => {
  it('同一服务名以另一个描述符对象登记：照常登记，不告警', async () => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')),
      error() {},
      child: () => logger,
    };
    const app = new Kernel({ logger });
    apps.push(app);
    const shared = defineService<{ from: string }>('__t:same-name');
    const copy = defineService<{ from: string }>('__t:same-name');
    const provider = (name: string, descriptor: typeof shared) =>
      definePlugin({
        name,
        uses: { provide },
        apply({ provide }) {
          provide.use(descriptor, { from: name });
        },
      });
    await app.plugins.register(provider('first', shared));
    await app.plugins.register(provider('second', shared));
    await app.plugins.register(provider('third', copy));

    expect(
      app
        .bind({ services })
        .services.use.all(shared)
        .map(view => view.instance.from),
    ).toEqual(['first', 'second', 'third']);
    expect(warnings).toEqual([]);
  });
});
