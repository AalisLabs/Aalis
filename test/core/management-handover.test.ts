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

// 关停顺序覆盖管理动作：unload / disable / bounce 提供者时，required 服务随它失去全部提供者的依赖方先收尾再关，
// 提供者之后；还有别家提供（别的计划正关着的不算）的依赖方不动，提供者撤回登记之后它的调用打到剩下的那一家。
// 提供者清理之前，挂在它上面、尚未进关闭计划的跟随者就地交接，落定后提供者才关。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
/** 收集 warn / error 的宿主：断言某条告警不出现 */
function capturing(disposeTimeoutMs?: number) {
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...a: unknown[]) => void warnings.push(a.map(String).join(' ')),
    error: (...a: unknown[]) => void warnings.push(a.map(String).join(' ')),
    child: () => logger,
  };
  const app = new App({
    logLevel: 'error',
    logger,
    disposeTimeoutMs,
  });
  apps.push(app);
  return { app, warnings };
}

function world(disposeTimeoutMs?: number) {
  const app = new App({ logLevel: 'error', disposeTimeoutMs });
  apps.push(app);
  return app;
}

const M = defineService<{ gen: string }>('t:handover:mem');

function memPlugin(log: string[], name: string, priority = 0) {
  return definePlugin({
    name,
    provides: [M],
    uses: { provide, lifecycle },
    apply({ provide, lifecycle }) {
      provide.use(M, { gen: name }, { priority });
      lifecycle.use.onDrain(() => void log.push(`${name} drain`));
      lifecycle.use.onDispose(() => void log.push(`${name} dispose`));
    },
  });
}

