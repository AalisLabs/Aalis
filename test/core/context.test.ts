import { afterEach, describe, expect, it } from 'vitest';
import { App, definePlugin, defineService, type Logger, provide, services } from '../../packages/core/src/index.js';
import { bindActivationFixture, closeActivations, createActivationFixture } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';
import { HubRegistry, hub } from '../helpers/hub.js';

function makeFixture(id = 'root') {
  return createActivationFixture({ id });
}

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function makeApp() {
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  const app = new App({ logLevel: 'error', logger });
  apps.push(app);
  return app;
}
function expectActive(app: App, id: string) {
  expect(app.plugins.getPlugin(id)?.state).toBe('active');
}

describe('provide / services.get', () => {
  const greeter = defineService<{ greet: () => string }>('__greeter');
  const svc = defineService<{ run: () => number }>('__svc');

  it('注册并取出服务', async () => {
    const app = makeApp();
    const impl = { greet: () => 'hello' };
    await app.plugin(
      definePlugin({
        name: 'greeter',
        uses: { provide },
        apply: ({ provide }) => void provide.use(greeter, impl),
      }),
    );
    expectActive(app, 'greeter');
    expect(app.bind({ services }).services.use.get(greeter)?.greet()).toBe('hello');
  });

  it('get 判定服务存在与否', async () => {
    const app = makeApp();
    await app.plugin(
      definePlugin({
        name: 'has-svc',
        uses: { provide },
        apply: ({ provide }) => void provide.use(svc, { run: () => 1 }),
      }),
    );
    expectActive(app, 'has-svc');
    const host = app.bind({ services });
    expect(host.services.use.get(svc) !== undefined).toBe(true);
    expect(host.services.use.get('__nonexistent') !== undefined).toBe(false);
  });
});

describe('follow：attach 收到钉在那一家的句柄', () => {
  it('服务未就绪时延迟订阅，注册后立即触发回调', async () => {
    const ctx = makeFixture();
    let received: unknown = null;
    ctx.host.bind(ctx.activation, { ref: defineService<{ mark: number }>('__deferred') }).ref.follow(svc => {
      received = svc.mark;
      return undefined;
    });
    expect(received).toBeNull();
    ctx.caps.provide.use(defineService('__deferred'), { mark: 1 });
    // 服务变更通知用 microtask，等一个微任务
    await Promise.resolve();
    expect(received).toBe(1);
  });

  it('服务已就绪时立即触发', async () => {
    const ctx = makeFixture();
    ctx.caps.provide.use(defineService('__ready'), { v: 42 });
    let received: unknown = null;
    ctx.host.bind(ctx.activation, { ref: defineService<{ v: number }>('__ready') }).ref.follow(svc => {
      received = svc.v;
      return undefined;
    });
    await Promise.resolve();
    expect(received).toBe(42);
  });

  it('provider 下线时自动调用上次 cb 返回的 cleanup', async () => {
    const ctx = makeFixture();
    const cleaned: string[] = [];
    const disposeSvc = ctx.caps.provide.use(defineService('__hub'), { mark: 'a' });
    ctx.host.bind(ctx.activation, { ref: defineService<{ mark: string }>('__hub') }).ref.follow(svc => {
      return () => cleaned.push(`cleanup-${svc.mark}`);
    });
    await Promise.resolve();
    expect(cleaned).toEqual([]);
    disposeSvc();
    await Promise.resolve();
    expect(cleaned).toEqual(['cleanup-a']);
  });

  it('provider 重新 provide 触发重挂：旧 cleanup 先调，新 cb 再触发', async () => {
    const ctx = makeFixture();
    const attached: string[] = [];
    const cleaned: string[] = [];
    ctx.host.bind(ctx.activation, { ref: defineService<{ id: string }>('__hub') }).ref.follow(svc => {
      attached.push(svc.id);
      return () => cleaned.push(svc.id);
    });

    const dispose1 = ctx.caps.provide.use(defineService('__hub'), { id: 'v1' });
    await Promise.resolve();
    expect(attached).toEqual(['v1']);
    expect(cleaned).toEqual([]);

    dispose1();
    await Promise.resolve();
    expect(cleaned).toEqual(['v1']);

    ctx.caps.provide.use(defineService('__hub'), { id: 'v2' });
    await Promise.resolve();
    expect(attached).toEqual(['v1', 'v2']);
    expect(cleaned).toEqual(['v1']);
  });

  it('手动 dispose 后 provider 上下线不再触发 cb', async () => {
    const ctx = makeFixture();
    let callCount = 0;
    const off = ctx.host.bind(ctx.activation, { ref: defineService<{ v: number }>('__hub') }).ref.follow(_svc => {
      callCount++;
      return undefined;
    });
    off();
    ctx.caps.provide.use(defineService('__hub'), { v: 1 });
    await Promise.resolve();
    expect(callCount).toBe(0);
  });

  it('激活关闭时调上次的 cleanup', async () => {
    const ctx = makeFixture();
    let cleaned = false;
    ctx.caps.provide.use(defineService('__hub'), { v: 1 });
    ctx.host.bind(ctx.activation, { ref: defineService<{ v: number }>('__hub') }).ref.follow(_svc => () => {
      cleaned = true;
    });
    await Promise.resolve();
    await closeActivations(ctx.host, ctx.activation);
    expect(cleaned).toBe(true);
  });
});

