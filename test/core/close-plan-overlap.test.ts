// 两张关闭计划交叠：后一张计划把前一张里正在关的消费者也排进图，只为等它关完。它在这张图里的收尾阶段是空的，
// 本计划的成员把它当提供者时连过去的边排不了任何先后，却会与真正有用的边凑成环，剪边时剪掉的正是有用的那条。
import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  optional,
  provide,
} from '../../packages/core/src/index.js';
import { deferred } from '../helpers/deferred.js';

/** 让出到下一个宏任务：此前排下的微任务（关闭计划里不等计时器的那些步骤）都已执行完毕 */
const macrotask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function world() {
  const trace: string[] = [];
  const cycles: string[] = [];
  const logger: Logger = {
    debug: (...a: unknown[]) => void (String(a[0]).includes('成环') && cycles.push(String(a[0]))),
    info() {},
    warn: (...a: unknown[]) => void (String(a[0]).includes('成环') && cycles.push(String(a[0]))),
    error() {},
    child: () => logger,
  };
  const app = new App({ logger });
  apps.push(app);
  return { app, trace, cycles };
}

describe('交叠的关闭计划', () => {
  it('required：消费者 c 正在别的计划里关，卸载它的提供者 p 时 p 等 c 关完才收尾', async () => {
    const { app, trace, cycles } = world();
    const sn = defineService<{ from: string }>('cpo-r-sn');
    const sm = defineService<{ from: string }>('cpo-r-sm');
    const sk = defineService<{ from: string }>('cpo-r-sk');
    // alt 与 c 都提供 sm，p 选中位次在前的 alt（cpo-alt 排在 cpo-c 前面）；c 只是没被选中的后备，但它对外提供 sm 让 p 的计划里多出一条连到 c 的边
    const alt = definePlugin({
      name: 'cpo-alt',
      provides: [sm],
      uses: { provide },
      apply: ({ provide }) => void provide.use(sm, { from: 'alt' }),
    });
    const p = definePlugin({
      name: 'cpo-p',
      provides: [sn],
      uses: { provide, lifecycle, sm },
      apply({ provide, lifecycle }) {
        provide.use(sn, { from: 'p' });
        lifecycle.use.onDispose(() => void trace.push('p 清理'));
      },
    });
    const c = definePlugin({
      name: 'cpo-c',
      provides: [sm, sk],
      uses: { provide, lifecycle, sn },
      apply({ provide, lifecycle, sn }) {
        provide.use(sm, { from: 'c' });
        provide.use(sk, { from: 'c' });
        lifecycle.use.onDrain(() => {
          let from = '无';
          try {
            from = sn.use.from;
          } catch {}
          trace.push(`c 收尾，sn 来自 ${from}`);
        });
      },
    });
    // d 的清理卡在闸门上：c 的计划里 c 要等 d 关完才收尾，p 的卸载落在这段时间里
    const dStarted = deferred();
    const dGate = deferred();
    const d = definePlugin({
      name: 'cpo-d',
      uses: { lifecycle, sk },
      apply: ({ lifecycle }) =>
        void lifecycle.use.onDispose(() => {
          dStarted.resolve();
          return dGate.promise;
        }),
    });
    await app.pluginAll([alt, p, c, d].map(definition => ({ definition })));
    await app.plugins.idle();
    expect(app.plugins.getStatus().map(s => s.state)).toEqual(['active', 'active', 'active', 'active']);
    cycles.length = 0;

    const first = app.plugins.unload('cpo-c');
    await dStarted.promise;
    const second = app.plugins.unload('cpo-p');
    await macrotask();
    dGate.resolve();
    await Promise.all([first, second]);
    expect(trace).toEqual(['c 收尾，sn 来自 p', 'p 清理']);
    expect(cycles).toEqual([]);
  });

  it('optional：消费者 k 正在别的计划里收尾，卸载它 optional 的提供者 m（m 也 optional 用着 k 提供的服务）时 m 等 k 关完才清理', async () => {
    const { app, trace, cycles } = world();
    const sk = defineService<{ from: string }>('cpo-o-sk');
    const sm = defineService<{ from: string }>('cpo-o-sm');
    // k 的收尾卡在闸门上，m 的卸载落在这段时间里
    const kStarted = deferred();
    const kGate = deferred();
    const alt = definePlugin({
      name: 'cpo-alt',
      provides: [sk],
      uses: { provide },
      apply: ({ provide }) => void provide.use(sk, { from: 'alt' }),
    });
    const m = definePlugin({
      name: 'cpo-m',
      provides: [sm],
      uses: { provide, lifecycle, sk: optional(sk) },
      apply({ provide, lifecycle }) {
        provide.use(sm, { from: 'm' });
        lifecycle.use.onDispose(() => void trace.push('m 清理'));
      },
    });
    const k = definePlugin({
      name: 'cpo-k',
      provides: [sk],
      uses: { provide, lifecycle, sm: optional(sm) },
      apply({ provide, lifecycle, sm }) {
        provide.use(sk, { from: 'k' });
        lifecycle.use.onDrain(async () => {
          kStarted.resolve();
          await kGate.promise;
          trace.push(`k 收尾结束，sm ${sm.present ? '在' : '不在'}`);
        });
      },
    });
    await app.pluginAll([alt, m, k].map(definition => ({ definition })));
    await app.plugins.idle();
    expect(app.plugins.getStatus().map(s => s.state)).toEqual(['active', 'active', 'active']);
    cycles.length = 0;

    const first = app.plugins.unload('cpo-k');
    await kStarted.promise;
    const second = app.plugins.unload('cpo-m');
    await macrotask();
    kGate.resolve();
    await Promise.all([first, second]);
    expect(trace).toEqual(['k 收尾结束，sm 在', 'm 清理']);
    expect(cycles).toEqual([]);
  });

  it('两个消费者 a、b 都还在别的计划里收尾，卸载它们共同的提供者 x：x 等两个都关完；只被 a 挡着的 y 在 a 关完后就收尾，不等登记在后的 b', async () => {
    const { app, trace } = world();
    const sx = defineService<object>('cpo-w-sx');
    const sy = defineService<object>('cpo-w-sy');
    const x = definePlugin({
      name: 'cpo-w-x',
      provides: [sx],
      uses: { provide, lifecycle },
      apply({ provide, lifecycle }) {
        provide.use(sx, {});
        lifecycle.use.onDrain(() => void trace.push('x 收尾'));
      },
    });
    // y 用着 x 的服务，随 x 一起卸载；它自己的服务只有 a 在用
    const y = definePlugin({
      name: 'cpo-w-y',
      provides: [sy],
      uses: { provide, lifecycle, sx },
      apply({ provide, lifecycle }) {
        provide.use(sy, {});
        lifecycle.use.onDrain(() => void trace.push('y 收尾'));
      },
    });
    // a、b 的收尾各卡在自己的闸门上，x 的卸载落在这段时间里
    const started = { a: deferred(), b: deferred() };
    const gates = { a: deferred(), b: deferred() };
    const waiting = (name: 'a' | 'b', uses: { lifecycle: typeof lifecycle; sx: typeof sx; sy?: typeof sy }) =>
      definePlugin({
        name: `cpo-w-${name}`,
        uses,
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDrain(async () => {
            started[name].resolve();
            await gates[name].promise;
            trace.push(`${name} 收尾完`);
          }),
      });
    const plugins = [x, y, waiting('a', { lifecycle, sx, sy }), waiting('b', { lifecycle, sx })];
    await app.pluginAll(plugins.map(definition => ({ definition })));
    await app.plugins.idle();
    const unloads = [app.plugins.unload('cpo-w-a'), app.plugins.unload('cpo-w-b')];
    await Promise.all([started.a.promise, started.b.promise]);
    unloads.push(app.plugins.unload('cpo-w-x'));
    await macrotask();
    gates.a.resolve();
    await macrotask();
    await macrotask();
    expect(trace).toEqual(['a 收尾完', 'y 收尾']);
    gates.b.resolve();
    await Promise.all(unloads);
    expect(trace).toEqual(['a 收尾完', 'y 收尾', 'b 收尾完', 'x 收尾']);
  });

  it('两个管理动作的批里记着同一个激活：先返回的清掉引用、新实例起来之后，后返回的不动新实例', async () => {
    const { app, trace } = world();
    const sv = defineService<{ from: string }>('cpo-twice-sv');
    const gates = { c: deferred(), p: deferred(), z: deferred() };
    const entered = deferred();
    let generation = 0;
    const p = definePlugin({
      name: 'cpo-twice-p',
      provides: [sv],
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
        lifecycle.use.onDispose(async () => {
          if (mine === 1) await gates.c.promise;
          trace.push(`c#${mine} 清理`);
        });
      },
    });
    // z 的初始化卡着：这次重算一直在途，管理动作的拆卸期间由它接着激活
    const z = definePlugin({
      name: 'cpo-twice-z',
      async apply() {
        entered.resolve();
        await gates.z.promise;
      },
    });
    await app.plugin(p);
    await app.plugin(c);
    void app.plugin(z);
    await entered.promise;
    // 重启 p 的那一批是 p 与站不住的 c；重启 c 的那一批只有 c，等的是同一次关闭
    const bouncing = [app.plugins.bounce('cpo-twice-p'), app.plugins.bounce('cpo-twice-c')];
    app.bind({ provide }).provide.use(sv, { from: 'root' });
    // c 关完：重启 c 的那一批先返回、清掉引用；p 撤了登记，清理还卡着
    gates.c.resolve();
    await macrotask();
    // 在途的重算接着走：c 选到根的那一家，新实例起来
    gates.z.resolve();
    await macrotask();
    expect(trace).toEqual(['c#1 激活', 'c#1 清理', 'c#2 激活']);
    // 重启 p 的那一批这时才返回：它记着的是 c 的旧激活
    gates.p.resolve();
    await Promise.all(bouncing);
    await app.plugins.idle();
    expect(await app.plugins.disable('cpo-twice-c')).toBe(true);
    expect(trace).toEqual(['c#1 激活', 'c#1 清理', 'c#2 激活', 'c#2 清理']);
  });
});
