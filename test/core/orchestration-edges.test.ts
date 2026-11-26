import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type App,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  optional,
  type PluginDefinition,
  provide,
} from '../../packages/core/src/index.js';
import { PluginManager } from '../../packages/core/src/orchestration/plugin.js';
import { ServiceContainer } from '../../packages/core/src/primitives/services.js';
import { activationOf, createInspectableApp } from '../helpers/inspectable-app.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 编排层的边缘路径：required 真环、关闭计划里的混合依赖环、
// 管理动作的幂等早退、卸载在途时的 join、注册期与激活期的非 Error 抛出值。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function world() {
  const lines: Array<{ level: 'debug' | 'info' | 'warn' | 'error'; text: string }> = [];
  const record =
    (level: 'debug' | 'info' | 'warn' | 'error') =>
    (...args: unknown[]) =>
      void lines.push({ level, text: args.map(String).join(' ') });
  const logger: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => logger,
  };
  const app = createInspectableApp({ logLevel: 'debug', logger });
  apps.push(app);
  const at = (level: 'debug' | 'info' | 'warn' | 'error') =>
    lines.filter(line => line.level === level).map(line => line.text);
  return { app, at, host: app.bind({ provide }).provide };
}

const stateOf = (app: App, id: string) => app.plugins.getPlugin(id)?.state;

