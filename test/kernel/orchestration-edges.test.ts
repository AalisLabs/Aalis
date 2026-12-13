import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  definePlugin,
  defineService,
  type Kernel,
  lifecycle,
  optional,
  type PluginDefinition,
  provide,
} from '../../packages/kernel/src/index.js';
import { Resources } from '../../packages/kernel/src/resources/resources.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { knotIds } from '../helpers/knot-ids.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// 编排层的边缘路径：required 真环、关闭先后里 required 与 optional 混成的环、
// 管理动作的幂等早退、卸载在途时的 join、注册期与激活期的非 Error 抛出值、评估的合并。
// ════════════════════════════════════════════════════════════

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

type Level = 'debug' | 'info' | 'warn' | 'error';

function world() {
  const lines: Array<{ level: Level; text: string }> = [];
  const record =
    (level: Level) =>
    (...args: unknown[]) =>
      void lines.push({ level, text: args.map(String).join(' ') });
  const logger: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => logger,
  };
  const app = createInspectableKernel({ report: reportTo(logger) });
  apps.push(app);
  const at = (level?: Level) => lines.filter(line => !level || line.level === level).map(line => line.text);
  return { app, at, host: app.bind({ provide }).provide };
}

const stateOf = (app: Kernel, id: string) => app.plugins.getPlugin(id)?.state;

describe('required 真环（规则 5、6）', () => {
  it('互为 required、没有别的提供者：环内谁也起不来，环外的照常激活；有第三方同时提供两项后两者都起来', async () => {
    const w = world();
    const a = defineService<object>('zz-oe-cyc-a');
    const b = defineService<object>('zz-oe-cyc-b');
    const applied: string[] = [];
    await w.app.plugins.register(definePlugin({ name: 'outside', apply: () => void applied.push('outside') }));
    await w.app.plugins.register(
      definePlugin({
        name: 'cyc-a',
        uses: { b, provide },
        apply({ provide }) {
          applied.push('cyc-a');
          provide.use(a, {});
        },
      }),
    );
    await w.app.plugins.register(
      definePlugin({
        name: 'cyc-b',
        uses: { a, provide },
        apply({ provide }) {
          applied.push('cyc-b');
          provide.use(b, {});
        },
      }),
    );
    expect(w.app.plugins.getStatus().map(p => [p.instanceId, p.state])).toEqual([
      ['outside', 'active'],
      ['cyc-a', 'pending'],
      ['cyc-b', 'pending'],
    ]);

    // 后注册的 seed 同时补上两项：环内两者随后起来
    await w.app.plugins.register(
      definePlugin({
        name: 'seed',
        uses: { provide },
        apply({ provide }) {
          applied.push('seed');
          provide.use(a, {});
          provide.use(b, {});
        },
      }),
    );
    await pluginsSettled(w.app);
    expect(applied.slice(0, 2)).toEqual(['outside', 'seed']);
    expect(applied.slice(2).sort()).toEqual(['cyc-a', 'cyc-b']);
    expect(stateOf(w.app, 'cyc-a')).toBe('active');
    expect(stateOf(w.app, 'cyc-b')).toBe('active');
  });
});

