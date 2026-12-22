import { afterEach, describe, expect, it } from 'vitest';
import {
  App,
  definePlugin,
  defineService,
  type Logger,
  lifecycle,
  logger,
  provide,
  services,
} from '../../packages/core/src/index.js';

// 日志器是 App 的事，内核只有一个往外报的出口：App 把内核报出来的交给注入的日志器，并以服务 `logger` 发给插件。

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 把每条日志连同作用域、附带的值记进 lines 的日志器，给了 extras 时另把附带的原值记进去；child 派生的把作用域接在后面 */
const recording = (scope: string, lines: string[], extras?: unknown[][]): Logger => {
  const at =
    (level: string) =>
    (message: string, ...args: unknown[]) => {
      lines.push([`${scope}|${level}|${message}`, ...args.map(String)].join(' '));
      extras?.push(args);
    };
  return {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: sub => recording(`${scope}:${sub}`, lines, extras),
  };
};
function makeApp(lines: string[], extras?: unknown[][]): { app: App; injected: Logger } {
  const injected = recording('host', lines, extras);
  const app = new App({ logger: injected });
  apps.push(app);
  return { app, injected };
}

describe('内核报出来的交给注入的日志器', () => {
  it('内核停机的两条交给它自己，说某个实例的交给按实例 id 派生的子日志器，附带的值原样跟着', async () => {
    const lines: string[] = [];
    const extras: unknown[][] = [];
    const { app, injected } = makeApp(lines, extras);
    expect(app.logger).toBe(injected);
    const boom = new Error('boom');
    await app.plugins.register(
      definePlugin({
        name: 'p1',
        uses: { lifecycle },
        apply: ({ lifecycle }) =>
          void lifecycle.use.onDispose(() => {
            throw boom;
          }, 'tidy'),
      }),
    );
    await app.stop();

    expect(lines).toContain('host|info|正在停止...');
    expect(lines).toContain('host|info|已停止');
    expect(lines).toContain('host:p1|info|插件已注册: p1');
    expect(lines).toContain('host:p1|warn|清理 [tidy] 抛错（已忽略）: Error: boom');
    expect(extras.flat()).toContain(boom);
  });

  it('报出来的当场就交给日志器，不隔微任务；抛出的是 undefined 也照样跟着', async () => {
    const lines: string[] = [];
    const { app } = makeApp(lines);
    app.bind({ provide }).provide.use(defineService<object>('s'), {});
    expect(lines.at(-1)).toBe('host|debug|服务已注册: s');
    await app.plugins.register(definePlugin({ name: 'p1', apply: () => Promise.reject(undefined) }));
    expect(lines).toContain('host:p1|error|插件 "p1" 激活失败: undefined');
    void app.stop();
    expect(lines.at(-1)).toBe('host|info|正在停止...');
  });

  it('配置被拒的记在那个实例名下：登记时 error，重载时 warn', async () => {
    const lines: string[] = [];
    const { app } = makeApp(lines);
    const plain = definePlugin({ name: 'p1', apply() {} });
    expect(app.plugins.register(plain, [] as never, 'p1:second')).toBe(false);
    await app.plugins.register(plain);
    expect(app.plugins.reload('p1', { config: [] as never })).toBe(false);
    expect(lines.filter(line => line.includes('无效'))).toEqual([
      expect.stringMatching(/^host:p1:second\|error\|插件 "p1:second" 的配置无效，拒绝注册: /),
      expect.stringMatching(/^host:p1\|warn\|reload: 插件 "p1" 的新配置无效，不重载: /),
    ]);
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

  it('子日志器不缓存：每次激活装配取一个，说这个实例的报告每条也取一个', async () => {
    const lines: string[] = [];
    const scopes: string[] = [];
    const injected: Logger = {
      ...recording('host', lines),
      child: sub => {
        scopes.push(sub);
        return recording(`host:${sub}`, lines);
      },
    };
    const app = new App({ logger: injected });
    apps.push(app);
    const got: Logger[] = [];
    await app.plugins.register(
      definePlugin({ name: 'p1', uses: { logger }, apply: ({ logger }) => void got.push(logger.use) }),
    );
    await app.plugins.reload('p1');
    await new Promise(resolve => setImmediate(resolve));
    expect(got).toHaveLength(2);
    expect(got[0]).not.toBe(got[1]);
    const reports = lines.filter(line => line.startsWith('host:p1|')).length;
    expect(reports).toBeGreaterThan(0);
    expect(scopes.filter(scope => scope === 'p1')).toHaveLength(reports + 2);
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
