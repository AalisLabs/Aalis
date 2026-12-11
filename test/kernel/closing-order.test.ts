import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  type Kernel,
  lifecycle,
  optional,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { closeActivations, spawnActivation } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';
import { activationHost, createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// 关闭先后与重入清理的契约测试：复现过的反例。
// 断言的是数据确实交接、资源确实撤销、异步确实等到，不只是调用次序。
// ════════════════════════════════════════════════════════════

const tick = () => new Promise<void>(r => setImmediate(r));

interface Store {
  save(data: string): void;
}
const storage = defineService<Store>('zz-cp-storage');

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function world() {
  const log: string[] = [];
  const saved: string[] = [];
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...a: unknown[]) => void warnings.push(a.map(String).join(' ')),
    error: (...a: unknown[]) => void warnings.push(a.map(String).join(' ')),
    child: () => logger,
  };
  const app = createInspectableKernel({ report: reportTo(logger) });
  apps.push(app);
  return { app, log, saved, warnings, host: app.bind({ provide }).provide };
}
type World = ReturnType<typeof world>;

/** 一个提供 storage 的定义：关闭后 save 抛错，用来证明「调用时它还活着」 */
const storageDef = (w: World, name: string, options: { entryId: string }) =>
  definePlugin({
    name,
    uses: { provide, lifecycle },
    apply({ provide, lifecycle }) {
      let closed = false;
      provide.use(
        storage,
        {
          save(data) {
            if (closed) throw new Error(`${name} 已关闭`);
            w.saved.push(`${name}:${data}`);
          },
        },
        options,
      );
      lifecycle.use.onDispose(() => {
        closed = true;
      });
    },
  });

describe('关闭先后只看 required', () => {
  it('提供者归属按真实激活身份认，不从 entryId 字符串前缀猜（规则 1、13）', async () => {
    const w = world();
    await w.app.plugins.register(storageDef(w, 'provider', { entryId: 'provider/model' }));
    // 名字合法、恰与上面的 entryId 重合的另一个插件
    await w.app.plugins.register(definePlugin({ name: 'provider/model', apply() {} }));
    await w.app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { storage, lifecycle },
        apply({ storage, lifecycle }) {
          lifecycle.use.onDispose(() => storage.use.save('last'));
        },
      }),
    );
    await w.app.stop();
    expect(w.saved).toEqual(['provider:last']);
  });

  it('optional 的提供者不等使用方：停机时消费者的清理卡住，提供者照样关完（规则 13）', async () => {
    const w = world();
    const store = defineService<Store>('zz-cp-unfav');
    const entered = deferred();
    const gate = deferred();
    const providerClosed = deferred();
    const provider = definePlugin({
      name: 'prov',
      uses: { provide, lifecycle },
      apply({ provide, lifecycle }) {
        provide.use(store, { save: data => void w.saved.push(data) });
        lifecycle.use.onDispose(() => {
          w.log.push('prov-close');
          providerClosed.resolve();
        });
      },
    });
    const consumer = definePlugin({
      name: 'cons',
      uses: { store: optional(store), lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(async () => {
          entered.resolve();
          await gate.promise;
          w.log.push('cons-close');
        });
      },
    });
    await w.app.plugins.register(provider);
    await w.app.plugins.register(consumer);
    expect(w.app.plugins.getPlugin('cons')?.state).toBe('active');
    expect(w.app.plugins.getPlugin('prov')?.state).toBe('active');
    const stopping = w.app.stop();
    await Promise.all([entered.promise, providerClosed.promise]);
    expect(w.log).toEqual(['prov-close']);
    gate.resolve();
    await stopping;
    expect(w.log).toEqual(['prov-close', 'cons-close']);
  });

  it('没有要等的：定下之后的下一个微任务开始关，它的条目在这时撤回（规则 13）', async () => {
    const w = world();
    await w.app.plugins.register(storageDef(w, 'solo', { entryId: 'solo' }));
    const query = w.app.bind({ services }).services.use;
    const disabling = w.app.plugins.disable('solo');
    expect(query.get(storage), '定下的那个同步段里还没开始关').toBeDefined();
    await Promise.resolve();
    expect(query.get(storage), '下一个微任务里已开始关').toBeUndefined();
    await disabling;
  });
});