describe('管理动作下依赖方先收尾、提供者后关', () => {
  async function scenario(action: 'bounce' | 'unload' | 'disable', target: string) {
    const app = world();
    const log: string[] = [];
    await app.plugin(memPlugin(log, 'mem', 10));
    let applies = 0;
    await app.plugin(
      definePlugin({
        name: 'consumer',
        uses: { m: M, lifecycle },
        apply({ m, lifecycle }) {
          applies++;
          lifecycle.use.onDrain(() => void log.push(`consumer drain sees ${m.present ? m.use.gen : 'NONE'}`));
        },
      }),
    );
    await app.plugins.idle();
    await app.plugins[action](target);
    await app.plugins.idle();
    return { log, applies, state: app.plugins.getPlugin('consumer')?.state };
  }

  for (const action of ['bounce', 'unload', 'disable'] as const) {
    it(`${action}(提供者)：依赖方先收尾且还能用到它`, async () => {
      const { log, applies, state } = await scenario(action, 'mem');
      expect(log.slice(0, 3)).toEqual(['consumer drain sees mem', 'mem drain', 'mem dispose']);
      if (action === 'bounce') {
        expect(state).toBe('active');
        expect(applies).toBe(2);
      } else {
        expect(state).toBe('pending');
      }
    });
  }

  for (const action of ['bounce', 'unload', 'disable'] as const) {
    it(`${action}(选中的提供者)、还有别家提供：依赖方不重启，提供者撤回登记之后打到剩下的那一家`, async () => {
      const app = world();
      const log: string[] = [];
      let applies = 0;
      let read = (): string => 'NONE';
      await app.plugin(
        definePlugin({
          name: 'mem',
          provides: [M],
          uses: { provide, lifecycle },
          apply({ provide, lifecycle }) {
            provide.use(M, { gen: 'mem' }, { priority: 10 });
            lifecycle.use.onDrain(() => void log.push(`mem drain, consumer sees ${read()}`));
            lifecycle.use.onDispose(() => void log.push(`mem dispose, consumer sees ${read()}`));
          },
        }),
      );
      await app.plugin(memPlugin(log, 'mem2'));
      await app.plugin(
        definePlugin({
          name: 'consumer',
          uses: { m: M, lifecycle },
          apply({ m, lifecycle }) {
            applies++;
            read = () => m.use.gen;
            lifecycle.use.onDrain(() => void log.push('consumer drain'));
          },
        }),
      );
      await app.plugins.idle();
      expect(read()).toBe('mem');
      await app.plugins[action]('mem');
      await app.plugins.idle();
      expect(log).toEqual(['mem drain, consumer sees mem', 'mem dispose, consumer sees mem2']);
      expect(applies).toBe(1);
      expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
      // 重启回来的首选重新登记，调用回到它；卸载、停用的留在剩下的那一家
      expect(read()).toBe(action === 'bounce' ? 'mem' : 'mem2');
    });
  }

  it('unload(选中的提供者)、还有别家提供：仍在初始化的依赖方不被接手，apply 接着跑完', async () => {
    const app = world();
    await app.plugin(memPlugin([], 'mem', 10));
    await app.plugin(memPlugin([], 'mem2'));
    let applies = 0;
    const seen: string[] = [];
    let enter!: () => void;
    const entered = new Promise<void>(resolve => (enter = resolve));
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const registering = app.plugin(
      definePlugin({
        name: 'consumer',
        uses: { m: M, lifecycle },
        async apply({ m, lifecycle }) {
          applies++;
          seen.push(m.use.gen);
          // 若被接手重来，第二次不再等：断言立刻失败，不会等到超时
          if (applies > 1) return;
          enter();
          const { signal } = lifecycle.use;
          await Promise.race([gate, new Promise(resolve => signal.addEventListener('abort', resolve))]);
          seen.push(signal.aborted ? 'aborted' : m.use.gen);
        },
      }),
    );
    await entered;
    await app.plugins.unload('mem');
    release();
    await registering;
    await app.plugins.idle();
    expect(seen).toEqual(['mem', 'mem2']);
    expect(applies).toBe(1);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
  });

  it('多级 required 下游同批先收尾：每一级收尾时自己的依赖仍在；bounce 时整条链各重启一次', async () => {
    const names = ['storage', 'memory', 'session-manager', 'agent'] as const;
    const svc = Object.fromEntries(names.map(n => [n, defineService<{ name: string }>(`t:handover:${n}`)])) as Record<
      (typeof names)[number],
      ReturnType<typeof defineService<{ name: string }>>
    >;
    // 链头 storage 依赖根提供的服务：根不会离开，只为让四个定义同形
    const ROOT = defineService<{ name: string }>('t:handover:root');
    const applies: Record<string, number> = {};
    const drains: string[] = [];
    const mk = (name: (typeof names)[number], dep: typeof ROOT) =>
      definePlugin({
        name,
        provides: [svc[name]],
        uses: { provide, lifecycle, dep },
        apply({ provide, lifecycle, dep }) {
          applies[name]++;
          provide.use(svc[name], { name });
          lifecycle.use.onDrain(() => void drains.push(`${name} sees ${dep.present ? dep.use.name : 'NONE'}`));
        },
      });
    const run = async (action: 'unload' | 'bounce') => {
      const app = world();
      app.bind({ provide }).provide.use(ROOT, { name: 'root' });
      for (const n of names) applies[n] = 0;
      drains.length = 0;
      for (const d of [
        mk('agent', svc['session-manager']),
        mk('memory', svc.storage),
        mk('session-manager', svc.memory),
        mk('storage', ROOT),
      ])
        await app.plugin(d);
      await app.plugins.idle();
      for (const n of names) applies[n] = 0;
      await app.plugins[action]('storage');
      await app.plugins.idle();
      return app.plugins.getStatus().map(s => `${s.instanceId}:${s.state}`);
    };
    const expectedDrains = [
      'agent sees session-manager',
      'session-manager sees memory',
      'memory sees storage',
      'storage sees root',
    ];

    const states = await run('unload');
    expect(drains).toEqual(expectedDrains);
    expect(states.sort()).toEqual(['agent:pending', 'memory:pending', 'session-manager:pending']);

    await run('bounce');
    expect(drains).toEqual(expectedDrains);
    expect(applies).toEqual({ storage: 1, memory: 1, 'session-manager': 1, agent: 1 });
  });
});

