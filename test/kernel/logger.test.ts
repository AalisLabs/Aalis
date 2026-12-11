import { describe, expect, it } from 'vitest';
import { definePlugin, Kernel, type Logger, logger as loggerService } from '../../packages/kernel/src/index.js';

describe('KernelOptions.logger：内核的日志都写给宿主注入的 logger', () => {
  it('内核自己的与插件管理器的日志都进注入的 logger，后者经 child 派生的 plugins 作用域', async () => {
    const lines: string[] = [];
    const make = (scope: string): Logger => ({
      debug: m => lines.push(`${scope}|debug|${m}`),
      info: m => lines.push(`${scope}|info|${m}`),
      warn: m => lines.push(`${scope}|warn|${m}`),
      error: m => lines.push(`${scope}|error|${m}`),
      child: s => make(`${scope}:${s}`),
    });

    const app = new Kernel({ logger: make('custom') });
    await app.plugins.register({ name: 'p1', apply() {} });
    await app.stop();

    expect(lines).toContain('custom|info|已停止');
    expect(lines.some(l => l.startsWith('custom:plugins|info|插件已注册'))).toBe(true);
    // 作用域都从注入的 logger 派生：内核不带哪个应用的名字
    expect(lines.filter(l => !l.startsWith('custom|') && !l.startsWith('custom:'))).toEqual([]);
  });

  it('app.logger 就是注入的对象；插件各次激活拿到同一个 logger，是宿主的 logger 派生的', async () => {
    const derived: Logger[] = [];
    const make = (): Logger => ({
      debug() {},
      info() {},
      warn() {},
      error() {},
      child() {
        const child = make();
        derived.push(child);
        return child;
      },
    });
    const injected = make();
    const app = new Kernel({ logger: injected });
    expect(app.logger).toBe(injected);

    const seen: Logger[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'p1',
        uses: { logger: loggerService },
        apply({ logger }) {
          seen.push(logger.use);
        },
      }),
    );
    await app.plugins.reload('p1');
    await app.stop();

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
    expect(derived).toContain(seen[0]);
  });
});
