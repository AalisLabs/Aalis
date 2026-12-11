import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  type KernelFailureCode,
  lifecycle,
  optional,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { accepted } from '../helpers/accepted.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// 插件失败只存一份：记录上是抛出的原值 failure；内核自己的失败是挂 code 与数据的普通 Error。
// 展示值（插件显示名、服务提供者的 label）内核不读、不校验，原样转交给展示方。
// ════════════════════════════════════════════════════════════

const apps: Kernel[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function world() {
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  return app;
}

/** 某个失败带的 code 与数据属性 */
const coded = (code: KernelFailureCode, data: Record<string, unknown>) => expect.objectContaining({ code, ...data });

describe('插件失败', () => {
  it('failure 是 apply 抛出的原值；失败的那一刻就有值，关的期间是 deactivating、关完是 error；getStatus 与 getPlugin 一致（规则 7、17；接口约定「管理面」）', async () => {
    const app = world();
    const thrown = new Error('外层', { cause: new Error('内层') });
    const cleanup = deferred();
    await app.plugins.register(
      definePlugin({
        name: 'broken',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.onDispose(() => cleanup.promise);
          throw thrown;
        },
      }),
    );
    const expectEntry = (state: string) => {
      const entry = app.plugins.getPlugin('broken')!;
      expect(entry.state).toBe(state);
      expect(entry.failure).toBe(thrown);
      const status = app.plugins.getStatus().find(s => s.instanceId === 'broken')!;
      expect(status.state).toBe(state);
      expect(status.failure).toBe(thrown);
    };
    // 清理卡着：还在关
    expectEntry('deactivating');
    cleanup.resolve();
    await pluginsSettled(app);
    expectEntry('error');
  });

  it.each(['enable', 'reload'] as const)('%s 之后重新激活成功，failure 清掉（规则 7、15）', async action => {
    const app = world();
    let attempts = 0;
    await app.plugins.register(
      definePlugin({
        name: 'flaky',
        apply() {
          if (++attempts === 1) throw new Error('第一次失败');
        },
      }),
    );
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('flaky')!.failure).toBeInstanceOf(Error);
    await app.plugins[action]('flaky');
    const entry = app.plugins.getPlugin('flaky')!;
    expect(entry.state).toBe('active');
    expect(entry.failure).toBeUndefined();
  });

  it('抛出 undefined（或不带值的 reject）时 failure 换成说明它的 Error（规则 7、17）', async () => {
    const app = world();
    await app.plugins.register(definePlugin({ name: 'silent', apply: () => Promise.reject() }));
    await pluginsSettled(app);
    const entry = app.plugins.getPlugin('silent')!;
    expect(entry.state).toBe('error');
    expect(entry.failure).toBeInstanceOf(Error);
    expect((entry.failure as Error).message).toBe('undefined');
  });

  it('抛出 null 时 failure 就是 null，照样记着失败：换成 Error 的只有 undefined', async () => {
    const app = world();
    await app.plugins.register(definePlugin({ name: 'nil', apply: () => Promise.reject(null) }));
    await pluginsSettled(app);
    const entry = app.plugins.getPlugin('nil')!;
    expect(entry.state).toBe('error');
    expect(entry.failure).toBeNull();
  });

  it('disable 清掉上一次的失败', async () => {
    const app = world();
    await app.plugins.register(
      definePlugin({
        name: 'broken',
        apply() {
          throw new Error('坏了');
        },
      }),
    );
    await app.plugins.disable('broken');
    expect(app.plugins.getPlugin('broken')!.failure).toBeUndefined();
  });

  it('reload 清掉上一次的失败：required 依赖此刻不在、转回 pending 时不留旧的失败原因（规则 15、17）', async () => {
    const app = world();
    const dep = defineService<object>('t:failure-dep');
    const off = app.bind({ provide }).provide.use(dep, {});
    await app.plugins.register(
      definePlugin({
        name: 'flaky',
        uses: { dep },
        apply() {
          throw new Error('激活失败');
        },
      }),
    );
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('flaky')!.state).toBe('error');
    off();
    await app.plugins.reload('flaky');
    const entry = app.plugins.getPlugin('flaky')!;
    expect(entry.state).toBe('pending');
    expect(entry.failure).toBeUndefined();
  });

  it('激活失败的那次 apply 里登记的插件照常激活（规则 6、7）', async () => {
    const app = world();
    let late: Promise<unknown> | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'failing',
        async apply() {
          await null;
          late = accepted(app.plugins.register(definePlugin({ name: 'late', apply() {} })));
          throw new Error('激活失败');
        },
      }),
    );
    await late;
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('failing')?.state).toBe('error');
    expect(app.plugins.getPlugin('late')?.state).toBe('active');
  });
});

