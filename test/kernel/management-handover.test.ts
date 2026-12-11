import { afterEach, describe, expect, it, vi } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, optional, provide } from '../../packages/kernel/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 关闭先后覆盖管理动作：unload / disable / reload 提供者时，去掉它之后站不住的依赖方先关完，提供者才开始关；
// 仍站得住的依赖方不动，提供者开始关时撤回登记，之后它的调用打到剩下的那一家。
// 提供者清理之前，挂在它上面的跟随者就地交接，落定后提供者才清理。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function world() {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  return app;
}

const M = defineService<{ gen: string }>('t:handover:mem');

function memPlugin(log: string[], name: string, priority = 0) {
  return definePlugin({
    name,
    uses: { provide, lifecycle },
    apply({ provide, lifecycle }) {
      provide.use(M, { gen: name }, { priority });
      lifecycle.use.onDispose(() => void log.push(`${name} dispose`));
    },
  });
}

describe('管理动作下依赖方先关完、提供者才开始关', () => {
  async function scenario(action: 'reload' | 'unload' | 'disable', target: string) {
    const app = world();
    const log: string[] = [];
    await app.plugins.register(memPlugin(log, 'mem', 10));
    let applies = 0;
    await app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { m: M, lifecycle },
        apply({ m, lifecycle }) {
          applies++;
          lifecycle.use.onDispose(() => void log.push(`consumer dispose sees ${m.present ? m.use.gen : 'NONE'}`));
        },
      }),
    );
    await app.plugins[action](target);
    await pluginsSettled(app);
    return { log, applies, state: app.plugins.getPlugin('consumer')?.state };
  }

  for (const action of ['reload', 'unload', 'disable'] as const) {
    it(`${action}(提供者)：依赖方先关完，清理时还能用到它（规则 8、13）`, async () => {
      const { log, applies, state } = await scenario(action, 'mem');
      expect(log.slice(0, 2)).toEqual(['consumer dispose sees mem', 'mem dispose']);
      if (action === 'reload') {
        expect(state).toBe('active');
        expect(applies).toBe(2);
      } else {
        expect(state).toBe('pending');
      }
    });
  }

  for (const action of ['reload', 'unload', 'disable'] as const) {
    it(`${action}(选中的提供者)、还有站得住的别家：依赖方不重启，提供者撤回登记之后打到剩下的那一家（规则 8、9、10、12、17）`, async () => {
      const app = world();
      const log: string[] = [];
      let applies = 0;
      let read = (): string => 'NONE';
      await app.plugins.register(
        definePlugin({
          name: 'mem',
          uses: { provide, lifecycle },
          apply({ provide, lifecycle }) {
            provide.use(M, { gen: 'mem' }, { priority: 10 });
            lifecycle.use.onDispose(() => void log.push(`mem dispose, consumer sees ${read()}`));
          },
        }),
      );
      await app.plugins.register(memPlugin(log, 'mem2'));
      await app.plugins.register(
        definePlugin({
          name: 'consumer',
          uses: { m: M, lifecycle },
          apply({ m, lifecycle }) {
            applies++;
            read = () => m.use.gen;
            lifecycle.use.onDispose(() => void log.push('consumer dispose'));
          },
        }),
      );
      expect(read()).toBe('mem');
      const acting = app.plugins[action]('mem');
      // 被定下要关、还没开始关：登记都还在，照常被选中
      expect(app.plugins.getPlugin('mem')?.state).toBe('deactivating');
      expect(read()).toBe('mem');
      await acting;
      await pluginsSettled(app);
      expect(log).toEqual(['mem dispose, consumer sees mem2']);
      expect(applies).toBe(1);
      expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
      // 重启回来的首选重新登记，调用回到它；卸载、停用的留在剩下的那一家
      expect(read()).toBe(action === 'reload' ? 'mem' : 'mem2');
    });
  }

  it('unload(选中的提供者)、还有站得住的别家：仍在初始化的依赖方不被拿下，apply 接着跑完（规则 8、10）', async () => {
    const app = world();
    await app.plugins.register(memPlugin([], 'mem', 10));
    await app.plugins.register(memPlugin([], 'mem2'));
    let applies = 0;
    const seen: string[] = [];
    let enter!: () => void;
    const entered = new Promise<void>(resolve => (enter = resolve));
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const registering = app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { m: M, lifecycle },
        async apply({ m, lifecycle }) {
          applies++;
          seen.push(m.use.gen);
          // 若被拿下重来，第二次不再等：断言立刻失败，不会等到超时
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
    await pluginsSettled(app);
    expect(seen).toEqual(['mem', 'mem2']);
    expect(applies).toBe(1);
    expect(app.plugins.getPlugin('consumer')?.state).toBe('active');
  });

  it('多级 required 下游一起被定下要关：逐级先关完，每一级清理时自己的依赖仍在；reload 时整条链各重启一次（规则 6、8、13）', async () => {
    const names = ['storage', 'memory', 'session-manager', 'agent'] as const;
    const svc = Object.fromEntries(names.map(n => [n, defineService<{ name: string }>(`t:handover:${n}`)])) as Record<
      (typeof names)[number],
      ReturnType<typeof defineService<{ name: string }>>
    >;
    // 链头 storage 依赖根提供的服务：根不会离开，只为让四个定义同形
    const ROOT = defineService<{ name: string }>('t:handover:root');
    const applies: Record<string, number> = {};
    const cleanups: string[] = [];
    const mk = (name: (typeof names)[number], dep: typeof ROOT) =>
      definePlugin({
        name,
        uses: { provide, lifecycle, dep },
        apply({ provide, lifecycle, dep }) {
          applies[name]++;
          provide.use(svc[name], { name });
          lifecycle.use.onDispose(() => void cleanups.push(`${name} sees ${dep.present ? dep.use.name : 'NONE'}`));
        },
      });
    const run = async (action: 'unload' | 'reload') => {
      const app = world();
      app.bind({ provide }).provide.use(ROOT, { name: 'root' });
      for (const n of names) applies[n] = 0;
      cleanups.length = 0;
      for (const d of [
        mk('agent', svc['session-manager']),
        mk('memory', svc.storage),
        mk('session-manager', svc.memory),
        mk('storage', ROOT),
      ])
        await app.plugins.register(d);
      await pluginsSettled(app);
      for (const n of names) applies[n] = 0;
      await app.plugins[action]('storage');
      await pluginsSettled(app);
      return app.plugins.getStatus().map(s => `${s.instanceId}:${s.state}`);
    };
    const expectedCleanups = [
      'agent sees session-manager',
      'session-manager sees memory',
      'memory sees storage',
      'storage sees root',
    ];

    const states = await run('unload');
    expect(cleanups).toEqual(expectedCleanups);
    expect(states.sort()).toEqual(['agent:pending', 'memory:pending', 'session-manager:pending']);

    await run('reload');
    expect(cleanups).toEqual(expectedCleanups);
    expect(applies).toEqual({ storage: 1, memory: 1, 'session-manager': 1, agent: 1 });
  });
});