describe('重入清理', () => {
  it('follow 回调里取消自己：回调返回的清理器不丢，关闭后资源已释放', async () => {
    const w = world();
    const d = defineService<{ tag: string }>('zz-cp-reentrant');
    w.host.use(d, { tag: 'a' }, { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(w.app), 'consumer');
    const ref = activationHost(w.app).bind(activation, { ref: d }).ref;
    const live = new Set<string>();
    const off: () => void = ref.follow(p => {
      live.add(p.tag);
      if (p.tag === 'b') off();
      return () => void live.delete(p.tag);
    });
    w.host.use(d, { tag: 'b' }, { entryId: 'root/b', priority: 2 });
    await tick();
    expect([...live], '在回调里取消：刚建立的 b 立即被清理').toEqual([]);
    await closeActivations(activationHost(w.app), activation);
    expect([...live]).toEqual([]);
  });

  it('撤回的异步部分落定之后才进清理段（规则 12）', async () => {
    const w = world();
    const d = defineService<{ tag: string }>('zz-cp-withdraw-order');
    w.host.use(d, { tag: 'a' });
    const activation = spawnActivation(activationHost(w.app), 'consumer');
    const ref = activationHost(w.app).bind(activation, { ref: d }).ref;
    const gate = deferred();
    const order: string[] = [];
    ref.follow(() => () => gate.promise.then(() => void order.push('撤回落定')));
    activation.resources.onDispose(() => void order.push('清理'));
    const closing = closeActivations(activationHost(w.app), activation);
    await tick();
    expect(order).toEqual([]);
    gate.resolve();
    await closing;
    expect(order).toEqual(['撤回落定', '清理']);
  });
});

describe('follow 的串行交接', () => {
  it('旧清理落定之后跟随边就摘掉：之后停机，提供者卡在自己的清理里时不再把那个跟随者算作在等的（规则 17）', async () => {
    const w = world();
    const d = defineService<{ from: string }>('zz-cp-settled-edge');
    const cleaned = deferred();
    const entered = deferred();
    const gate = deferred();
    let withdraw!: () => void;
    await w.app.plugins.register(
      definePlugin({
        name: 'zz-settled-follower',
        uses: { d: optional(d) },
        apply({ d }) {
          d.follow(() => () => cleaned.promise);
        },
      }),
    );
    await w.app.plugins.register(
      definePlugin({
        name: 'zz-settled-provider',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          withdraw = provide.use(d, { from: 'provider' });
          lifecycle.use.onDispose(async () => {
            entered.resolve();
            await gate.promise;
          });
        },
      }),
    );
    // 提供者自己撤回登记：跟随者的旧清理开始，它落定之后这条边摘掉
    withdraw();
    cleaned.resolve();
    await pluginsSettled(w.app);
    const stopping = w.app.stop();
    await entered.promise;
    expect(w.app.plugins.getStatus().find(s => s.instanceId === 'zz-settled-provider')).toMatchObject({
      state: 'deactivating',
      waitingFor: [],
    });
    gate.resolve();
    await stopping;
  });

  it('旧清理里又发布了新的提供者：旧清理落定之后才挂新的（规则 11）', async () => {
    const w = world();
    const d = defineService<{ tag: string }>('zz-cp-publish-in-cleanup');
    const settled = deferred();
    await w.app.plugins.register(
      definePlugin({
        name: 'zz-pic-provider',
        uses: { provide },
        apply: ({ provide }) => void provide.use(d, { tag: 'P' }, { priority: 1 }),
      }),
    );
    await w.app.plugins.register(
      definePlugin({
        name: 'zz-pic-follower',
        uses: { followed: optional(d) },
        apply({ followed }) {
          followed.follow(target => {
            const { tag } = target;
            w.log.push(`attach ${tag}`);
            return () => {
              w.log.push(`cleanup ${tag}`);
              if (tag !== 'P') return;
              // 这次清理由提供者关闭时的交接驱动，不在服务变更的送达里：清理的同步段里发布的新提供者不抢在它落定之前挂上
              w.host.use(d, { tag: 'Q' });
              return settled.promise;
            };
          });
        },
      }),
    );
    const unloading = w.app.plugins.unload('zz-pic-provider');
    await tick();
    expect(w.log).toEqual(['attach P', 'cleanup P']);
    settled.resolve();
    await unloading;
    await tick();
    expect(w.log).toEqual(['attach P', 'cleanup P', 'attach Q']);
  });

  it('主动订阅：旧退订未落定时新实例不挂，同一事件不会触发新旧两个回调（规则 11）', async () => {
    const w = world();
    const d = defineService<{ subscribe(): () => unknown }>('zz-cp-subscriber');
    const bus = new EventEmitter();
    const gate = deferred();
    const seen: string[] = [];
    const make = (tag: string, slow: boolean) => ({
      subscribe() {
        const cb = () => void seen.push(tag);
        bus.on('tick', cb);
        return () => (slow ? gate.promise.then(() => void bus.off('tick', cb)) : void bus.off('tick', cb));
      },
    });
    w.host.use(d, make('a', true), { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(w.app), 'consumer');
    activationHost(w.app)
      .bind(activation, { ref: d })
      .ref.follow(p => p.subscribe());
    w.host.use(d, make('b', false), { entryId: 'root/b', priority: 2 });
    await tick();
    bus.emit('tick');
    expect(seen, '交接期间只有还没退完的旧订阅在收').toEqual(['a']);
    gate.resolve();
    await tick();
    seen.length = 0;
    bus.emit('tick');
    expect(seen).toEqual(['b']);
    await closeActivations(activationHost(w.app), activation);
  });

  it('排他资源：旧实例释放落定后新实例才申请；等待期间再换人只跟到最新的（规则 11）', async () => {
    const w = world();
    const d = defineService<{ tag: string; acquire(): () => unknown }>('zz-cp-lease');
    const gate = deferred();
    let owner: string | undefined;
    const acquired: string[] = [];
    const make = (tag: string) => ({
      tag,
      acquire() {
        if (owner) throw new Error(`租约被 ${owner} 占着`);
        owner = tag;
        acquired.push(tag);
        const release = (): void => {
          owner = undefined;
        };
        return () => (tag === 'a' ? gate.promise.then(release) : release());
      },
    });
    w.host.use(d, make('a'), { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(w.app), 'consumer');
    activationHost(w.app)
      .bind(activation, { ref: d })
      .ref.follow(p => p.acquire());
    w.host.use(d, make('b'), { entryId: 'root/b', priority: 2 });
    await tick();
    w.host.use(d, make('c'), { entryId: 'root/c', priority: 3 });
    await tick();
    expect(owner, 'a 还没释放完，谁也没抢').toBe('a');
    gate.resolve();
    await tick();
    expect(owner).toBe('c');
    expect(acquired, 'b 从未被挂上').toEqual(['a', 'c']);
    expect(w.warnings.filter(x => x.includes('租约'))).toEqual([]);
    await closeActivations(activationHost(w.app), activation);
    expect(owner).toBeUndefined();
  });

  it('旧清理被拒：记 warn（不代表已释放），仍继续挂新实例（规则 4、11）', async () => {
    const w = world();
    const d = defineService<{ tag: string }>('zz-cp-reject');
    const attached: string[] = [];
    w.host.use(d, { tag: 'a' }, { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(w.app), 'consumer');
    activationHost(w.app)
      .bind(activation, { ref: d })
      .ref.follow(p => {
        attached.push(p.tag);
        return () => (p.tag === 'a' ? Promise.reject(new Error('释放失败')) : undefined);
      });
    w.host.use(d, { tag: 'b' }, { entryId: 'root/b', priority: 2 });
    await tick();
    expect(attached).toEqual(['a', 'b']);
    expect(w.warnings.some(x => x.includes('释放失败'))).toBe(true);
    await closeActivations(activationHost(w.app), activation);
  });

  it('截止点：旧清理阻塞 → 换提供者 → 开始关闭 → 放行旧清理 → 不再发生新挂载（规则 3、11）', async () => {
    const w = world();
    const d = defineService<{ tag: string }>('zz-cp-cutoff');
    const gate = deferred();
    const attached: string[] = [];
    w.host.use(d, { tag: 'a' }, { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(w.app), 'consumer');
    activationHost(w.app)
      .bind(activation, { ref: d })
      .ref.follow(p => {
        attached.push(p.tag);
        return () => (p.tag === 'a' ? gate.promise : undefined);
      });
    w.host.use(d, { tag: 'b' }, { entryId: 'root/b', priority: 2 });
    await tick();
    let closed = false;
    const closing = closeActivations(activationHost(w.app), activation).then(() => {
      closed = true;
    });
    await tick();
    expect(closed, '关闭等旧清理落定').toBe(false);
    gate.resolve();
    await closing;
    await tick();
    expect(attached, '关闭开始后不再挂载，哪怕旧清理后来才落定').toEqual(['a']);
  });

  it('退订之后旧清理才落定：不再挂载', async () => {
    const w = world();
    const d = defineService<{ tag: string }>('zz-cp-cancel');
    const gate = deferred();
    const attached: string[] = [];
    w.host.use(d, { tag: 'a' }, { entryId: 'root/a' });
    const activation = spawnActivation(activationHost(w.app), 'consumer');
    const off = activationHost(w.app)
      .bind(activation, { ref: d })
      .ref.follow(p => {
        attached.push(p.tag);
        return () => (p.tag === 'a' ? gate.promise : undefined);
      });
    w.host.use(d, { tag: 'b' }, { entryId: 'root/b', priority: 2 });
    await tick();
    off();
    gate.resolve();
    await tick();
    expect(attached).toEqual(['a']);
    await closeActivations(activationHost(w.app), activation);
  });
});
