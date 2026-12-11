import { describe, expect, it } from 'vitest';
import { definePlugin, Kernel } from '../../packages/kernel/src/index.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

// apply 抛出的值由插件决定，可能是任何东西：归因（是不是本次 required 依赖不可用）不能在它身上执行会抛错的操作。

describe('apply 抛出怪值（规则 7、17）', () => {
  it('读原型就抛错的对象（getPrototypeOf 陷阱抛错的 Proxy）：归因不抛，插件进 error，不停在初始化中', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    const hostile = new Proxy(new Error('x'), {
      getPrototypeOf() {
        throw new Error('trap');
      },
    });
    await app.plugins.register(
      definePlugin({
        name: 'zz-hostile',
        apply() {
          throw hostile;
        },
      }),
    );
    const settled = await Promise.race([
      pluginsSettled(app).then(() => 'settled'),
      new Promise(resolve => setTimeout(() => resolve('timeout'), 1000)),
    ]);
    expect(settled).toBe('settled');
    expect(app.plugins.getPlugin('zz-hostile')?.state).toBe('error');
    await app.stop();
  });
});