describe('两个管理动作先后定下要关', () => {
  it('后一个动作要关的提供者，等前一个动作里 required 它、还没关完的插件关完才开始关（规则 13、17）', async () => {
    const app = world();
    const S = defineService<object>('t:overlap:s');
    const T = defineService<object>('t:overlap:t');
    const seen: string[] = [];
    // c 的清理停在还没放行的 Promise 上：c 关不完，b 也就还没开始关
    const cCleaning = deferred();
    const release = deferred();
    await app.plugins.register(
      definePlugin({ name: 'a', uses: { provide }, apply: ({ provide }) => void provide.use(S, {}) }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'b',
        uses: { s: S, provide, lifecycle },
        apply({ s, provide, lifecycle }) {
          provide.use(T, {});
          lifecycle.use.onDispose(() => void seen.push(`b 清理时 S ${s.present ? '在' : '不在'}`));
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'c',
        uses: { t: T, lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => {
            cCleaning.resolve();
            return release.promise;
          });
        },
      }),
    );
    const first = app.plugins.reload('b');
    await cCleaning.promise;
    // b 已被定下要关、还没关完：后一个动作关 a 时要等它关完
    const second = app.plugins.reload('a');
    // 让出一轮宏任务：a 不等 b 的话，此刻 a 已经撤掉 S
    await macrotask();
    const waiting = Object.fromEntries(app.plugins.getStatus().map(e => [e.instanceId, e.waitingFor]));
    expect(waiting).toEqual({ a: ['b'], b: ['c'], c: [] });
    release.resolve();
    await Promise.all([first, second]);
    expect(seen[0]).toBe('b 清理时 S 在');
  });

  it('被定下要关、还没开始关的提供者不算在：再关剩下那家时，依赖方随这一批先关完，清理时服务仍在（规则 5、8、13、17）', async () => {
    const app = world();
    const S = defineService<{ gen: string }>('t:overlap:closing');
    const A = defineService<object>('t:overlap:only-a');
    const holding = deferred();
    const hold = deferred();
    const provider = (name: string, priority: number) =>
      definePlugin({
        name,
        uses: { provide },
        apply({ provide }) {
          provide.use(S, { gen: name }, { priority });
          if (name === 'a') provide.use(A, {});
        },
      });
    await app.plugins.register(provider('a', 0));
    // h required 只有 a 提供的 A：h 的清理卡住时，a 已被定下要关、还没开始关，它在 S 上的那一条还在
    let holds = 0;
    await app.plugins.register(
      definePlugin({
        name: 'h',
        uses: { a: A, lifecycle },
        apply({ lifecycle }) {
          if (++holds > 1) return;
          lifecycle.use.onDispose(() => {
            holding.resolve();
            return hold.promise;
          });
        },
      }),
    );
    await app.plugins.register(provider('b', 10));
    const seen: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'c',
        uses: { s: S, lifecycle },
        apply({ s, lifecycle }) {
          lifecycle.use.onDispose(() => void seen.push(s.present ? s.use.gen : 'NONE'));
        },
      }),
    );
    // 还有 b 在，c 不随 a 这批走；a 等 h 关完期间再关 b，c 剩下的那家只有已被定下要关的 a
    const first = app.plugins.reload('a');
    await holding.promise;
    expect(app.plugins.getStatus().find(e => e.instanceId === 'a')).toMatchObject({
      state: 'deactivating',
      waitingFor: ['h'],
    });
    await app.plugins.reload('b');
    const closedWithB = [...seen];
    hold.resolve();
    await first;
    await pluginsSettled(app);
    expect(closedWithB).toEqual(['b']);
    expect(seen).toEqual(['b']);
    expect(app.plugins.getPlugin('c')?.state).toBe('active');
  });
});