describe('required 真环', () => {
  it('互为 required、没有别的提供者：环内谁也起不来，环外的照常激活；有第三方同时提供两项后两者都起来', async () => {
    const w = world();
    const a = defineService<object>('zz-oe-cyc-a');
    const b = defineService<object>('zz-oe-cyc-b');
    const applied: string[] = [];
    await w.app.plugin(definePlugin({ name: 'outside', apply: () => void applied.push('outside') }));
    await w.app.plugin(
      definePlugin({
        name: 'cyc-a',
        uses: { b, provide },
        apply({ provide }) {
          applied.push('cyc-a');
          provide.use(a, {});
        },
      }),
    );
    await w.app.plugin(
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
    await w.app.plugin(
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

describe('关停编排：混合依赖环', () => {
  it('混合环先放行只被 optional 边挡着的收尾，剩下的纯 required 环再放行全部收尾并告警', async () => {
    const w = world();
    const s = defineService<object>('zz-oe-mix-s');
    const t = defineService<object>('zz-oe-mix-t');
    const x = defineService<object>('zz-oe-mix-x');
    await w.app.plugin(
      definePlugin({ name: 'seed', uses: { provide }, apply: ({ provide }) => void provide.use(s, {}) }),
    );
    // y required s、optional 用 x 的服务；x required y 的 t：x ⇄ y 是混合环
    await w.app.plugin(
      definePlugin({
        name: 'y',
        uses: { s, xs: optional(x), provide },
        apply: ({ provide }) => void provide.use(t, {}),
      }),
    );
    await w.app.plugin(
      definePlugin({ name: 'x', uses: { t, provide }, apply: ({ provide }) => void provide.use(x, {}) }),
    );
    // w required t，又以更高优先级顶替 s：y ⇄ w 是纯 required 环
    await w.app.plugin(
      definePlugin({
        name: 'w',
        uses: { t, provide },
        apply: ({ provide }) => void provide.use(s, {}, { priority: 10 }),
      }),
    );
    expect(w.app.plugins.getStatus().every(p => p.state === 'active')).toBe(true);

    await w.app.stop();
    expect(w.at('debug').filter(line => line.includes('optional 依赖成环'))).toHaveLength(1);
    expect(w.at('warn').filter(line => line.includes('required 依赖成环'))).toEqual([
      '关停顺序：required 依赖成环 [w, y]，环内成员先全部收尾再关，有的消费者清理时提供者已收尾',
    ]);
  });

  it('成环时放行的收尾在计划里只排一次：它的消费者关完之后不再排一遍，收尾抛错只记一笔', async () => {
    const w = world();
    const a = defineService<object>('zz-oe-once-a');
    const b = defineService<object>('zz-oe-once-b');
    // 互为 optional：停机时成环，两者的收尾先放行
    await w.app.plugin(
      definePlugin({
        name: 'once-a',
        uses: { provide, b: optional(b) },
        apply: ({ provide }) => void provide.use(a, {}),
      }),
    );
    await w.app.plugin(
      definePlugin({
        name: 'once-b',
        uses: { provide, a: optional(a) },
        apply: ({ provide }) => void provide.use(b, {}),
      }),
    );
    const onceA = activationOf(w.app, 'once-a')!;
    onceA.resources.drain = () => {
      throw new Error('注入的收尾故障');
    };
    await w.app.stop();
    expect(w.at('error').filter(text => text.startsWith('关停 "once-a" 的'))).toEqual([
      expect.stringContaining('关停 "once-a" 的收尾阶段抛错'),
      expect.stringContaining('关停 "once-a" 的关闭阶段抛错'),
    ]);
  });
});

describe('管理动作的幂等早退', () => {
  it('已启用再 enable、已禁用再 disable：直接返回 true，不重跑激活也不重复登记', async () => {
    const w = world();
    let applies = 0;
    await w.app.plugin(definePlugin({ name: 'steady', apply: () => void applies++ }));
    expect(stateOf(w.app, 'steady')).toBe('active');

    expect(await w.app.plugins.enable('steady')).toBe(true);
    await pluginsSettled(w.app);
    expect(stateOf(w.app, 'steady')).toBe('active');
    expect(applies).toBe(1);
    expect(w.at('info').filter(x => x.includes('插件已启用'))).toEqual([]);

    expect(await w.app.plugins.disable('steady')).toBe(true);
    expect(await w.app.plugins.disable('steady')).toBe(true);
    expect(stateOf(w.app, 'steady')).toBe('disabled');
    expect(w.at('info').filter(x => x.includes('插件已禁用'))).toEqual(['插件已禁用: steady']);
  });
});

describe('卸载在途时再 unload', () => {
  it('第二次返回时条目已离开注册表，可立即重新注册；第一次收尾不误删新条目', async () => {
    const w = world();
    const missing = defineService<object>('zz-oe-missing');
    const stale = definePlugin({ name: 'waiting', uses: { missing }, apply() {} });
    const fresh = definePlugin({ name: 'waiting', apply() {} });
    await w.app.plugin(stale);
    expect(stateOf(w.app, 'waiting')).toBe('pending');

    const first = w.app.plugins.unload('waiting');
    // 第一次已把条目写成 disposed、还没摘出注册表：第二次走 join 分支
    expect(stateOf(w.app, 'waiting')).toBe('disposed');
    let reRegister: Promise<boolean> | undefined;
    const second = w.app.plugins.unload('waiting').then(ok => {
      // 第二次返回的那一刻：旧条目已摘除，同名立即可注册
      reRegister = w.app.plugins.register(fresh);
      return ok;
    });
    expect(await second).toBe(true);
    expect(await reRegister).toBe(true);
    expect(await first).toBe(true);
    expect(w.app.plugins.getPlugin('waiting')?.definition).toBe(fresh);
    expect(stateOf(w.app, 'waiting')).toBe('active');
  });
});

describe('非 Error 抛出值的文案', () => {
  it('注册期校验以非 Error 值抛出：按 String 化的原因记 error 并拒绝注册', async () => {
    const w = world();
    const definition = {
      name: 'odd-def',
      get uses(): never {
        throw 'uses 读取失败';
      },
      apply() {},
    } as unknown as PluginDefinition;
    expect(await w.app.plugins.register(definition)).toBe(false);
    expect(w.at('error')).toContain('插件的定义、实例 id 或登记选项无效，拒绝注册: uses 读取失败');
    expect(w.app.plugins.getPlugin('odd-def')).toBeUndefined();
  });

  it('apply 以非 Error 值拒绝：error 态的文案是 String 化的原值', async () => {
    const w = world();
    await w.app.plugin(definePlugin({ name: 'odd-apply', apply: () => Promise.reject(404) }));
    const status = w.app.plugins.getStatus().find(p => p.instanceId === 'odd-apply');
    expect(status?.state).toBe('error');
    expect(status?.error).toBe('404');
    expect(w.at('error')).toContain('插件 "odd-apply" 激活失败: 404');
  });
});

describe('保留的安全网：故障注入', () => {
  it('关停计划里某个激活的阶段抛错：逐阶段记 error 点名，其余激活照常关闭、计划完成（故障激活自身的清理不保证）', async () => {
    const { app, at } = world();
    const disposed: string[] = [];
    app.bind({ lifecycle }).lifecycle.use.onDispose(() => void disposed.push('root'));
    // 后登记的先关：a 排在 b 前面，a 的两个阶段都抛错之后，b 与根激活仍要关
    for (const name of ['b', 'a']) {
      await app.plugin(
        definePlugin({
          name,
          uses: { lifecycle },
          apply({ lifecycle }) {
            lifecycle.use.onDispose(() => void disposed.push(name));
          },
        }),
      );
    }
    const a = activationOf(app, 'a')!;
    a.resources.drain = () => {
      throw new Error('注入的收尾故障');
    };
    a.resources.disposeAsync = () => {
      throw new Error('注入的关闭故障');
    };
    await app.stop();
    expect(at('error').filter(text => text.startsWith('关停 "a" 的'))).toEqual([
      '关停 "a" 的收尾阶段抛错: Error: 注入的收尾故障',
      '关停 "a" 的关闭阶段抛错: Error: 注入的关闭故障',
    ]);
    expect(disposed).toEqual(['b', 'root']);
  });

  it('停机编排整体抛错：stop() 以该错误拒绝，再调拿到同一个结果', async () => {
    const { app } = world();
    const broken = vi.spyOn(PluginManager.prototype, 'stop').mockRejectedValue(new Error('注入的停机故障'));
    const stopping = app.stop();
    await expect(stopping).rejects.toThrow('注入的停机故障');
    broken.mockRestore();
    expect(app.stop()).toBe(stopping);
  });

  it('拆卸编排整体抛错：记「拆卸抛错」，登记仍清掉激活引用，重启照常起来', async () => {
    const { app, at } = world();
    let applied = 0;
    await app.plugin(definePlugin({ name: 'solo', apply: () => void applied++ }));
    const solo = activationOf(app, 'solo')!;
    solo.providers = () => {
      throw new Error('注入的编排故障');
    };
    // 旧激活的 disposeAsync() 不落定的话 bounce 一直等：与一轮宏任务比快
    const bounced = await Promise.race([
      app.plugins.bounce('solo'),
      new Promise<'still waiting'>(resolve => setImmediate(() => resolve('still waiting'))),
    ]);
    expect(at('error').filter(text => text.includes('拆卸抛错'))).toHaveLength(1);
    expect([bounced, stateOf(app, 'solo'), applied]).toEqual([true, 'active', 2]);
  });

  it('服务上线触发的评估抛错（问容器某个服务有没有没在关的提供者时意外抛出）：记 error，不外泄成未处理拒绝，之后的评估照常进行', async () => {
    const { app, at, host } = world();
    const dep = defineService<object>('t:edges:reactive-dep');
    await app.plugin(definePlugin({ name: 'consumer', uses: { dep }, apply() {} }));
    expect(stateOf(app, 'consumer')).toBe('pending');
    // 评估判一条登记该不该起时要问容器「这个服务有没有没在关的提供者」：在那里注入故障
    const broken = vi.spyOn(ServiceContainer.prototype, 'survives').mockImplementation(() => {
      throw new Error('注入的故障');
    });
    host.use(dep, {});
    await new Promise<void>(resolve => setImmediate(resolve));
    broken.mockRestore();
    expect(at('error')).toEqual(['评估报错: Error: 注入的故障']);
    // 这一次评估半途抛了：排着的标记不能留着，之后登记的照常起来
    const waited = await Promise.race([
      app.plugin(definePlugin({ name: 'after', apply() {} })).then(() => 'settled'),
      new Promise(resolve => setTimeout(() => resolve('hung'), 200)),
    ]);
    expect(waited).toBe('settled');
    expect(stateOf(app, 'after')).toBe('active');
  });

  it('评估半途抛错：订阅插件状态的照样收到这一次通知', async () => {
    const { app, at, host } = world();
    const dep = defineService<object>('t:edges:fault-watch');
    await app.plugin(definePlugin({ name: 'consumer', uses: { dep }, apply() {} }));
    let notified = 0;
    app.plugins.watch(() => void notified++);
    const broken = vi.spyOn(ServiceContainer.prototype, 'survives').mockImplementation(() => {
      throw new Error('注入的故障');
    });
    host.use(dep, {});
    await new Promise<void>(resolve => setImmediate(resolve));
    broken.mockRestore();
    expect(at('error')).toEqual(['评估报错: Error: 注入的故障']);
    expect(notified).toBe(1);
  });

  it('登记引出的评估抛错：记 error，等着这次评估的登记照常返回、不把错抛给调用方', async () => {
    const { app, at } = world();
    const svc = defineService<object>('t:edges:fault-queued');
    const broken = vi.spyOn(ServiceContainer.prototype, 'survives').mockImplementation(() => {
      throw new Error('注入的故障');
    });
    // 判 needs 该不该起时抛出。评估不落定的话登记一直等：与一轮宏任务比快
    const registered = await Promise.race([
      app.plugin(definePlugin({ name: 'needs', uses: { svc }, apply() {} })),
      new Promise<'still waiting'>(resolve => setImmediate(() => resolve('still waiting'))),
    ]);
    broken.mockRestore();
    expect(registered).toBe(true);
    expect(at('error')).toEqual(['评估报错: Error: 注入的故障']);
  });

  it('同一个同步段里的两次登记并进一次评估：评估抛错只记一条 error', async () => {
    const { app, at } = world();
    const svc = defineService<object>('t:edges:fault-merged');
    const broken = vi.spyOn(ServiceContainer.prototype, 'survives').mockImplementation(() => {
      throw new Error('注入的故障');
    });
    // 两条登记判该不该起时都会抛出：各排一次评估的话记两条
    void app.plugin(definePlugin({ name: 'first', uses: { svc }, apply() {} }));
    void app.plugin(definePlugin({ name: 'second', uses: { svc }, apply() {} }));
    await new Promise<void>(resolve => setImmediate(resolve));
    broken.mockRestore();
    expect(at('error')).toEqual(['评估报错: Error: 注入的故障']);
  });
});
