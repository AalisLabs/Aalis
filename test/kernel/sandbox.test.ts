import { describe, expect, it } from 'vitest';
import { defineService, Kernel, provide, services } from '../../packages/kernel/src/index.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

/**
 * 独立 Kernel 隔离
 *
 * 核心契约：两个独立 Kernel 的服务与配置互不影响，隔离边界就是 Kernel 实例本身。
 */

describe('独立 Kernel 隔离', () => {
  it('两个独立 Kernel 各自的服务互不影响', async () => {
    const app1 = new Kernel({ report: reportTo(silentLogger()) });
    const app2 = new Kernel({ report: reportTo(silentLogger()) });
    const only = defineService<{ v: number }>('only-in-1');

    app1.bind({ provide }).provide.use(only, { v: 1 });

    expect(app1.bind({ services }).services.use.get(only)).toBeDefined();
    expect(app2.bind({ services }).services.use.get(only)).toBeUndefined();

    await app1.stop();
    await app2.stop();
  });
});
