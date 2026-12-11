import { describe, expect, it } from 'vitest';
import { definePlugin, Kernel, type PluginDefinition, pluginsService } from '../../packages/kernel/src/index.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// register 的 resolve 语义：登记完成，再等这条登记自己这一次激活落定，不等别的插件的初始化。
// 宿主冷启动「等到没有正在初始化的插件才返回」与热扫描「别的插件不等」的用例在 test/runtime/plugin-discovery.test.ts。

function gatedModule(
  name: string,
  trace: string[],
): { module: PluginDefinition; entered: Promise<void>; release: () => void } {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(r => {
    enter = r;
  });
  const gate = new Promise<void>(r => {
    release = r;
  });
  return {
    module: definePlugin({
      name,
      async apply() {
        trace.push(`${name}:enter`);
        enter();
        await gate;
        trace.push(`${name}:done`);
      },
    }),
    entered,
    release,
  };
}

describe('register 的 resolve 语义（规则 6、15）', () => {
  it('别的插件还在初始化时 register：返回时自己已激活，不等那一个', async () => {
    const trace: string[] = [];
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const g = gatedModule('slow', trace);
    const registering = app.plugins.register(g.module);
    await g.entered;

    await app.plugins.register(definePlugin({ name: 'fast', apply() {} }));
    expect(app.plugins.getPlugin('fast')?.state).toBe('active');
    expect(app.plugins.getPlugin('slow')?.state).toBe('activating');
    expect(trace).toEqual(['slow:enter']);

    g.release();
    expect(await registering).toBe(true);
    expect(app.plugins.getPlugin('slow')?.state).toBe('active');
    expect(trace).toEqual(['slow:enter', 'slow:done']);
    await app.stop();
  });

  it('apply 里 await 登记另一个插件：等到它这一次激活落定，不与自己的初始化互等', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const inner = definePlugin({ name: 'inner', apply() {} });
    let seen: string | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'outer',
        uses: { plugins: pluginsService },
        async apply({ plugins }) {
          await plugins.use.register(inner);
          seen = plugins.use.getPlugin('inner')?.state;
        },
      }),
    );
    expect(seen).toBe('active');
    expect(app.plugins.getPlugin('outer')?.state).toBe('active');
    await app.stop();
  });
});
