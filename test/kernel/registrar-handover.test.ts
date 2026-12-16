// 经登记表（registrar）登记的各项在换人与关闭时：落在哪一家，谁等它的撤回落定。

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

/** 登记型服务：提供者收下一项、交回这一项的撤回 */
interface Hub {
  add(item: string): () => unknown;
}
const HUB = defineService<Hub, Registrar<string>>('t:registrar-handover:hub', port =>
  port.registrar<string>({ key: item => item, register: (provider, item) => provider.add(item) }),
);
const TRIGGER = defineService<object>('t:registrar-handover:trigger');
const S = defineService<object>('t:registrar-handover:s');
const stateOf = (app: Kernel, id: string) => app.plugins.getPlugin(id)?.state;

describe('选中的那一家刚换、登记表还没跟过去的那一段里新登记一项', () => {
  it('新的一项随登记表一起落到新选中的那一家，已经撤回的旧家收不到（规则 11）', async () => {
    const app = kernel();
    const root = app.bind({ provide, hub: optional(HUB), trigger: optional(TRIGGER) });
    const calls: string[] = [];
    const hubOf = (who: string): Hub => ({
      add(item) {
        calls.push(`+${who}${item}`);
        return () => void calls.push(`-${who}${item}`);
      },
    });
    const off = root.provide.use(HUB, hubOf('旧'), { entryId: 'old', priority: 1 });
    root.provide.use(HUB, hubOf('新'), { entryId: 'new' });
    root.hub.use.add('a');
    // 另一个服务的挂载回调里撤回旧家：这次变更排在正在送的那一次后面，登记表这时还挂在旧家上
    root.trigger.follow(() => {
      off();
      root.hub.use.add('b');
      calls.push('add 返回');
    });
    root.provide.use(TRIGGER, {});
    expect(calls).toEqual(['+旧a', 'add 返回', '-旧a', '+新a', '+新b']);
  });

  it('钉住的那一家已经撤回、它的登记表还没摘下：新的一项不落到它上面（规则 11）', () => {
    const app = kernel();
    const root = app.bind({ provide, hub: optional(HUB), trigger: optional(TRIGGER) });
    const calls: string[] = [];
    const off = root.provide.use(HUB, {
      add(item) {
        calls.push(`+${item}`);
        return () => void calls.push(`-${item}`);
      },
    });
    const pinned = root.hub.list()[0].use;
    pinned.add('a');
    root.trigger.follow(() => {
      off();
      pinned.add('b');
      calls.push('add 返回');
    });
    root.provide.use(TRIGGER, {});
    expect(calls).toEqual(['+a', 'add 返回', '-a']);
  });

  /** A、B 两家都在场、选中 A；另一个服务的挂载回调里跑 during：这时改的偏好要等正在送的那一次送完才轮到登记表 */
  function twoPublished(during: (root: ReturnType<typeof bound>, calls: string[]) => void) {
    const app = kernel();
    const root = bound(app);
    const calls: string[] = [];
    const hubOf = (who: string): Hub => ({
      add(item) {
        calls.push(`+${who}${item}`);
        return () => void calls.push(`-${who}${item}`);
      },
    });
    root.provide.use(HUB, hubOf('A'), { entryId: 'A', priority: 1 });
    root.provide.use(HUB, hubOf('B'), { entryId: 'B' });
    root.trigger.follow(() => during(root, calls));
    root.provide.use(TRIGGER, {});
    return { calls, chosen: root.hub.list()[0]?.id };
  }
  const bound = (app: Kernel) => app.bind({ provide, services, hub: optional(HUB), trigger: optional(TRIGGER) });

  it('旧家只是落选、还在场：新的一项当场落到登记表挂着的这一家，随后随表换到新选中的那一家（规则 11）', () => {
    const { calls, chosen } = twoPublished((root, calls) => {
      root.services.use.prefer(HUB, 'B');
      root.hub.use.add('k');
      calls.push('add 返回');
    });
    expect({ calls, chosen }).toEqual({ calls: ['+Ak', 'add 返回', '-Ak', '+Bk'], chosen: 'B' });
  });

  it('选中的换走又换回：途中登记的一项就在换回的这一家上，不丢（规则 11）', () => {
    const { calls, chosen } = twoPublished(root => {
      root.services.use.prefer(HUB, 'B');
      root.hub.use.add('k');
      root.services.use.unprefer(HUB);
    });
    expect({ calls, chosen }).toEqual({ calls: ['+Ak'], chosen: 'A' });
  });
});

