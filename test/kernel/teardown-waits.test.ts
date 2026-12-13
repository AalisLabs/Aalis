// 拆卸没有时限：停用、卸载、重启与停机一直等到这次激活交给内核的工作（apply、onDispose 返回的 Promise）全部落定。
// 内核不计时：拆卸没返回就是旧实例还在，同一个 id 的新实例在它返回之后才启动。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide, services } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function world() {
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')),
    error() {},
    child: () => logger,
  };
  return { app: new Kernel({ report: reportTo(logger) }), warnings };
}

/** 过一分钟之后这件事落定了没有 */
async function settledAfterAMinute(work: false | Promise<unknown>): Promise<boolean> {
  let done = false;
  const mark = () => {
    done = true;
  };
  void Promise.resolve(work).then(mark, mark);
  await vi.advanceTimersByTimeAsync(60_000);
  return done;
}

/** 清理要等 gate 才返回的插件；events 记下每次 apply 与清理的开始、结束 */
function slowToStop(name: string, gate: Promise<void>, events: string[]) {
  let generation = 0;
  return definePlugin({
    name,
    uses: { lifecycle },
    apply({ lifecycle }) {
      const mine = ++generation;
      events.push(`apply#${mine}`);
      lifecycle.use.onDispose(async () => {
        events.push(`dispose#${mine}:start`);
        await gate;
        events.push(`dispose#${mine}:end`);
      });
    },
  });
}

describe('拆卸一直等到交给内核的工作落定', () => {
  it('清理不返回：停用一直等，落定后才返回，期间不告警（规则 3、15）', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    await app.plugins.register(slowToStop('slow', gate.promise, []));
    const disabling = app.plugins.disable('slow');
    expect(await settledAfterAMinute(disabling)).toBe(false);
    expect(warnings).toEqual([]);
    gate.resolve();
    expect(await disabling).toBe(true);
    await app.stop();
  });

  it('清理不返回：停机一直等，落定后才返回（规则 3、16）', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const events: string[] = [];
    await app.plugins.register(slowToStop('slow', gate.promise, events));
    const stopping = app.stop();
    expect(await settledAfterAMinute(stopping)).toBe(false);
    expect(warnings).toEqual([]);
    gate.resolve();
    await stopping;
    expect(events).toEqual(['apply#1', 'dispose#1:start', 'dispose#1:end']);
  });

  it('开始关时先撤回这次激活登记的服务，再跑清理：清理没落定时服务已经不在，停用还没返回（规则 3、12、15）', async () => {
    const { app } = world();
    const gate = deferred();
    const offered = defineService<{ ok: true }>('teardown-waits-offered');
    const host = app.bind({ services });
    const seen: unknown[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'offering',
        uses: { lifecycle, provide },
        apply({ lifecycle, provide }) {
          provide.use(offered, { ok: true });
          lifecycle.use.onDispose(() => {
            seen.push(host.services.use.get(offered));
            return gate.promise;
          });
        },
      }),
    );
    expect(host.services.use.get(offered)).toEqual({ ok: true });
    const disabling = app.plugins.disable('offering');
    expect(await settledAfterAMinute(disabling)).toBe(false);
    expect(seen).toEqual([undefined]);
    expect(host.services.use.get(offered)).toBeUndefined();
    gate.resolve();
    expect(await disabling).toBe(true);
    await app.stop();
  });

  it('段结束前等待期间才交来的清理一并等：前一项落定时又登记的清理，停用等它落定才返回（规则 2、3、15）', async () => {
    const { app } = world();
    const first = deferred();
    const second = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'chained',
        uses: { lifecycle },
        apply({ lifecycle }) {
          // 清理链取走之后登记的清理就地执行，交回的 Promise 在清理段结束前被等到；第一项落定前又交来第二项
          lifecycle.use.onDispose(() => {
            lifecycle.use.onDispose(async () => {
              await first.promise;
              lifecycle.use.onDispose(() => second.promise);
            });
          });
        },
      }),
    );
    const disabling = app.plugins.disable('chained');
    expect(await settledAfterAMinute(disabling)).toBe(false);
    first.resolve();
    expect(await settledAfterAMinute(disabling)).toBe(false);
    second.resolve();
    expect(await disabling).toBe(true);
    await app.stop();
  });

  it.each([
    0, 1, 2, 3, 4, 5,
  ])('清理途中隔 %i 个微任务才登记的清理：登记时这条登记还显示正在关的，停用等它落定才返回（规则 2、3、15）', async hops => {
    const { app } = world();
    const gate = deferred();
    /** 迟到的那一项登记时，这条登记显示的状态 */
    let seen: string | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'late',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            let left = hops;
            const hop = (): void => {
              if (left-- > 0) {
                queueMicrotask(hop);
                return;
              }
              seen = app.plugins.getPlugin('late')?.state;
              lifecycle.use.onDispose(() => gate.promise);
            };
            hop();
          });
        },
      }),
    );
    const disabling = app.plugins.disable('late');
    const returned = await settledAfterAMinute(disabling);
    // 还显示正在关时交来的，停用不得先返回；关完之后才交来的不在这次停用里
    expect({ seen, returned }).toEqual({ seen, returned: seen !== 'deactivating' });
    gate.resolve();
    expect(await disabling).toBe(true);
    await app.stop();
  });
});