describe('两份管理关闭计划重叠', () => {
  it('后一份计划等前一份里还没关完、依赖它服务的消费者关完，提供者才收尾（前一份关完它的总时长超过宽限也等）', async () => {
    // 每项都在宽限 50ms 之内，前一份计划关完 b 却要约 80ms
    const app = world(50);
    const S = defineService<object>('t:overlap:s');
    const T = defineService<object>('t:overlap:t');
    const seen: string[] = [];
    let entered!: () => void;
    const cDraining = new Promise<void>(resolve => {
      entered = resolve;
    });
    await app.plugin(
      definePlugin({ name: 'a', provides: [S], uses: { provide }, apply: ({ provide }) => void provide.use(S, {}) }),
    );
    await app.plugin(
      definePlugin({
        name: 'b',
        provides: [T],
        uses: { s: S, provide, lifecycle },
        apply({ s, provide, lifecycle }) {
          provide.use(T, {});
          lifecycle.use.onDrain(() => void seen.push(`b 收尾时 S ${s.present ? '在' : '不在'}`));
        },
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'c',
        uses: { t: T, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDrain(async () => {
            entered();
            await new Promise(resolve => setTimeout(resolve, 40));
          });
          lifecycle.use.onDispose(() => new Promise<void>(resolve => setTimeout(resolve, 40)));
        },
      }),
    );
    await app.plugins.idle();
    const first = app.plugins.bounce('b');
    await cDraining;
    // b 已随前一份计划转 pending、还没收尾：后一份计划拆 a 时要等它关完
    await Promise.all([first, app.plugins.bounce('a')]);
    await app.plugins.idle();
    expect(seen[0]).toBe('b 收尾时 S 在');
  });

  it('另一份计划正关着的提供者不算在：再关剩下那家时，依赖方随这批先收尾，收尾时服务仍在', async () => {
    const app = world();
    const S = defineService<{ gen: string }>('t:overlap:closing');
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered!: () => void;
    const aDraining = new Promise<void>(resolve => {
      entered = resolve;
    });
    const provider = (name: string, priority: number, onDrain?: () => Promise<void>) =>
      definePlugin({
        name,
        provides: [S],
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(S, { gen: name }, { priority });
          if (onDrain) lifecycle.use.onDrain(onDrain);
        },
      });
    await app.plugin(
      provider('a', 0, async () => {
        entered();
        await gate;
      }),
    );
    await app.plugin(provider('b', 10));
    const seen: string[] = [];
    await app.plugin(
      definePlugin({
        name: 'c',
        uses: { s: S, lifecycle },
        apply({ s, lifecycle }) {
          lifecycle.use.onDrain(() => void seen.push(s.present ? s.use.gen : 'NONE'));
        },
      }),
    );
    await app.plugins.idle();
    // 还有 b 在，c 不随 a 这批走；a 收尾期间再关 b，c 剩下的那家只有另一份计划正关着的 a
    const first = app.plugins.bounce('a');
    await aDraining;
    await app.plugins.bounce('b');
    const drainedWithB = [...seen];
    release();
    await first;
    await app.plugins.idle();
    expect(drainedWithB).toEqual(['b']);
    expect(seen).toEqual(['b']);
    expect(app.plugins.getPlugin('c')?.state).toBe('active');
  });
});

describe('提供者清理之前，跟随者交接落定', () => {
  it('optional 跟随者的异步清理在提供者 onDispose 之前完成，清理期间提供者仍活着', async () => {
    const app = world();
    const S = defineService<{ alive: boolean }>('t:handover:s');
    const log: string[] = [];
    await app.plugin(
      definePlugin({
        name: 'p',
        provides: [S],
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          const instance = { alive: true };
          provide.use(S, instance);
          lifecycle.use.onDispose(() => {
            instance.alive = false;
            log.push('p dispose');
          });
        },
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'follower',
        uses: { s: optional(S) },
        apply({ s }) {
          s.follow(instance => () => {
            log.push(`cleanup start alive=${instance.alive}`);
            return new Promise<void>(r => setTimeout(r, 10)).then(
              () => void log.push(`cleanup end alive=${instance.alive}`),
            );
          });
        },
      }),
    );
    await app.plugins.idle();
    await app.plugins.unload('p');
    expect(log).toEqual(['cleanup start alive=true', 'cleanup end alive=true', 'p dispose']);
    expect(app.plugins.getPlugin('follower')?.state).toBe('active');
  });

  it('required 跟随者还有别家可跟：不重启，异步清理在提供者 onDispose 之前完成，随后挂到剩下的那一家', async () => {
    const app = world();
    const S = defineService<{ name: string; alive: boolean }>('t:handover:required');
    const log: string[] = [];
    const provider = (name: string, priority: number) =>
      definePlugin({
        name,
        provides: [S],
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          const instance = { name, alive: true };
          provide.use(S, instance, { priority });
          lifecycle.use.onDispose(() => {
            instance.alive = false;
            log.push(`${name} dispose`);
          });
        },
      });
    await app.plugin(provider('p', 10));
    await app.plugin(provider('q', 0));
    let applies = 0;
    await app.plugin(
      definePlugin({
        name: 'follower',
        uses: { s: S },
        apply({ s }) {
          applies++;
          s.follow(instance => {
            log.push(`attach ${instance.name}`);
            return () => {
              log.push(`cleanup start ${instance.name} alive=${instance.alive}`);
              return new Promise<void>(r => setTimeout(r, 10)).then(
                () => void log.push(`cleanup end ${instance.name} alive=${instance.alive}`),
              );
            };
          });
        },
      }),
    );
    await app.plugins.idle();
    await app.plugins.unload('p');
    await app.plugins.idle();
    expect(log).toEqual([
      'attach p',
      'cleanup start p alive=true',
      'cleanup end p alive=true',
      'attach q',
      'p dispose',
    ]);
    expect(applies).toBe(1);
    expect(app.plugins.getPlugin('follower')?.state).toBe('active');
  });
});