describe('退订交回这一项撤回的落定', () => {
  it('撤回是异步的：退订交回一个 Promise，撤回落定时兑现；同步撤完的不交回（规则 3）', async () => {
    const app = kernel();
    const root = app.bind({ provide, hub: optional(HUB) });
    const gate = deferred();
    root.provide.use(HUB, { add: item => (item === 'slow' ? () => gate.promise : () => {}) });
    expect(root.hub.use.add('quick')()).toBeUndefined();
    const settling = root.hub.use.add('slow')();
    let settled = false;
    void settling?.then(() => {
      settled = true;
    });
    await macrotask();
    expect(settled).toBe(false);
    gate.resolve();
    await settling;
    expect(settled).toBe(true);
  });

  it('跟随的清理把退订原样交回：提供者关闭时等这一项的撤回落定才清理（规则 3、12）', async () => {
    const app = kernel();
    const gate = deferred();
    const log: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(HUB, {
            add: () => async () => {
              log.push('摘除');
              await gate.promise;
              log.push('撤回落定');
            },
          });
          lifecycle.use.onDispose(() => void log.push('提供者清理'));
        },
      }),
    );
    app.bind({ hub: optional(HUB) }).hub.follow(handle => handle.add('a'));
    const closing = app.plugins.disable('p');
    await macrotask();
    const before = stateOf(app, 'p');
    gate.resolve();
    await closing;
    expect({ before, log }).toEqual({ before: 'deactivating', log: ['摘除', '撤回落定', '提供者清理'] });
  });
});