describe('内核自己的失败带 code', () => {
  it('独占登记期间再登记同名：exclusive-conflict，service 是服务名（规则 9）', async () => {
    const app = world();
    const solo = defineService<object>('__t:failure-solo');
    app.bind({ provide }).provide.use(solo, {}, { exclusive: true });
    await app.plugins.register(
      definePlugin({
        name: 'intruder',
        uses: { provide },
        apply({ provide }) {
          provide.use(solo, {});
        },
      }),
    );
    expect(app.plugins.getPlugin('intruder')!.failure).toEqual(
      coded('exclusive-conflict', { service: '__t:failure-solo' }),
    );
  });

  it('选不到提供者：service-unavailable，钉住失效给 provider（规则 10）', async () => {
    const app = world();
    const kv = defineService<{ tag: string }>('__t:failure-kv');
    const host = app.bind({ provide });
    const off = host.provide.use(kv, { tag: 'a' }, { entryId: 'a' });
    let selection: { use: { tag: string }; list(): { use: { tag: string } }[] };
    await app.plugins.register(
      definePlugin({
        name: 'reader',
        uses: { kv: optional(kv) },
        apply({ kv }) {
          selection = kv;
        },
      }),
    );
    const pinned = selection!.list()[0].use;
    off();
    const thrown = (read: () => unknown) => {
      try {
        read();
      } catch (err) {
        return err;
      }
      throw new Error('应当抛错');
    };
    expect(thrown(() => selection.use.tag)).toEqual(coded('service-unavailable', { service: '__t:failure-kv' }));
    expect((thrown(() => selection.use.tag) as { provider?: string }).provider).toBeUndefined();
    host.provide.use(kv, { tag: 'a2' }, { entryId: 'a' });
    expect(thrown(() => pinned.tag)).toEqual(
      coded('service-unavailable', { service: '__t:failure-kv', provider: 'a' }),
    );
    expect((thrown(() => pinned.tag) as Error).name).toBe('ServiceUnavailableError');
  });
});

describe('展示值原样转交', () => {
  const display = { i18n: '@t/display', key: 'name', source: '显示名' };

  it('插件显示名：状态列表不带，展示方从登记上的定义读', async () => {
    const app = world();
    await app.plugins.register(definePlugin({ name: 'shown', displayName: display, apply() {} }));
    const status = app.plugins.getStatus().find(s => s.instanceId === 'shown')!;
    expect(Object.keys(status).sort()).toEqual(['failure', 'instanceId', 'name', 'state', 'uses', 'waitingFor']);
    expect(app.plugins.getPlugin('shown')?.definition.displayName).toBe(display);
  });

  it('服务提供者的 label：inspect、all 与选择层的条目原样给出（接口约定「动态查询」）', async () => {
    const app = world();
    const labelled = defineService<object>('__t:failure-labelled');
    const host = app.bind({ provide, services });
    host.provide.use(labelled, {}, { label: display });
    expect(host.services.use.inspect(labelled)[0].label).toBe(display);
    expect(host.services.use.all(labelled)[0].label).toBe(display);
    let label: unknown;
    await app.plugins.register(
      definePlugin({
        name: 'lister',
        uses: { labelled },
        apply({ labelled }) {
          label = labelled.list()[0].label;
        },
      }),
    );
    expect(label).toBe(display);
  });
});

describe('内核错误类带名称（规则 10）', () => {
  it('ServiceUnavailableError 的 name 与 stack 首行都是类名', () => {
    const app = world();
    const missing = defineService<{ ping(): void }>('failure-missing');
    let unavailable: unknown;
    try {
      app.bind({ missing }).missing.use.ping();
    } catch (error) {
      unavailable = error;
    }
    expect(unavailable).toBeInstanceOf(Error);
    expect((unavailable as Error).name).toBe('ServiceUnavailableError');
    expect((unavailable as Error).stack).toMatch(/^ServiceUnavailableError: 服务 "failure-missing" 不可用/);
  });
});
