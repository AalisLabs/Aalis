// 服务变更时内核自己的跟随（follow、registrar）在变更那次调用里收敛；选择层的 watch 回调在那之后的下一个微任务才到。

import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  type Provide,
  provide,
  type Registrar,
  type ServiceSelection,
  type Services,
  services,
} from '../../packages/kernel/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

interface Hub {
  readonly items: string[];
  add(item: string): () => void;
}

function hub(): Hub {
  const items: string[] = [];
  return {
    items,
    add(item) {
      items.push(item);
      return () => {
        items.splice(items.indexOf(item), 1);
      };
    },
  };
}

function hubService(name: string) {
  return defineService<Hub, { register(item: string): () => void }>(name, port => {
    const ledger = port.registrar<string>({ key: item => item, register: (h, item) => h.add(item) });
    return { register: item => ledger.add(item) };
  });
}
const registry = hubService('zz-sync-registry');

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function world(): {
  app: Kernel;
  host: { provide: ServiceSelection<Provide>; services: ServiceSelection<Services> };
} {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  const host = app.bind({ provide, services });
  return { app, host };
}

/** 自己提供又自己用：apply 里先经 optional(registry) 登记，再 provide 自己那份注册表 */
function selfServing(table: Hub) {
  return definePlugin({
    name: 'zz-self-serving',
    uses: { book: optional(registry), provide },
    apply({ book, provide }) {
      book.use.register('builtin');
      provide.use(registry, table);
    },
  });
}

/** 可选依赖 registry、登记一条的消费方 */
function consumer(item: string) {
  return definePlugin({
    name: 'zz-consumer',
    uses: { book: optional(registry) },
    apply({ book }) {
      book.use.register(item);
    },
  });
}

