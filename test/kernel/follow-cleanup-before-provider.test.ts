import { afterEach, describe, expect, it } from 'vitest';
import {
  type BindingPort,
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  provide,
} from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { reportTo } from '../helpers/report-to.js';

/** 提供者的实现：清理之后 alive 为 false，跟随方的清理据此看自己打到的是不是还活着的提供者 */
interface Impl {
  alive: boolean;
}
const upstream = defineService<Impl>('follow-order-upstream');
const peer = defineService<Impl>('follow-order-peer');
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const apps: Kernel[] = [];
function world() {
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  return app;
}
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 提供 upstream 的插件：onDispose 里把实现标成已清理 */
function provider(trace: string[]) {
  return definePlugin({
    name: 'p',
    uses: { provide, lifecycle },
    apply({ provide, lifecycle }) {
      const impl: Impl = { alive: true };
      provide.use(upstream, impl);
      lifecycle.use.onDispose(() => {
        impl.alive = false;
        trace.push('p 清理');
      });
    },
  });
}

/** 以 optional 依赖跟随 upstream 的下游：跟随的清理记下那一刻提供者的实现是否还活着 */
function follower(trace: string[], cleanup?: () => Promise<void>) {
  return definePlugin({
    name: 'c',
    uses: { upstream: optional(upstream), lifecycle },
    apply({ upstream, lifecycle }) {
      upstream.follow(impl => () => void trace.push(`c 的跟随清理（提供者${impl.alive ? '还在' : '已清理'}）`));
      if (cleanup) lifecycle.use.onDispose(cleanup);
    },
  });
}

describe('跟随的清理先于提供者自己的清理（规则 12；接口约定「follow 交出的句柄」）', () => {
  it('在同一个同步段里先卸提供者、再卸跟随它的下游', async () => {
    const app = world();
    const trace: string[] = [];
    await app.plugins.register(provider(trace));
    await app.plugins.register(follower(trace));
    await Promise.all([app.plugins.unload('p'), app.plugins.unload('c')]);
    expect(trace).toEqual(['c 的跟随清理（提供者还在）', 'p 清理']);
  });

  it('同上，下游自己的清理还要跨一圈事件循环', async () => {
    const app = world();
    const trace: string[] = [];
    await app.plugins.register(provider(trace));
    await app.plugins.register(follower(trace, tick));
    expect(app.plugins.getPlugin('c')?.state).toBe('active');
    await Promise.all([app.plugins.unload('p'), app.plugins.unload('c')]);
    expect(trace).toEqual(['c 的跟随清理（提供者还在）', 'p 清理']);
  });

  it('先卸下游、再卸提供者：次序照旧', async () => {
    const app = world();
    const trace: string[] = [];
    await app.plugins.register(provider(trace));
    await app.plugins.register(follower(trace, tick));
    await Promise.all([app.plugins.unload('c'), app.plugins.unload('p')]);
    expect(trace).toEqual(['c 的跟随清理（提供者还在）', 'p 清理']);
  });

  it('互相跟随的两个插件一起停机：两边跟随的清理都赶在对方清理之前', async () => {
    const app = world();
    const trace: string[] = [];
    const mutual = (name: string, mine: typeof upstream, theirs: typeof upstream) =>
      definePlugin({
        name,
        uses: { provide, lifecycle, other: optional(theirs) },
        apply({ provide, lifecycle, other }) {
          const impl: Impl = { alive: true };
          provide.use(mine, impl);
          other.follow(
            theirImpl => () => void trace.push(`${name} 的跟随清理（对方${theirImpl.alive ? '还在' : '已清理'}）`),
          );
          lifecycle.use.onDispose(() => {
            impl.alive = false;
          });
        },
      });
    await app.plugins.register(mutual('a', upstream, peer));
    await app.plugins.register(mutual('b', peer, upstream));
    await app.stop();
    expect([...trace].sort()).toEqual(['a 的跟随清理（对方还在）', 'b 的跟随清理（对方还在）']);
  });
});

/** 登记型的服务：描述符的 bind 用登记表接住使用方的登记，提供者交回的撤回跨一圈事件循环才做完 */
interface Hub {
  add(key: string): () => Promise<void>;
}
const hub = defineService('follow-order-hub', (port: BindingPort<Hub>) => {
  const table = port.registrar<string>({ key: key => key, register: (impl, key) => impl.add(key) });
  return { reg: (key: string) => table.add(key) };
});

function hubProvider(trace: string[]) {
  return definePlugin({
    name: 'p',
    uses: { provide, lifecycle },
    apply({ provide, lifecycle }) {
      trace.push('p 初始化');
      provide.use(hub, {
        add: key => async () => {
          await tick();
          trace.push(`p 撤掉 ${key}`);
        },
      });
      lifecycle.use.onDispose(() => void trace.push('p 清理'));
    },
  });
}

/** 跟随 hub 的下游：经 follow 交出的句柄登记一条，跟随的清理跨一圈事件循环；late 时清理途中再经句柄登记一条 */
function hubFollower(late = false) {
  return definePlugin({
    name: 'c',
    uses: { hub: optional(hub) },
    apply({ hub }) {
      hub.follow(handle => {
        handle.reg('k');
        return async () => {
          await tick();
          if (late) handle.reg('late');
        };
      });
    },
  });
}

