import { describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide } from '../../packages/kernel/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 关闭的先后只看 required：提供者等 required 它所发布服务的、也被定下要关的使用方关完才开始关。没有 required 关系的插件
// 之间不排先后，同时关：一个卡在清理里不挡另一个。

const stateOf = (app: Kernel, id: string) => app.plugins.getPlugin(id)?.state;
const waitingFor = (app: Kernel, id: string) =>
  app.plugins.getStatus().find(status => status.instanceId === id)?.waitingFor;

describe('停机：没有依赖关系的同时关', () => {
  it('A、B 互不依赖：两者的清理各等对方的清理开始，同时关才都关得完（规则 13）', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const entered = { A: deferred(), B: deferred() };
    const plugin = (name: 'A' | 'B', other: 'A' | 'B') =>
      definePlugin({
        name,
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(async () => {
            entered[name].resolve();
            await entered[other].promise;
          });
        },
      });
    await Promise.all([app.plugins.register(plugin('A', 'B')), app.plugins.register(plugin('B', 'A'))]);
    await app.stop();
    expect([stateOf(app, 'A'), stateOf(app, 'B')]).toEqual(['disposed', 'disposed']);
  });

  it('Q required P 的服务：Q 关完 P 才开始关，Q 卡住时不相干的 A、B 照样关完（规则 13、17）', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const sp = defineService<object>('so-p');
    const trail: string[] = [];
    const done = { A: deferred(), B: deferred() };
    const qEntered = deferred();
    const qGate = deferred();
    const cleanup = (name: string, then?: () => void) => () => {
      trail.push(`清理 ${name}`);
      then?.();
    };
    await Promise.all(
      [
        definePlugin({
          name: 'Q',
          uses: { lifecycle, sp },
          apply: ({ lifecycle }) =>
            void lifecycle.use.onDispose(async () => {
              qEntered.resolve();
              await qGate.promise;
              trail.push('清理 Q');
            }),
        }),
        definePlugin({
          name: 'P',
          uses: { lifecycle, provide },
          apply({ lifecycle, provide }) {
            provide.use(sp, {});
            lifecycle.use.onDispose(cleanup('P'));
          },
        }),
        definePlugin({
          name: 'A',
          uses: { lifecycle },
          apply: ({ lifecycle }) => void lifecycle.use.onDispose(cleanup('A', done.A.resolve)),
        }),
        definePlugin({
          name: 'B',
          uses: { lifecycle },
          apply: ({ lifecycle }) => void lifecycle.use.onDispose(cleanup('B', done.B.resolve)),
        }),
      ].map(definition => app.plugins.register(definition)),
    );
    await pluginsSettled(app);
    expect(app.plugins.getStatus().map(status => status.state)).toEqual(['active', 'active', 'active', 'active']);

    const stopping = app.stop();
    await Promise.all([qEntered.promise, done.A.promise, done.B.promise]);
    expect([...trail].sort()).toEqual(['清理 A', '清理 B']);
    expect(stateOf(app, 'P')).toBe('deactivating');
    expect(waitingFor(app, 'P')).toEqual(['Q']);
    qGate.resolve();
    await stopping;
    expect(trail.slice(2)).toEqual(['清理 Q', '清理 P']);
  });
});

// X 与谁都不相干；A、B 都 required P 的 s。A 的清理卡在 gate 上；B 的清理等 A 的清理开始后才做完：A、B 同时关才都关得完
describe('随提供者一起被定下要关的使用方：彼此不排先后（规则 8、13、17）', () => {
  const s = defineService<object>('so-batch-s');

  async function world() {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const trail: string[] = [];
    const aEntered = deferred();
    const aGate = deferred();
    const bDone = deferred();
    let withdraw!: () => void;
    const definitions = [
      definePlugin({
        name: 'X',
        uses: { lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => void trail.push('清理 X')),
      }),
      definePlugin({
        name: 'P',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          withdraw = provide.use(s, {});
          lifecycle.use.onDispose(() => void trail.push('清理 P'));
        },
      }),
      definePlugin({
        name: 'A',
        uses: { lifecycle, s },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(async () => {
            aEntered.resolve();
            await aGate.promise;
            trail.push('清理 A');
          }),
      }),
      definePlugin({
        name: 'B',
        uses: { lifecycle, s },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(async () => {
            await aEntered.promise;
            trail.push('清理 B');
            bDone.resolve();
          }),
      }),
    ];
    for (const definition of definitions) await app.plugins.register(definition);
    expect(app.plugins.getStatus().map(status => status.state)).toEqual(['active', 'active', 'active', 'active']);
    return { app, trail, withdraw: () => withdraw(), aEntered, aGate, bDone };
  }

  it('停用提供者 P：A、B 随它被定下要关、同时关；P 等两者都关完才开始关', async () => {
    const { app, trail, aEntered, aGate, bDone } = await world();
    const disabling = app.plugins.disable('P');
    await Promise.all([aEntered.promise, bDone.promise]);
    expect(trail).toEqual(['清理 B']);
    expect(stateOf(app, 'P')).toBe('deactivating');
    expect(waitingFor(app, 'P')).toContain('A');
    aGate.resolve();
    await disabling;
    expect(trail).toEqual(['清理 B', '清理 A', '清理 P']);
    await app.stop();
  });

  it('提供者自己撤回登记：A、B 被定下要关、同时关；P 照常在跑', async () => {
    const { app, trail, withdraw, aEntered, aGate, bDone } = await world();
    withdraw();
    await Promise.all([aEntered.promise, bDone.promise]);
    expect(trail).toEqual(['清理 B']);
    aGate.resolve();
    await pluginsSettled(app);
    expect(trail).toEqual(['清理 B', '清理 A']);
    expect(['X', 'P', 'A', 'B'].map(id => stateOf(app, id))).toEqual(['active', 'active', 'pending', 'pending']);
    await app.stop();
  });

  it('提供者刚撤回登记、还没轮到评估时停用无关的 X：站不住的 A、B 与 X 在同一个同步段里被定下要关，X 不等它们', async () => {
    const { app, trail, withdraw, aGate } = await world();
    withdraw();
    const disabling = app.plugins.disable('X');
    expect(['X', 'A', 'B'].map(id => stateOf(app, id))).toEqual(['deactivating', 'deactivating', 'deactivating']);
    await disabling;
    expect(trail).toContain('清理 X');
    expect(trail).not.toContain('清理 A');
    aGate.resolve();
    await pluginsSettled(app);
    expect([...trail].sort()).toEqual(['清理 A', '清理 B', '清理 X']);
    expect(['X', 'P', 'A', 'B'].map(id => stateOf(app, id))).toEqual(['disabled', 'active', 'pending', 'pending']);
    await app.stop();
  });
});