describe('服务变更时内核的跟随就地收敛', () => {
  it('自己提供又自己用的服务：激活落定时补登记已落定（规则 11）', async () => {
    const { app } = world();
    const table = hub();
    await app.plugins.register(selfServing(table));
    expect(app.plugins.getPlugin('zz-self-serving')?.state).toBe('active');
    expect(table.items).toEqual(['builtin']);
  });

  it('选择层的 watch 回调收到时跟随已经收敛（规则 11）', async () => {
    const { app } = world();
    const table = hub();
    const seen: string[][] = [];
    app.bind({ book: optional(registry) }).book.watch(() => void seen.push([...table.items]));
    await app.plugins.register(selfServing(table));
    expect(seen[0]).toEqual(['builtin']);
  });

  // 可选依赖的消费方照常运行；必需依赖的消费方由随后的评估拆掉（见下方 required 依赖撤回一条）。两种的登记都在撤回这次调用里摘掉
  it.each([
    ['可选', 'active'],
    ['必需', 'pending'],
  ])('提供者撤回时%s依赖的消费方：登记在撤回这次调用里摘掉（规则 8、11）', async (kind, settled) => {
    const { app, host } = world();
    const table = hub();
    const off = host.provide.use(registry, table);
    await app.plugins.register(
      kind === '可选'
        ? consumer('consumer')
        : definePlugin({
            name: 'zz-consumer',
            uses: { book: registry },
            apply: ({ book }) => void book.use.register('consumer'),
          }),
    );
    expect(app.plugins.getPlugin('zz-consumer')?.state).toBe('active');
    expect(table.items).toEqual(['consumer']);
    off();
    expect(table.items).toEqual([]);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('zz-consumer')?.state).toBe(settled);
  });

  it('切换偏好：登记在切换这次调用里搬到新选中的那一家（规则 11）', async () => {
    const { app, host } = world();
    const first = hub();
    const second = hub();
    host.provide.use(registry, first, { entryId: 'root/first' });
    host.provide.use(registry, second, { entryId: 'root/second' });
    host.services.use.prefer(registry, 'root/first');
    await app.plugins.register(consumer('x'));
    expect([first.items, second.items]).toEqual([['x'], []]);
    host.services.use.prefer(registry, 'root/second');
    expect([first.items, second.items]).toEqual([[], ['x']]);
  });

  // 服务变更的通知排队送、不嵌套：登记回调里那次 provide 引出的跟随排在后面，等外层这一条送完才挂上
  it('登记回调里再 provide 另一个服务：那次 provide 返回时它引出的跟随还没挂上，外层的 provide 返回时已挂上，不重复登记（规则 11）', async () => {
    const { app } = world();
    const table = hub();
    const second = hub();
    const both = hubService('zz-sync-both');
    let atOnce: string[] | undefined;
    let afterOuter: string[] | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'zz-nested',
        uses: { book: optional(registry), pair: optional(both), provide },
        apply({ book, pair, provide }) {
          book.use.register('outer');
          pair.use.register('inner');
          const nestedTable: Hub = {
            items: table.items,
            add(item) {
              if (atOnce === undefined) {
                provide.use(both, second);
                atOnce = [...second.items];
              }
              return table.add(item);
            },
          };
          provide.use(registry, nestedTable);
          afterOuter = [...second.items];
        },
      }),
    );
    expect(app.plugins.getPlugin('zz-nested')?.state).toBe('active');
    expect(atOnce, '嵌在回调里的 provide 返回时，它引出的跟随还没挂上').toEqual([]);
    expect(afterOuter, '外层的 provide 返回时，它引出的跟随都已挂上').toEqual(['inner']);
    expect([table.items, second.items]).toEqual([['outer'], ['inner']]);
  });

  // 评估晚一个微任务才做：撤回的这次调用里消费者还没被定下要关，它的跟随就地清理；随后的评估才把它定下要关。
  // 没有别的插件在关、别的插件被停用而卡在清理里时次序相同
  it.each([
    '没有别的插件在关',
    '别的插件被停用、卡在清理里',
  ])('required 依赖撤回（%s）：跟随的清理在撤回这次调用里跑，消费者之后才关（规则 8、11）', async occupied => {
    const { app, host } = world();
    const feature = defineService<object>('zz-sync-required');
    const off = host.provide.use(feature, {});
    const order: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'zz-dependent',
        uses: { f: feature, lifecycle },
        apply({ f, lifecycle }) {
          lifecycle.use.onDispose(() => void order.push('dispose'));
          f.follow(() => () => void order.push('cleanup'));
        },
      }),
    );
    const gate = deferred();
    // 被停用时卡在清理里的插件：停用它的管理动作因此一直等着
    await app.plugins.register(
      definePlugin({
        name: 'zz-held',
        uses: { lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => gate.promise),
      }),
    );
    if (occupied === '别的插件被停用、卡在清理里') void app.plugins.disable('zz-held');
    off();
    expect(order).toEqual(['cleanup']);
    gate.resolve();
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('zz-dependent')?.state).toBe('pending');
    expect(order).toEqual(['cleanup', 'dispose']);
  });

  // 原语与归属表条目在同一步里同步撤掉，不等下游交接：下游跟随收敛、watch 回调收到通知时，拆卸中提供者的条目都已不在
  it('提供者拆卸：本激活的归属表条目先撤，下游跟随与 watch 回调之后才收到（规则 12）', async () => {
    const { app, host } = world();
    const table = hub();
    host.provide.use(registry, table);
    const feature = defineService<object>('zz-sync-feature');
    const heard: string[][] = [];
    app.bind({ feature: optional(feature) }).feature.watch(() => void heard.push([...table.items]));
    const atCleanup: string[][] = [];
    await Promise.all([
      app.plugins.register(
        definePlugin({
          name: 'zz-provider',
          uses: { book: optional(registry), provide },
          apply({ book, provide }) {
            book.use.register('provider-item');
            provide.use(feature, {});
          },
        }),
      ),
      app.plugins.register(
        definePlugin({
          name: 'zz-follower',
          uses: { f: optional(feature) },
          apply({ f }) {
            f.follow(() => () => void atCleanup.push([...table.items]));
          },
        }),
      ),
    ]);
    expect(table.items).toEqual(['provider-item']);
    await app.plugins.disable('zz-provider');
    expect({ atCleanup, heard: heard.at(-1) }).toEqual({ atCleanup: [[]], heard: [] });
  });

  it('提供者关闭驱动的交接里，跟随的清理又发布了服务：引出的跟随等这一轮交接驱动完才挂上，不嵌在清理里（规则 11、12）', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const X = defineService<object>('t:service-change-sync:x');
    const Y = defineService<object>('t:service-change-sync:y');
    const root = app.bind({ provide, x: optional(X), y: optional(Y) });
    const trace: string[] = [];
    root.y.follow(() => void trace.push('y 挂上'));
    root.x.follow(() => () => {
      trace.push('x 的清理开始');
      root.provide.use(Y, {});
      trace.push('x 的清理返回');
    });
    await app.plugins.register(
      definePlugin({ name: 'p', uses: { provide }, apply: ({ provide }) => void provide.use(X, {}) }),
    );
    await app.plugins.disable('p');
    expect(trace).toEqual(['x 的清理开始', 'x 的清理返回', 'y 挂上']);
    await app.stop();
  });

  it('提供者关闭时，它经登记表登记的那一项的撤回回调里改了偏好：挂在它条目上的跟随仍整批驱动完，清理引出的跟随才挂上（规则 12）', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const X = defineService<object>('t:service-change-sync:cut-x');
    const Y = defineService<object>('t:service-change-sync:cut-y');
    const Z = defineService<object>('t:service-change-sync:cut-z');
    const root = app.bind({ provide, services, x: optional(X), y: optional(Y), z: optional(Z) });
    // 撤回的回调里清掉 X 的偏好：X 这时已经没有提供者，选中的不变，但照样引出一次 X 的服务变更
    const Table = defineService<object, Registrar<string>>('t:service-change-sync:cut-table', port =>
      port.registrar<string>({ key: item => item, register: () => () => void root.services.use.unprefer(X) }),
    );
    root.provide.use(Table, {});
    root.services.use.prefer(X, 'p');
    const trace: string[] = [];
    root.x.follow(() => () => {
      trace.push('x 的清理');
      root.provide.use(Z, {});
    });
    root.y.follow(() => () => void trace.push('y 的清理'));
    root.z.follow(() => void trace.push('z 挂上'));
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { provide, table: Table },
        apply({ provide, table }) {
          table.use.add('row');
          provide.use(X, {});
          provide.use(Y, {});
        },
      }),
    );
    await app.plugins.disable('p');
    expect(trace).toEqual(['x 的清理', 'y 的清理', 'z 挂上']);
    await app.stop();
  });
});