describe('提供者关闭时等挂在它上面、还没落定的撤回（规则 3、12）', () => {
  /** 插件 p 提供登记型服务，各项的撤回由 offOf 给；交回关闭 p 的入口与日志 */
  async function provider(offOf: (item: string, log: string[]) => () => unknown) {
    const app = kernel();
    const log: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(HUB, { add: item => offOf(item, log) });
          lifecycle.use.onDispose(() => void log.push('提供者清理'));
        },
      }),
    );
    /** 关闭 p，让出一轮之后记下它的状态，放行 gate 再等它关完 */
    const close = async (gate: { resolve(): void }) => {
      const closing = app.plugins.disable('p');
      await macrotask();
      const before = stateOf(app, 'p');
      gate.resolve();
      await closing;
      return before;
    };
    return { app, log, close };
  }

  it('手动退订的撤回还没落定就关提供者：等它落定才清理', async () => {
    const gate = deferred();
    const { app, log, close } = await provider((item, log) => async () => {
      log.push(`摘除 ${item}`);
      await gate.promise;
      log.push(`撤回落定 ${item}`);
    });
    void app.bind({ hub: optional(HUB) }).hub.use.add('a')();
    const before = await close(gate);
    expect({ before, log }).toEqual({ before: 'deactivating', log: ['摘除 a', '撤回落定 a', '提供者清理'] });
  });

  it('交接时前一项的撤回里退订了同表的后一项：后一项的撤回同样等到落定', async () => {
    const gate = deferred();
    let offB: (() => unknown) | undefined;
    const { app, log, close } = await provider((item, log) => () => {
      log.push(`摘除 ${item}`);
      if (item === 'a') return void offB?.();
      return gate.promise.then(() => void log.push(`撤回落定 ${item}`));
    });
    const table = app.bind({ hub: optional(HUB) }).hub.use;
    table.add('a');
    offB = table.add('b');
    const before = await close(gate);
    expect({ before, log }).toEqual({
      before: 'deactivating',
      log: ['摘除 a', '摘除 b', '撤回落定 b', '提供者清理'],
    });
  });

  it('交接时前一项的撤回里同键替换了后一项：被替换掉的那一份的撤回同样等到落定', async () => {
    const gate = deferred();
    let table: Registrar<string> | undefined;
    let replaced = false;
    const { app, log, close } = await provider((item, log) => () => {
      log.push(`摘除 ${item}`);
      if (item === 'a' && !replaced) {
        replaced = true;
        table?.add('b');
        return;
      }
      if (item === 'b') return gate.promise.then(() => void log.push('撤回落定 b'));
    });
    table = app.bind({ hub: optional(HUB) }).hub.use;
    table.add('a');
    table.add('b');
    const before = await close(gate);
    expect({ before, log }).toEqual({
      before: 'deactivating',
      log: ['摘除 a', '摘除 b', '撤回落定 b', '提供者清理'],
    });
  });

  it('登记的回调里同键再登记：外层那一份当场撤回，撤回还没落定就关提供者：等它落定才清理', async () => {
    const gate = deferred();
    let table: Registrar<string> | undefined;
    let calls = 0;
    const { app, log, close } = await provider((item, log) => {
      // 头一次进来时重入：里层那一份成为这个键的登记，外层这一份回去之后被当场撤回
      if (++calls === 1) {
        table?.add(item);
        return () => gate.promise.then(() => void log.push('外层撤回落定'));
      }
      return () => {};
    });
    table = app.bind({ hub: optional(HUB) }).hub.use;
    table.add('a');
    const before = await close(gate);
    expect({ before, log }).toEqual({ before: 'deactivating', log: ['外层撤回落定', '提供者清理'] });
  });

  /** a（位次在前，撤回要等 gate）与 b（撤回是同步的）两家都提供登记型服务，各自清理时记一笔 */
  async function twoProviders(gate: { promise: Promise<void> }) {
    const app = kernel();
    const log: string[] = [];
    const hubPlugin = (name: string, priority: number, off: () => unknown) =>
      definePlugin({
        name,
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(HUB, { add: () => off }, { priority });
          lifecycle.use.onDispose(() => void log.push(`${name} 清理`));
        },
      });
    await app.plugins.register(hubPlugin('a', 1, () => gate.promise));
    await app.plugins.register(hubPlugin('b', 0, () => {}));
    return { app, log };
  }

  it('换到另一家之后那一家关闭：不等前一家上还没落定的撤回', async () => {
    const gate = deferred();
    const { app, log } = await twoProviders(gate);
    app.bind({ hub: optional(HUB) }).hub.use.add('k');
    // a 关闭：登记表换到 b，k 在 a 上的撤回在途，a 等着；b 随后关闭，它上面没有在途的撤回
    const closing = [app.plugins.disable('a'), app.plugins.disable('b')];
    await macrotask();
    expect({ a: stateOf(app, 'a'), b: stateOf(app, 'b'), log }).toEqual({
      a: 'deactivating',
      b: 'disabled',
      log: ['b 清理'],
    });
    gate.resolve();
    await Promise.all(closing);
    expect(log).toEqual(['b 清理', 'a 清理']);
  });

  it('换过一家之后再退订：交回的是最近一次撤回的落定，前一家上还没落定的那一次不算在内', async () => {
    const gate = deferred();
    const { app, log } = await twoProviders(gate);
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(S, {});
          lifecycle.use.onDispose(() => void log.push('p 清理'));
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'u',
        uses: { s: optional(S), hub: optional(HUB) },
        apply: ({ s, hub }) => void s.follow(() => hub.use.add('k')),
      }),
    );
    // a 关闭：k 换到 b，它在 a 上的撤回在途。之后 u 关：k 从 b 上同步撤完；p 再关，驱动 u 的跟随清理把退订交回，
    // 这时交回的是空，p 不等 a 上的那一次
    const closing = [app.plugins.disable('a')];
    await macrotask();
    closing.push(app.plugins.disable('u'), app.plugins.disable('p'));
    await macrotask();
    expect({ a: stateOf(app, 'a'), p: stateOf(app, 'p'), log }).toEqual({
      a: 'deactivating',
      p: 'disabled',
      log: ['p 清理'],
    });
    gate.resolve();
    await Promise.all(closing);
  });

  it('跟随方先开始关、撤回已在途，另一家提供者随后关时驱动的清理把同一个退订交回：等那次撤回落定才清理', async () => {
    const app = kernel();
    const gate = deferred();
    const log: string[] = [];
    app.bind({ provide }).provide.use(HUB, {
      add: () => async () => {
        log.push('摘除');
        await gate.promise;
        log.push('撤回落定');
      },
    });
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(S, {});
          lifecycle.use.onDispose(() => void log.push('提供者清理'));
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'u',
        uses: { s: optional(S), hub: HUB },
        apply: ({ s, hub }) => void s.follow(() => hub.use.add('k')),
      }),
    );
    // u 先被定下、开始关：它在登记表上的这一项当场撤回（在途）；p 随后关，驱动 u 挂在 S 上的跟随清理
    const closing = [app.plugins.disable('u'), app.plugins.disable('p')];
    await macrotask();
    const before = stateOf(app, 'p');
    gate.resolve();
    await Promise.all(closing);
    expect({ before, log }).toEqual({ before: 'deactivating', log: ['摘除', '撤回落定', '提供者清理'] });
  });
});