describe('Activation ownership / dispose', () => {
  it('fork 共享服务容器但拥有独立 disposables', async () => {
    const ctx = makeFixture();
    ctx.caps.provide.use(defineService('__shared'), { v: 1 });
    const child = bindActivationFixture(ctx.host, ctx.host.create('child'));
    expect(child.caps.services.use.get('__shared')).toEqual({ v: 1 });
    await closeActivations(ctx.host, child.activation);
    // 关掉子激活不会清父级服务
    expect(ctx.caps.services.use.get('__shared')).toEqual({ v: 1 });
  });
});

describe('services.get 即取即用语义（裸实例）', () => {
  interface FooService {
    hello(): string;
    label: string;
  }
  const foo = defineService<FooService>('__foo');
  const foo2 = defineService<FooService>('__foo2');
  const cnt = defineService<{ inc(): number }>('__cnt');

  it('返回当时点的裸实例：拿到后切偏好不会跟随', async () => {
    const app = makeApp();
    const a: FooService = { hello: () => 'A', label: 'a' };
    const b: FooService = { hello: () => 'B', label: 'b' };
    await app.plugin(
      definePlugin({
        name: 'plugin-a',
        uses: { provide },
        apply: ({ provide }) => void provide.use(foo, a),
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'plugin-b',
        uses: { provide },
        apply: ({ provide }) => void provide.use(foo, b),
      }),
    );
    expectActive(app, 'plugin-a');
    expectActive(app, 'plugin-b');

    const host = app.bind({ services });
    const handle1 = host.services.use.get(foo)!;
    expect(handle1.hello()).toBe('A');

    host.services.use.prefer(foo, 'plugin-b');
    expect(handle1.hello()).toBe('A');
    const handle2 = host.services.use.get(foo)!;
    expect(handle2.hello()).toBe('B');
    expect(handle2.label).toBe('b');
  });

  it('无 provider 时返回 undefined（保留 null-check 语义）', () => {
    const app = makeApp();
    expect(app.bind({ services }).services.use.get('__nonexistent')).toBeUndefined();
  });

  it('provider 全部注销后再次 get 返回 undefined（旧句柄仍可用，不抛错）', async () => {
    const app = makeApp();
    const a: FooService = { hello: () => 'A', label: 'a' };
    let disp!: () => void;
    await app.plugin(
      definePlugin({
        name: 'foo2',
        uses: { provide },
        apply({ provide }) {
          disp = provide.use(foo2, a);
        },
      }),
    );
    expectActive(app, 'foo2');
    const host = app.bind({ services });
    const handle = host.services.use.get(foo2)!;
    expect(handle.hello()).toBe('A');
    disp();
    expect(handle.hello()).toBe('A');
    expect(host.services.use.get(foo2)).toBeUndefined();
  });

  it('this 绑定正确：方法调用时 this 指向取出时点的 provider 实例', async () => {
    const app = makeApp();
    class Counter {
      private n = 0;
      inc(): number {
        this.n += 1;
        return this.n;
      }
    }
    const c1 = new Counter();
    const c2 = new Counter();
    await app.plugin(
      definePlugin({
        name: 'one',
        uses: { provide },
        apply: ({ provide }) => void provide.use(cnt, c1),
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'two',
        uses: { provide },
        apply: ({ provide }) => void provide.use(cnt, c2),
      }),
    );
    expectActive(app, 'one');
    expectActive(app, 'two');

    const host = app.bind({ services });
    const h = host.services.use.get(cnt)!;
    expect(h.inc()).toBe(1);
    expect(h.inc()).toBe(2);

    host.services.use.prefer(cnt, 'two');
    expect(h.inc()).toBe(3);
    const h2 = host.services.use.get(cnt)!;
    expect(h2.inc()).toBe(1);
  });
});

