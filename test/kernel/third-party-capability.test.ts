import { setImmediate } from 'node:timers';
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
import type { Activation } from '../../packages/kernel/src/orchestration/activation.js';
import { closeActivations, spawnActivation } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';
import { activationHost, createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { recordSignals } from '../helpers/signals.js';

// ════════════════════════════════════════════════════════════
// 从契约到使用方纵向走一遍：插件声明描述符，拿按激活绑定的接口。
// 这里的「未知第三方能力」zz-hub 完全定义在测试里（模拟独立发布的契约包 + 提供者），
// 内核对它一无所知。
// ════════════════════════════════════════════════════════════

/** 让出一轮宏任务：只绕微任务的工作（服务变更引出的跟随、不等外部的关闭）在这之前都已做完 */
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

// ----- 未知第三方能力：契约（描述符 + 类型）-----

interface HubItem {
  name: string;
  /** 这条登记的退订行为：同步 / 隔一轮宏任务才落定 / 异步拒绝 / 同步抛错 */
  off?: 'sync' | 'slow' | 'reject' | 'throw';
  /** 登记时抛错（模拟业务校验失败） */
  failOnRegister?: boolean;
}
interface HubService {
  register(item: HubItem, owner: string): () => unknown;
  list(): string[];
  settled: string[];
}
interface BoundHub {
  register(item: HubItem): () => void;
}
const makeHubDescriptor = () =>
  defineService<HubService, BoundHub>('zz-hub', port => {
    const book = port.registrar<HubItem>({
      key: item => item.name,
      register: (hub, item) => hub.register(item, port.id),
    });
    return { register: item => book.add(item) };
  });
const hub = makeHubDescriptor();

// ----- 未知第三方能力：提供者实现（枢纽）。无 unregisterByPlugin，撤回只靠逐条句柄 -----

function makeHub(tag = 'hub'): HubService {
  const items = new Map<string, { item: HubItem; owner: string }>();
  const settled: string[] = [];
  return {
    settled,
    register(item, owner) {
      if (item.failOnRegister) throw new Error(`${tag}: 拒绝登记 ${item.name}`);
      const entry = { item, owner };
      items.set(item.name, entry);
      const remove = () => {
        if (items.get(item.name) === entry) items.delete(item.name);
      };
      return () => {
        if (item.off === 'throw') {
          remove();
          throw new Error(`off ${item.name} 同步抛错`);
        }
        if (item.off === 'slow') {
          return turn().then(() => {
            remove();
            settled.push(item.name);
          });
        }
        if (item.off === 'reject') {
          remove();
          return Promise.reject(new Error(`off ${item.name} 拒绝`));
        }
        remove();
        return undefined;
      };
    },
    list: () => [...items.keys()].sort(),
  };
}

// ----- 测试世界 -----

const worlds: Array<{ app: Kernel; created: Activation[] }> = [];
afterEach(async () => {
  for (const { app, created } of worlds.splice(0)) {
    // 白盒建的激活不归插件管理，停机不替它们定下要关；根等别的激活都关完才开始关，所以先关掉它们
    await closeActivations(activationHost(app), ...created);
    await app.stop().catch(() => {});
  }
});

function world() {
  const { report, signals } = recordSignals();
  const app = createInspectableKernel({ report });
  const created: Activation[] = [];
  worlds.push({ app, created });
  /** 白盒建一个插件激活（不经插件管理） */
  const create = (id: string): Activation => {
    const activation = spawnActivation(activationHost(app), id);
    created.push(activation);
    return activation;
  };
  return { app, signals, create, host: app.bind({ provide, services }) };
}

/** 提供 zz-hub 的插件（第三方提供者，走同一套定义入口） */
const hubProvider = (instance: HubService) =>
  definePlugin({
    name: 'hub-provider',
    uses: { provide },
    apply({ provide }) {
      provide.use(hub, instance);
    },
  });

const state = (app: Kernel, id: string) => app.plugins.getStatus().find(s => s.instanceId === id)?.state;

describe('目标接口：声明描述符，拿按激活绑定的接口（规则 1、3；接口约定「基础服务」）', () => {
  it('内置的 provide 与未知第三方 zz-hub 同一种接入；卸载后两者的登记都撤净', async () => {
    const { app } = world();
    const instance = makeHub();
    const mine = defineService<{ v: number }>('zz-proto-mine');
    await app.plugins.register(hubProvider(instance));
    await app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { hub, provide, lifecycle },
        apply({ hub, provide, lifecycle }) {
          hub.use.register({ name: 'echo' });
          provide.use(mine, { v: 1 });
          lifecycle.use.onDispose(() => {});
        },
      }),
    );
    const host = app.bind({ services });
    expect(state(app, 'consumer')).toBe('active');
    expect(instance.list()).toEqual(['echo']);
    expect(host.services.use.get(mine)).toEqual({ v: 1 });

    await app.plugins.unload('consumer');
    expect(instance.list(), '注册型登记随激活撤回，不靠按名字清扫').toEqual([]);
    expect(host.services.use.get(mine), '服务登记同样撤回').toBeUndefined();
  });
});