describe('撤回的回调里再动这张表', () => {
  it('撤回的回调里换了人：这次撤回算在原来那一家上，它关闭时等到落定，新的那一家不等（规则 3、12）', async () => {
    const gate = deferred();
    const app = kernel();
    const log: string[] = [];
    const root = app.bind({ hub: optional(HUB), services });
    const hubPlugin = (name: string, off: () => unknown) =>
      definePlugin({
        name,
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(HUB, { add: () => off });
          lifecycle.use.onDispose(() => void log.push(`${name} 清理`));
        },
      });
    await app.plugins.register(
      hubPlugin('a', () => {
        root.services.use.prefer(HUB, 'b');
        return gate.promise;
      }),
    );
    await app.plugins.register(hubPlugin('b', () => {}));
    void root.hub.use.add('k')();
    const closing = [app.plugins.disable('a'), app.plugins.disable('b')];
    await macrotask();
    const before = { a: stateOf(app, 'a'), b: stateOf(app, 'b'), log: [...log] };
    gate.resolve();
    await Promise.all(closing);
    expect({ before, log }).toEqual({
      before: { a: 'deactivating', b: 'disabled', log: ['b 清理'] },
      log: ['b 清理', 'a 清理'],
    });
  });

  it('撤回的回调里再调这一项的退订，或撤回还在途时再调：交回的都是这一次撤回的落定；落定之后再调不交回', async () => {
    const gate = deferred();
    const app = kernel();
    let remove: (() => unknown) | undefined;
    let inner: unknown;
    app.bind({ provide }).provide.use(HUB, {
      add: () => () => {
        inner = remove?.();
        return gate.promise;
      },
    });
    remove = app.bind({ hub: optional(HUB) }).hub.use.add('k');
    const first = remove();
    const again = remove();
    const settled: string[] = [];
    for (const [name, promise] of Object.entries({ first, inner, again })) {
      expect(promise, name).toBeInstanceOf(Promise);
      void (promise as Promise<void>).then(() => void settled.push(name));
    }
    await macrotask();
    expect(settled).toEqual([]);
    gate.resolve();
    await first;
    await macrotask();
    expect({ settled: [...settled].sort(), after: remove() }).toEqual({
      settled: ['again', 'first', 'inner'],
      after: undefined,
    });
  });

  it('换人时的撤回还在途、这一项又被退订：前一次撤回先落定之后再调退订，交回的仍是后一次撤回的落定', async () => {
    const [gateJia, gateYi] = [deferred(), deferred()];
    const app = kernel();
    const root = app.bind({ provide, hub: optional(HUB), services });
    root.provide.use(HUB, { add: () => () => gateJia.promise }, { entryId: 'jia' });
    root.provide.use(HUB, { add: () => () => gateYi.promise }, { entryId: 'yi' });
    const remove = root.hub.use.add('k');
    // 从甲撤回（在途），随表登记到乙；再退订，从乙撤回（在途）
    root.services.use.prefer(HUB, 'yi');
    const first = remove();
    gateJia.resolve();
    await macrotask();
    const again = remove();
    let settled = false;
    expect({ first, again }).toEqual({ first: expect.any(Promise), again: expect.any(Promise) });
    void (again as Promise<void>).then(() => {
      settled = true;
    });
    await macrotask();
    const before = settled;
    gateYi.resolve();
    await again;
    expect({ before, after: remove() }).toEqual({ before: false, after: undefined });
  });

  it('整张表换到另一家、登记头一项的回调里这一家撤回了：后面的各项不落到它上面，随表登记到选中的那一家（规则 11）', () => {
    const app = kernel();
    const root = app.bind({ provide, hub: optional(HUB), services });
    const calls: string[] = [];
    const hubOf = (who: string, entered: () => void): Hub => ({
      add(item) {
        calls.push(`+${who}${item}`);
        entered();
        return () => void calls.push(`-${who}${item}`);
      },
    });
    root.provide.use(
      HUB,
      hubOf('甲', () => {}),
      { entryId: 'jia' },
    );
    const offYi: () => void = root.provide.use(
      HUB,
      hubOf('乙', () => offYi()),
      { entryId: 'yi' },
    );
    root.hub.use.add('x');
    root.hub.use.add('y');
    calls.length = 0;
    root.services.use.prefer(HUB, 'yi');
    expect(calls).toEqual(['-甲x', '-甲y', '+乙x', '-乙x', '+甲x', '+甲y']);
  });
});

