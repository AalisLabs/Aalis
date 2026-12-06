import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  config,
  definePlugin,
  defineService,
  type LifecycleCap,
  type Logger,
  lifecycle,
  logger,
  optional,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { HubRegistry, hub } from '../helpers/hub.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});
function makeApp() {
  const app = new App({ logger: silent });
  apps.push(app);
  return app;
}

/** 只为测试造的描述符：把资源口的身份交给 apply，供以调用者自身身份调用内置提供者 */
const me = defineService<unknown, symbol>('__t:unified-me', port => port.identity);

describe('统一服务：第一方和第三方经过相同的容器与消费者解析', () => {
  it('启动即枚举全部基础服务（接口约定「基础服务」）', () => {
    const app = makeApp();
    const host = app.bind({ services });
    expect(host.services.use.names().sort()).toEqual(
      ['lifecycle', 'logger', 'config', 'provide', 'services', 'plugins'].sort(),
    );
  });

  it('资源口的成员与固定清单一致：不带服务名，binder 写在 defineService(name, …) 的闭包里（接口约定「资源口」）', () => {
    const shape = defineService<unknown, string[]>('__t:unified-port', port => Object.keys(port).sort());
    expect(makeApp().bind({ shape }).shape.use).toEqual([
      'follow',
      'id',
      'identity',
      'logger',
      'present',
      'provider',
      'registrar',
      'seat',
    ]);
  });

  it('动态查询 config 和 lifecycle 得到提供者，凭调用者自身身份解析出与显式声明一致的视图（规则 2；接口约定「基础服务」、接口约定「动态查询」、接口约定「资源口」）', async () => {
    const app = makeApp();
    const seen = new Map<
      string,
      { config: Readonly<Record<string, unknown>>; lifecycle: LifecycleCap; viaLookup: LifecycleCap }
    >();
    for (const name of ['left', 'right']) {
      await app.plugin(
        definePlugin({
          name,
          uses: { config, lifecycle, services, me: optional(me) },
          apply({ config: ownConfig, lifecycle: ownLifecycle, services: lookup, me }) {
            const configProvider = lookup.use.get(config);
            if (!configProvider) throw new Error('config 提供者缺席');
            expect(lookup.use.get('config')).toBe(configProvider);
            expect(configProvider(me.use)).toBe(ownConfig.use);
            expect(() => configProvider(Symbol(name))).toThrow('不属于任何在册的激活');
            const lifecycleProvider = lookup.use.all(lifecycle)[0]?.instance;
            if (!lifecycleProvider) throw new Error('lifecycle 提供者缺席');
            const viaLookup = lifecycleProvider(me.use);
            expect(viaLookup.id).toBe(ownLifecycle.use.id);
            expect(viaLookup.signal.aborted).toBe(false);
            seen.set(name, { config: ownConfig.use, lifecycle: ownLifecycle.use, viaLookup });
          },
        }),
        { name },
      );
    }
    expect([...seen.keys()]).toEqual(['left', 'right']);
    expect(seen.get('left')?.config).toEqual({ name: 'left' });
    expect(seen.get('right')?.config).toEqual({ name: 'right' });
    expect(seen.get('left')?.lifecycle.id).toBe('left');
    expect(seen.get('right')?.lifecycle.id).toBe('right');
    expect(seen.get('left')?.lifecycle).not.toBe(seen.get('right')?.lifecycle);
    await app.plugins.unload('left');
    expect(seen.get('left')?.lifecycle.signal.aborted).toBe(true);
    expect(seen.get('left')?.viaLookup.signal.aborted).toBe(true);
    expect(seen.get('right')?.lifecycle.signal.aborted).toBe(false);
    expect(seen.get('right')?.viaLookup.signal.aborted).toBe(false);
  });

  it('follow 换提供者时等待旧清理，只挂最新提供者（规则 11）', async () => {
    const app = makeApp();
    const host = app.bind({ provide });
    const version = defineService<{ tag: string }>('__t:follow-version');
    const publish = (tag: string, priority: number) =>
      host.provide.use(version, { tag }, { priority, entryId: `root/${tag}` });
    publish('old', 0);
    const cleanupStarted = deferred();
    const release = deferred();
    const attached: string[] = [];
    const cleaned: string[] = [];
    await app.plugin(
      definePlugin({
        name: 'follower',
        uses: { version: optional(version) },
        apply({ version }) {
          version.follow(instance => {
            attached.push(instance.tag);
            return async () => {
              if (instance.tag === 'old') {
                cleanupStarted.resolve();
                await release.promise;
              }
              cleaned.push(instance.tag);
            };
          });
        },
      }),
    );
    try {
      publish('middle', 1);
      await cleanupStarted.promise;
      publish('latest', 2);
      await pluginsSettled(app);
      expect(attached).toEqual(['old']);
      expect(cleaned).toEqual([]);
      release.resolve();
      await expect.poll(() => attached).toEqual(['old', 'latest']);
      expect(cleaned).toEqual(['old']);
      await app.plugins.unload('follower');
      expect(cleaned).toEqual(['old', 'latest']);
    } finally {
      release.resolve();
    }
  });

  it('exclusive 对第一方与第三方使用同一规则，双向拒绝冲突，卸载后释放名称（规则 9；接口约定「基础服务」）', async () => {
    const app = makeApp();
    const host = app.bind({ provide, services });
    const unique = defineService<{ value: number }>('__t:exclusive');
    const ordinary = defineService<{ value: number }>('__t:ordinary');
    await app.plugin(
      definePlugin({
        name: 'exclusive-provider',
        uses: { provide },
        apply({ provide }) {
          provide.use(unique, { value: 1 }, { exclusive: true });
        },
      }),
    );
    expect(() => host.provide.use(unique, { value: 2 })).toThrow(/独占/);
    const off = host.provide.use(ordinary, { value: 1 });
    expect(() => host.provide.use(ordinary, { value: 2 }, { exclusive: true })).toThrow(/独占/);
    expect(() => host.provide.use(logger, () => silent)).toThrow(/独占/);
    expect(host.services.use.all(unique)).toHaveLength(1);
    await app.plugins.unload('exclusive-provider');
    host.provide.use(unique, { value: 3 }, { exclusive: true });
    expect(host.services.use.get(unique)).toEqual({ value: 3 });
    off();
    host.provide.use(ordinary, { value: 4 }, { exclusive: true });
    expect(host.services.use.get(ordinary)).toEqual({ value: 4 });
  });

  it('登记型枢纽的登记随消费者撤回，在撤回回调执行前已同步切断（规则 12）', async () => {
    const app = makeApp();
    const host = app.bind({ provide });
    const registry = new HubRegistry();
    host.provide.use(hub, registry);
    // 这个描述符的 bind 交给消费者一个函数：调用时挂一个跟随，它的清理在消费者的撤回段执行，记下登记表此刻的内容
    const atWithdrawal: string[][] = [];
    const probe = defineService<object, () => void>(
      '__t:withdrawal-probe',
      port => () => void port.follow(() => () => void atWithdrawal.push(registry.list())),
    );
    host.provide.use(probe, {});
    await app.plugin(
      definePlugin({
        name: 'hub-consumer',
        uses: { hub, probe },
        apply({ hub, probe }) {
          hub.use.add('before', 'v');
          probe.use();
          hub.use.add('after', 'v');
        },
      }),
    );
    expect(registry.list()).toEqual(['hub-consumer/before=v', 'hub-consumer/after=v']);
    await app.plugins.unload('hub-consumer');
    expect(atWithdrawal, '撤回回调执行时，在它之前与之后登记的两条都已切断').toEqual([[]]);
    expect(registry.list()).toEqual([]);
  });
});
