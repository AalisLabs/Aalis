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