describe('当场登记一项的回调里换了人', () => {
  /** 几家各发布一个登记型服务（先登记的选中）：收下一项时记一笔，再照 add 里它那一份办 */
  async function hubs(add: Record<string, () => () => unknown>) {
    const app = kernel();
    const log: string[] = [];
    for (const name of Object.keys(add))
      await app.plugins.register(
        definePlugin({
          name,
          uses: { provide },
          apply({ provide }) {
            provide.use(HUB, {
              add(item) {
                log.push(`${name} 收下 ${item}`);
                return add[name]();
              },
            });
          },
        }),
      );
    return { app, log, root: app.bind({ hub: optional(HUB), services }) };
  }
  /** 停用 a、b，交回撤回落定之前两家的状态 */
  async function closeBoth(app: Kernel, gate: { resolve(): void }) {
    const closing = [app.plugins.disable('a'), app.plugins.disable('b')];
    await macrotask();
    const before = { a: stateOf(app, 'a'), b: stateOf(app, 'b') };
    gate.resolve();
    await Promise.all(closing);
    return before;
  }

  it('回调里换了人：这一项随表落到新的那一家，回调返回时它在原来那一家上的登记当场撤回；这次撤回算在原来那一家上，那一家关闭时等到落定，新的那一家不等（规则 3、12）', async () => {
    const gate = deferred();
    const { app, log, root } = await hubs({
      a: () => {
        root.services.use.prefer(HUB, 'b');
        return () => {
          log.push('a 撤回');
          return gate.promise;
        };
      },
      b: () => () => void log.push('b 撤回'),
    });
    root.hub.use.add('k');
    const landed = [...log];
    expect({ landed, before: await closeBoth(app, gate) }).toEqual({
      landed: ['a 收下 k', 'b 收下 k', 'a 撤回'],
      before: { a: 'deactivating', b: 'disabled' },
    });
  });

  it('那次撤回的回调里又换了人：仍只算在原来那一家上，表途中挂过的那一家不等它（规则 3、12）', async () => {
    const gate = deferred();
    const { app, log, root } = await hubs({
      a: () => {
        root.services.use.prefer(HUB, 'b');
        return () => {
          root.services.use.prefer(HUB, 'c');
          return gate.promise;
        };
      },
      b: () => () => {},
      c: () => () => {},
    });
    root.hub.use.add('k');
    expect({ log, before: await closeBoth(app, gate) }).toEqual({
      log: ['a 收下 k', 'b 收下 k', 'c 收下 k'],
      before: { a: 'deactivating', b: 'disabled' },
    });
  });
});