describe('资源身份：同名不同激活互不清扫（规则 1）', () => {
  it('两个同 id 的激活各登记一条，拆掉一个不清掉另一个的', async () => {
    const { app, host, create } = world();
    const instance = makeHub();
    host.provide.use(hub, instance);
    const left = create('dup');
    const right = create('dup');
    activationHost(app).bind(left, { hub }).hub.use.register({ name: 'from-left' });
    activationHost(app).bind(right, { hub }).hub.use.register({ name: 'from-right' });
    expect(instance.list()).toEqual(['from-left', 'from-right']);
    await closeActivations(activationHost(app), left);
    expect(instance.list(), '撤回按这次激活的句柄，不按 id 字符串').toEqual(['from-right']);
    await closeActivations(activationHost(app), right);
    expect(instance.list()).toEqual([]);
  });

  it('契约包装了两份（两个同名描述符对象）指向同一服务，各自的登记独立撤回', async () => {
    const { app } = world();
    const instance = makeHub();
    await app.plugins.register(hubProvider(instance));
    const copyA = makeHubDescriptor();
    const copyB = makeHubDescriptor();
    await app.plugins.register(
      definePlugin({ name: 'a', uses: { hub: copyA }, apply: ({ hub }) => void hub.use.register({ name: 'a' }) }),
    );
    await app.plugins.register(
      definePlugin({ name: 'b', uses: { hub: copyB }, apply: ({ hub }) => void hub.use.register({ name: 'b' }) }),
    );
    expect(instance.list()).toEqual(['a', 'b']);
    await app.plugins.unload('a');
    expect(instance.list()).toEqual(['b']);
  });
});

describe('关闭：根与插件（规则 1、3）', () => {
  it('插件的登记归插件激活；单独卸插件只撤插件的，根绑定的登记不动', async () => {
    const { app, host } = world();
    const instance = makeHub();
    host.provide.use(hub, instance);
    app.bind({ hub }).hub.use.register({ name: 'root-item' });
    await app.plugins.register(
      definePlugin({ name: 'mod', uses: { hub }, apply: ({ hub }) => void hub.use.register({ name: 'mod-item' }) }),
    );
    expect(instance.list()).toEqual(['mod-item', 'root-item']);
    await app.plugins.unload('mod');
    expect(instance.list(), '卸载插件不动根绑定的登记').toEqual(['root-item']);
  });
});

describe('动态依赖：提供者更换、偏好、required 丢失与恢复', () => {
  it('注册型：换提供者整体重挂到新实例，旧实例撤净；任一微任务只见 0 条或全部（规则 11）', async () => {
    const { app, host } = world();
    const first = makeHub('first');
    const offFirst = host.provide.use(hub, first);
    await app.plugins.register(
      definePlugin({
        name: 'many',
        uses: { hub },
        apply({ hub }) {
          for (let i = 0; i < 20; i++) hub.use.register({ name: `t${i}` });
        },
      }),
    );
    expect(first.list()).toHaveLength(20);
    const second = makeHub('second');
    offFirst();
    host.provide.use(hub, second);
    const seen = new Set<number>();
    for (let hop = 0; hop < 30; hop++) {
      seen.add(second.list().length);
      await Promise.resolve();
    }
    expect(
      [...seen].every(n => n === 0 || n === 20),
      `观察到部分重挂：${[...seen]}`,
    ).toBe(true);
    expect(first.list()).toEqual([]);
    expect(second.list()).toHaveLength(20);
  });

  it('required 丢失 → 消费者转 pending 且登记撤回；恢复 → 自动重新激活并重新登记（规则 6、8）', async () => {
    const { app } = world();
    const instance = makeHub();
    await app.plugins.register(hubProvider(instance));
    let applied = 0;
    await app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { hub },
        apply({ hub }) {
          applied++;
          hub.use.register({ name: 'item' });
        },
      }),
    );
    await app.plugins.disable('hub-provider');
    await pluginsSettled(app);
    expect(state(app, 'consumer')).toBe('pending');
    expect(instance.list()).toEqual([]);
    await app.plugins.enable('hub-provider');
    await pluginsSettled(app);
    expect(state(app, 'consumer')).toBe('active');
    expect(applied).toBe(2);
    expect(instance.list()).toEqual(['item']);
  });

  it('optional：提供者缺席时照常激活，登记排队到提供者上线（规则 5、6、11）', async () => {
    const { app, host } = world();
    await app.plugins.register(
      definePlugin({
        name: 'early',
        uses: { hub: optional(hub) },
        apply: ({ hub }) => void hub.use.register({ name: 'queued' }),
      }),
    );
    expect(state(app, 'early')).toBe('active');
    const instance = makeHub();
    host.provide.use(hub, instance);
    expect(instance.list(), '补登记在 provide 那次调用里完成').toEqual(['queued']);
  });
});

