import { describe, expect, it, vi } from 'vitest';
import {
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { Activation } from '../../packages/core/src/orchestration/activation.js';
import { deferred } from '../helpers/deferred.js';
import { activationOf, createInspectableApp } from '../helpers/inspectable-app.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe('会返回的 apply 被停机拿下', () => {
  it.each([
    'resolve',
    'reject',
  ] as const)('apply %s 后让位给停机计划，资源清理完成；不相干的插件不等它、照常激活，随停机关闭', async result => {
    const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
    const app = createInspectableApp({ logLevel: 'error', logger });
    const gate = deferred();
    const entered = deferred();
    const owned = defineService<{ live: Set<string> }>('finite-activation-owned');
    const live = new Set<string>();
    let cleanups = 0;
    let stopCompleted = false;
    let nextApplies = 0;
    const registering = app.plugin(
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
    await app.plugin(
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
    // 停机把整棵激活树排进计划时各激活交出的完成信号（joinPlan 的返回值），只在反例失败时由 finally 释放
    const planned: Array<() => void> = [];
    const joinPlan = Activation.prototype.joinPlan;
    const spy = vi.spyOn(Activation.prototype, 'joinPlan').mockImplementation(function (this: Activation) {
      const done = joinPlan.call(this);
      if (done) planned.push(done);
      return done;
    });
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
      gate.resolve();
      // 负向实现会去等自己所在、已排定的那张计划。仅在反例失败时释放测试持有的完成信号，
      // 让正常 stop 编排继续清资源；测试本身不能留下悬着的停机，也不能靠超时让本该失败的用例通过。
      if (!stopCompleted) for (const settle of planned) settle();
      await Promise.allSettled([registering, stopping]);
      spy.mockRestore();
    }
  });
});
