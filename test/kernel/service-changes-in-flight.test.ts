import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  type Provide,
  provide,
  type ServiceSelection,
  type Services,
  services,
} from '../../packages/kernel/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

const svcA = defineService<unknown>('qsc-a');
const svcB = defineService<unknown>('qsc-b');
const svcNever = defineService<unknown>('qsc-never');
// busy 还卡着时断言结局，才分得出变化不等它就处理。卡在初始化里时等不到「没有正在初始化的插件」：断言之前只让出一轮
// 宏任务，只绕微任务的评估与关闭在这之前都已做完
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe('别的插件初始化或关闭期间的服务下线变化', () => {
  let app: Kernel;
  let host: {
    provide: ServiceSelection<Provide>;
    services: ServiceSelection<Services>;
  };
  let releases: Array<() => void>;
  /** busy 还卡着时的状态：卡在初始化里是 activating，被停用、卡在 onDispose 里是 deactivating */
  const stuck = { activation: 'activating', disposal: 'deactivating' } as const;

  beforeEach(() => {
    releases = [];
    app = new Kernel({ report: reportTo(silentLogger()) });
    host = app.bind({ provide, services });
  });

  afterEach(async () => {
    for (const release of releases) release();
    await app.stop();
  });

  async function pause(phase: 'activation' | 'disposal') {
    const entered = deferred();
    const gate = deferred();
    releases.push(gate.resolve);
    const registering = app.plugins.register(
      definePlugin({
        name: 'busy',
        uses: { lifecycle },
        async apply({ lifecycle }) {
          if (phase === 'activation') {
            entered.resolve();
            await gate.promise;
          } else {
            lifecycle.use.onDispose(async () => {
              entered.resolve();
              await gate.promise;
            });
          }
        },
      }),
    );
    let done: Promise<unknown> = accepted(registering);
    if (phase === 'disposal') {
      await registering;
      expect(app.plugins.getPlugin('busy')?.state).toBe('active');
      done = accepted(app.plugins.disable('busy'));
    }
    await entered.promise;
    return { release: gate.resolve, done };
  }

  async function requiredA(name: string, opts: { dispose?: () => void | Promise<void> } = {}) {
    const state = { applies: 0, disposes: 0, values: [] as unknown[][] };
    await app.plugins.register(
      definePlugin({
        name,
        uses: { lifecycle, a: svcA },
        apply({ lifecycle, a }) {
          state.applies++;
          state.values.push([a.present]);
          lifecycle.use.onDispose(() => {
            state.disposes++;
            return opts.dispose?.();
          });
        },
      }),
    );
    expect(app.plugins.getPlugin(name)?.state).toBe('active');
    return state;
  }

  async function requiredB(name: string) {
    const state = { applies: 0, disposes: 0, values: [] as unknown[][] };
    await app.plugins.register(
      definePlugin({
        name,
        uses: { lifecycle, b: svcB },
        apply({ lifecycle, b }) {
          state.applies++;
          state.values.push([b.present]);
          lifecycle.use.onDispose(() => {
            state.disposes++;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin(name)?.state).toBe('active');
    return state;
  }

  async function requiredBoth(name: string, opts: { dispose?: () => void | Promise<void> } = {}) {
    const state = { applies: 0, disposes: 0, values: [] as unknown[][] };
    await app.plugins.register(
      definePlugin({
        name,
        uses: { lifecycle, a: svcA, b: svcB },
        apply({ lifecycle, a, b }) {
          state.applies++;
          state.values.push([a.present, b.present]);
          lifecycle.use.onDispose(() => {
            state.disposes++;
            return opts.dispose?.();
          });
        },
      }),
    );
    expect(app.plugins.getPlugin(name)?.state).toBe('active');
    return state;
  }

  it.each([
    'activation',
    'disposal',
  ] as const)('别的插件 %s 期间的 required 下线照样处理（转 pending）（规则 8、13）', async phase => {
    const resource = { alive: true };
    const remove = host.provide.use(svcA, resource);
    const state = await requiredA('consumer');
    await pause(phase);

    remove();
    await tick();

    expect(app.plugins.getPlugin('busy')?.state).toBe(stuck[phase]);
    expect(state.applies).toBe(1);
    expect(state.disposes).toBe(1);
    expect(state.values).toEqual([[true]]);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('pending');
  });

  it('同一个同步段里几个服务下线、另一个服务上线：只有 required 下线服务的消费者回到等待，各一次（规则 5、8）', async () => {
    const removeA = host.provide.use(svcA, {});
    const removeB = host.provide.use(svcB, {});
    const both = await requiredBoth('both');
    const onlyA = await requiredA('only-a');
    const onlyB = await requiredB('only-b');
    const unrelated = { applies: 0, disposes: 0 };
    await app.plugins.register(
      definePlugin({
        name: 'unrelated',
        uses: { lifecycle, never: optional(svcNever) },
        apply({ lifecycle }) {
          unrelated.applies++;
          lifecycle.use.onDispose(() => {
            unrelated.disposes++;
          });
        },
      }),
    );
    const lazy = { applies: 0, disposes: 0 };
    await app.plugins.register(
      definePlugin({
        name: 'lazy',
        uses: { lifecycle, a: optional(svcA) },
        apply({ lifecycle }) {
          lazy.applies++;
          lifecycle.use.onDispose(() => {
            lazy.disposes++;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('unrelated')?.state).toBe('active');
    expect(app.plugins.getPlugin('lazy')?.state).toBe('active');
    await pause('activation');

    removeA();
    removeB();
    host.provide.use(svcNever, {});
    await tick();

    expect(app.plugins.getPlugin('busy')?.state).toBe('activating');
    for (const state of [both, onlyA, onlyB]) {
      expect(state.applies).toBe(1);
      expect(state.disposes).toBe(1);
    }
    expect(app.plugins.getPlugin('both')?.state).toBe('pending');
    expect(app.plugins.getPlugin('only-a')?.state).toBe('pending');
    expect(app.plugins.getPlugin('only-b')?.state).toBe('pending');
    expect(unrelated).toEqual({ applies: 1, disposes: 0 });
    expect(lazy).toEqual({ applies: 1, disposes: 0 });
  });

  it('同一个同步段里一个服务下线又恢复、另一个下线：只有 required 后者的消费者回到等待（规则 8）', async () => {
    const removeA = host.provide.use(svcA, { version: 1 });
    const removeB = host.provide.use(svcB, {});
    const state = await requiredA('consumer');
    const onlyB = await requiredB('only-b');
    await pause('activation');

    removeA();
    const replacement = { version: 2 };
    host.provide.use(svcA, replacement);
    removeB();
    await tick();

    expect(app.plugins.getPlugin('busy')?.state).toBe('activating');
    expect(host.services.use.get(svcA)).toBe(replacement);
    expect(state.applies).toBe(1);
    expect(state.disposes).toBe(0);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
    // 同一个同步段里另一个服务的下线照样处理：上面的「不拆」是这一段的变化处理过之后的结局
    expect(onlyB.disposes).toBe(1);
    expect(app.plugins.getPlugin('only-b')?.state).toBe('pending');
  });

  it.each([
    'activation',
    'disposal',
  ] as const)('%s 期间新登记的 required 消费者不等它就激活；服务随后下线，它收尾回到 pending（规则 6、8、15）', async phase => {
    const remove = host.provide.use(svcA, {});
    await pause(phase);
    const values: unknown[] = [];
    let disposes = 0;
    await app.plugins.register(
      definePlugin({
        name: 'new-consumer',
        uses: { lifecycle, a: svcA },
        apply({ lifecycle, a }) {
          values.push(a.present);
          lifecycle.use.onDispose(() => {
            disposes++;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('new-consumer')?.state).toBe('active');
    remove();
    await tick();

    expect(app.plugins.getPlugin('busy')?.state).toBe(stuck[phase]);
    expect(app.plugins.getPlugin('new-consumer')?.state).toBe('pending');
    expect(values).toEqual([true]);
    expect(disposes).toBe(1);
  });

  it('同一个同步段里两个服务下线、其中一个又恢复：required 另一个的消费者照样回到等待（规则 8）', async () => {
    const removeA = host.provide.use(svcA, {});
    const removeB = host.provide.use(svcB, {});
    const state = await requiredBoth('consumer');
    await pause('activation');

    removeA();
    removeB();
    const replacement = {};
    host.provide.use(svcA, replacement);
    await tick();

    expect(app.plugins.getPlugin('busy')?.state).toBe('activating');
    expect(state.applies).toBe(1);
    expect(state.disposes).toBe(1);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('pending');
    expect(host.services.use.get(svcA)).toBe(replacement);
    expect(host.services.use.get(svcB)).toBeUndefined();
  });

  it.each([
    'activation',
    'disposal',
  ] as const)('别的插件 %s 期间普通变化之后紧接着停机：消费者只随停机关一次（规则 16、17）', async phase => {
    // optional 下线不拆消费者；这里要测的是：别的插件初始化或关闭期间的
    // 普通变化不得在停机之外再拆一次。消费者保持 active 直到 shutdown 成批关掉。
    const remove = host.provide.use(svcA, {});
    const state = { applies: 0, disposes: 0 };
    await app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { lifecycle, a: optional(svcA) },
        apply({ lifecycle }) {
          state.applies++;
          lifecycle.use.onDispose(() => {
            state.disposes++;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
    const busy = await pause(phase);

    remove();
    const stopping = app.stop();
    expect(await app.plugins.reload('consumer'), '停机后拒绝重建').toBe(false);
    busy.release();
    await busy.done;
    await stopping;

    expect(state.applies).toBe(1);
    expect(state.disposes).toBe(1);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('disposed');
  });

  it('required 下线、清理没完时服务又上线：关完之后才重新激活（规则 6、8、17）', async () => {
    const remove = host.provide.use(svcA, {});
    const entered = deferred();
    const cleanup = deferred();
    releases.push(cleanup.resolve);
    const state = await requiredA('consumer', {
      dispose: async () => {
        entered.resolve();
        await cleanup.promise;
      },
    });
    remove();
    await entered.promise;
    host.provide.use(svcA, { restored: true });
    // 清理卡着，等不到「没有正在关的插件」：只让出一轮宏任务
    await tick();
    // 旧激活还没关完：服务回来了也不起新的
    expect(state.applies).toBe(1);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('deactivating');
    cleanup.resolve();
    await pluginsSettled(app);
    expect(state.applies).toBe(2);
    expect(state.disposes).toBe(1);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
  });

  it('一批清理期间继续下线的服务不丢失，也不让已清理的消费者重复重建（规则 8）', async () => {
    const removeA = host.provide.use(svcA, {});
    const removeB = host.provide.use(svcB, {});
    const entered = deferred();
    const cleanup = deferred();
    releases.push(cleanup.resolve);
    const both = await requiredBoth('both', {
      dispose: async () => {
        entered.resolve();
        await cleanup.promise;
      },
    });
    const onlyB = await requiredB('only-b');

    removeA();
    await entered.promise;
    removeB();
    cleanup.resolve();
    await pluginsSettled(app);

    expect(both.applies).toBe(1);
    expect(both.disposes).toBe(1);
    expect(onlyB.applies).toBe(1);
    expect(onlyB.disposes).toBe(1);
    expect(app.plugins.getPlugin('both')?.state).toBe('pending');
    expect(app.plugins.getPlugin('only-b')?.state).toBe('pending');
  });
});

describe('一次服务变更送达途中的自行撤回', () => {
  it('跟随的挂载回调里先自行撤回一个条目、再卸载另一家提供者：靠这两家站着的使用方与被卸载的那一家同一刻被定下（规则 8）', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const host = app.bind({ provide });
    const s = defineService<unknown>('qsc-nested-s');
    const t = defineService<unknown>('qsc-nested-t');
    const z = defineService<unknown>('qsc-nested-z');
    let withdrawS!: () => void;
    let seen: unknown;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { provide },
        apply: ({ provide }) => {
          withdrawS = provide.use(s, {});
        },
      }),
    );
    // r1 必需 s、发布 t；x 也发布 t；r2 必需 t：s 撤回、x 被卸载之后 t 没有站得住的提供者
    await app.plugins.register(
      definePlugin({ name: 'r1', uses: { provide, s }, apply: ({ provide }) => void provide.use(t, {}) }),
    );
    await app.plugins.register(
      definePlugin({ name: 'x', uses: { provide }, apply: ({ provide }) => void provide.use(t, {}, { priority: 1 }) }),
    );
    await app.plugins.register(definePlugin({ name: 'r2', uses: { t }, apply() {} }));
    await app.plugins.register(
      definePlugin({
        name: 'f',
        uses: { z: optional(z) },
        apply: ({ z }) => {
          z.follow(() => {
            withdrawS();
            void app.plugins.unload('x');
            seen = [app.plugins.getPlugin('r1')?.state, app.plugins.getPlugin('r2')?.state];
            return () => {};
          });
        },
      }),
    );

    // 这次发布的送达驱动 f 的挂载：s 的撤回发生在送达途中
    host.provide.use(z, {});
    expect(seen).toEqual(['deactivating', 'deactivating']);
    await app.stop();
  });
});
