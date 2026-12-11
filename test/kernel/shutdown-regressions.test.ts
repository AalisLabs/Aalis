import { describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

function quietApp(): Kernel {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child: () => logger,
  };
  return new Kernel({ report: reportTo(logger) });
}

async function within<T>(work: false | Promise<T>, ms = 1_000, label = '操作'): Promise<false | T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 在 ${ms}ms 内未落定`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('停机回归', () => {
  it('disable 的异步清理中开始 stop：释放后 stop 落定、没有插件停在初始化中，消费者只清理一次、清理时提供者还在（规则 13、15、16）', async () => {
    const app = quietApp();
    const store = defineService<{ save(data: string): void }>('shutdown-regressions:store');
    const entered = deferred();
    const release = deferred();
    const saved: string[] = [];
    const counts = { providerCleanup: 0, consumerCleanup: 0 };

    await app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(store, { save: data => void saved.push(data) });
          lifecycle.use.onDispose(async () => {
            counts.providerCleanup++;
            entered.resolve();
            await release.promise;
          });
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { store, lifecycle },
        apply({ store, lifecycle }) {
          lifecycle.use.onDispose(() => {
            counts.consumerCleanup++;
            store.use.save('last');
          });
        },
      }),
    );

    const disabling = app.plugins.disable('provider');
    let stopping: Promise<void> | undefined;
    try {
      await within(entered.promise);
      stopping = app.stop();
    } finally {
      release.resolve();
    }

    expect(await within(disabling, 1_000, 'disable')).toBe(true);
    await within(stopping!, 1_000, 'stop');
    await within(pluginsSettled(app), 1_000, 'settled');
    expect(saved).toEqual(['last']);
    expect(counts).toEqual({ providerCleanup: 1, consumerCleanup: 1 });
  });

  async function setupAdminStates() {
    const app = quietApp();
    const effects = { applies: 0, disposes: 0 };
    const missing = defineService<unknown>('shutdown-regressions:missing');
    await app.plugins.register(definePlugin({ name: 'disabled', apply() {} }), undefined, { disabled: true });
    await app.plugins.register(definePlugin({ name: 'pending', uses: { missing }, apply() {} }));
    await app.plugins.register(
      definePlugin({
        name: 'error',
        apply() {
          throw new Error('intentional activation error');
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'active',
        uses: { lifecycle },
        apply({ lifecycle }) {
          effects.applies++;
          lifecycle.use.onDispose(() => {
            effects.disposes++;
          });
        },
      }),
    );
    expect(Object.fromEntries(app.plugins.getStatus().map(s => [s.instanceId, s.state]))).toEqual({
      disabled: 'disabled',
      pending: 'pending',
      error: 'error',
      active: 'active',
    });
    return { app, effects };
  }

  async function expectAdminRefused(app: Kernel, effects: { applies: number; disposes: number }, phase: string) {
    const ids = ['disabled', 'pending', 'error', 'active'];
    const before = Object.fromEntries(
      ids.map(id => {
        const entry = app.plugins.getPlugin(id)!;
        return [id, { state: entry.state, definition: entry.definition }];
      }),
    );
    const beforeEffects = { ...effects };
    const results: Record<string, boolean> = {};
    for (const id of ids) {
      const actions = {
        enable: () => app.plugins.enable(id),
        unload: () => app.plugins.unload(id),
        disable: () => app.plugins.disable(id),
        reload: () => app.plugins.reload(id),
        redefine: () => app.plugins.reload(id, { definition: definePlugin({ name: id, apply() {} }) }),
      };
      for (const [action, run] of Object.entries(actions)) {
        results[`${id}.${action}`] = await within(run());
      }
    }
    results.register = await within(
      app.plugins.register(
        definePlugin({
          name: `new-${phase}`,
          apply() {
            effects.applies++;
          },
        }),
      ),
    );
    const after = Object.fromEntries(
      ids.map(id => {
        const entry = app.plugins.getPlugin(id);
        return [id, entry && { state: entry.state, definition: entry.definition }];
      }),
    );
    expect.soft(results, phase).toEqual(Object.fromEntries(Object.keys(results).map(key => [key, false])));
    expect.soft(after, `${phase}: 状态与定义不应改变`).toEqual(before);
    expect.soft(effects, `${phase}: 不应出现激活或清理副作用`).toEqual(beforeEffects);
    expect.soft(app.plugins.getPlugin(`new-${phase}`)).toBeUndefined();
  }

  it('停机进行中（宿主根卡在清理里），各管理动作拒绝且不改变现有条目（规则 16）', async () => {
    const { app, effects } = await setupAdminStates();
    const entered = deferred();
    const release = deferred();
    app.bind({ lifecycle }).lifecycle.use.onDispose(async () => {
      entered.resolve();
      await release.promise;
    });
    const stopping = app.stop();
    try {
      await within(entered.promise);
      await expectAdminRefused(app, effects, 'during-stop');
    } finally {
      release.resolve();
      await within(stopping);
    }
  });

  it('stop 完成后，各管理动作拒绝且不改变现有条目（规则 16）', async () => {
    const { app, effects } = await setupAdminStates();
    await within(app.stop());
    await expectAdminRefused(app, effects, 'after-stop');
  });
});
