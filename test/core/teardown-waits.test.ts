// 拆卸没有时限：停用、卸载、重启与停机一直等到这次激活交给内核的工作（apply、onDrain / onDispose 返回的 Promise）全部落定。
// 内核不计时：拆卸没返回就是旧实例还在，同一个 id 的新实例在它返回之后才启动。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  App,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  provide,
  services,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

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
  return { app: new App({ logger }), warnings };
}

/** 过一分钟之后这件事落定了没有 */
async function settledAfterAMinute(work: Promise<unknown>): Promise<boolean> {
  let done = false;
  const mark = () => {
    done = true;
  };
  void work.then(mark, mark);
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
  it('清理不返回：停用一直等，落定后才返回，期间不告警', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    await app.plugin(slowToStop('slow', gate.promise, []));
    const disabling = app.plugins.disable('slow');
    expect(await settledAfterAMinute(disabling)).toBe(false);
    expect(warnings).toEqual([]);
    gate.resolve();
    expect(await disabling).toBe(true);
    await app.stop();
  });

  it('清理不返回：停机一直等，落定后才返回', async () => {
    const { app, warnings } = world();
    const gate = deferred();
    const events: string[] = [];
    await app.plugin(slowToStop('slow', gate.promise, events));
    const stopping = app.stop();
    expect(await settledAfterAMinute(stopping)).toBe(false);
    expect(warnings).toEqual([]);
    gate.resolve();
    await stopping;
    expect(events).toEqual(['apply#1', 'dispose#1:start', 'dispose#1:end']);
  });

  it('收尾段里才登记的收尾：它落定之前，这次激活登记的服务不撤回', async () => {
    const { app } = world();
    const gate = deferred();
    const offered = defineService<{ ok: true }>('teardown-waits-offered');
    await app.plugin(
      definePlugin({
        name: 'late-drain',
        uses: { lifecycle, provide },
        apply({ lifecycle, provide }) {
          provide.use(offered, { ok: true });
          // 收尾链取走之后登记的收尾就地执行，交回的 Promise 在收尾段结束前被等到
          lifecycle.use.onDrain(() => void lifecycle.use.onDrain(() => gate.promise));
        },
      }),
    );
    const host = app.bind({ services });
    const disabling = app.plugins.disable('late-drain');
    expect(await settledAfterAMinute(disabling)).toBe(false);
    expect(host.services.use.get(offered)).toEqual({ ok: true });
    gate.resolve();
    expect(await disabling).toBe(true);
    expect(host.services.use.get(offered)).toBeUndefined();
    await app.stop();
  });

  it('段结束前等待期间才交来的清理一并等：前一项落定时又登记的清理，停用等它落定才返回', async () => {
    const { app } = world();
    const first = deferred();
    const second = deferred();
    await app.plugin(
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
});

describe('同一个 id 的新实例在旧实例的拆卸返回之后才启动', () => {
  it('重启：新实例的 apply 排在旧实例的清理落定之后', async () => {
    const { app } = world();
    const gate = deferred();
    const events: string[] = [];
    await app.plugin(slowToStop('slow', gate.promise, events));
    const bouncing = app.plugins.bounce('slow');
    expect(await settledAfterAMinute(bouncing)).toBe(false);
    expect(events).toEqual(['apply#1', 'dispose#1:start']);
    gate.resolve();
    expect(await bouncing).toBe(true);
    expect(events).toEqual(['apply#1', 'dispose#1:start', 'dispose#1:end', 'apply#2']);
    await app.stop();
  });

  it('停用途中又启用：新实例的 apply 排在旧实例的清理落定之后', async () => {
    const { app } = world();
    const gate = deferred();
    const events: string[] = [];
    await app.plugin(slowToStop('slow', gate.promise, events));
    const disabling = app.plugins.disable('slow');
    expect(await settledAfterAMinute(disabling)).toBe(false);
    // 旧实例还没关完，起不了：启用不等，当场返回
    expect(await settledAfterAMinute(app.plugins.enable('slow'))).toBe(true);
    expect(events).toEqual(['apply#1', 'dispose#1:start']);
    expect(app.plugins.getPlugin('slow')?.state).toBe('pending');
    gate.resolve();
    expect(await disabling).toBe(true);
    await pluginsSettled(app);
    expect(events).toEqual(['apply#1', 'dispose#1:start', 'dispose#1:end', 'apply#2']);
    expect(app.plugins.getPlugin('slow')?.state).toBe('active');
    await app.stop();
  });

  it('卸载：旧实例的拆卸返回之前同 id 登记不上，之后登记得上，新实例随即激活', async () => {
    const { app } = world();
    const gate = deferred();
    const events: string[] = [];
    await app.plugin(slowToStop('slow', gate.promise, events));
    const unloading = app.plugins.unload('slow');
    expect(await settledAfterAMinute(unloading)).toBe(false);
    expect(await app.plugin(slowToStop('slow', Promise.resolve(), events))).toBe(false);
    expect(events).toEqual(['apply#1', 'dispose#1:start']);
    gate.resolve();
    expect(await unloading).toBe(true);
    expect(await app.plugin(slowToStop('slow', Promise.resolve(), events))).toBe(true);
    expect(events).toEqual(['apply#1', 'dispose#1:start', 'dispose#1:end', 'apply#1']);
    expect(app.plugins.getPlugin('slow')?.state).toBe('active');
    await app.stop();
  });
});

describe('状态条目', () => {
  it('拆卸在途时条目给出的是目标态', async () => {
    const { app } = world();
    const gate = deferred();
    await app.plugin(slowToStop('slow', gate.promise, []));
    const disabling = app.plugins.disable('slow');
    expect(await settledAfterAMinute(disabling)).toBe(false);
    expect(app.plugins.getStatus().map(entry => entry.state)).toEqual(['disabled']);
    gate.resolve();
    await disabling;
    await app.stop();
  });
});
