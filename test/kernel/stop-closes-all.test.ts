import { describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide, services } from '../../packages/kernel/src/index.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 停机把在跑的插件激活连同根激活一起定下要关，每一个都关掉。
describe('Kernel.stop 关掉全部插件（规则 3、16、17）', () => {
  it('无依赖、有依赖、二级依赖的插件在 stop 后都已清理，服务从容器消失，条目进入 disposed', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const A = defineService<{ v: number }>('t:stop-all:a');
    const B = defineService<{ v: number }>('t:stop-all:b');
    const closed: string[] = [];
    const mk = (name: string, provides?: typeof A, uses: Record<string, typeof A> = {}) =>
      definePlugin({
        name,
        uses: { provide, lifecycle, ...uses },
        apply(caps) {
          if (provides) caps.provide.use(provides, { v: 1 });
          caps.lifecycle.use.onDispose(() => void closed.push(name));
        },
      });
    await app.plugins.register(mk('solo'));
    await app.plugins.register(mk('a', A));
    await app.plugins.register(mk('b', B, { a: A }));
    await app.plugins.register(mk('c', undefined, { b: B }));
    expect(app.plugins.getStatus().map(p => p.state)).toEqual(['active', 'active', 'active', 'active']);
    const lookup = app.bind({ services }).services;
    await app.stop();
    expect([...closed].sort()).toEqual(['a', 'b', 'c', 'solo']);
    expect(lookup.use.names().filter(n => n.startsWith('t:stop-all'))).toEqual([]);
    expect(app.plugins.getStatus().map(p => p.state)).toEqual(['disposed', 'disposed', 'disposed', 'disposed']);
  });
});