describe('提供者清理之前，跟随者交接落定', () => {
  it('optional 跟随者的异步清理在提供者 onDispose 之前完成，清理期间提供者仍活着（规则 11、12；接口约定「follow 交出的句柄」）', async () => {
    const app = world();
    const S = defineService<{ alive: boolean }>('t:handover:s');
    const log: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p',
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
    await app.plugins.register(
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
    await app.plugins.unload('p');
    expect(log).toEqual(['cleanup start alive=true', 'cleanup end alive=true', 'p dispose']);
    expect(app.plugins.getPlugin('follower')?.state).toBe('active');
  });

  it('required 跟随者还有站得住的别家可跟：不重启，异步清理在提供者 onDispose 之前完成，随后挂到剩下的那一家（规则 8、11、12；接口约定「follow 交出的句柄」）', async () => {
    const app = world();
    const S = defineService<{ name: string; alive: boolean }>('t:handover:required');
    const log: string[] = [];
    const provider = (name: string, priority: number) =>
      definePlugin({
        name,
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
    await app.plugins.register(provider('p', 10));
    await app.plugins.register(provider('q', 0));
    let applies = 0;
    await app.plugins.register(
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
    await app.plugins.unload('p');
    await pluginsSettled(app);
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

  function provider(log: string[], name: string, priority = 0) {
    return definePlugin({
      name,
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
  ] as const)('%s 提供者：前一个跟随者的清理还没落定时，后一个已清理完、watch 的订阅也已收到；提供者等前一个落定才清理（规则 11、12；接口约定「follow 交出的句柄」）', async action => {
    const app = world();
    const log: string[] = [];
    const slow = deferred();
    await app.plugins.register(provider(log, 'p'));
    await app.plugins.register(follower(log, 'slow', () => slow.promise));
    await app.plugins.register(follower(log, 'fast', () => {}));
    await app.plugins.register(
      definePlugin({
        name: 'listener',
        uses: { s: optional(S) },
        apply({ s }) {
          s.watch(() => void log.push('listener got changed'));
        },
      }),
    );
    const acting = app.plugins[action]('p');
    await vi.waitFor(() => {
      expect(log).toContain('fast cleanup p alive=true');
      expect(log).toContain('listener got changed');
    });
    expect(log).not.toContain('p dispose');
    slow.resolve();
    await acting;
    expect(log).toContain('p dispose');
  });

  it('注册更高优先级的提供者：前一个跟随者的清理还没落定，后一个已换到新选中的那一家（规则 9、11）', async () => {
    const app = world();
    const log: string[] = [];
    const slow = deferred();
    await app.plugins.register(provider(log, 'p1'));
    await app.plugins.register(follower(log, 'slow', () => slow.promise));
    await app.plugins.register(follower(log, 'fast', () => {}));
    await app.plugins.register(provider(log, 'p2', 10));
    expect(log).toContain('fast attach p2');
    expect(log).not.toContain('slow attach p2');
    slow.resolve();
    await vi.waitFor(() => expect(log).toContain('slow attach p2'));
  });

  it('跟随者已在切走途中（旧清理还没完成）时卸载旧提供者：提供者等这次清理落定才关（规则 11、12）', async () => {
    const app = world();
    const log: string[] = [];
    await app.plugins.register(provider(log, 'p1'));
    await app.plugins.register(
      follower(log, 'f', () => new Promise<void>(r => setTimeout(r, 20)).then(() => void log.push('f cleanup end'))),
    );
    await app.plugins.register(provider(log, 'p2', 10));
    expect(log).toContain('f cleanup p1 alive=true');
    await app.plugins.unload('p1');
    expect(log.indexOf('f cleanup end')).toBeGreaterThan(-1);
    expect(log.indexOf('f cleanup end')).toBeLessThan(log.indexOf('p1 dispose'));
  });

  it('watch 回调里等这次卸载返回：不与撤回互等（规则 3、11）', async () => {
    const app = world();
    const log: string[] = [];
    let unloading: Promise<boolean> | undefined;
    await app.plugins.register(provider(log, 'p'));
    await app.plugins.register(
      definePlugin({
        name: 'waiter',
        uses: { s: optional(S) },
        apply({ s }) {
          s.watch(async () => {
            await unloading;
            log.push('waiter settled');
          });
        },
      }),
    );
    unloading = accepted(app.plugins.unload('p'));
    const outcome = await Promise.race([
      unloading.then(() => 'done'),
      new Promise(resolve => setTimeout(() => resolve('stuck'), 300)),
    ]);
    expect(outcome).toBe('done');
    await pluginsSettled(app);
    expect(log).toEqual(['p dispose', 'waiter settled']);
  });
});

describe('包装型提供者（规则 5、6）', () => {
  it('两个包装型提供者（发布并 required 同一服务）先于底层提供者注册：它上线之后全部激活', async () => {
    const S = defineService<{ name: string }>('t:handover:wrapped');
    const app = world();
    const wrapper = (name: string) =>
      definePlugin({
        name,
        uses: { s: S, provide },
        apply({ s, provide }) {
          provide.use(S, { name: `${name}(${s.use.name})` }, { priority: 10 });
        },
      });
    await app.plugins.register(wrapper('w1'));
    await app.plugins.register(wrapper('w2'));
    await app.plugins.register(
      definePlugin({
        name: 'base',
        uses: { provide },
        apply: ({ provide }) => void provide.use(S, { name: 'base' }),
      }),
    );
    await pluginsSettled(app);
    expect(app.plugins.getStatus().map(s => `${s.instanceId}:${s.state}`)).toEqual([
      'w1:active',
      'w2:active',
      'base:active',
    ]);
  });
});

describe('归属表条目与原语在同一步里同步撤掉，不等下游交接（规则 12）', () => {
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
    await app.plugins.register(
      definePlugin({
        name: 'hub',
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
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { h: hub, provide },
        apply({ h, provide }) {
          provide.use(Q, {});
          h.use.register('tool-p');
        },
      }),
    );
    let releaseFollower!: () => void;
    await app.plugins.register(
      definePlugin({
        name: 'f',
        uses: { q: optional(Q) },
        apply({ q }) {
          q.follow(() => () => new Promise<void>(r => (releaseFollower = r)));
        },
      }),
    );
    const unloading = app.plugins.unload('p');
    await new Promise(r => setTimeout(r, 5));
    const during = names.has('tool-p');
    releaseFollower();
    await unloading;
    expect(during).toBe(false);
  });
});
