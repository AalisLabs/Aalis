import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  type PluginDefinition,
  provide,
} from '../../packages/kernel/src/index.js';
import { ServiceContainer } from '../../packages/kernel/src/primitives/services.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';
import { faultsIn, recordSignals } from '../helpers/signals.js';

// ════════════════════════════════════════════════════════════
// reload：重启、换定义是同一个动作。把当前这次激活关掉，关完回到 pending，再按登记上的定义起一次。
//   - 新定义先校验，不过的什么都不动；
//   - 校验过了当场换到登记上：旧的一次带着它自己的依赖声明关，新的一次按新的起；
//   - 停用着的登记只换不起。
// ════════════════════════════════════════════════════════════

const A = defineService<{ v: number }>('zz-reload:a');
const B = defineService<{ v: number }>('zz-reload:b');

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function makeApp() {
  const { report, signals } = recordSignals();
  const app = new Kernel({ report });
  apps.push(app);
  return { app, signals };
}
const stateOf = (app: Kernel, id: string) => app.plugins.getPlugin(id)?.state;
const statusOf = (app: Kernel, id: string) => app.plugins.getStatus().find(entry => entry.instanceId === id);

/** 发布一个服务的插件 */
const offering = (name: string, service: typeof A) =>
  definePlugin({ name, uses: { provide }, apply: ({ provide }) => void provide.use(service, { v: 1 }) });

