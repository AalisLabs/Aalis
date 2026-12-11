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
import { Resources } from '../../packages/kernel/src/infrastructure/resources.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { HubRegistry, hub } from '../helpers/hub.js';
import { createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { reporterTo, reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// 内核与原语的边角路径：重入退订、已被整体清走后的旧句柄等。
// 这些分支平时不走，一旦出错表现为一直阻塞、漏报或把无关项点名，故逐条写成用例，检查可观察的行为。
// ════════════════════════════════════════════════════════════

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function capture() {
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (message, ...args) => void warnings.push([message, ...args.map(String)].join(' ')),
    error: (message, ...args) => void warnings.push([message, ...args.map(String)].join(' ')),
    child: () => logger,
  };
  return { logger, warnings };
}

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function world() {
  const { logger, warnings } = capture();
  const app = createInspectableKernel({ report: reportTo(logger) });
  apps.push(app);
  return { app, warnings };
}

describe('Resources 每段结束前的等待', () => {
  it('清理链取走后迟到登记的异步清理同样在这一段结束前被等到', async () => {
    const { logger, warnings } = capture();
    const life = new Resources('t', reporterTo(logger), { afterCut: () => undefined, afterCleanup: () => {} });
    const order: string[] = [];
    life.disposables.push(() => {
      life.disposables.push(() => sleep(5).then(() => void order.push('late')), 'late');
    }, 'origin');

    await life.close();

    expect(order).toEqual(['late']);
    expect(warnings).toEqual(['激活 "t" 已过了这一段，迟到登记的清理 [late] 就地执行']);
  });
});

describe('归属表登记的旧退订句柄（规则 3）', () => {
  it('插件在 onDispose 里自行退订归属表登记：拆卸时条目已同步撤回，旧句柄无害返回、不产生告警', async () => {
    const { app, warnings } = world();
    const registry = new HubRegistry();
    app.bind({ provide }).provide.use(hub, registry);
    await app.plugins.register(
      definePlugin({
        name: 'self-unsubscribe',
        uses: { hub, lifecycle },
        apply({ hub, lifecycle }) {
          lifecycle.use.onDispose(hub.use.add('k', 'v'));
        },
      }),
    );
    expect(registry.list()).toEqual(['self-unsubscribe/k=v']);

    await app.plugins.unload('self-unsubscribe');

    expect(warnings, '同步撤回之后再执行的退订闭包不得抛错或告警').toEqual([]);
    expect(registry.list()).toEqual([]);
  });
});

describe('ServiceContainer 偏好与独占登记（规则 9、11；接口约定「偏好」、接口约定「发布的选项」）', () => {
  it('独占服务的偏好照常记下、发通知：独占期间指向别家不生效，独占者撤走、那一家登记后生效', async () => {
    const { app } = world();
    const Solo = defineService<{ v: number }>('__t:kernel-edges:solo');
    const host = app.bind({ provide, services, solo: optional(Solo) });
    const off = host.provide.use(Solo, { v: 1 }, { exclusive: true });
    await tick();
    let changed = 0;
    host.solo.watch(() => void changed++);

    host.services.use.prefer(Solo, 'someone-else');
    expect(host.services.use.preferred(Solo)).toBe('someone-else');
    expect(host.services.use.get(Solo)?.v).toBe(1);
    await tick();
    expect(changed).toBe(1);

    off();
    host.provide.use(Solo, { v: 2 }, { entryId: 'someone-else' });
    host.provide.use(Solo, { v: 3 }, { entryId: 'third', priority: 10 });
    expect(host.services.use.get(Solo)?.v).toBe(2);
  });
});

describe('registrar 换提供者重挂（规则 11）', () => {
  interface Item {
    key: string;
  }
  function hub(onRegister?: (item: Item) => void) {
    const live = new Set<string>();
    return {
      values: () => [...live],
      register(item: Item): () => void {
        live.add(item.key);
        onRegister?.(item);
        return () => void live.delete(item.key);
      },
    };
  }
  const Registry = defineService<ReturnType<typeof hub>, { add(item: Item): () => void }>(
    '__t:kernel-edges:registrar',
    port => port.registrar<Item>({ key: item => item.key, register: (provider, item) => provider.register(item) }),
  );

  it('重挂途中某条目在前一条的 register 回调里被退订：跳过它，不挂到新提供者、不告警', async () => {
    const { app, warnings } = world();
    const host = app.bind({ provide });
    const first = hub();
    host.provide.use(Registry, first, { entryId: 'prov-1' });

    let offB!: () => void;
    await app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { registry: Registry },
        apply({ registry }) {
          registry.use.add({ key: 'a' });
          offB = registry.use.add({ key: 'b' });
        },
      }),
    );
    expect(first.values()).toEqual(['a', 'b']);

    const second = hub(item => {
      if (item.key === 'a') offB();
    });
    host.provide.use(Registry, second, { priority: 1, entryId: 'prov-2' });
    await tick();

    expect(first.values()).toEqual([]);
    expect(second.values()).toEqual(['a']);
    expect(warnings).toEqual([]);
  });
});
