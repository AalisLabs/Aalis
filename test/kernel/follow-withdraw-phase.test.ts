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
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// follow 的 cleanup 是对外绑定的撤回：拆卸时先于全部 onDispose 执行，
// 且此时原语登记与归属表登记已切断。这让「拆到一半时外面看不到中间状态」对经枢纽服务登记的条目同样成立——
// 用户清理跑的时候，枢纽已经不会再把活派给这次激活。
// 契约约束的是撤回整体先于清理、清理链按取走时快照的逆序；链取走之后的迟到登记就地执行，撤回段里登记的 onDispose 还赶得上清理链。
// ════════════════════════════════════════════════════════════

/** 最小枢纽服务：登记本在服务自己手里，退订按条目引用（与 tools / webui 页面同形） */
interface Hub {
  register(item: string, contextId: string): () => void;
  list(): string[];
}

function makeHub(): Hub {
  const items = new Map<string, string>();
  return {
    register(item, contextId) {
      items.set(item, contextId);
      return () => {
        if (items.get(item) === contextId) items.delete(item);
      };
    },
    list: () => [...items.keys()],
  };
}

const hubDesc = defineService<Hub>('__t:ws-hub');
const depDesc = defineService<{ id: string }>('__t:ws-dep');
const svcDesc = defineService('__t:ws-wd-svc');

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function makeApp() {
  const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => logger };
  const app = createInspectableKernel({ report: reportTo(logger) });
  apps.push(app);
  return { app, host: app.bind({ provide, services }) };
}

