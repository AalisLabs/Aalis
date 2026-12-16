import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  pluginsService,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// 插件各自启动：一条登记只看自己的条件，条件成立就起，互不相干的同时初始化；每个管理动作只等自己这一件。
// ════════════════════════════════════════════════════════════

interface Callable {
  call(): string;
}
const S = defineService<Callable>('concurrent-start:s');
const T = defineService<Callable>('concurrent-start:t');

const apps: Kernel[] = [];
const gates: Array<{ resolve(): void }> = [];
function world() {
  const app = new Kernel({ report: reportTo(quiet) });
  apps.push(app);
  return app;
}
const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
/** 一个可从外部放行的 Promise：用例结束时放行，卡着的初始化与清理才收得了尾 */
function gate() {
  const made = deferred();
  gates.push(made);
  return made;
}
/** 让出一轮宏任务：只绕微任务的工作在这之前都已做完 */
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const state = (app: Kernel, id: string) => app.plugins.getPlugin(id)?.state;
const states = (app: Kernel, ...ids: string[]) => ids.map(id => `${id}:${state(app, id)}`).join(' ');

afterEach(async () => {
  for (const made of gates.splice(0)) made.resolve();
  for (const app of apps.splice(0)) await app.stop();
});

describe('插件各自启动', () => {
  it('互不相干的同时初始化：一个不返回，别的照常起来，登记只等自己这一件（规则 6、15）', async () => {
    const app = world();
    const hold = gate();
    void app.plugins.register(definePlugin({ name: 'stuck', apply: () => hold.promise }));
    expect(await app.plugins.register(definePlugin({ name: 'free', apply() {} }))).toBe(true);
    expect(states(app, 'stuck', 'free')).toBe('stuck:activating free:active');
  });

  it('一个卡住只挡住必需它的；它起来之后必需方跟着起（规则 6、15）', async () => {
    const app = world();
    const hold = gate();
    void app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide },
        async apply({ provide }) {
          await hold.promise;
          provide.use(S, { call: () => 'provider' });
        },
      }),
    );
    // 条件没成立的登记不等：当场返回
    expect(await app.plugins.register(definePlugin({ name: 'needs', uses: { s: S }, apply() {} }))).toBe(true);
    await app.plugins.register(definePlugin({ name: 'free', apply() {} }));
    expect(states(app, 'provider', 'needs', 'free')).toBe('provider:activating needs:pending free:active');
    hold.resolve();
    await pluginsSettled(app);
    expect(states(app, 'provider', 'needs')).toBe('provider:active needs:active');
  });

  it('必需两个服务：哪个先到都只在两个都有人提供时起；等着后一个时前一个被撤回，后一个来了也不起（规则 5、6、8）', async () => {
    const app = world();
    const host = app.bind({ provide });
    let applied = 0;
    void app.plugins.register(definePlugin({ name: 'needs-both', uses: { s: S, t: T }, apply: () => void applied++ }));
    // 后声明的先到：还缺先声明的那个
    let offT = host.provide.use(T, { call: () => 'host' });
    await turn();
    expect(state(app, 'needs-both')).toBe('pending');
    let offS = host.provide.use(S, { call: () => 'host' });
    await turn();
    expect([state(app, 'needs-both'), applied]).toEqual(['active', 1]);
    // 后一个撤回，退回等待；等着它的时候前一个也撤回：后一个回来了不起，前一个也回来才起
    offT();
    await turn();
    expect(state(app, 'needs-both')).toBe('pending');
    offS();
    offT = host.provide.use(T, { call: () => 'host' });
    await turn();
    expect([state(app, 'needs-both'), applied]).toEqual(['pending', 1]);
    offS = host.provide.use(S, { call: () => 'host' });
    await turn();
    expect([state(app, 'needs-both'), applied]).toEqual(['active', 2]);
    offS();
    offT();
  });

  it('等着服务时被停用：服务来了不起；启用时还缺服务的接着等，服务来了才起（规则 6、15）', async () => {
    const app = world();
    const host = app.bind({ provide });
    let applied = 0;
    void app.plugins.register(definePlugin({ name: 'waits', uses: { s: S }, apply: () => void applied++ }));
    await turn();
    await app.plugins.disable('waits');
    let off = host.provide.use(S, { call: () => 'host' });
    await turn();
    expect([state(app, 'waits'), applied]).toEqual(['disabled', 0]);
    off();
    await app.plugins.enable('waits');
    await turn();
    expect([state(app, 'waits'), applied]).toEqual(['pending', 0]);
    off = host.provide.use(S, { call: () => 'host' });
    await turn();
    expect([state(app, 'waits'), applied]).toEqual(['active', 1]);
    off();
  });

  it('服务一发布就算有人提供：提供方还在初始化，必需方已经起来（规则 6）', async () => {
    const app = world();
    const hold = gate();
    let seen: string | undefined;
    void app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide },
        apply({ provide }) {
          provide.use(S, { call: () => 'provider' });
          return hold.promise;
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'needs',
        uses: { s: S },
        apply({ s }) {
          seen = s.use.call();
        },
      }),
    );
    expect(states(app, 'provider', 'needs')).toBe('provider:activating needs:active');
    expect(seen).toBe('provider');
  });

  it('提供方发布之后初始化失败：靠它起来的先关完，它才回滚；必需方回到等待、不记失败（规则 7、8、13、15、17）', async () => {
    const app = world();
    const hold = gate();
    const rolledBack = gate();
    const needsClosing = gate();
    const order: string[] = [];
    const providing = app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide, lifecycle },
        async apply({ provide, lifecycle }) {
          lifecycle.use.onDispose(() => {
            order.push('provider');
            rolledBack.resolve();
          });
          provide.use(S, { call: () => 'provider' });
          await hold.promise;
          throw new Error('初始化失败');
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'needs',
        uses: { s: S, lifecycle },
        apply({ s, lifecycle }) {
          // 清理时提供方的条目还在：它等 needs 关完才回滚
          lifecycle.use.onDispose(async () => {
            await needsClosing.promise;
            order.push(`needs(${s.use.call()})`);
          });
        },
      }),
    );
    expect(state(app, 'needs')).toBe('active');
    hold.resolve();
    // 登记在结局定下时返回：这时两个都已被定下要关，失败当场记下；提供方在等 needs 关完
    await providing;
    expect(states(app, 'provider', 'needs')).toBe('provider:deactivating needs:deactivating');
    expect(String(app.plugins.getPlugin('provider')?.failure)).toMatch(/初始化失败/);
    expect(app.plugins.getStatus().find(entry => entry.instanceId === 'provider')?.waitingFor).toEqual(['needs']);
    needsClosing.resolve();
    await rolledBack.promise;
    expect(order).toEqual(['needs(provider)', 'provider']);
    await pluginsSettled(app);
    expect(states(app, 'provider', 'needs')).toBe('provider:error needs:pending');
  });

  it('登记不等失败的回滚关完：在自己的 apply 里等着这次登记的插件被同一批拿下时，不互等（规则 7、8、15）', async () => {
    const app = world();
    const host = app.bind({ provide });
    const offS = host.provide.use(S, { call: () => 'host' });
    const hold = gate();
    const failing = definePlugin({
      name: 'failing',
      uses: { provide },
      async apply({ provide }) {
        provide.use(T, { call: () => 'failing' });
        await hold.promise;
        throw new Error('初始化失败');
      },
    });
    // waiter 必需 S，在 apply 里等 failing 的登记返回
    const waiting = app.plugins.register(
      definePlugin({
        name: 'waiter',
        uses: { s: S, plugins: pluginsService },
        apply: ({ plugins }) => accepted(plugins.use.register(failing)).then(() => undefined),
      }),
    );
    // bridge 必需 failing 发布的 T、发布 S：宿主撤回 S 之后，waiter 只靠它站着
    void app.plugins.register(
      definePlugin({
        name: 'bridge',
        uses: { t: T, provide },
        apply: ({ provide }) => void provide.use(S, { call: () => 'bridge' }),
      }),
    );
    await turn();
    expect(states(app, 'failing', 'bridge', 'waiter')).toBe('failing:activating bridge:active waiter:activating');
    offS();
    await turn();
    expect(state(app, 'waiter')).toBe('activating');
    // failing 失败：bridge 与 waiter 随它同一批被拿下，waiter 先关；它的 apply 要等到登记返回才落定
    hold.resolve();
    await waiting;
    await turn();
    expect(states(app, 'failing', 'bridge', 'waiter')).toBe('failing:error bridge:pending waiter:pending');
  });

  it('初始化途中必需的服务被提供者自行撤回：随后的评估定下要关、取消信号断开；初始化返回、关完之后回到等待，服务已回来就再起（规则 2、3、6、8、17）', async () => {
    const app = world();
    const host = app.bind({ provide });
    let off = host.provide.use(T, { call: () => 'host' });
    const signals: AbortSignal[] = [];
    const hold = gate();
    const entered = deferred();
    void app.plugins.register(
      definePlugin({
        name: 'needs',
        uses: { t: T, lifecycle },
        async apply({ lifecycle }) {
          signals.push(lifecycle.use.signal);
          if (signals.length > 1) return;
          entered.resolve();
          await hold.promise;
        },
      }),
    );
    await entered.promise;
    expect(state(app, 'needs')).toBe('activating');
    const aborted = new Promise(resolve => signals[0].addEventListener('abort', resolve));
    off();
    await aborted;
    // 关要等初始化落定：这期间显示正在关
    expect(state(app, 'needs')).toBe('deactivating');
    // 旧的那一次还没关完（初始化没返回），服务回来也不起新的。初始化卡着，等不到「没有正在关的插件」：只让出一轮宏任务
    off = host.provide.use(T, { call: () => 'host' });
    await turn();
    expect(signals).toHaveLength(1);
    expect(state(app, 'needs')).toBe('deactivating');
    hold.resolve();
    await pluginsSettled(app);
    expect(state(app, 'needs')).toBe('active');
    expect(signals).toHaveLength(2);
    off();
  });

  it('还在初始化就被停用：等它的登记随之返回，插件的 abort 监听里调了 stopImmediatePropagation 也一样（规则 15、17）', async () => {
    const app = world();
    const hold = gate();
    let returned = false;
    const registering = app.plugins.register(
      definePlugin({
        name: 'held',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.signal.addEventListener('abort', event => event.stopImmediatePropagation());
          return hold.promise;
        },
      }),
    );
    void accepted(registering).then(() => {
      returned = true;
    });
    await turn();
    expect([state(app, 'held'), returned]).toEqual(['activating', false]);
    const disabling = app.plugins.disable('held');
    expect(await Promise.race([registering, turn().then(() => 'still waiting')])).toBe(true);
    // 关要等初始化落定：初始化还卡着，这期间显示正在关
    expect(state(app, 'held')).toBe('deactivating');
    hold.resolve();
    await disabling;
    expect(state(app, 'held')).toBe('disabled');
  });

  it('同一批被拿下的各自关完各自放开：已经关完的不等同批里还在清理的，条件成立就再起（规则 6、8、13）', async () => {
    const app = world();
    const host = app.bind({ provide });
    let off = host.provide.use(T, { call: () => 'host' });
    const hold = gate();
    let quick = 0;
    // 彼此没有依赖的同时关：quick 关完就放开，slow-close 的清理卡着
    await app.plugins.register(
      definePlugin({
        name: 'slow-close',
        uses: { t: T, lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => hold.promise),
      }),
    );
    await app.plugins.register(definePlugin({ name: 'quick', uses: { t: T }, apply: () => void quick++ }));
    off();
    await turn();
    expect(states(app, 'quick', 'slow-close')).toBe('quick:pending slow-close:deactivating');
    off = host.provide.use(T, { call: () => 'host' });
    await turn();
    // slow-close 的旧激活还没关完，不起新的；quick 不受它拖累
    expect(states(app, 'quick', 'slow-close')).toBe('quick:active slow-close:deactivating');
    expect(quick).toBe(2);
    hold.resolve();
    await pluginsSettled(app);
    expect(state(app, 'slow-close')).toBe('active');
    off();
  });

  it('同批被拿下的一个在取消信号的监听里放回服务、并重启另一个：另一个关完后只起一次，登记记的是新的那次激活（规则 6、15）', async () => {
    const app = world();
    const host = app.bind({ provide });
    let off = host.provide.use(T, { call: () => 'host' });
    let running = 0;
    let armed = false;
    // first 与 again 彼此没有依赖，同时关。first 开始关、取消信号断开的那一刻服务回来（排上一次评估），again 又被要求重启：
    // 这时 again 的旧激活还在关。重启并进这一次关闭，旧激活关完才起新的，只起一次
    await app.plugins.register(
      definePlugin({
        name: 'first',
        uses: { t: T, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.signal.addEventListener('abort', () => {
            if (!armed) return;
            armed = false;
            off = host.provide.use(T, { call: () => 'host' });
            void app.plugins.reload('again');
          });
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'again',
        uses: { t: T, lifecycle },
        apply({ lifecycle }) {
          running++;
          lifecycle.use.onDispose(() => void running--);
        },
      }),
    );
    armed = true;
    off();
    await pluginsSettled(app);
    // armed 已被用掉：监听里的那次重启确实发生过
    expect([states(app, 'again', 'first'), running, armed]).toEqual(['again:active first:active', 1, false]);
    // 新激活的引用还在：停用关得掉它
    await app.plugins.disable('again');
    expect(running).toBe(0);
    off();
  });

  it('一次评估里先起的那个在初始化里撤回了服务：后起的不建在刚站不住的提供者上（规则 5、6、8）', async () => {
    const app = world();
    const host = app.bind({ provide });
    let off = host.provide.use(T, { call: () => 'host' });
    await app.plugins.register(
      definePlugin({
        name: 'middle',
        uses: { provide, t: T },
        apply: ({ provide, t }) => void provide.use(S, { call: () => `middle(${t.use.call()})` }),
      }),
    );
    const seen: string[] = [];
    let withdrawn = false;
    // 同一个同步段里登记两个必需 S 的：谁先起，谁的 apply 撤掉 middle 必需的 T
    const user = (name: string) =>
      definePlugin({
        name,
        uses: { s: S },
        apply({ s }) {
          seen.push(s.use.call());
          if (!withdrawn) off();
          withdrawn = true;
        },
      });
    void app.plugins.register(user('one'));
    void app.plugins.register(user('other'));
    await pluginsSettled(app);
    expect(states(app, 'middle', 'one', 'other')).toBe('middle:pending one:pending other:pending');
    expect(seen).toEqual(['middle(host)']);
    off = host.provide.use(T, { call: () => 'host' });
    await pluginsSettled(app);
    expect(states(app, 'middle', 'one', 'other')).toBe('middle:active one:active other:active');
    expect(seen).toEqual(['middle(host)', 'middle(host)', 'middle(host)']);
    off();
  });

  it('同一次评估里别的几个插件在初始化里撤回过服务：这条登记照样等到自己这一次落定（规则 15）', async () => {
    const app = world();
    const hold = gate();
    // 发布后当场撤回：每起一个，容器就多记一次撤回
    const flicker = (name: string) =>
      definePlugin({ name, uses: { provide }, apply: ({ provide }) => void provide.use(T, { call: () => name })() });
    for (const name of ['first', 'second']) void app.plugins.register(flicker(name));
    let returned = false;
    const registering = accepted(app.plugins.register(definePlugin({ name: 'last', apply: () => hold.promise }))).then(
      () => {
        returned = true;
      },
    );
    for (const name of ['third', 'fourth']) void app.plugins.register(flicker(name));
    await turn();
    expect(state(app, 'last')).toBe('activating');
    expect(returned).toBe(false);
    hold.resolve();
    await registering;
    expect(state(app, 'last')).toBe('active');
  });

  it('被拿下的插件在取消信号的监听里又撤回了服务：同一次评估里接着判的登记不建在随之站不住的提供者上（规则 5、6、8）', async () => {
    const app = world();
    const host = app.bind({ provide });
    const U = defineService<Callable>('concurrent-start:u');
    const offT = host.provide.use(T, { call: () => 'host' });
    const offU = host.provide.use(U, { call: () => 'host' });
    // leaving 还在初始化；它必需的 T 一撤回就被拿下，监听里撤掉 bridge 必需的 U
    void app.plugins.register(
      definePlugin({
        name: 'leaving',
        uses: { t: T, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.signal.addEventListener('abort', () => void offU());
          return new Promise<void>(resolve => lifecycle.use.signal.addEventListener('abort', () => resolve()));
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'bridge',
        uses: { u: U, provide },
        apply: ({ provide }) => void provide.use(S, { call: () => 'bridge' }),
      }),
    );
    let applied = 0;
    // late 先记下待判，再撤回 T：评估拿下 leaving 之后紧接着判的就是 late
    void app.plugins.register(definePlugin({ name: 'late', uses: { s: S }, apply: () => void applied++ }));
    offT();
    await pluginsSettled(app);
    expect(states(app, 'leaving', 'bridge', 'late')).toBe('leaving:pending bridge:pending late:pending');
    expect(applied).toBe(0);
  });

  it('管理动作的拆卸进行期间，别的插件照常起（规则 6、15）', async () => {
    const app = world();
    const hold = gate();
    await app.plugins.register(
      definePlugin({
        name: 'slow-close',
        uses: { lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => hold.promise),
      }),
    );
    let disabled = false;
    const disabling = accepted(app.plugins.disable('slow-close')).then(() => {
      disabled = true;
    });
    await app.plugins.register(definePlugin({ name: 'other', apply() {} }));
    expect(state(app, 'other')).toBe('active');
    expect(disabled).toBe(false);
    hold.resolve();
    await disabling;
    expect(state(app, 'slow-close')).toBe('disabled');
  });

  it('对正在关的插件再停用一次：等同一次关闭做完（规则 15）', async () => {
    const app = world();
    const hold = gate();
    await app.plugins.register(
      definePlugin({
        name: 'slow-close',
        uses: { lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => hold.promise),
      }),
    );
    void app.plugins.disable('slow-close');
    let again = false;
    const second = accepted(app.plugins.disable('slow-close')).then(() => {
      again = true;
    });
    await turn();
    expect(again).toBe(false);
    hold.resolve();
    await second;
    expect(state(app, 'slow-close')).toBe('disabled');
  });

  it('停用只等它自己关完：同一批里清理卡着的不等（规则 13、15）', async () => {
    const app = world();
    const off = app.bind({ provide }).provide.use(T, { call: () => 'host' });
    const hold = gate();
    await app.plugins.register(definePlugin({ name: 'a', apply() {} }));
    await app.plugins.register(
      definePlugin({
        name: 'x',
        uses: { t: T, lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => hold.promise),
      }),
    );
    // 撤回与停用在同一个同步段：x 因撤回站不住，与 a 进了同一批
    off();
    let returned = false;
    void accepted(app.plugins.disable('a')).then(() => {
      returned = true;
    });
    await turn();
    expect([returned, states(app, 'a', 'x')]).toEqual([true, 'a:disabled x:deactivating']);
  });

  it('对正在初始化的插件再启用一次：等它这一次落定（规则 15）', async () => {
    const app = world();
    const hold = gate();
    void app.plugins.register(definePlugin({ name: 'slow-start', apply: () => hold.promise }));
    await turn();
    let enabled = false;
    const enabling = accepted(app.plugins.enable('slow-start')).then(() => {
      enabled = true;
    });
    await turn();
    expect([state(app, 'slow-start'), enabled]).toEqual(['activating', false]);
    hold.resolve();
    await enabling;
    expect(state(app, 'slow-start')).toBe('active');
  });

  it('刚登记、评估还没轮到时启用：等它这一次落定（规则 15）', async () => {
    const app = world();
    const hold = gate();
    void app.plugins.register(definePlugin({ name: 'fresh', apply: () => hold.promise }));
    let enabled = false;
    const enabling = accepted(app.plugins.enable('fresh')).then(() => {
      enabled = true;
    });
    await turn();
    expect([state(app, 'fresh'), enabled]).toEqual(['activating', false]);
    hold.resolve();
    await enabling;
    expect(state(app, 'fresh')).toBe('active');
  });

  it('初始化失败、回滚还没做完时启用：启用不等回滚，旧的那一次关完之后才起新的（规则 6、7、15、17）', async () => {
    const app = world();
    const closing = gate();
    let applies = 0;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => closing.promise);
          if (++applies === 1) throw new Error('初始化失败');
        },
      }),
    );
    // 登记在结局定下时返回：已记失败，回滚卡在清理里，这期间显示正在关
    expect(state(app, 'p')).toBe('deactivating');
    expect(String(app.plugins.getPlugin('p')?.failure)).toMatch(/初始化失败/);
    expect(await app.plugins.enable('p')).toBe(true);
    // 启用清掉了失败，旧的那一次还在关
    expect([applies, state(app, 'p'), app.plugins.getPlugin('p')?.failure]).toEqual([1, 'deactivating', undefined]);
    closing.resolve();
    await pluginsSettled(app);
    expect([applies, state(app, 'p')]).toEqual([2, 'active']);
  });

  it('提供者刚失去必需的服务时登记的插件，不建在它上面（规则 5、6、8）', async () => {
    const app = world();
    let off!: () => void;
    let restore!: () => void;
    await app.plugins.register(
      definePlugin({
        name: 'root-provider',
        uses: { provide },
        apply({ provide }) {
          restore = () => {
            off = provide.use(T, { call: () => 'r' });
          };
          restore();
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'middle',
        uses: { provide, t: T },
        apply: ({ provide, t }) => void provide.use(S, { call: () => `q(${t.use.call()})` }),
      }),
    );
    const seen: string[] = [];
    off();
    void app.plugins.register(
      definePlugin({ name: 'late', uses: { s: S }, apply: ({ s }) => void seen.push(s.use.call()) }),
    );
    await pluginsSettled(app);
    expect(states(app, 'middle', 'late')).toBe('middle:pending late:pending');
    expect(seen).toEqual([]);
    restore();
    await pluginsSettled(app);
    expect(states(app, 'middle', 'late')).toBe('middle:active late:active');
    expect(seen).toEqual(['q(r)']);
  });

  it('别的插件的初始化不返回时，站不住的插件照样被拿下（规则 5、8）', async () => {
    const app = world();
    let off!: () => void;
    await app.plugins.register(
      definePlugin({
        name: 'base',
        uses: { provide },
        apply({ provide }) {
          off = provide.use(S, { call: () => 'base' }, { priority: 5 });
        },
      }),
    );
    app.bind({ services }).services.use.prefer(S, 'base', { for: 'wrapper' });
    await app.plugins.register(
      definePlugin({
        name: 'wrapper',
        uses: { provide, s: S },
        apply: ({ provide, s }) => void provide.use(S, { call: () => `wrapped(${s.use.call()})` }, { priority: 10 }),
      }),
    );
    await app.plugins.register(definePlugin({ name: 'user', uses: { s: S }, apply() {} }));
    const hold = gate();
    void app.plugins.register(definePlugin({ name: 'stuck', apply: () => hold.promise }));
    await Promise.resolve();
    off();
    // stuck 一直在初始化，等不到「没有正在初始化的插件」：只让出一轮宏任务
    await turn();
    expect(states(app, 'base', 'wrapper', 'user', 'stuck')).toBe(
      'base:active wrapper:pending user:pending stuck:activating',
    );
  });

  it('停机：关的期间都显示正在关；关完之后停机关掉的显示已关闭，停机之前被停用的显示停用（规则 16、17）', async () => {
    const app = world();
    const closing = gate();
    const entered = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'slow-close',
        uses: { lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => closing.promise),
      }),
    );
    void app.plugins.register(
      definePlugin({
        name: 'starting',
        uses: { lifecycle },
        apply: ({ lifecycle }) => {
          entered.resolve();
          return new Promise<void>(resolve => lifecycle.use.signal.addEventListener('abort', () => resolve()));
        },
      }),
    );
    await entered.promise;
    const disabling = app.plugins.disable('slow-close');
    const stopping = app.stop();
    expect(states(app, 'slow-close', 'starting')).toBe('slow-close:deactivating starting:deactivating');
    closing.resolve();
    await stopping;
    expect(await disabling).toBe(true);
    expect(states(app, 'slow-close', 'starting')).toBe('slow-close:disabled starting:disposed');
  });

  it('停机时还在初始化的插件：取消信号断开的那一刻，它的状态已是正在关；关完是已关闭（规则 2、16、17）', async () => {
    const app = world();
    let seen: string | undefined;
    void app.plugins.register(
      definePlugin({
        name: 'starting',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          new Promise<void>(resolve =>
            lifecycle.use.signal.addEventListener('abort', () => {
              seen = state(app, 'starting');
              resolve();
            }),
          ),
      }),
    );
    await turn();
    await app.stop();
    expect([seen, state(app, 'starting')]).toEqual(['deactivating', 'disposed']);
  });

  it('初始化的同步段里发起停机：同一次评估里还没起的不再起（规则 6、16、17）', async () => {
    const app = world();
    let applied = 0;
    // 同一个同步段里登记两个，都不必需任何服务：谁先起，谁的 apply 发起停机
    const stopper = (name: string) =>
      definePlugin({
        name,
        apply() {
          applied++;
          void app.stop();
        },
      });
    void app.plugins.register(stopper('one'));
    void app.plugins.register(stopper('other'));
    // 先让那次评估跑到：停机是先起的那个的 apply 发起的
    await pluginsSettled(app);
    expect(app.stopping).toBe(true);
    await app.stop();
    expect(applied).toBe(1);
    expect([state(app, 'one'), state(app, 'other')].sort()).toEqual(['disposed', 'pending']);
  });

  it('状态订阅：一次初始化落定、一次停用定下、一次停用关完、一次卸载做完，各通知一次以上（规则 18）', async () => {
    const app = world();
    const starting = gate();
    const closing = gate();
    void app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        async apply({ lifecycle }) {
          lifecycle.use.onDispose(() => closing.promise);
          await starting.promise;
        },
      }),
    );
    await turn();
    const seen: string[] = [];
    const off = app.plugins.watch(() => void seen.push(state(app, 'p') ?? 'gone'));
    starting.resolve();
    await turn();
    expect(seen.splice(0)).toContain('active');
    // 停用当场定下要关、当场通知，不等它关完
    const disabling = app.plugins.disable('p');
    await turn();
    expect(seen.splice(0)).toContain('deactivating');
    closing.resolve();
    await disabling;
    await turn();
    expect(seen.splice(0)).toContain('disabled');
    await app.plugins.unload('p');
    await turn();
    expect(seen).toContain('gone');
    off();
  });

  it('状态订阅：通知到的时候该起的已经在初始化中，「没有正在初始化的插件」时全都起来了（规则 18）', async () => {
    const app = world();
    let opened: string | undefined;
    const off = app.plugins.watch(() => {
      if (opened !== undefined || app.plugins.getStatus().some(entry => entry.state === 'activating')) return;
      opened = states(app, 'provider', 'needs', 'chained');
    });
    void app.plugins.register(definePlugin({ name: 'chained', uses: { t: T }, apply: () => Promise.resolve() }));
    void app.plugins.register(
      definePlugin({
        name: 'needs',
        uses: { s: S, provide },
        async apply({ provide }) {
          await Promise.resolve();
          provide.use(T, { call: () => 'needs' });
        },
      }),
    );
    void app.plugins.register(
      definePlugin({
        name: 'provider',
        uses: { provide },
        async apply({ provide }) {
          await Promise.resolve();
          provide.use(S, { call: () => 'provider' });
        },
      }),
    );
    await pluginsSettled(app);
    off();
    expect(opened).toBe('provider:active needs:active chained:active');
  });

  it('状态订阅：在跑的插件初始化返回后隔几个微任务才发布服务（1 至 8 个各试一遍），订阅方读到「没有正在初始化的插件」时，服务已发布的话必需它的已经起来（规则 18）', async () => {
    for (let hops = 1; hops <= 8; hops++) {
      const app = world();
      void app.plugins.register(definePlugin({ name: 'needs', uses: { s: S }, apply() {} }));
      await turn();
      let published = false;
      const seen: string[] = [];
      const off = app.plugins.watch(() => {
        if (app.plugins.getStatus().some(entry => entry.state === 'activating')) return;
        seen.push(`${published ? '已发布' : '未发布'} needs:${state(app, 'needs')}`);
      });
      void app.plugins.register(
        definePlugin({
          name: 'late',
          uses: { provide },
          apply: ({ provide }) => {
            let waited = Promise.resolve();
            for (let hop = 1; hop < hops; hop++) waited = waited.then(() => {});
            void waited.then(() => {
              provide.use(S, { call: () => 'late' });
              published = true;
            });
          },
        }),
      );
      await turn();
      off();
      expect(seen, `隔 ${hops} 个微任务`).not.toContain('已发布 needs:pending');
      expect(seen.at(-1), `隔 ${hops} 个微任务`).toBe('已发布 needs:active');
    }
  });

  it('状态订阅：重启一个记着失败、回滚已关完的插件，订阅方读到「没有正在初始化的插件」时它已经起来（规则 15、18）', async () => {
    const app = world();
    let applied = 0;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        apply() {
          if (++applied === 1) throw new Error('第一次初始化失败');
        },
      }),
    );
    await turn();
    expect(state(app, 'p')).toBe('error');
    const seen: string[] = [];
    const off = app.plugins.watch(() => {
      if (app.plugins.getStatus().some(entry => entry.state === 'activating')) return;
      seen.push(states(app, 'p'));
    });
    expect(await app.plugins.reload('p')).toBe(true);
    await turn();
    off();
    expect([...new Set(seen)]).toEqual(['p:active']);
  });

  it('状态订阅的回调里启用已经启用的插件：不改状态，也不引出新的通知（规则 15、18）', async () => {
    const app = world();
    await app.plugins.register(definePlugin({ name: 'active', apply() {} }));
    void app.plugins.register(definePlugin({ name: 'waits', uses: { s: S }, apply() {} }));
    await turn();
    let calls = 0;
    const off = app.plugins.watch(() => {
      // 每次通知都再引出一次的话微任务排不空：到上限就退订，落成断言失败
      if (++calls === 1000) off();
      void app.plugins.enable('active');
      void app.plugins.enable('waits');
    });
    await app.plugins.register(definePlugin({ name: 'other', apply() {} }));
    await turn();
    off();
    expect(calls).toBeLessThan(10);
    expect(states(app, 'active', 'waits', 'other')).toBe('active:active waits:pending other:active');
  });

  it('状态订阅：前一个订阅方在回调里启用了一个插件，后一个读到「没有正在初始化的插件」时它已经起来（规则 18）', async () => {
    const app = world();
    await app.plugins.register(definePlugin({ name: 'x', apply() {} }), undefined, { disabled: true });
    await app.plugins.register(definePlugin({ name: 'other', apply: () => Promise.resolve() }), undefined, {
      disabled: true,
    });
    const seen: string[] = [];
    let enabled = false;
    const off1 = app.plugins.watch(() => {
      if (enabled) return;
      enabled = true;
      void app.plugins.enable('x');
    });
    const off2 = app.plugins.watch(() => {
      if (app.plugins.getStatus().some(entry => entry.state === 'activating')) return;
      seen.push(states(app, 'x', 'other'));
    });
    void app.plugins.enable('other');
    await turn();
    off1();
    off2();
    expect(seen[0]).toBe('x:active other:active');
  });
});