describe('交接逐个驱动跟随者：慢跟随者不阻塞别人，变更通知不等 watch 的回调', () => {
  const S = defineService<{ name: string; alive: boolean }>('t:handover:shared');
  const never = () => new Promise<void>(() => {});

  function provider(log: string[], name: string, priority = 0) {
    return definePlugin({
      name,
      provides: [S],
      uses: { provide, lifecycle },
      apply({ provide, lifecycle }) {
        const instance = { name, alive: true };
        provide.use(S, instance, { priority });
        lifecycle.use.onDispose(() => {
          instance.alive = false;
          log.push(`${name} dispose`);
        });
      },
    });
  }

  function follower(log: string[], name: string, cleanup: () => void | Promise<void>) {
    return definePlugin({
      name,
      uses: { s: optional(S) },
      apply({ s }) {
        s.follow(instance => {
          log.push(`${name} attach ${instance.name}`);
          return () => {
            log.push(`${name} cleanup ${instance.name} alive=${instance.alive}`);
            return cleanup();
          };
        });
      },
    });
  }

  it.each([
    'unload',
    'disable',
  ] as const)('%s 提供者：前一个跟随者的清理一直阻塞，后一个仍在提供者 onDispose 之前清理，watch 的订阅照常收到', async action => {
    const app = world(50);
    const log: string[] = [];
    await app.plugin(provider(log, 'p'));
    await app.plugin(follower(log, 'slow', never));
    await app.plugin(follower(log, 'fast', () => {}));
    await app.plugin(
      definePlugin({
        name: 'listener',
        uses: { s: optional(S) },
        apply({ s }) {
          s.watch(() => void log.push('listener got changed'));
        },
      }),
    );
    await app.plugins.idle();
    await app.plugins[action]('p');
    await app.plugins.idle();
    const fast = log.indexOf('fast cleanup p alive=true');
    expect(fast).toBeGreaterThan(-1);
    expect(fast).toBeLessThan(log.indexOf('p dispose'));
    expect(log).toContain('listener got changed');
  });

  it('注册更高优先级的提供者：前一个跟随者的清理一直阻塞，后一个仍换到新胜者', async () => {
    const app = world(50);
    const log: string[] = [];
    await app.plugin(provider(log, 'p1'));
    await app.plugin(follower(log, 'slow', never));
    await app.plugin(follower(log, 'fast', () => {}));
    await app.plugins.idle();
    await app.plugin(provider(log, 'p2', 10));
    await app.plugins.idle();
    expect(log).toContain('fast attach p2');
  });

  it('跟随者已在切走途中（旧清理在飞）时卸载旧提供者：提供者等这次清理落定才关', async () => {
    const app = world();
    const log: string[] = [];
    await app.plugin(provider(log, 'p1'));
    await app.plugin(
      follower(log, 'f', () => new Promise<void>(r => setTimeout(r, 20)).then(() => void log.push('f cleanup end'))),
    );
    await app.plugins.idle();
    await app.plugin(provider(log, 'p2', 10));
    await app.plugins.idle();
    expect(log).toContain('f cleanup p1 alive=true');
    await app.plugins.unload('p1');
    expect(log.indexOf('f cleanup end')).toBeGreaterThan(-1);
    expect(log.indexOf('f cleanup end')).toBeLessThan(log.indexOf('p1 dispose'));
  });

  it('watch 回调里 await plugins.idle() 不与撤回互等', async () => {
    const app = world(0);
    const log: string[] = [];
    await app.plugin(provider(log, 'p'));
    await app.plugin(
      definePlugin({
        name: 'waiter',
        uses: { s: optional(S) },
        apply({ s }) {
          s.watch(async () => {
            await app.plugins.idle();
            log.push('waiter settled');
          });
        },
      }),
    );
    await app.plugins.idle();
    const outcome = await Promise.race([
      app.plugins.unload('p').then(() => 'done'),
      new Promise(resolve => setTimeout(() => resolve('stuck'), 300)),
    ]);
    expect(outcome).toBe('done');
    await app.plugins.idle();
    expect(log).toEqual(['p dispose', 'waiter settled']);
  });
});