describe('关闭先后：required 与 optional 混成的环（规则 13）', () => {
  it('只把 required 互相等的几个合成一组、记一条 warn，只靠 optional 连上的不算；这一组等组外 required 它的先关完，它 required 的提供者等这一组关完', async () => {
    const w = world();
    const s = defineService<object>('zz-oe-mix-s');
    const t = defineService<object>('zz-oe-mix-t');
    const x = defineService<object>('zz-oe-mix-x');
    const trail: string[] = [];
    const closes = (name: string) => () => void trail.push(name);
    await w.app.plugins.register(
      definePlugin({
        name: 'seed',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(s, {});
          lifecycle.use.onDispose(closes('seed'));
        },
      }),
    );
    // y required s、optional 用 x 的服务；x required y 的 t：x 与 y 之间只有一边是 required
    await w.app.plugins.register(
      definePlugin({
        name: 'y',
        uses: { s, xs: optional(x), provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(t, {});
          lifecycle.use.onDispose(closes('y'));
        },
      }),
    );
    await w.app.plugins.register(
      definePlugin({
        name: 'x',
        uses: { t, provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(x, {});
          lifecycle.use.onDispose(closes('x'));
        },
      }),
    );
    // w required t，又以更高优先级提供 s：y 与 w 互相 required
    await w.app.plugins.register(
      definePlugin({
        name: 'w',
        uses: { t, provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(s, {}, { priority: 10 });
          lifecycle.use.onDispose(closes('w'));
        },
      }),
    );
    expect(w.app.plugins.getStatus().every(p => p.state === 'active')).toBe(true);

    await w.app.stop();
    const knots = w.at().filter(line => line.includes('互相等'));
    expect(knots).toHaveLength(1);
    expect(w.at('warn')).toContain(knots[0]);
    expect(knotIds(knots[0])).toEqual(['w', 'y']);
    expect(trail[0]).toBe('x');
    expect(trail.slice(1, 3).sort()).toEqual(['w', 'y']);
    expect(trail.slice(3)).toEqual(['seed']);
  });
});

describe('管理动作的幂等早退（规则 15）', () => {
  it('已启用再 enable、已禁用再 disable：照样交回兑现 true 的 Promise，不重跑激活也不重复登记', async () => {
    const w = world();
    let applies = 0;
    await w.app.plugins.register(definePlugin({ name: 'steady', apply: () => void applies++ }));
    expect(stateOf(w.app, 'steady')).toBe('active');

    await expect(w.app.plugins.enable('steady')).resolves.toBe(true);
    await pluginsSettled(w.app);
    expect(stateOf(w.app, 'steady')).toBe('active');
    expect(applies).toBe(1);
    expect(w.at('info').filter(x => x.includes('插件已启用'))).toEqual([]);

    expect(await w.app.plugins.disable('steady')).toBe(true);
    await expect(w.app.plugins.disable('steady')).resolves.toBe(true);
    expect(stateOf(w.app, 'steady')).toBe('disabled');
    expect(w.at('info').filter(x => x.includes('插件已禁用'))).toEqual(['插件已禁用: steady']);
  });
});