describe('跟随方被定下要关之后读 list()', () => {
  it('钉住的那一条已经撤回：挂在它上面的登记不在读的时候撤，留到跟随方自己关的时候（规则 11）', async () => {
    const app = kernel();
    const log: string[] = [];
    const withdraw = app.bind({ provide }).provide.use(HUB, { add: () => () => void log.push('撤回') });
    let read!: () => unknown;
    await app.plugins.register(
      definePlugin({
        name: 'user',
        uses: { hub: optional(HUB), lifecycle },
        apply({ hub, lifecycle }) {
          lifecycle.use.signal.addEventListener('abort', () => void log.push('取消信号断开'));
          hub.list()[0].use.add('k');
          read = () => hub.list();
        },
      }),
    );
    const closing = app.plugins.disable('user');
    withdraw();
    read();
    log.push('读完');
    await closing;
    expect(log).toEqual(['读完', '取消信号断开', '撤回']);
  });
});

describe('读 list() 时钉住的那一条已经撤回、名下有两张登记表', () => {
  it('撤前一张表的回调里跟随方被定下要关：后一张表不在这一次读里撤，留到跟随方自己关的时候（规则 11）', async () => {
    const app = kernel();
    const log: string[] = [];
    // 句柄每调一次建一张登记表、登记一项；头一张的撤回回调里停用跟随方
    const TABLES = defineService<object, (id: string) => void>('t:registrar-handover:tables', port => id => {
      port
        .registrar<string>({
          key: item => item,
          register: () => () => {
            log.push(`撤回 ${id}`);
            if (id === 'first') void app.plugins.disable('user');
          },
        })
        .add(id);
    });
    const withdraw = app.bind({ provide }).provide.use(TABLES, {});
    await app.plugins.register(
      definePlugin({
        name: 'user',
        uses: { tables: optional(TABLES), lifecycle },
        apply({ tables, lifecycle }) {
          lifecycle.use.signal.addEventListener('abort', () => void log.push('取消信号断开'));
          // 这一条跟随先建：提供者撤回时它的清理先跑，在里面读 list()，早于钉住的那一条自己收到这次变更
          tables.follow(() => () => void tables.list());
          const use = tables.list()[0].use;
          use('first');
          use('second');
        },
      }),
    );
    withdraw();
    await app.plugins.disable('user');
    expect(log).toEqual(['撤回 first', '取消信号断开', '撤回 second']);
  });
});

describe('激活在自己发布的服务上经登记表登记了一项', () => {
  it('这一项的撤回要等本激活自己的跟随清理才落定：关闭不先等它，撤回链照常走，随后关完（规则 12）', async () => {
    const app = kernel();
    app.bind({ provide }).provide.use(S, {});
    const gate = deferred();
    const log: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { s: S, hub: optional(HUB), provide, lifecycle },
        apply({ s, hub, provide, lifecycle }) {
          provide.use(HUB, {
            add: () => () => {
              log.push('摘掉自己的登记');
              return gate.promise;
            },
          });
          hub.use.add('k');
          s.follow(() => () => {
            log.push('跟随的清理');
            gate.resolve();
          });
          lifecycle.use.onDispose(() => void log.push('清理'));
        },
      }),
    );
    void app.plugins.disable('p');
    await macrotask();
    const seen = { log: [...log], state: stateOf(app, 'p') };
    gate.resolve();
    expect(seen).toEqual({ log: ['摘掉自己的登记', '跟随的清理', '清理'], state: 'disabled' });
  });
});