describe('follow 多 provider', () => {
  it('没选中的 entry 注销不影响选中那一家的挂载；选中的那一家注销后自动重挂到排第二的那一家', async () => {
    const ctx = makeFixture();
    const attached: string[] = [];
    const cleaned: string[] = [];

    const winner = { id: 'winner' };
    const loser = { id: 'loser' };
    const disposeWinner = ctx.caps.provide.use(defineService('__hub'), winner, { priority: 50 });
    const disposeLoser = ctx.caps.provide.use(defineService('__hub'), loser, { priority: 0, entryId: 'root/loser' });

    ctx.host.bind(ctx.activation, { ref: defineService<{ id: string }>('__hub') }).ref.follow(svc => {
      attached.push(svc.id);
      return () => cleaned.push(svc.id);
    });
    await Promise.resolve();
    expect(attached).toEqual(['winner']);

    // 没选中的下线：选中的那一家不变 → 不 cleanup、不重挂（旧实现会无条件 cleanup 导致永久脱挂）
    disposeLoser();
    await new Promise(r => setTimeout(r, 0));
    expect(cleaned).toEqual([]);
    expect(attached).toEqual(['winner']);

    // 重新补一个排第二的，再撤选中的那一家：应 cleanup 旧挂载并重挂到排第二的那一家
    ctx.caps.provide.use(defineService('__hub'), loser, { priority: 0, entryId: 'root/loser' });
    await new Promise(r => setTimeout(r, 0));
    expect(attached).toEqual(['winner']); // 新上线一个不会被选中的，同样不影响

    // 撤掉选中的那条 entry（provide 的退订自带服务变更通知）
    disposeWinner();
    await new Promise(r => setTimeout(r, 0));
    expect(cleaned).toEqual(['winner']);
    expect(attached).toEqual(['winner', 'loser']);
  });

  it('preferService 切偏好触发重挂（服务变更通知）', async () => {
    const ctx = makeFixture();
    const attached: string[] = [];
    const cleaned: string[] = [];

    ctx.caps.provide.use(defineService('__llm'), { id: 'default' }, { priority: 50 });
    const child = bindActivationFixture(ctx.host, ctx.host.create('plugin-alt'));
    child.caps.provide.use(defineService('__llm'), { id: 'alt' }, { priority: 0 });

    ctx.host.bind(ctx.activation, { ref: defineService<{ id: string }>('__llm') }).ref.follow(svc => {
      attached.push(svc.id);
      return () => cleaned.push(svc.id);
    });
    await Promise.resolve();
    expect(attached).toEqual(['default']);

    ctx.caps.services.use.prefer('__llm', 'plugin-alt');
    await new Promise(r => setTimeout(r, 0));
    expect(cleaned).toEqual(['default']);
    expect(attached).toEqual(['default', 'alt']);

    ctx.caps.services.use.unprefer('__llm');
    await new Promise(r => setTimeout(r, 0));
    expect(attached).toEqual(['default', 'alt', 'default']);
  });

  it('注册一个不会被选中的提供者（有服务变更通知但选中的那一家不变）不触发重挂', async () => {
    const ctx = makeFixture();
    let calls = 0;
    ctx.caps.provide.use(defineService('__hub'), { id: 'top' }, { priority: 100 });
    ctx.host.bind(ctx.activation, { ref: defineService('__hub') }).ref.follow(() => {
      calls++;
      return undefined;
    });
    await Promise.resolve();
    expect(calls).toBe(1);

    ctx.caps.provide.use(defineService('__hub'), { id: 'low' }, { priority: 0, entryId: 'root/low' });
    await new Promise(r => setTimeout(r, 0));
    expect(calls).toBe(1);
  });
});