describe('同一个 id 的新实例在旧实例的拆卸返回之后才启动', () => {
  it('重启：新实例的 apply 排在旧实例的清理落定之后（规则 6、15）', async () => {
    const { app } = world();
    const gate = deferred();
    const events: string[] = [];
    await app.plugins.register(slowToStop('slow', gate.promise, events));
    const reloading = app.plugins.reload('slow');
    expect(await settledAfterAMinute(reloading)).toBe(false);
    expect(events).toEqual(['apply#1', 'dispose#1:start']);
    gate.resolve();
    expect(await reloading).toBe(true);
    expect(events).toEqual(['apply#1', 'dispose#1:start', 'dispose#1:end', 'apply#2']);
    await app.stop();
  });

  it('停用途中又启用：新实例的 apply 排在旧实例的清理落定之后（规则 6、15、17）', async () => {
    const { app } = world();
    const gate = deferred();
    const events: string[] = [];
    await app.plugins.register(slowToStop('slow', gate.promise, events));
    const disabling = app.plugins.disable('slow');
    expect(await settledAfterAMinute(disabling)).toBe(false);
    // 旧实例还没关完，起不了：启用不等，当场返回
    expect(await settledAfterAMinute(app.plugins.enable('slow'))).toBe(true);
    expect(events).toEqual(['apply#1', 'dispose#1:start']);
    expect(app.plugins.getPlugin('slow')?.state).toBe('deactivating');
    gate.resolve();
    expect(await disabling).toBe(true);
    await pluginsSettled(app);
    expect(events).toEqual(['apply#1', 'dispose#1:start', 'dispose#1:end', 'apply#2']);
    expect(app.plugins.getPlugin('slow')?.state).toBe('active');
    await app.stop();
  });

  it('卸载：旧实例的拆卸返回之前同 id 登记不上，之后登记得上，新实例随即激活（规则 6、15）', async () => {
    const { app } = world();
    const gate = deferred();
    const events: string[] = [];
    await app.plugins.register(slowToStop('slow', gate.promise, events));
    const unloading = app.plugins.unload('slow');
    expect(await settledAfterAMinute(unloading)).toBe(false);
    expect(app.plugins.register(slowToStop('slow', Promise.resolve(), events))).toBe(false);
    expect(events).toEqual(['apply#1', 'dispose#1:start']);
    gate.resolve();
    expect(await unloading).toBe(true);
    expect(await app.plugins.register(slowToStop('slow', Promise.resolve(), events))).toBe(true);
    expect(events).toEqual(['apply#1', 'dispose#1:start', 'dispose#1:end', 'apply#1']);
    expect(app.plugins.getPlugin('slow')?.state).toBe('active');
    await app.stop();
  });
});
