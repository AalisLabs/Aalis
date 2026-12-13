import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  lifecycle,
  optional,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 内置三项与第三方服务同一种登记：根激活经 provide 独占登记，提供者是「身份 → 门面」，
// 认得出调用方的激活就交出它的门面。原语登记按身份归属，拆卸时一次同步全部切断。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function world() {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  return app;
}
/** 只为测试造的描述符：把资源口的身份交给 apply，供以调用方自己的身份调用内置提供者 */
const me = defineService<unknown, symbol>('t:uniform:me', port => port.identity);

const BUILTINS = ['lifecycle', 'provide', 'services'];

describe('内置服务与第三方同一种登记', () => {
  it('三项都由根激活独占登记，第三方不能顶替，服务页看到的元数据与宿主服务同形（规则 9；接口约定「基础服务」）', () => {
    const app = world();
    const host = app.bind({ provide, services });
    for (const name of [...BUILTINS, 'plugins']) {
      expect(host.services.use.inspect(name), name).toEqual([
        expect.objectContaining({ contextId: 'root', exclusive: true }),
      ]);
    }
    expect(() => host.provide.use(lifecycle, () => ({}) as never)).toThrow('独占');
  });

  it('没声明 lifecycle，经 services 动态查：内置提供者凭调用方自己的身份交出它的门面，认不出的身份一律拒绝（接口约定「基础服务」、接口约定「动态查询」、接口约定「资源口」）', async () => {
    const app = world();
    let ownId: string | undefined;
    let unknown: unknown;
    await app.plugins.register(
      definePlugin({
        name: 'lookup',
        uses: { services, me: optional(me) },
        apply({ services, me }) {
          ownId = services.use.get(lifecycle)!(me.use).id;
          try {
            services.use.get(lifecycle)!(Symbol('x'));
          } catch (error) {
            unknown = error;
          }
        },
      }),
    );
    expect(app.plugins.getPlugin('lookup')?.state).toBe('active');
    expect(ownId).toBe('lookup');
    expect(String(unknown)).toContain('内置服务 "lifecycle" 收到的身份不属于任何在册的激活');
  });

  it('经动态查询以自己身份取到的 provide 登记的服务同样归自己、卸载即撤回（规则 1、3；接口约定「动态查询」、接口约定「资源口」）', async () => {
    const app = world();
    const S = defineService<{ v: number }>('t:uniform:dynamic');
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { services, me: optional(me) },
        apply({ services, me }) {
          services.use.get(provide)!(me.use)(S, { v: 1 });
        },
      }),
    );
    const host = app.bind({ services });
    expect(host.services.use.inspect(S)).toEqual([expect.objectContaining({ contextId: 'p' })]);
    await app.plugins.unload('p');
    expect(host.services.use.get(S)).toBeUndefined();
  });
});

describe('原语登记按身份整体切断，不逐条记清理链', () => {
  it('本激活的跟随清理与 onDispose 运行时，自己的服务登记已不可见（规则 12）', async () => {
    const app = world();
    const S = defineService<{ v: number }>('t:uniform:s');
    const Mine = defineService<{ v: number }>('t:uniform:mine');
    const host = app.bind({ provide, services });
    host.provide.use(S, { v: 1 });
    const seen: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'cut',
        uses: { provide, lifecycle, s: S },
        apply({ provide, lifecycle, s }) {
          provide.use(Mine, { v: 2 });
          const probe = (where: string) =>
            void seen.push(`${where} mine=${host.services.use.get(Mine) ? 'visible' : 'gone'}`);
          s.follow(() => () => probe('follow-cleanup'));
          lifecycle.use.onDispose(() => probe('onDispose'));
        },
      }),
    );
    await app.plugins.unload('cut');
    expect(seen).toEqual(['follow-cleanup mine=gone', 'onDispose mine=gone']);
  });

  it('手动退订直接撤原语登记：退订后服务条目消失并发出变更通知（规则 11；接口约定「退订」）', async () => {
    const app = world();
    const S = defineService<{ v: number }>('t:uniform:manual');
    const gone: string[] = [];
    const host = app.bind({ services, s: optional(S) });
    host.s.watch(() => void gone.push(S.name));
    let off!: () => void;
    await app.plugins.register(
      definePlugin({
        name: 'manual',
        uses: { provide },
        apply({ provide }) {
          off = provide.use(S, { v: 1 });
        },
      }),
    );
    expect(host.services.use.get(S)).toEqual({ v: 1 });
    gone.length = 0;
    off();
    expect(host.services.use.get(S)).toBeUndefined();
    await Promise.resolve();
    expect(gone).toEqual([S.name]);
  });
});
