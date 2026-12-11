import { afterEach, describe, expect, it } from 'vitest';
import { App, definePlugin, type Logger, lifecycle, logger, provide, services } from '../../packages/core/src/index.js';

// 日志器是 App 的事，内核只有一个往外报的出口：App 把内核报出来的交给注入的日志器，并以服务 `logger` 发给插件。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

/** 把每条日志连同作用域、附带的值记进 lines 的日志器；child 派生的把作用域接在后面 */
const recording = (scope: string, lines: string[]): Logger => {
  const at =
    (level: string) =>
    (message: string, ...args: unknown[]) =>
      void lines.push([`${scope}|${level}|${message}`, ...args.map(String)].join(' '));
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: sub => recording(`${scope}:${sub}`, lines),
  };
};
function makeApp(lines: string[]): { app: App; injected: Logger } {
  const injected = recording('host', lines);
  const app = new App({ logger: injected });
  apps.push(app);
  return { app, injected };
}

describe('内核报出来的交给注入的日志器', () => {
  it('记在空串名下的交给它自己，其余的交给按 scope 派生的子日志器，附带的值原样跟着', async () => {
    const lines: string[] = [];
    const { app, injected } = makeApp(lines);
    expect(app.logger).toBe(injected);
    await app.plugins.register(
      definePlugin({
        name: 'p1',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(() => {
            throw new Error('boom');
          }, 'tidy'),
      }),
    );
    await app.stop();

    expect(lines).toContain('host|info|已停止');
    expect(lines).toContain('host:plugins|info|插件已注册: p1');
    expect(lines).toContain('host:p1|warn|DisposableChain: dispose 抛出，已忽略 [tidy]: Error: boom');
  });

  it('插件管理名下的用建 App 时取的那一个：之后内核再报多少条，都不再向注入的日志器要 plugins', async () => {
    const asked: string[] = [];
    const counting: Logger = {
      debug() {},
      info() {},
      warn() {},
      error() {},
      child: scope => {
        asked.push(scope);
        return counting;
      },
    };
    const app = new App({ logger: counting });
    apps.push(app);
    await app.plugins.register(definePlugin({ name: 'p1', apply() {} }));
    await app.plugins.register(definePlugin({ name: 'p2', apply() {} }));
    expect(asked.filter(scope => scope === 'plugins')).toEqual(['plugins']);
  });
});

describe('logger 服务', () => {
  it('插件声明 logger：拿到注入的日志器按自己的实例 id 派生的子日志器', async () => {
    const lines: string[] = [];
    const { app } = makeApp(lines);
    const talker = definePlugin({
      name: 'p1',
      uses: { logger },
      apply: ({ logger }) => logger.use.info('在'),
    });
    await app.plugins.register(talker);
    await app.plugins.register(talker, undefined, 'p1:second');
    expect(lines.filter(line => line.endsWith('|在'))).toEqual(['host:p1|info|在', 'host:p1:second|info|在']);
  });

  it('logger 的业务句柄在本次激活拆卸后照常可用，仍记在这个实例名下', async () => {
    const lines: string[] = [];
    const { app } = makeApp(lines);
    let late: Logger | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'late',
        uses: { logger },
        apply: ({ logger }) => {
          late = logger.use;
        },
      }),
    );
    await app.plugins.unload('late');
    late?.info('拆卸之后');
    expect(lines).toContain('host:late|info|拆卸之后');
  });

  it('宿主根绑定的 logger 就是注入的那个', () => {
    const { app, injected } = makeApp([]);
    expect(app.bind({ logger }).logger.use).toBe(injected);
  });

  it('logger 由宿主根独占提供', () => {
    const { app, injected } = makeApp([]);
    const host = app.bind({ provide, services });
    expect(host.services.use.inspect(logger)).toEqual([
      expect.objectContaining({ contextId: 'root', exclusive: true }),
    ]);
    expect(() => host.provide.use(logger, () => injected)).toThrow('独占');
  });
});
