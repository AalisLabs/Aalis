import { describe, expect, it } from 'vitest';
import { definePlugin, defineService, lifecycle, provide, services } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { activationOf, createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { reportTo } from '../helpers/report-to.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe('会返回的 apply 被停机拿下（规则 3、6、16、17）', () => {
  it.each([
    'resolve',
    'reject',
  ] as const)('apply %s 后停机接着把它关完，资源清理完成；不相干的插件不等它、照常激活，随停机关闭', async result => {
    const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
    const app = createInspectableKernel({ report: reportTo(logger) });
    const gate = deferred();
    const entered = deferred();
    const owned = defineService<{ live: Set<string> }>('finite-activation-owned');
    const live = new Set<string>();
    let cleanups = 0;
    let stopCompleted = false;
    let nextApplies = 0;
    const registering = app.plugins.register(
      definePlugin({
        name: 'finite',
        uses: { provide, lifecycle },
        async apply({ provide, lifecycle }) {
          live.add('resource');
          provide.use(owned, { live });
          lifecycle.use.onDispose(async () => {
            await Promise.resolve();
            cleanups++;
            live.clear();
          });
          entered.resolve();
          await gate.promise;
        },
      }),
    );
    await entered.promise;
    await app.plugins.register(
      definePlugin({
        name: 'next',
        apply() {
          nextApplies++;
        },
      }),
    );
    expect(app.plugins.getPlugin('finite')?.state).toBe('activating');
    expect(app.plugins.getPlugin('next')?.state).toBe('active');
    const lookup = app.bind({ services }).services;
    expect(lookup.use.get(owned.name)).toBeDefined();
    const stopping = app.stop().then(() => {
      stopCompleted = true;
    });
    try {
      await tick();
      expect(stopCompleted).toBe(false);
      if (result === 'resolve') gate.resolve();
      else gate.reject(new Error('finite apply rejected'));
      // apply 与 cleanup 的剩余工作都只是微任务；一个事件循环回合后必须已经收敛。
      await tick();
      expect(stopCompleted, 'apply 已落定，停机不得与激活失败清理互等').toBe(true);
      await stopping;
      await registering;
      expect(cleanups).toBe(1);
      expect([...live]).toEqual([]);
      expect(lookup.use.get(owned.name)).toBeUndefined();
      expect(nextApplies).toBe(1);
      expect(app.plugins.getPlugin('finite')?.state).toBe('disposed');
      expect(app.plugins.getPlugin('next')?.state).toBe('disposed');
      expect(activationOf(app, 'finite')).toBeUndefined();
      expect(activationOf(app, 'next')).toBeUndefined();
    } finally {
      // 断言在放行 apply 之前就失败时也放行它；停机与激活失败的清理互等时不在这里陪着等，免得用例以超时告终、看不到断言
      gate.resolve();
      if (stopCompleted) await Promise.allSettled([registering, stopping]);
    }
  });
});
