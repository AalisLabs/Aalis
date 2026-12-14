// 外来回调（取消信号的监听、跟随的清理、registrar 的撤回）里重入管理动作或改动服务时，内核记的账不被写错：
// 回调返回之后接着做的那一半，只动它原本要动的那一条。

import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  provide,
  type Registrar,
  services,
} from '../../packages/kernel/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) void app.stop();
});
function kernel(): Kernel {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  return app;
}

interface Named {
  id: string;
}
const X = defineService<Named>('t:reentry-state:x');
const HELD = defineService<object>('t:reentry-state:held');
const waitingFor = (app: Kernel, id: string) =>
  app.plugins.getStatus().find(entry => entry.instanceId === id)?.waitingFor;

/** 必需 HELD、清理卡在 gate 上的插件：发布 HELD 的那一个被定下要关之后先等它，迟迟开始不了关 */
const holding = (gate: Promise<void>) =>
  definePlugin({
    name: 'down',
    uses: { held: HELD, lifecycle },
    apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => gate),
  });

describe('管理动作途中，取消信号的监听里重入管理动作', () => {
  it('监听里卸载那条没有激活的登记、再用同一个 id 登记：新登记留在注册表里，停机照常做完（规则 15、16）', async () => {
    const app = kernel();
    const root = app.bind({ provide, services });
    const S = defineService<object>('t:reentry-state:s');
    const withdraw = root.provide.use(S, {});
    // p 缺一个必需的服务：登记着、没有激活
    const absent = defineService<object>('t:reentry-state:absent');
    await app.plugins.register(definePlugin({ name: 'p', uses: { absent }, apply() {} }));
    const gate = deferred();
    const started = deferred();
    let again: false | Promise<true> = false;
    const first = app.plugins.register(
      definePlugin({
        name: 'c',
        uses: { s: S, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.signal.addEventListener('abort', () => {
            void app.plugins.unload('p');
            again = app.plugins.register(
              definePlugin({ name: 'p', uses: { provide }, apply: caps => void caps.provide.use(S, {}) }),
            );
          });
          started.resolve();
          return gate.promise;
        },
      }),
    );
    await started.promise;
    // 根撤回 c 必需的服务，紧接着停用 p：c 随这次停用被定下要关，它还在初始化，取消信号在这个同步段里断开
    withdraw();
    await app.plugins.disable('p');
    gate.resolve();
    await first;
    expect(await again).toBe(true);
    expect(app.plugins.getPlugin('p')?.state).toBe('active');
    let stopped = false;
    void app.stop().then(() => {
      stopped = true;
    });
    await macrotask();
    expect(stopped).toBe(true);
  });
});

describe('跟随的清理里把本插件定下要关', () => {
  it('换人时前一条跟随的清理停用了本插件：别的跟随留到它自己关的时候才清（规则 11）', async () => {
    const app = kernel();
    const host = app.bind({ provide, services });
    host.provide.use(X, { id: 'A' }, { entryId: 'A' });
    host.provide.use(X, { id: 'B' }, { entryId: 'B' });
    const log: string[] = [];
    const gate = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'f',
        uses: { x: X, provide, lifecycle },
        apply({ x, provide, lifecycle }) {
          provide.use(HELD, {});
          x.follow(handle => () => {
            log.push(`first ${handle.id}`);
            void app.plugins.disable('f');
          });
          x.follow(handle => () => void log.push(`second ${handle.id} aborted=${lifecycle.use.signal.aborted}`));
        },
      }),
    );
    await app.plugins.register(holding(gate.promise));
    host.services.use.prefer(X, 'B');
    await macrotask();
    // f 已被定下要关、在等 down，还没开始关：第二条跟随仍挂在 A 上
    expect(waitingFor(app, 'f')).toEqual(['down']);
    expect(log).toEqual(['first A']);
    gate.resolve();
    await app.stop();
    expect(log).toEqual(['first A', 'second A aborted=true']);
  });

  it('提供者关闭驱动的交接里，前一条跟随的清理改了偏好、又停用了本插件：改偏好引出的换人排在这一遍交接之后，那时本插件已被定下，后一条只清掉挂在关闭那一家上的、不挂到别家（规则 11、12）', async () => {
    const app = kernel();
    const host = app.bind({ provide, services });
    host.provide.use(X, { id: 'B' }, { entryId: 'B' });
    await app.plugins.register(
      definePlugin({
        name: 'A',
        uses: { provide },
        apply: ({ provide }) => void provide.use(X, { id: 'A' }, { priority: 9 }),
      }),
    );
    const log: string[] = [];
    const gate = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'f',
        uses: { x: X, provide, lifecycle },
        apply({ x, provide, lifecycle }) {
          provide.use(HELD, {});
          x.follow(() => () => {
            host.services.use.prefer(X, 'B');
            void app.plugins.disable('f');
          });
          x.follow(handle => {
            log.push(`+${handle.id}`);
            return () => void log.push(`-${handle.id} aborted=${lifecycle.use.signal.aborted}`);
          });
        },
      }),
    );
    await app.plugins.register(holding(gate.promise));
    await app.plugins.disable('A');
    // A 关完了；f 被定下要关、在等 down：后一条挂在 A 上的那一次由 A 的交接清掉（取消信号还没断），没有再挂到 B 上
    expect(waitingFor(app, 'f')).toEqual(['down']);
    expect(log).toEqual(['+A', '-A aborted=false']);
    gate.resolve();
    await app.stop();
    expect(log).toEqual(['+A', '-A aborted=false']);
  });
});