describe('reload：关掉当前这次激活，关完再起一次', () => {
  it('不给 definition：原样重启，旧的一次关完、新的一次才起（规则 6、15）', async () => {
    const { app } = makeApp();
    const seen: string[] = [];
    let runs = 0;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          const mine = ++runs;
          seen.push(`起 ${mine}`);
          lifecycle.use.onDispose(() => void seen.push(`关 ${mine}`));
        },
      }),
    );

    expect(await app.plugins.reload('p')).toBe(true);
    expect(await app.plugins.reload('p')).toBe(true);
    expect(seen).toEqual(['起 1', '关 1', '起 2', '关 2', '起 3']);
  });

  it('给 definition：新的一次跑新定义；旧的一次按它自己的依赖声明关，之后谁站得住按新定义算（规则 8、13、15、17；接口约定「管理面」）', async () => {
    const { app } = makeApp();
    await app.plugins.register(offering('pa', A));
    await app.plugins.register(offering('pb', B));
    const cleaning = deferred();
    const release = deferred();
    const seen: string[] = [];
    const host = app.bind({ a: optional(A) });
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { a: A, lifecycle },
        apply({ lifecycle }) {
          seen.push('旧定义起');
          lifecycle.use.onDispose(async () => {
            cleaning.resolve();
            await release.promise;
            seen.push(`旧定义清理 A 还在=${host.a.present}`);
          });
        },
      }),
    );
    const next = definePlugin({ name: 'p', uses: { b: B }, apply: () => void seen.push('新定义起') });

    const reloading = app.plugins.reload('p', { definition: next });
    // 登记上已是新定义（只 required B）。旧的一次还在关，它 required 的 A 的提供者这时被卸载：等它关完才开始关
    const unloading = app.plugins.unload('pa');
    await cleaning.promise;
    expect(statusOf(app, 'pa')).toMatchObject({ state: 'deactivating', waitingFor: ['p'] });
    release.resolve();
    expect(await reloading).toBe(true);
    await unloading;
    expect(seen).toEqual(['旧定义起', '旧定义清理 A 还在=true', '新定义起']);
    expect([stateOf(app, 'p'), app.plugins.getPlugin('p')?.definition]).toEqual(['active', next]);
    expect(statusOf(app, 'p')?.uses).toEqual([{ service: B.name, kind: 'required' }]);

    // A 的提供者已经不在：新定义不 required 它，p 站得住。B 的提供者被卸载，p 才回到等待
    await app.plugins.unload('pb');
    await pluginsSettled(app);
    expect(stateOf(app, 'p')).toBe('pending');
  });

  it('新定义 required 的服务没有提供者：返回 true，登记留在 pending，服务来了按新定义起（规则 6、15）', async () => {
    const { app } = makeApp();
    let fresh = 0;
    await app.plugins.register(definePlugin({ name: 'p', apply() {} }));

    const next = definePlugin({ name: 'p', uses: { a: A }, apply: () => void fresh++ });
    expect(await app.plugins.reload('p', { definition: next })).toBe(true);
    expect([stateOf(app, 'p'), fresh]).toEqual(['pending', 0]);
    await app.plugins.register(offering('pa', A));
    await pluginsSettled(app);
    expect([stateOf(app, 'p'), fresh]).toEqual(['active', 1]);
  });

  it('缺着服务等待的登记换上不再 required 它的定义：当场起得来，那个服务之后来了也不再起一次（规则 6、15）', async () => {
    const { app } = makeApp();
    let runs = 0;
    await app.plugins.register(definePlugin({ name: 'p', uses: { a: A }, apply: () => void runs++ }));
    expect(stateOf(app, 'p')).toBe('pending');

    expect(await app.plugins.reload('p', { definition: definePlugin({ name: 'p', apply: () => void runs++ }) })).toBe(
      true,
    );
    expect([stateOf(app, 'p'), runs]).toEqual(['active', 1]);
    await app.plugins.register(offering('pa', A));
    await pluginsSettled(app);
    expect(runs).toBe(1);
  });

  it('新的一次初始化还没返回时，重载不返回（规则 15、17）', async () => {
    const { app } = makeApp();
    const gate = deferred();
    let runs = 0;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        async apply() {
          if (++runs === 2) await gate.promise;
        },
      }),
    );

    let returned = false;
    const reloading = accepted(app.plugins.reload('p')).then(ok => {
      returned = true;
      return ok;
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect([runs, returned, stateOf(app, 'p')]).toEqual([2, false, 'activating']);
    gate.resolve();
    expect(await reloading).toBe(true);
    expect(stateOf(app, 'p')).toBe('active');
  });

  it('换了定义之后，旧定义 required 的服务再变动不牵连它：判谁站不住时不去看它（规则 8、15）', async () => {
    const { app } = makeApp();
    await app.plugins.register(offering('pa', A));
    await app.plugins.register(offering('pb', B));
    await app.plugins.register(definePlugin({ name: 'p', uses: { a: A }, apply() {} }));
    expect(await app.plugins.reload('p', { definition: definePlugin({ name: 'p', uses: { b: B }, apply() {} }) })).toBe(
      true,
    );

    // 卸载 A 的提供者：编排从变动过的服务往外找 required 它的插件，逐个问它们发布了什么。归属标识的描述就是实例 id
    const asked: Array<string | undefined> = [];
    const { offered } = ServiceContainer.prototype;
    const spy = vi.spyOn(ServiceContainer.prototype, 'offered').mockImplementation(function (
      this: ServiceContainer,
      owner,
    ) {
      asked.push(owner.description);
      return offered.call(this, owner);
    });
    const unloading = app.plugins.unload('pa');
    spy.mockRestore();
    await unloading;
    expect(asked).toContain('pa');
    expect(asked).not.toContain('p');
    expect(stateOf(app, 'p')).toBe('active');
  });

  it('重载途中再重载：以最后一次给的为准，只再起一次（规则 6、15）', async () => {
    const { app } = makeApp();
    const release = deferred();
    const seen: unknown[] = [];
    const version = (n: number) =>
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          seen.push(n);
          lifecycle.use.onDispose(() => release.promise);
        },
      });
    await app.plugins.register(version(1));

    const first = app.plugins.reload('p', { definition: version(2) });
    const second = app.plugins.reload('p', { definition: version(3) });
    release.resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(seen).toEqual([1, 3]);
  });

  it('记着失败的登记：清掉失败再试一次（规则 7、15）', async () => {
    const { app } = makeApp();
    let broken = true;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        apply() {
          if (broken) throw new Error('<初始化失败>');
        },
      }),
    );
    await pluginsSettled(app);
    expect(stateOf(app, 'p')).toBe('error');

    broken = false;
    expect(await app.plugins.reload('p')).toBe(true);
    expect([stateOf(app, 'p'), app.plugins.getPlugin('p')?.failure]).toEqual(['active', undefined]);
  });
});