describe('卸载在途时再 unload（规则 15）', () => {
  it('再来的 unload 等在途的那一次关完：返回时条目已离开注册表，可立即重新注册；清理已经在跑时才来的同样等', async () => {
    const w = world();
    const entered = deferred();
    const gate = deferred();
    const stale = definePlugin({
      name: 'waiting',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(async () => {
          entered.resolve();
          await gate.promise;
        });
      },
    });
    const fresh = definePlugin({ name: 'waiting', apply() {} });
    await w.app.plugins.register(stale);
    expect(stateOf(w.app, 'waiting')).toBe('active');

    const first = w.app.plugins.unload('waiting');
    // 第一次已把它定下要关、还没关完：第二次走 join 分支
    expect(stateOf(w.app, 'waiting')).toBe('deactivating');
    let reRegister: Promise<boolean> | undefined;
    const second = accepted(w.app.plugins.unload('waiting')).then(ok => {
      // 第二次返回的那一刻：旧条目已摘除，同名立即可注册
      reRegister = accepted(w.app.plugins.register(fresh));
      return ok;
    });
    await entered.promise;
    expect(stateOf(w.app, 'waiting')).toBe('deactivating');
    let late = false;
    const third = accepted(w.app.plugins.unload('waiting')).then(ok => {
      late = true;
      return ok;
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(late).toBe(false);
    gate.resolve();
    expect(await second).toBe(true);
    expect(await reRegister).toBe(true);
    expect(await first).toBe(true);
    expect(await third).toBe(true);
    expect(w.app.plugins.getPlugin('waiting')?.definition).toBe(fresh);
    expect(stateOf(w.app, 'waiting')).toBe('active');
  });

  it('被卸载的登记没有激活，同一批被拿下的插件在取消信号的监听里再 unload 它：返回 true，返回时条目已离开注册表', async () => {
    const w = world();
    const service = defineService<object>('zz-oe-join-s');
    const withdraw = w.host.use(service, {});
    await w.app.plugins.register(definePlugin({ name: 'idle', apply() {} }), undefined, { disabled: true });
    let again: Promise<boolean> | undefined;
    let left: unknown = 'not yet';
    void w.app.plugins.register(
      definePlugin({
        name: 'starting',
        uses: { service, lifecycle },
        apply: ({ lifecycle }) =>
          new Promise<void>(resolve => {
            lifecycle.use.signal.addEventListener('abort', () => {
              again = accepted(w.app.plugins.unload('idle')).then(ok => {
                left = stateOf(w.app, 'idle');
                return ok;
              });
              resolve();
            });
          }),
      }),
    );
    await macrotask();
    expect(stateOf(w.app, 'starting')).toBe('activating');
    // 提供者自行撤回、还没评估：卸载 idle 的那一批把站不住的 starting 一起拿下，它的监听在定下的同步段里重入。
    // 这时 idle 还在注册表里、标着卸载在途，而它没有激活可等
    withdraw();
    expect(await w.app.plugins.unload('idle')).toBe(true);
    expect(await again).toBe(true);
    expect(left).toBeUndefined();
  });
});

describe('非 Error 抛出值的文案', () => {
  it('注册期校验以非 Error 值抛出：记 error、带上抛出的值，并拒绝注册（规则 15）', async () => {
    const w = world();
    const definition = {
      name: 'odd-def',
      get uses(): never {
        throw 'uses 读取失败';
      },
      apply() {},
    } as unknown as PluginDefinition;
    expect(w.app.plugins.register(definition)).toBe(false);
    await macrotask(); // 管理器的日志推迟一个微任务交给宿主
    expect(w.at('error')).toContain('插件的定义或登记选项无效，拒绝注册: uses 读取失败');
    expect(w.app.plugins.getPlugin('odd-def')).toBeUndefined();
  });

  it('apply 以非 Error 值拒绝：失败的那一刻 failure 就是抛出的原值，回滚关的期间是 deactivating，关完是 error（规则 7、17）', async () => {
    const w = world();
    const gate = deferred();
    await w.app.plugins.register(
      definePlugin({
        name: 'odd-apply',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => gate.promise);
          return Promise.reject(404);
        },
      }),
    );
    const status = () => w.app.plugins.getStatus().find(p => p.instanceId === 'odd-apply');
    expect(status()).toMatchObject({ state: 'deactivating', failure: 404 });
    gate.resolve();
    await pluginsSettled(w.app);
    expect(status()).toMatchObject({ state: 'error', failure: 404 });
    expect(w.at('error')).toContain('插件 "odd-apply" 激活失败: 404');
  });
});

describe('评估的合并', () => {
  it('同一个同步段里的两次登记并进一次评估：做完只通知订阅方一次', async () => {
    const { app } = world();
    const svc = defineService<object>('t:edges:merged');
    await pluginsSettled(app);
    // 每次评估做完逐个 poke 订阅方：数 poke 的次数就是评估的次数
    let evaluations = 0;
    const watch = Resources.prototype.watch;
    const counting = vi.spyOn(Resources.prototype, 'watch').mockImplementation(function (
      this: Resources,
      what,
      source,
      fn,
    ) {
      return watch.call(
        this,
        what,
        poke =>
          source(() => {
            evaluations++;
            poke();
          }),
        fn,
      );
    });
    app.plugins.watch(() => {});
    counting.mockRestore();
    // 两条登记都缺 svc、不起激活：评估只由这两次登记请求
    void app.plugins.register(definePlugin({ name: 'first', uses: { svc }, apply() {} }));
    void app.plugins.register(definePlugin({ name: 'second', uses: { svc }, apply() {} }));
    await pluginsSettled(app);
    expect([stateOf(app, 'first'), stateOf(app, 'second')]).toEqual(['pending', 'pending']);
    expect(evaluations).toBe(1);
  });
});
