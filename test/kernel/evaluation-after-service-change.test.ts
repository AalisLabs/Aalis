import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide, services } from '../../packages/kernel/src/index.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 服务变更当场不处理：评估在之后做，看的是那时的现态。
// - 登记的返回时机不取决于调用方看不见的状态：应用刚建好、宿主刚登记或撤回服务、刚改偏好之后，在同一个同步段里或隔几个微任务登记，
//   返回时激活都已完成。
// - 同一个同步段里的多次变更只看最后的状态：服务下线又上线，必需它的插件不拆；连着几次变更，订阅方只收到一次通知。

const dep = defineService<{ v: number }>('rk:dep');
const spare = defineService<object>('rk:spare');

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function makeApp(): Kernel {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  return app;
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const states = (app: Kernel): string[] => app.plugins.getStatus().map(item => `${item.instanceId}=${item.state}`);
/** 初始化跨一个宏任务的插件：登记若不等它落定就返回，这时它还在激活中 */
const slow = (name: string, uses = {}) =>
  definePlugin({ name, uses, apply: () => new Promise<void>(resolve => setTimeout(resolve, 5)) });
/** 隔 hops 个微任务再调 fn；0 即同一个同步段 */
function hopsLater<T>(hops: number, fn: () => T): T | Promise<T> {
  if (hops === 0) return fn();
  let chain = Promise.resolve();
  for (let i = 1; i < hops; i++) chain = chain.then(() => {});
  return chain.then(fn);
}

describe('登记的返回时机不取决于看不见的内部状态（规则 15）', () => {
  const HOPS = [0, 1, 2, 3];

  it.each(HOPS)('应用刚建好，隔 %i 个微任务登记：返回时已激活', async hops => {
    const app = makeApp();
    await hopsLater(hops, () => app.plugins.register(slow('rk-first')));
    expect(states(app)).toEqual(['rk-first=active']);
  });

  it.each(HOPS)('宿主刚登记一项服务，隔 %i 个微任务登记必需它的插件：返回时已激活', async hops => {
    const app = makeApp();
    await pluginsSettled(app);
    app.bind({ provide }).provide.use(dep, { v: 1 });
    await hopsLater(hops, () => app.plugins.register(slow('rk-consumer', { dep })));
    expect(states(app)).toEqual(['rk-consumer=active']);
  });

  it.each(HOPS)('宿主刚撤回一项没人用的服务，隔 %i 个微任务登记：返回时已激活', async hops => {
    const app = makeApp();
    const off = app.bind({ provide }).provide.use(spare, {});
    await pluginsSettled(app);
    off();
    await hopsLater(hops, () => app.plugins.register(slow('rk-late')));
    expect(states(app)).toEqual(['rk-late=active']);
  });

  it.each(HOPS)('刚改过偏好，隔 %i 个微任务登记：返回时已激活', async hops => {
    const app = makeApp();
    const host = app.bind({ provide, services });
    host.provide.use(dep, { v: 1 });
    await pluginsSettled(app);
    host.services.use.prefer(dep, 'elsewhere');
    await hopsLater(hops, () => app.plugins.register(slow('rk-consumer', { dep })));
    expect(states(app)).toEqual(['rk-consumer=active']);
  });

  it('刚建好的应用上在同一个同步段里连着登记几个：返回时全部已激活', async () => {
    const app = makeApp();
    await Promise.all(['a', 'b', 'c'].map(name => app.plugins.register(slow(`rk-${name}`))));
    expect(states(app)).toEqual(['rk-a=active', 'rk-b=active', 'rk-c=active']);
  });
});

describe('服务变更之后的评估', () => {
  it('同一个同步段里必需的服务下线又上线：依赖它的插件不拆（规则 8）', async () => {
    const app = makeApp();
    const host = app.bind({ provide });
    const off = host.provide.use(dep, { v: 1 });
    let applies = 0;
    const disposes: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'rk-steady',
        uses: { dep, lifecycle },
        apply({ lifecycle }) {
          applies++;
          lifecycle.use.onDispose(() => void disposes.push('dispose'));
        },
      }),
    );
    off();
    host.provide.use(dep, { v: 2 });
    await pluginsSettled(app);
    expect([applies, disposes, states(app)]).toEqual([1, [], ['rk-steady=active']]);
  });

  it('同一个同步段里连着几次服务变更：只通知一次（规则 18）', async () => {
    const app = makeApp();
    const host = app.bind({ provide });
    host.provide.use(dep, { v: 1 });
    await app.plugins.register(definePlugin({ name: 'rk-needs', uses: { dep }, apply() {} }));
    let notified = 0;
    app.plugins.watch(() => void notified++);
    const burst = async (times: number): Promise<number> => {
      notified = 0;
      for (let i = 0; i < times; i++) host.provide.use(spare, {}, { entryId: `spare-${times}-${i}` });
      await pluginsSettled(app);
      await tick();
      return notified;
    };
    expect(await burst(1)).toBe(1);
    expect(await burst(3)).toBe(1);
  });
});

describe('服务变更之后紧接着停机（规则 8、16、17）', () => {
  it('必需的服务下线后在同一个同步段里停机：依赖方随停机关掉，清理只跑一次', async () => {
    const app = makeApp();
    const off = app.bind({ provide }).provide.use(dep, { v: 1 });
    const disposes: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'rk-dependent',
        uses: { dep, lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => void disposes.push('dispose')),
      }),
    );
    off();
    await app.stop();
    expect([disposes, app.plugins.getPlugin('rk-dependent')?.state]).toEqual([['dispose'], 'disposed']);
  });
});