describe('follow cleanup 走撤回段', () => {
  it('cleanup 先于 onDispose 执行，与登记先后无关（规则 12）', async () => {
    const { app, host } = makeApp();
    host.provide.use(svcDesc, {});
    const order: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { x: optional(svcDesc), lifecycle },
        apply({ x, lifecycle }) {
          lifecycle.use.onDispose(() => {
            order.push('flush:early');
          });
          x.follow(() => () => {
            order.push('close');
          });
          lifecycle.use.onDispose(() => {
            order.push('flush:late');
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    await app.plugins.unload('p');
    expect(order).toEqual(['close', 'flush:late', 'flush:early']);
  });

  it('用户 onDispose 执行时，经 follow 交出的枢纽登记与自己 provide 的服务同为已撤回（规则 12）', async () => {
    const { app, host } = makeApp();
    const hub = makeHub();
    host.provide.use(hubDesc, hub);
    const mine = defineService('__t:ws-mine');
    const snapshots: Array<{ hub: string[]; mine: boolean }> = [];
    const snapshot = () => void snapshots.push({ hub: hub.list(), mine: host.services.use.get(mine) !== undefined });
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { hub: optional(hubDesc), provide, lifecycle },
        apply({ hub: hubRef, provide, lifecycle }) {
          hubRef.follow(svc => svc.register('my-item', lifecycle.use.id));
          provide.use(mine, {});
          lifecycle.use.onDispose(async () => snapshot());
          lifecycle.use.onDispose(snapshot);
        },
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    expect(hub.list(), '前置：登记已进枢纽').toEqual(['my-item']);
    expect(host.services.use.get(mine), '前置：服务已登记').toBeDefined();
    await app.plugins.unload('p');
    expect(snapshots, '两个 onDispose 看到的都是已撤回的枢纽与服务').toEqual([
      { hub: [], mine: false },
      { hub: [], mine: false },
    ]);
  });

  it('撤回段回调里登记的 onDispose 赶得上清理链，按逆序最先执行（规则 2、12）', async () => {
    const { app, host } = makeApp();
    host.provide.use(svcDesc, {});
    const order: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { x: optional(svcDesc), lifecycle },
        apply({ x, lifecycle }) {
          lifecycle.use.onDispose(() => {
            order.push('cleanup:early');
          });
          x.follow(() => () => {
            order.push('withdraw');
            lifecycle.use.onDispose(() => {
              order.push('late');
            });
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    await app.plugins.unload('p');
    expect(order).toEqual(['withdraw', 'late', 'cleanup:early']);
  });

  it('提供者先关：挂在它上面的跟随在它清理之前就地收掉，跟随方已被定下要关、还没开始关也一样（规则 12）', async () => {
    const { app } = makeApp();
    let providerCleaned = false;
    await app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide, lifecycle },
        apply({ provide: publish, lifecycle }) {
          publish.use(depDesc, { id: 'provider' });
          lifecycle.use.onDispose(() => {
            providerCleaned = true;
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('provider')?.state).toBe('active');
    const root = app.bind({ dep: optional(depDesc) });
    let cleanedAtCleanup: boolean | undefined;
    root.dep.follow(() => () => {
      cleanedAtCleanup = providerCleaned;
    });
    // 停机时根等全部插件关完才开始关：提供者开始关的那一刻根已被定下要关，根挂在它服务上的跟随就在这时摘掉，
    // 早于提供者自己的清理
    await app.stop();
    expect(cleanedAtCleanup).toBe(false);
  });

  it('被定下要关、还没开始关时提供者换了登记：这次激活不再挂新实例，旧的那条等到自己的撤回段才清理（规则 12；接口约定「follow 交出的句柄」）', async () => {
    const { app, host } = makeApp();
    const offDep = host.provide.use(depDesc, { id: 'old' });
    const held = defineService('__t:ws-held');
    const trace: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle, provide, dep: optional(depDesc) },
        apply({ lifecycle, provide, dep }) {
          dep.follow(svc => {
            trace.push(`挂上 ${svc.id}`);
            return () => void trace.push(`清理 ${svc.id}`);
          });
          provide.use(held, {});
          lifecycle.use.onDispose(() => void trace.push('p 的 onDispose'));
        },
      }),
    );
    // required p 所发布服务的插件卡在清理里：p 被定下要关之后一直等它关完，这段时间 p 还没开始关
    const entered = deferred();
    const gate = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'user',
        uses: { held, lifecycle },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(() => {
            entered.resolve();
            return gate.promise;
          }),
      }),
    );
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    const unloading = app.plugins.unload('p');
    await entered.promise;
    expect(app.plugins.getStatus().find(entry => entry.instanceId === 'p')?.waitingFor).toEqual(['user']);
    // 提供者（宿主的根）没有在关，只是换了一条登记
    offDep();
    host.provide.use(depDesc, { id: 'new' });
    // 让出一轮宏任务：换登记引出的工作都已做完，p 仍在等 user
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(trace).toEqual(['挂上 old']);
    gate.resolve();
    await unloading;
    expect(trace).toEqual(['挂上 old', '清理 old', 'p 的 onDispose']);
  });

  it('同一资源口复用一条撤回登记，手动退订的跟随者不再挂载', async () => {
    const { app, host } = makeApp();
    host.provide.use(svcDesc, {});
    const activation = spawnActivation(activationHost(app), 'p');
    const ref = activationHost(app).bind(activation, { x: optional(svcDesc) }).x;
    const base = activation.resources.withdrawals.labels().length;
    let attached = 0;
    let cleaned = 0;
    const attach = () => {
      attached++;
      return () => {
        cleaned++;
      };
    };
    const off = ref.follow(attach);
    const afterFollow = activation.resources.withdrawals.labels().length;
    expect(afterFollow).toBeGreaterThan(base);
    off();
    // 资源口的订阅仍在，但同步退订不得另留 follower 的链上条目
    expect(activation.resources.withdrawals.labels().length).toBe(afterFollow);
    const off2 = ref.follow(attach);
    off2();
    expect(activation.resources.withdrawals.labels().length, '资源口复用订阅，再跟随不叠加条目').toBe(afterFollow);
    host.provide.use(svcDesc, {}, { priority: 9, entryId: 'root/new' });
    expect({ attached, cleaned }, '已退订的跟随者不得响应之后选中那一家的变化').toEqual({ attached: 2, cleaned: 2 });
    // 白盒建的激活由用例自己关：根要等它关完
    await closeActivations(activationHost(app), activation);
  });
});
