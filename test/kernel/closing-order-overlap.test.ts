// 先后被定下要关的激活：后定下的提供者等先定下、还没关完的 required 使用方；先定下、还没开始关的提供者也等后定下的
// required 使用方；后定下的与先定下的互相 required 时合成一组。

import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { knotIds } from '../helpers/knot-ids.js';
import { reportTo } from '../helpers/report-to.js';

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function world() {
  const trace: string[] = [];
  const knots: string[] = [];
  const record = (...a: unknown[]) => void (String(a[0]).includes('互相等') && knots.push(String(a[0])));
  const logger: Logger = { debug: record, info() {}, warn: record, error: record, child: () => logger };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  const status = (id: string) => app.plugins.getStatus().find(entry => entry.instanceId === id);
  return { app, trace, knots, status };
}

describe('先后被定下要关的激活', () => {
  it('c 已被定下、在等使用方 d 关完；这时卸载 p（c required p 的 sn，p required c 也提供的 sm）：两者互相等，合成一组、记一条 warn，一起等 d 关完才开始关（规则 12、13、17）', async () => {
    const { app, trace, knots, status } = world();
    const sn = defineService<{ from: string }>('cpo-r-sn');
    const sm = defineService<{ from: string }>('cpo-r-sm');
    const sk = defineService<{ from: string }>('cpo-r-sk');
    // alt 与 c 都提供 sm：卸载 c 时 p 靠 alt 仍站得住，不随 c 一起被定下；关闭先后按服务名算，c 照样等 required sm 的 p
    const alt = definePlugin({
      name: 'cpo-alt',
      uses: { provide },
      apply: ({ provide }) => void provide.use(sm, { from: 'alt' }),
    });
    const p = definePlugin({
      name: 'cpo-p',
      uses: { provide, lifecycle, sm },
      apply({ provide, lifecycle }) {
        provide.use(sn, { from: 'p' });
        lifecycle.use.onDispose(() => void trace.push('p 清理'));
      },
    });
    const c = definePlugin({
      name: 'cpo-c',
      uses: { provide, lifecycle, sn },
      apply({ provide, lifecycle, sn }) {
        provide.use(sm, { from: 'c' });
        provide.use(sk, { from: 'c' });
        lifecycle.use.onDispose(() => void trace.push(`c 清理，sn ${sn.present ? '在' : '不在'}`));
      },
    });
    // d 的清理停在还没放行的 Promise 上：c 等 d 关完才开始关，p 的卸载落在这段时间里
    const dStarted = deferred();
    const dGate = deferred();
    const d = definePlugin({
      name: 'cpo-d',
      uses: { lifecycle, sk },
      apply: ({ lifecycle }) =>
        void lifecycle.use.onDispose(async () => {
          dStarted.resolve();
          await dGate.promise;
          trace.push('d 清理');
        }),
    });
    await Promise.all([alt, p, c, d].map(definition => app.plugins.register(definition)));
    expect(app.plugins.getStatus().map(s => s.state)).toEqual(['active', 'active', 'active', 'active']);

    const first = app.plugins.unload('cpo-c');
    await dStarted.promise;
    expect(status('cpo-c')?.waitingFor).toEqual(['cpo-d']);
    const second = app.plugins.unload('cpo-p');
    expect([status('cpo-c')?.state, status('cpo-p')?.state]).toEqual(['deactivating', 'deactivating']);
    expect(status('cpo-c')?.waitingFor).toEqual(['cpo-d']);
    expect(status('cpo-p')?.waitingFor).toEqual(['cpo-d']);
    dGate.resolve();
    await Promise.all([first, second]);
    expect(trace[0]).toBe('d 清理');
    expect(trace.slice(1).sort()).toEqual(['c 清理，sn 不在', 'p 清理']);
    expect(knots).toHaveLength(1);
    expect(knotIds(knots[0])).toEqual(['cpo-c', 'cpo-p']);
  });

  it('提供者 p 已被定下、在等使用方 c1 关完；这时又有 required 它的 c2 被定下：p 也等 c2 关完才开始关（规则 8、13、17）', async () => {
    const { app, trace, knots, status } = world();
    const s = defineService<object>('cpo-late-s');
    const entered = { c1: deferred(), c2: deferred() };
    const gates = { c1: deferred(), c2: deferred() };
    // alt 也提供 s：卸载 p 时 c2 靠 alt 仍站得住，不随 p 一起被定下
    const providerDef = (name: string) =>
      definePlugin({
        name,
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(s, {});
          lifecycle.use.onDispose(() => void trace.push(`${name} 清理`));
        },
      });
    const consumerDef = (name: 'c1' | 'c2') =>
      definePlugin({
        name: `cpo-late-${name}`,
        uses: { lifecycle, s },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(async () => {
            entered[name].resolve();
            await gates[name].promise;
            trace.push(`${name} 清理`);
          }),
      });
    const plugins = [providerDef('cpo-late-alt'), providerDef('cpo-late-p'), consumerDef('c1'), consumerDef('c2')];
    await Promise.all(plugins.map(definition => app.plugins.register(definition)));
    expect(app.plugins.getStatus().map(entry => entry.state)).toEqual(['active', 'active', 'active', 'active']);

    const unloads = [app.plugins.unload('cpo-late-c1')];
    await entered.c1.promise;
    unloads.push(app.plugins.unload('cpo-late-p'));
    expect(status('cpo-late-c2')?.state).toBe('active');
    expect(status('cpo-late-p')?.waitingFor).toEqual(['cpo-late-c1']);
    unloads.push(app.plugins.unload('cpo-late-c2'));
    expect(status('cpo-late-p')?.waitingFor?.sort()).toEqual(['cpo-late-c1', 'cpo-late-c2']);
    await entered.c2.promise;
    gates.c1.resolve();
    await unloads[0];
    expect(status('cpo-late-p')?.state).toBe('deactivating');
    expect(status('cpo-late-p')?.waitingFor).toEqual(['cpo-late-c2']);
    expect(trace).toEqual(['c1 清理']);
    gates.c2.resolve();
    await Promise.all(unloads);
    expect(trace).toEqual(['c1 清理', 'c2 清理', 'cpo-late-p 清理']);
    expect(knots).toEqual([]);
  });

  it('两个使用方 a、b 已被卸载、卡在清理里，卸载它们共同 required 的提供者 x：x 等两个都关完；随 x 被定下的 y 只被 a 挡着，a 关完它就开始关（规则 8、13、17）', async () => {
    const { app, trace, status } = world();
    const sx = defineService<object>('cpo-w-sx');
    const sy = defineService<object>('cpo-w-sy');
    const yCleaned = deferred();
    const x = definePlugin({
      name: 'cpo-w-x',
      uses: { provide, lifecycle },
      apply({ provide, lifecycle }) {
        provide.use(sx, {});
        lifecycle.use.onDispose(() => void trace.push('x 清理'));
      },
    });
    // y 用着 x 的服务，随 x 一起被定下要关；它自己的服务只有 a 在用
    const y = definePlugin({
      name: 'cpo-w-y',
      uses: { provide, lifecycle, sx },
      apply({ provide, lifecycle }) {
        provide.use(sy, {});
        lifecycle.use.onDispose(() => {
          trace.push('y 清理');
          yCleaned.resolve();
        });
      },
    });
    // a、b 的清理各停在自己那个还没放行的 Promise 上，x 的卸载落在这段时间里
    const started = { a: deferred(), b: deferred() };
    const gates = { a: deferred(), b: deferred() };
    const waiting = (name: 'a' | 'b', uses: { lifecycle: typeof lifecycle; sx: typeof sx; sy?: typeof sy }) =>
      definePlugin({
        name: `cpo-w-${name}`,
        uses,
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(async () => {
            started[name].resolve();
            await gates[name].promise;
            trace.push(`${name} 清理完`);
          }),
      });
    const plugins = [x, y, waiting('a', { lifecycle, sx, sy }), waiting('b', { lifecycle, sx })];
    await Promise.all(plugins.map(definition => app.plugins.register(definition)));
    const unloads = [app.plugins.unload('cpo-w-a'), app.plugins.unload('cpo-w-b')];
    await Promise.all([started.a.promise, started.b.promise]);
    unloads.push(app.plugins.unload('cpo-w-x'));
    expect(status('cpo-w-x')?.waitingFor?.sort()).toEqual(['cpo-w-a', 'cpo-w-b', 'cpo-w-y']);
    expect(status('cpo-w-y')?.waitingFor).toEqual(['cpo-w-a']);
    gates.a.resolve();
    await yCleaned.promise;
    expect(trace).toEqual(['a 清理完', 'y 清理']);
    expect(status('cpo-w-x')?.state).toBe('deactivating');
    gates.b.resolve();
    await Promise.all(unloads);
    expect(trace).toEqual(['a 清理完', 'y 清理', 'b 清理完', 'x 清理']);
  });

  it('同一次激活被两个管理动作一起定下要关：只关一次、关完起一次新实例，另一个动作做完时不动它（规则 6、15）', async () => {
    const { app, trace } = world();
    const sv = defineService<{ from: string }>('cpo-twice-sv');
    const gates = { c: deferred(), p: deferred() };
    const secondUp = deferred();
    let generation = 0;
    const p = definePlugin({
      name: 'cpo-twice-p',
      uses: { provide, lifecycle },
      apply({ provide, lifecycle }) {
        provide.use(sv, { from: 'p' });
        lifecycle.use.onDispose(() => gates.p.promise);
      },
    });
    const c = definePlugin({
      name: 'cpo-twice-c',
      uses: { lifecycle, sv },
      apply({ lifecycle }) {
        const mine = ++generation;
        trace.push(`c#${mine} 激活`);
        if (mine === 2) secondUp.resolve();
        lifecycle.use.onDispose(async () => {
          if (mine === 1) await gates.c.promise;
          trace.push(`c#${mine} 清理`);
        });
      },
    });
    await app.plugins.register(p);
    await app.plugins.register(c);
    // 重启 p 时 c 随它被定下要关；重启 c 的那一次定下的是同一次激活，等的是同一次关闭
    const reloading = [app.plugins.reload('cpo-twice-p'), app.plugins.reload('cpo-twice-c')];
    app.bind({ provide }).provide.use(sv, { from: 'root' });
    // c 关完：p 开始关、清理卡着；c 选到根的那一家，新实例起来
    gates.c.resolve();
    await secondUp.promise;
    expect(trace).toEqual(['c#1 激活', 'c#1 清理', 'c#2 激活']);
    gates.p.resolve();
    await Promise.all(reloading);
    expect(app.plugins.getPlugin('cpo-twice-c')?.state).toBe('active');
    expect(await app.plugins.disable('cpo-twice-c')).toBe(true);
    expect(trace).toEqual(['c#1 激活', 'c#1 清理', 'c#2 激活', 'c#2 清理']);
  });
});