describe('reload：停用着的登记只换不起', () => {
  it('返回 true，状态仍是 disabled；启用时按新的定义起（规则 15、17）', async () => {
    const { app, signals } = makeApp();
    const seen: string[] = [];
    await app.plugins.register(definePlugin({ name: 'p', apply: () => void seen.push('旧定义') }), undefined, {
      disabled: true,
    });

    const next = definePlugin({ name: 'p', apply: () => void seen.push('新定义') });
    expect(await app.plugins.reload('p', { definition: next })).toBe(true);
    expect([stateOf(app, 'p'), seen, faultsIn(signals)]).toEqual(['disabled', [], []]);
    expect(await app.plugins.enable('p')).toBe(true);
    expect(seen).toEqual(['新定义']);
  });

  it('停用着、上一次激活还在关：当即兑现，不等它关完；换上的定义到启用时才用（规则 15）', async () => {
    const { app } = makeApp();
    const cleanup = deferred<void>();
    const seen: unknown[] = [];
    const version = (n: number) =>
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          seen.push(n);
          lifecycle.use.onDispose(() => cleanup.promise);
        },
      });
    await app.plugins.register(version(1));
    const closed = accepted(app.plugins.disable('p'));
    expect(stateOf(app, 'p')).toBe('deactivating');

    expect(await app.plugins.reload('p', { definition: version(2) })).toBe(true);
    expect([stateOf(app, 'p'), seen]).toEqual(['deactivating', [1]]);

    cleanup.resolve();
    await closed;
    expect(stateOf(app, 'p')).toBe('disabled');
    expect(await app.plugins.enable('p')).toBe(true);
    expect(seen).toEqual([1, 2]);
  });

  it('换了定义：状态条目里取自定义的几项变了，订阅方收到一次通知（规则 15、18；接口约定「管理面」）', async () => {
    const { app } = makeApp();
    await app.plugins.register(definePlugin({ name: 'p', apply() {} }), undefined, { disabled: true });
    await pluginsSettled(app);
    let pokes = 0;
    app.plugins.watch(() => void pokes++);
    await pluginsSettled(app);
    const before = pokes;

    const next = definePlugin({ name: 'p', displayName: '换过的', uses: { a: A }, apply() {} });
    expect(await app.plugins.reload('p', { definition: next })).toBe(true);
    await pluginsSettled(app);
    const entry = app.plugins.getStatus().find(status => status.instanceId === 'p');
    expect([entry?.state, entry?.uses.map(use => use.service)]).toEqual(['disabled', [A.name]]);
    expect(app.plugins.getPlugin('p')?.definition).toBe(next);
    expect(pokes - before).toBe(1);
  });
});

describe('reload：新定义先校验，不过的什么都不动（规则 15）', () => {
  it('新定义校验不过（没有 apply）：返回 false、报一条，在跑的那一次不动', async () => {
    const { app, signals } = makeApp();
    let runs = 0;
    const original = definePlugin({ name: 'p', apply: () => void runs++ });
    await app.plugins.register(original);
    expect(runs).toBe(1);

    expect(app.plugins.reload('p', { definition: { name: 'p' } as PluginDefinition })).toBe(false);
    await pluginsSettled(app);
    expect(faultsIn(signals)).toEqual([
      {
        code: 'plugin-reload-invalid',
        instance: 'p',
        error: expect.objectContaining({ code: 'plugin-apply-not-function', plugin: 'p' }),
      },
    ]);
    expect([runs, stateOf(app, 'p')]).toEqual([1, 'active']);
    expect(app.plugins.getPlugin('p')?.definition).toBe(original);
  });

  it('换上名字不同的定义：照换，实例 id 不变，状态里的 name 跟着新定义', async () => {
    const { app, signals } = makeApp();
    const ran: string[] = [];
    await app.plugins.register(definePlugin({ name: 'p', apply: () => void ran.push('p') }));
    const renamed = definePlugin({ name: 'q', apply: () => void ran.push('q') });
    expect(await app.plugins.reload('p', { definition: renamed })).toBe(true);
    expect(ran).toEqual(['p', 'q']);
    expect(app.plugins.getStatus().map(s => [s.instanceId, s.name, s.state])).toEqual([['p', 'q', 'active']]);
    expect(faultsIn(signals)).toEqual([]);
  });
});

describe('reload：与别的管理动作同一套前置检查（规则 15、16）', () => {
  it('不在注册表、卸载在途、停机之后：返回 false，各报一条写明是哪一种，不报故障', async () => {
    const { app, signals } = makeApp();
    const release = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply: ({ lifecycle }) => void lifecycle.use.onDispose(() => release.promise),
      }),
    );

    expect(app.plugins.reload('nobody')).toBe(false);
    const unloading = app.plugins.unload('p');
    expect(app.plugins.reload('p')).toBe(false);
    release.resolve();
    await unloading;
    await app.plugins.register(definePlugin({ name: 'q', apply() {} }));
    await app.stop();
    expect(app.plugins.reload('q')).toBe(false);
    await macrotask();
    expect(signals.filter(signal => signal.code === 'action-refused')).toEqual([
      { code: 'action-refused', instance: 'nobody', action: 'reload', reason: 'absent' },
      { code: 'action-refused', instance: 'p', action: 'reload', reason: 'unloading' },
      { code: 'action-refused', instance: 'q', action: 'reload', reason: 'stopping' },
    ]);
    expect(faultsIn(signals)).toEqual([]);
  });
});