describe('跟随者已放弃等待的撤回不再阻塞提供者，包装型提供者不制造伪环', () => {
  const S = defineService<{ name: string }>('t:handover:hung');
  const never = () => new Promise<void>(() => {});
  const provider = (name: string) =>
    definePlugin({
      name,
      provides: [S],
      uses: { provide },
      apply({ provide }) {
        provide.use(S, { name });
      },
    });
  const handoverTimeouts = (warnings: string[]) =>
    warnings.filter(w => w.includes('Resources "p"') && w.includes('下游交接'));

  it('required 下游的跟随清理一直阻塞：它自己关闭时已按超时放弃，提供者不再等第二轮', async () => {
    const { app, warnings } = capturing(30);
    await app.plugin(provider('p'));
    await app.plugin(
      definePlugin({
        name: 'd',
        uses: { s: S },
        apply({ s }) {
          s.follow(() => never);
        },
      }),
    );
    await app.plugins.idle();
    await app.plugins.unload('p');
    expect(warnings.some(w => w.includes('Resources "d"'))).toBe(true);
    expect(handoverTimeouts(warnings)).toEqual([]);
  });

  it('跟随者 bounce 时清理一直阻塞：遗留的边不拖累之后卸载提供者', async () => {
    const { app, warnings } = capturing(30);
    let hang = true;
    await app.plugin(provider('p'));
    await app.plugin(
      definePlugin({
        name: 'f',
        uses: { s: optional(S) },
        apply({ s }) {
          s.follow(() => () => (hang ? never() : undefined));
        },
      }),
    );
    await app.plugins.idle();
    await app.plugins.bounce('f');
    await app.plugins.idle();
    hang = false;
    await app.plugins.unload('p');
    expect(handoverTimeouts(warnings)).toEqual([]);
  });

  it('两个包装型提供者（provides 且 required 同一服务）先于底座注册：没有依赖环告警，全部激活', async () => {
    const { app, warnings } = capturing();
    const wrapper = (name: string) =>
      definePlugin({
        name,
        provides: [S],
        uses: { s: S, provide },
        apply({ s, provide }) {
          provide.use(S, { name: `${name}(${s.use.name})` }, { priority: 10 });
        },
      });
    await app.plugin(wrapper('w1'));
    await app.plugin(wrapper('w2'));
    await app.plugin(provider('base'));
    await app.plugins.idle();
    expect(app.plugins.getStatus().map(s => `${s.instanceId}:${s.state}`)).toEqual([
      'w1:active',
      'w2:active',
      'base:active',
    ]);
    expect(warnings.filter(w => w.includes('依赖环'))).toEqual([]);
  });
});

describe('归属表条目与原语同一拍撤掉，不等下游交接', () => {
  it('提供者等慢跟随者交接期间：它登记到枢纽服务的条目已撤', async () => {
    interface Hub {
      add(name: string): () => void;
    }
    interface BoundHub {
      register(name: string): () => void;
    }
    const hub = defineService<Hub, BoundHub>('t:handover:hub', port => {
      const entries = port.registrar<string>({ key: n => n, register: (p, n) => p.add(n) });
      return { register: n => entries.add(n) };
    });
    const Q = defineService<object>('t:handover:q');
    const app = world();
    const names = new Set<string>();
    await app.plugin(
      definePlugin({
        name: 'hub',
        provides: [hub],
        uses: { provide },
        apply({ provide }) {
          provide.use(hub, {
            add: n => {
              names.add(n);
              return () => void names.delete(n);
            },
          });
        },
      }),
    );
    await app.plugin(
      definePlugin({
        name: 'p',
        provides: [Q],
        uses: { h: hub, provide },
        apply({ h, provide }) {
          provide.use(Q, {});
          h.use.register('tool-p');
        },
      }),
    );
    let releaseFollower!: () => void;
    await app.plugin(
      definePlugin({
        name: 'f',
        uses: { q: optional(Q) },
        apply({ q }) {
          q.follow(() => () => new Promise<void>(r => (releaseFollower = r)));
        },
      }),
    );
    await app.plugins.idle();
    const unloading = app.plugins.unload('p');
    await new Promise(r => setTimeout(r, 5));
    const during = names.has('tool-p');
    releaseFollower();
    await unloading;
    expect(during).toBe(false);
  });
});