describe('开始关的那一刻撤回对外登记途中，撤回的回调里又发布了服务', () => {
  it('下游的交接等这次激活对外的登记全部撤完才被驱动（规则 12）', async () => {
    const app = kernel();
    const root = app.bind({ x: optional(X), provide, services });
    const live = new Set<string>();
    const TABLE = defineService<object, Registrar<string>>('t:reentry-state:table', port =>
      port.registrar<string>({
        key: item => item,
        register(_provider, item) {
          live.add(item);
          return () => {
            live.delete(item);
            if (item === '1') root.provide.use(X, { id: 'B' }, { entryId: 'B' });
          };
        },
      }),
    );
    root.provide.use(TABLE, {});
    const log: string[] = [];
    root.x.follow(handle => {
      log.push(`attach ${handle.id} live ${[...live]}`);
      return () => void log.push(`cleanup ${handle.id} live ${[...live]}`);
    });
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { table: TABLE, provide },
        apply({ table, provide }) {
          table.use.add('1');
          table.use.add('2');
          provide.use(X, { id: 'A' });
        },
      }),
    );
    await app.plugins.disable('p');
    expect(log).toEqual(['attach A live 1,2', 'cleanup A live ', 'attach B live ']);
  });

  it('经 registrar 登记的各项撤回时，这次激活发布的条目已经撤了：撤回的回调里读不到它（规则 12）', async () => {
    const app = kernel();
    const root = app.bind({ x: optional(X), provide });
    const present: boolean[] = [];
    const TABLE = defineService<object, Registrar<string>>('t:reentry-state:table-order', port =>
      port.registrar<string>({
        key: item => item,
        register: () => () => void present.push(root.x.present),
      }),
    );
    root.provide.use(TABLE, {});
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { table: TABLE, provide },
        apply({ table, provide }) {
          table.use.add('1');
          provide.use(X, { id: 'A' });
        },
      }),
    );
    await app.plugins.disable('p');
    expect(present).toEqual([false]);
  });
});

describe('跟随的挂载回调里连着改偏好', () => {
  it('两万次：每一次都挂上、清掉，内核自己的调用栈不随次数涨（规则 11）', () => {
    const problems: unknown[] = [];
    const app = new Kernel({
      report(level, _scope, _message, ...args) {
        if (level === 'warn' || level === 'error') problems.push(String(args[0]));
      },
    });
    apps.push(app);
    const root = app.bind({ provide, x: optional(X), services });
    for (const id of ['a', 'b']) root.provide.use(X, { id }, { entryId: id });
    const times = 20_000;
    let attaches = 0;
    let cleanups = 0;
    root.x.follow(handle => {
      if (++attaches < times) root.services.use.prefer(X, handle.id === 'a' ? 'b' : 'a');
      return () => void cleanups++;
    });
    expect({ attaches, cleanups, problems }).toEqual({ attaches: times, cleanups: times - 1, problems: [] });
  });
});
