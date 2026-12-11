import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, provide, services } from '../../packages/kernel/src/index.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 一条登记归登记它的那次激活，不看条目的逻辑身份（entryId）：inspect 每一条的 seat 是登记方的位次（宿主的根是空串，
// 插件是它的实例 id），登记方关闭时它的条目随之撤回。

const apps: Kernel[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

function world() {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  const host = app.bind({ provide, services });
  /** 该服务此刻各条的逻辑身份与位次 */
  const seats = (service: { name: string }) =>
    host.services.use.inspect(service.name).map(({ contextId, seat }) => [contextId, seat]);
  return { app, host, seats };
}

describe('inspect 的每一条带登记方的位次 seat', () => {
  it('宿主的根登记的是空串，给了 entryId 也是（接口约定「动态查询」）', () => {
    const service = defineService<object>('__t:seat-root');
    const { host, seats } = world();
    host.provide.use(service, {});
    host.provide.use(service, {}, { entryId: 'root/b' });
    expect(seats(service)).toEqual([
      ['root', ''],
      ['root/b', ''],
    ]);
  });

  it('插件登记的是它的实例 id：带后缀的实例是完整的实例 id（接口约定「动态查询」）', async () => {
    const service = defineService<object>('__t:seat-plugin');
    const { app, seats } = world();
    const giver = definePlugin({
      name: 'giver',
      uses: { provide },
      apply: ({ provide }) => void provide.use(service, {}),
    });
    await app.plugins.register(giver);
    await app.plugins.register(giver, 'giver:2');
    expect(seats(service)).toEqual([
      ['giver', 'giver'],
      ['giver:2', 'giver:2'],
    ]);
  });

  it('同一个插件在同一服务下登记两条（各带 entryId）：两条的 seat 都是它（接口约定「动态查询」）', async () => {
    const service = defineService<object>('__t:seat-twice');
    const { app, seats } = world();
    await app.plugins.register(
      definePlugin({
        name: 'twice',
        uses: { provide },
        apply({ provide }) {
          provide.use(service, {}, { entryId: 'twice/a' });
          provide.use(service, {}, { entryId: 'twice/b' });
        },
      }),
    );
    expect(seats(service)).toEqual([
      ['twice/a', 'twice'],
      ['twice/b', 'twice'],
    ]);
  });

  it('替别的逻辑身份登记（entryId 是另一个插件的名字）：seat 仍是登记方；那个插件卸载不撤这一条，登记方卸载才撤（规则 1、3；接口约定「动态查询」、接口约定「发布的选项」）', async () => {
    const service = defineService<object>('__t:seat-proxy');
    const { app, seats } = world();
    await app.plugins.register(
      definePlugin({
        name: 'proxy',
        uses: { provide },
        apply: ({ provide }) => void provide.use(service, {}, { entryId: 'claimant' }),
      }),
    );
    await app.plugins.register(definePlugin({ name: 'claimant', apply() {} }));
    expect(seats(service)).toEqual([['claimant', 'proxy']]);
    await app.plugins.unload('claimant');
    expect(seats(service)).toEqual([['claimant', 'proxy']]);
    await app.plugins.unload('proxy');
    expect(seats(service)).toEqual([]);
  });

  it('插件停用后它的条目不在了，别的登记方的照旧（规则 1、3；接口约定「动态查询」）', async () => {
    const service = defineService<object>('__t:seat-gone');
    const { app, host, seats } = world();
    host.provide.use(service, {});
    const giver = (name: string) =>
      definePlugin({ name, uses: { provide }, apply: ({ provide }) => void provide.use(service, {}) });
    await app.plugins.register(giver('a'));
    await app.plugins.register(giver('b'));
    expect(seats(service)).toEqual([
      ['root', ''],
      ['a', 'a'],
      ['b', 'b'],
    ]);
    await app.plugins.disable('a');
    expect(seats(service)).toEqual([
      ['root', ''],
      ['b', 'b'],
    ]);
  });
});