describe('失败回滚', () => {
  it('部分装配失败：先装配的绑定已挂上的登记全部回滚，插件进 error，apply 不执行（规则 3、7）', async () => {
    const { app, host } = world();
    const instance = makeHub();
    host.provide.use(hub, instance);
    const events: string[] = [];
    const eager = defineService<HubService, null>('zz-hub', port => {
      port
        .registrar<HubItem>({
          key: item => item.name,
          register: (provider, item) => {
            const off = provider.register(item, port.id);
            events.push('attached');
            return () => {
              events.push('withdrawn');
              return off();
            };
          },
        })
        .add({ name: 'eager' });
      return null;
    });
    const broken = defineService<unknown, never>('zz-broken', () => {
      throw new Error('bind 失败');
    });
    host.provide.use(broken, {});
    let applied = false;
    await app.plugins.register(
      definePlugin({
        name: 'half',
        uses: { eager, broken },
        apply() {
          applied = true;
        },
      }),
    );
    await pluginsSettled(app);
    expect(state(app, 'half')).toBe('error');
    expect(applied).toBe(false);
    expect(events.sort()).toEqual(['attached', 'withdrawn']);
    expect(instance.list()).toEqual([]);
  });

  it('重挂中途某条 register 抛错：其余照挂、该条留待重试，批次的撤回没有丢（规则 4、8、11）', async () => {
    const { app, host, signals } = world();
    const first = makeHub('first');
    host.provide.use(hub, first);
    const flaky: HubItem = { name: 'flaky' };
    await app.plugins.register(
      definePlugin({
        name: 'batch',
        uses: { hub },
        apply({ hub }) {
          hub.use.register({ name: 'a' });
          hub.use.register(flaky);
          hub.use.register({ name: 'b' });
        },
      }),
    );
    // 选中的那一家换了，但这个服务名一直有提供者（required 落空会走「转 pending → 重新激活」，是另一条路径）
    flaky.failOnRegister = true;
    const second = makeHub('second');
    host.provide.use(hub, second, { priority: 9, entryId: 'root/second' });
    expect(first.list(), '旧提供者上的整批已撤').toEqual([]);
    expect(second.list()).toEqual(['a', 'b']);
    expect(signals).toContainEqual({
      code: 'registration-failed',
      instance: 'batch',
      service: hub.name,
      key: 'flaky',
      error: new Error('second: 拒绝登记 flaky'),
    });
    // 再换一次：second 上已挂的两条必须被撤回（那次抛错没有让批次的 cleanup 丢失），flaky 被重试
    flaky.failOnRegister = false;
    const third = makeHub('third');
    host.provide.use(hub, third, { priority: 99, entryId: 'root/third' });
    expect(second.list()).toEqual([]);
    expect(third.list()).toEqual(['a', 'b', 'flaky']);
    expect(state(app, 'batch'), '换人不重启消费者').toBe('active');
  });

  it('登记时提供者在场且 register 抛错：原样抛给调用方，归属表里不留半条', async () => {
    const { app, host, create } = world();
    const instance = makeHub();
    host.provide.use(hub, instance);
    const activation = create('p');
    const bound = activationHost(app).bind(activation, { hub }).hub;
    expect(() => bound.use.register({ name: 'bad', failOnRegister: true })).toThrow('拒绝登记');
    const second = makeHub('second');
    host.provide.use(hub, second, { priority: 9, entryId: 'root/second' });
    await turn();
    expect(second.list(), '失败的登记不在归属表里，不会被重挂').toEqual([]);
  });
});