describe('管理动作不在发起方的栈上起激活（规则 15）', () => {
  /** 数自己初始化了几次的插件；`fail` 时第一次初始化抛错 */
  const counting = (name: string, runs: { n: number }, fail = false) =>
    definePlugin({
      name,
      apply() {
        runs.n += 1;
        if (fail && runs.n === 1) throw new Error('第一次初始化失败');
      },
    });

  it('register 返回时，这一次的 apply 还没开始', async () => {
    const app = world();
    const runs = { n: 0 };
    const registering = app.plugins.register(counting('p', runs));
    expect(runs.n).toBe(0);
    await registering;
    expect(runs.n).toBe(1);
  });

  it('enable 返回时，这一次的 apply 还没开始', async () => {
    const app = world();
    const runs = { n: 0 };
    await app.plugins.register(counting('p', runs), undefined, { disabled: true });
    const enabling = app.plugins.enable('p');
    expect(runs.n).toBe(0);
    await enabling;
    expect(runs.n).toBe(1);
  });

  it('reload 一个记着失败、回滚已关完的插件（新的一次这一刻就该起）：返回时它的 apply 还没开始', async () => {
    const app = world();
    const runs = { n: 0 };
    await app.plugins.register(counting('p', runs, true));
    await turn();
    expect(state(app, 'p')).toBe('error');
    const reloading = app.plugins.reload('p');
    expect(runs.n).toBe(1);
    await reloading;
    expect(runs.n).toBe(2);
  });

  it('在别的插件 apply 的同步段里登记：返回时新登记的 apply 还没开始，同一次评估接着判到它才起', async () => {
    const app = world();
    let inner = 0;
    let atReturn: number | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'outer',
        uses: { plugins: pluginsService },
        apply({ plugins }) {
          void plugins.use.register(
            definePlugin({
              name: 'inner',
              apply() {
                inner += 1;
              },
            }),
          );
          atReturn = inner;
        },
      }),
    );
    expect(atReturn).toBe(0);
    await pluginsSettled(app);
    expect(inner).toBe(1);
  });
});