describe('disposable 闭包自移除', () => {
  function tick(): Promise<void> {
    return new Promise(r => setTimeout(r, 0));
  }

  it('provide: 登记不进 disposable 链，手动 dispose 由原语自己撤回（不滞留持有 entry）', () => {
    const ctx = makeFixture();
    const base = ctx.activation.resources.disposables.labels().length;
    const impl = { v: 1 };
    const dispose = ctx.caps.provide.use(defineService('svc'), impl);
    expect(ctx.caps.services.use.get('svc')).toBe(impl);
    expect(ctx.activation.resources.disposables.labels().length).toBe(base); // 登记只记在原语的记录里，链不增长
    dispose();
    expect(ctx.activation.resources.disposables.labels().length).toBe(base);
    expect(ctx.caps.services.use.get('svc')).toBeUndefined(); // 原语自己的 off 已撤回条目
  });

  it('follow: 反复订阅退订复用观察器，旧回调不复活，关闭后观察器也撤回', async () => {
    const ctx = makeFixture();
    const svc = defineService<{ v: number }>('svc');
    const { ref } = ctx.host.bind(ctx.activation, { ref: svc });
    let calls = 0;
    const first = ref.follow(() => {
      calls++;
    });
    first();
    const watching = ctx.activation.resources.withdrawals.labels().length;
    for (let i = 0; i < 200; i++) {
      ref.follow(() => {
        calls++;
      })();
    }
    expect(ctx.activation.resources.withdrawals.labels().length).toBe(watching);
    ctx.caps.provide.use(svc, { v: 1 });
    await tick();
    expect(calls).toBe(0);
    await closeActivations(ctx.host, ctx.activation);
    expect(ctx.activation.resources.withdrawals.labels().length).toBe(0);
  });

  it('follow: attach 执行期间同步触发自身退订时，新 cleanup 立即执行（不泄漏）', async () => {
    const ctx = makeFixture();
    let cleanupRan = 0;
    let dispose: () => void = () => {};
    // provider 后到：让 sync 由服务变更通知触发，此时 dispose 已就绪
    dispose = ctx.host.bind(ctx.activation, { ref: defineService('svc') }).ref.follow(() => {
      dispose(); // cb 内同步触发自身 dispose（链式卸载场景）
      return () => {
        cleanupRan++;
      };
    });
    ctx.caps.provide.use(defineService('svc'), { v: 1 });
    expect(cleanupRan).toBe(1); // 新 cleanup 被立即执行，而非挂上后永不触发
  });
});

describe('激活关闭的不变量', () => {
  it('关完要等异步的 onDispose 完成', async () => {
    const ctx = makeFixture('plugin-a');
    const entered = deferred();
    const gate = deferred();
    let flushed = false;
    ctx.caps.lifecycle.use.onDispose(async () => {
      entered.resolve();
      await gate.promise;
      flushed = true;
    });
    let closed = false;
    const closing = closeActivations(ctx.host, ctx.activation).then(() => {
      closed = true;
    });
    await entered.promise;
    // 让出一轮宏任务：onDispose 还卡着，关闭不会在这期间做完
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    gate.resolve();
    await closing;
    expect(flushed).toBe(true);
  });

  it('清理抛错不外泄：定下要关时不同步抛出，关闭也不拒绝', async () => {
    const ctx = makeFixture('plugin-a');
    ctx.caps.lifecycle.use.onDispose(() => {
      throw new Error('sync boom');
    });
    await expect(closeActivations(ctx.host, ctx.activation)).resolves.toBeUndefined();
    // 关闭过程交回的 Promise（重复调用拿到同一个）同样不拒绝
    await expect(ctx.activation.resources.close()).resolves.toBeUndefined();
  });

  it('provide、偏好切换、退订与关闭都报一次服务变更', async () => {
    const root = makeFixture();
    const seen: string[] = [];
    root.host.runtime.watchServices(name => void seen.push(name));
    const child = bindActivationFixture(root.host, root.host.create('plugin-a'));
    const off = child.caps.provide.use(defineService('__t:svc'), { v: 1 });
    root.caps.services.use.prefer('__t:svc', 'plugin-a');
    root.caps.services.use.unprefer('__t:svc');
    off();
    child.caps.provide.use(defineService('__t:svc2'), { v: 2 });
    await closeActivations(root.host, child.activation);
    expect(seen).toEqual(['__t:svc', '__t:svc', '__t:svc', '__t:svc', '__t:svc2', '__t:svc2']);
  });

  it('onDispose 执行时：服务已不可取、归属表登记已不可见（撤回先于清理链）', async () => {
    const root = makeFixture();
    root.caps.provide.use(hub, new HubRegistry());
    const ctx = bindActivationFixture(root.host, root.host.create('plugin-a'));
    let release!: () => void;
    const gate = new Promise<void>(r => {
      release = r;
    });
    root.host.bind(ctx.activation, { hub }).hub.use.add('blk', 'v');
    const { hub: observer } = root.host.bind(root.activation, { hub });
    expect(observer.use.list()).toEqual(['plugin-a/blk=v']);
    // provide 不进清理链：窗口内 svc 消失只能是原语切断的 unregisterByOwner 干的，由此确认 provide 带了 owner
    ctx.caps.provide.use(defineService('svc'), { alive: true });
    let entered!: () => void;
    const flushing = new Promise<void>(r => {
      entered = r;
    });
    ctx.caps.lifecycle.use.onDispose(() => {
      entered();
      return gate; // 人为拉长 flush 窗口
    });

    const done = closeActivations(root.host, ctx.activation);
    await flushing; // 进入等待窗口
    // 窗口内：归属表登记与服务都已撤回
    expect(observer.use.list()).toEqual([]);
    expect(root.caps.services.use.get('svc')).toBeUndefined();
    release();
    await done;
  });
});