describe('关闭契约', () => {
  it('批量撤回：同步抛错、异步拒绝各自隔离，慢撤回被卸载等到；无未处理拒绝（规则 3、4）', async () => {
    const { app, signals } = world();
    const instance = makeHub();
    await app.plugins.register(hubProvider(instance));
    await app.plugins.register(
      definePlugin({
        name: 'mixed',
        uses: { hub },
        apply({ hub }) {
          hub.use.register({ name: 'throws', off: 'throw' });
          hub.use.register({ name: 'rejects', off: 'reject' });
          hub.use.register({ name: 'slow', off: 'slow' });
          hub.use.register({ name: 'plain' });
        },
      }),
    );
    const escaped: unknown[] = [];
    const onEscape = (err: unknown) => escaped.push(err);
    process.on('unhandledRejection', onEscape);
    try {
      await app.plugins.unload('mixed');
      expect(instance.settled, '返回时慢撤回已落地').toEqual(['slow']);
      expect(instance.list()).toEqual([]);
      await turn();
    } finally {
      process.off('unhandledRejection', onEscape);
    }
    expect(escaped).toEqual([]);
    expect(signals).toContainEqual({
      code: 'withdraw-threw',
      instance: 'mixed',
      service: hub.name,
      key: 'throws',
      error: new Error('off throws 同步抛错'),
    });
    expect(signals).toContainEqual({
      code: 'withdraw-rejected',
      instance: 'mixed',
      service: hub.name,
      key: 'rejects',
      error: new Error('off rejects 拒绝'),
    });
  });

  it('手动退订与同键替换启动的异步撤回，由随后的关闭等到（规则 1、3）', async () => {
    const { app, host, create } = world();
    const instance = makeHub();
    host.provide.use(hub, instance);
    const activation = create('p');
    const bound = activationHost(app).bind(activation, { hub }).hub;
    const off = bound.use.register({ name: 'manual', off: 'slow' });
    bound.use.register({ name: 'replaced', off: 'slow' });
    bound.use.register({ name: 'replaced' }); // 同键替换：旧登记的慢撤回还没完成
    off();
    expect(instance.settled).toEqual([]);
    await closeActivations(activationHost(app), activation);
    expect(instance.settled.sort()).toEqual(['manual', 'replaced']);
    expect(instance.list()).toEqual([]);
  });

  it('关闭中迟到的登记（apply 跨 await）：被拒，同一次激活只报一条、点出头一条，不进枢纽；迟到的 onDispose 仍被执行（规则 2）', async () => {
    const { app, signals } = world();
    const instance = makeHub();
    await app.plugins.register(hubProvider(instance));
    const started = deferred();
    const gate = deferred();
    let lateCleanup = false;
    const registering = app.plugins.register(
      definePlugin({
        name: 'late',
        uses: { hub, lifecycle },
        async apply({ hub, lifecycle }) {
          hub.use.register({ name: 'early' });
          started.resolve();
          await gate.promise;
          hub.use.register({ name: 'late' });
          hub.use.register({ name: 'later' });
          lifecycle.use.onDispose(() => {
            lateCleanup = true;
          });
        },
      }),
    );
    await started.promise;
    expect(instance.list()).toEqual(['early']);
    const unloading = app.plugins.unload('late');
    gate.resolve();
    await registering;
    await unloading;
    expect(instance.list()).toEqual([]);
    expect(signals.filter(signal => signal.code === 'registration-refused')).toEqual([
      { code: 'registration-refused', instance: 'late', kind: 'registrar', service: hub.name, key: 'late' },
    ]);
    expect(lateCleanup, '迟到的资源清理不泄漏').toBe(true);
  });

  it('旧退订对已被替换的登记无动作（规则 1）', async () => {
    const { app, host, create } = world();
    const instance = makeHub();
    host.provide.use(hub, instance);
    const activation = create('p');
    const bound = activationHost(app).bind(activation, { hub }).hub;
    const oldOff = bound.use.register({ name: 'x' });
    bound.use.register({ name: 'x' });
    oldOff();
    expect(instance.list()).toEqual(['x']);
    await closeActivations(activationHost(app), activation);
    expect(instance.list()).toEqual([]);
  });
});

describe('宿主：最小内存宿主（规则 3、16）', () => {
  it('启动、注册第三方能力、跑插件、停止；根绑定的登记随 stop 撤回', async () => {
    const { app, host } = world();
    const instance = makeHub();
    host.provide.use(hub, instance);
    const rootHub = app.bind({ hub }).hub;
    rootHub.use.register({ name: 'from-host' });
    await app.plugins.register(
      definePlugin({ name: 'p', uses: { hub }, apply: ({ hub }) => void hub.use.register({ name: 'from-plugin' }) }),
    );
    expect(instance.list()).toEqual(['from-host', 'from-plugin']);
    await app.stop();
    expect(instance.list()).toEqual([]);
  });
});
