import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, Kernel, lifecycle } from '../../packages/kernel/src/index.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Kernel.stopping：应用是否已开始停机，给持有 Kernel 本体的宿主读。
//   - 运行中是 false；stop() 一开始即 true，停完之后不变；
//   - 插件的 lifecycle 只有本激活的三项，不带应用整体的状态：清理做什么，不因整机停机还是单独停用而不同。
// ════════════════════════════════════════════════════════════

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function world() {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  return app;
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('Kernel.stopping（规则 16）', () => {
  it('运行中是 false，单独停用、重启插件不改它；stop() 返回之前已是 true，停完之后不变', async () => {
    const app = world();
    await app.plugins.register(definePlugin({ name: 'p', apply() {} }));
    expect(app.stopping).toBe(false);
    await app.plugins.reload('p');
    await app.plugins.disable('p');
    expect(app.stopping).toBe(false);
    const stopping = app.stop();
    expect(app.stopping, 'stop() 返回之前就已置上').toBe(true);
    await stopping;
    expect(app.stopping).toBe(true);
  });

  it('停机一开始就读得到：仍在初始化的插件在取消信号的监听器里读到 true', async () => {
    const app = world();
    let atAbort: boolean | undefined;
    void app.plugins.register(
      definePlugin({
        name: 'initializing',
        uses: { lifecycle },
        apply({ lifecycle }) {
          lifecycle.use.signal.addEventListener('abort', () => {
            atAbort = app.stopping;
          });
          return new Promise<void>(resolve => lifecycle.use.signal.addEventListener('abort', () => resolve()));
        },
      }),
    );
    await tick();
    expect(app.plugins.getStatus()[0].state).toBe('activating');
    await app.stop();
    expect(atAbort).toBe(true);
  });
});

describe('lifecycle 不带应用整体的状态', () => {
  it('插件与宿主根拿到的 lifecycle 都只有 id、signal、onDispose', async () => {
    const app = world();
    let members: string[] | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'p',
        uses: { lifecycle },
        apply({ lifecycle }) {
          members = Object.keys(lifecycle.use).sort();
        },
      }),
    );
    const three = ['id', 'onDispose', 'signal'];
    expect(members).toEqual(three);
    expect(Object.keys(app.bind({ lifecycle }).lifecycle.use).sort()).toEqual(three);
  });
});