describe('经 follow 交出的句柄挂上的登记：提供者等它们撤完才清理（规则 3、12）', () => {
  it('跟随的清理与登记的撤回都跨事件循环：撤回落定之后提供者才清理', async () => {
    const trace: string[] = [];
    const app = world();
    await app.plugins.register(hubProvider(trace));
    await app.plugins.register(hubFollower());
    await app.plugins.disable('p');
    expect(trace).toEqual(['p 初始化', 'p 撤掉 k', 'p 清理']);
  });

  it('重载提供者：旧的一次连同这条撤回关完之后才起新的', async () => {
    const trace: string[] = [];
    const app = world();
    await app.plugins.register(hubProvider(trace));
    await app.plugins.register(hubFollower());
    await app.plugins.reload('p');
    expect(trace).toEqual(['p 初始化', 'p 撤掉 k', 'p 清理', 'p 初始化']);
  });

  it('跟随的清理途中经句柄新登记的一条，同样等它撤完', async () => {
    const trace: string[] = [];
    const app = world();
    await app.plugins.register(hubProvider(trace));
    await app.plugins.register(hubFollower(true));
    await app.plugins.disable('p');
    expect(trace).toEqual(['p 初始化', 'p 撤掉 k', 'p 撤掉 late', 'p 清理']);
  });
});

const gate = defineService<object>('follow-order-gate');

describe('提供者开始关时只驱动还挂在它上面的登记（规则 11、12）', () => {
  it('使用方的登记已换到别家、旧的撤回还没落定，它又被定下要关、还没开始关：别家的那一条留到它自己关的时候撤', async () => {
    const app = world();
    const oldWithdrawal = deferred();
    const userCleanup = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { provide },
        apply({ provide }) {
          provide.use(hub, { add: () => () => oldWithdrawal.promise });
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'c',
        uses: { hub: optional(hub), provide },
        apply({ hub, provide }) {
          hub.use.reg('k');
          provide.use(gate, {});
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'u',
        uses: { gate, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => userCleanup.promise);
        },
      }),
    );
    // 根发布优先级更高的第二家：c 的登记当场换过去，p 上那一条的撤回还没落定
    const live = new Set<string>();
    app.bind({ provide }).provide.use(
      hub,
      {
        add: key => {
          live.add(key);
          return async () => void live.delete(key);
        },
      },
      { priority: 1 },
    );
    await tick();
    expect([...live]).toEqual(['k']);
    // c 连同必需它的 u 被定下要关：u 的清理没落定，c 还没开始关。这时 p 开始关
    const stoppingC = app.plugins.disable('c');
    const stoppingP = app.plugins.disable('p');
    await tick();
    expect([...live], 'p 开始关时不动 c 在第二家的登记').toEqual(['k']);
    oldWithdrawal.resolve();
    userCleanup.resolve();
    await Promise.all([stoppingC, stoppingP]);
    expect([...live]).toEqual([]);
  });
});

const own = defineService<object>('follow-order-own');

describe('跟随自己发布的条目：这条跟随是它自己的，清理在撤回链里（规则 12）', () => {
  it('初始化途中被停用：apply 落定之后才清理这条跟随，之后才是 onDispose', async () => {
    const app = world();
    const trace: string[] = [];
    const applying = deferred();
    void app.plugins.register(
      definePlugin({
        name: 'self',
        uses: { provide, lifecycle, mine: optional(own) },
        async apply({ provide, lifecycle, mine }) {
          provide.use(own, {});
          mine.follow(() => {
            trace.push('挂上');
            return () => void trace.push('跟随的清理');
          });
          lifecycle.use.onDispose(() => void trace.push('onDispose'));
          await applying.promise;
          trace.push('apply 落定');
        },
      }),
    );
    await tick();
    const stopping = app.plugins.disable('self');
    await tick();
    trace.push('放行 apply');
    applying.resolve();
    await stopping;
    expect(trace).toEqual(['挂上', '放行 apply', 'apply 落定', '跟随的清理', 'onDispose']);
  });

  it('别的激活也跟随着这一条：它们的交接落定之后，才清理自己的这一条', async () => {
    const app = world();
    const trace: string[] = [];
    const handover = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'self',
        uses: { provide, lifecycle, mine: optional(own) },
        apply({ provide, lifecycle, mine }) {
          provide.use(own, {});
          mine.follow(() => () => void trace.push('自己的跟随清理'));
          lifecycle.use.onDispose(() => void trace.push('onDispose'));
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'u',
        uses: { theirs: optional(own) },
        apply({ theirs }) {
          theirs.follow(() => async () => {
            trace.push('别家的交接开始');
            await handover.promise;
            trace.push('别家的交接落定');
          });
        },
      }),
    );
    const stopping = app.plugins.disable('self');
    await tick();
    trace.push('放行交接');
    handover.resolve();
    await stopping;
    expect(trace).toEqual(['别家的交接开始', '放行交接', '别家的交接落定', '自己的跟随清理', 'onDispose']);
  });
});
